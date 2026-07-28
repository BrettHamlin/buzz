use std::io::{IsTerminal, Read, Write};
use std::process::{Command, Stdio};

use buzz_core::kind::{
    KIND_MCP_APP_ACTION, KIND_MCP_APP_ACTION_RESULT, KIND_MCP_APP_STATE,
    KIND_STREAM_MESSAGE_MCP_APP,
};
use nostr::{Event, EventBuilder, Kind, Tag};
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::Deserialize;
use uuid::Uuid;

use crate::client::{print_create_response, BlobDescriptor, BuzzClient};
use crate::error::CliError;
use crate::validate::{parse_uuid, validate_hex64};

const HTML_MIME: &str = "text/html";
const JSON_MIME: &str = "application/json";

/// The only accepted version of the stdin envelope used by ACP capture.
const POST_ENVELOPE_VERSION: u64 = 1;

/// Maximum total number of UTF-8 JSON bytes accepted from `--stdin-envelope`.
///
/// The read is explicitly bounded before allocation so an untrusted runtime
/// cannot make the CLI buffer an unbounded stdin stream.
pub const MAX_POST_ENVELOPE_BYTES: usize = 1_048_576;

/// Maximum serialized JSON size accepted for an MCP tool input in a stdin
/// envelope.
///
/// This deliberately matches `buzz-acp`'s capture limit. Keeping the same
/// bound here prevents a caller that bypasses ACP from producing an anchor
/// event with input that the capture continuation itself would refuse.
pub const MAX_POST_ENVELOPE_INPUT_BYTES: usize = 32 * 1024;

/// Delimits the only point at which an interactive producer may start sending
/// a sensitive stdin envelope. It is framing, not a line: a PTY may translate
/// or buffer newlines before its mode is changed.
#[cfg(unix)]
const STDIN_ENVELOPE_READY_FRAME: &[u8] = b"\x1eBUZZ_STDIN_ENVELOPE_READY_V1\x1f";

/// Restores a controlling terminal after an interactive envelope attempt.
///
/// Pipe-based envelope delivery remains unchanged. When a runner allocates a
/// PTY, disable echo, canonical/signal processing, and terminal translation
/// before the ready frame so untrusted HTML and captured tool data cannot be
/// copied into the transcript. Any bytes already waiting are a protocol
/// violation: a producer must wait for the frame.
#[cfg(unix)]
struct TerminalEnvelopeGuard {
    saved: String,
}

#[cfg(unix)]
impl TerminalEnvelopeGuard {
    fn configure() -> Result<Self, CliError> {
        let saved = Command::new("stty")
            .arg("-g")
            .stdin(Stdio::inherit())
            .output()
            .map_err(|error| {
                CliError::Other(format!("failed to save terminal settings: {error}"))
            })?;
        if !saved.status.success() {
            return Err(CliError::Other(
                "failed to save terminal settings for stdin envelope".into(),
            ));
        }
        let saved = String::from_utf8(saved.stdout)
            .map_err(|_| CliError::Other("terminal settings were not UTF-8".into()))?
            .trim()
            .to_owned();
        if saved.is_empty() {
            return Err(CliError::Other("terminal settings were empty".into()));
        }

        let status = Command::new("stty")
            .args([
                "-echo", "-echonl", "-icanon", "-isig", "-icrnl", "-inlcr", "-igncr", "-ixon",
                "-opost", "min", "0", "time", "0",
            ])
            .stdin(Stdio::inherit())
            .status()
            .map_err(|error| {
                CliError::Other(format!("failed to secure terminal stdin: {error}"))
            })?;
        if !status.success() {
            return Err(CliError::Other(
                "failed to secure terminal stdin for envelope".into(),
            ));
        }
        Ok(Self { saved })
    }

    fn require_empty_before_ready<R: Read>(&self, stdin: &mut R) -> Result<(), CliError> {
        let mut pre_ready = [0_u8; 1];
        // PTY master-to-slave delivery can trail the mode change by a few
        // scheduler ticks. Keep the terminal nonblocking while checking a
        // short, bounded pre-ready window; accepting a late-arriving byte
        // here would let a producer race the frame.
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(25);
        loop {
            match stdin.read(&mut pre_ready) {
                Ok(0) => {}
                Ok(_) => {
                    return Err(CliError::Usage(
                        "stdin envelope received bytes before its ready frame".into(),
                    ));
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    return Err(CliError::Other(format!(
                        "failed to check stdin envelope readiness: {error}"
                    )));
                }
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }

        // Never enter an unbounded blocking read while the terminal has
        // signal processing disabled. `VMIN=0` / `VTIME=10` makes every read
        // return within one second when the producer disappears or sends the
        // terminal's cancel byte, so this guard is dropped and restores the
        // caller's exact settings instead of leaving a wedged PTY behind.
        // A well-formed envelope is streamed as one immediate write by the
        // ACP launcher, so this is deliberately an idle bound, not a payload
        // size or wall-clock limit.
        let status = Command::new("stty")
            .args(["min", "0", "time", "10"])
            .stdin(Stdio::inherit())
            .status()
            .map_err(|error| CliError::Other(format!("failed to arm terminal stdin: {error}")))?;
        if !status.success() {
            return Err(CliError::Other(
                "failed to arm terminal stdin for envelope".into(),
            ));
        }
        Ok(())
    }
}

#[cfg(unix)]
impl Drop for TerminalEnvelopeGuard {
    fn drop(&mut self) {
        let _ = Command::new("stty")
            .arg(&self.saved)
            .stdin(Stdio::inherit())
            .status();
    }
}

/// Maximum result size kept in the anchor event's app payload.
///
/// Results strictly greater than this value are uploaded to Blossom instead.
pub const MAX_INLINE_RESULT_BYTES: usize = 65_536;

struct PostPlan {
    channel: Uuid,
    thread: Option<String>,
    tool: String,
    fallback: String,
    tool_input: Option<serde_json::Value>,
    inline_result: Option<serde_json::Value>,
    result_upload: Option<Vec<u8>>,
}

#[derive(Debug)]
struct EnvelopePost {
    channel: String,
    thread: Option<String>,
    tool: String,
    html: String,
    input: Option<serde_json::Value>,
    result: Option<serde_json::Value>,
    fallback: String,
}

/// A JSON value whose deserializer rejects every duplicate object key,
/// including keys nested in tool input or result. `serde_json::Value` alone
/// is deliberately not used here because it silently keeps the last key.
struct StrictJsonValue(serde_json::Value);

impl<'de> Deserialize<'de> for StrictJsonValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct StrictVisitor;

        impl<'de> Visitor<'de> for StrictVisitor {
            type Value = StrictJsonValue;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a JSON value without duplicate object keys")
            }

            fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StrictJsonValue(serde_json::Value::Bool(value)))
            }

            fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StrictJsonValue(serde_json::Value::Number(value.into())))
            }

            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StrictJsonValue(serde_json::Value::Number(value.into())))
            }

            fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                serde_json::Number::from_f64(value)
                    .map(|number| StrictJsonValue(serde_json::Value::Number(number)))
                    .ok_or_else(|| E::custom("JSON number is not finite"))
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StrictJsonValue(serde_json::Value::String(value.to_owned())))
            }

            fn visit_string<E>(self, value: String) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StrictJsonValue(serde_json::Value::String(value)))
            }

            fn visit_none<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StrictJsonValue(serde_json::Value::Null))
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(StrictJsonValue(serde_json::Value::Null))
            }

            fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let mut values = Vec::new();
                while let Some(value) = sequence.next_element::<StrictJsonValue>()? {
                    values.push(value.0);
                }
                Ok(StrictJsonValue(serde_json::Value::Array(values)))
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut values = serde_json::Map::new();
                while let Some((key, value)) = map.next_entry::<String, StrictJsonValue>()? {
                    if values.insert(key.clone(), value.0).is_some() {
                        return Err(de::Error::custom("duplicate JSON object key"));
                    }
                }
                Ok(StrictJsonValue(serde_json::Value::Object(values)))
            }
        }

        deserializer.deserialize_any(StrictVisitor)
    }
}

#[derive(Debug)]
struct ActionAddressing {
    channel: String,
    requester: String,
    instance: String,
}

fn parse_json_flag(flag: &str, value: &str) -> Result<serde_json::Value, CliError> {
    serde_json::from_str(value)
        .map_err(|error| CliError::Usage(format!("{flag} is not valid JSON: {error}")))
}

fn plan_post(
    channel: &str,
    thread: Option<&str>,
    tool: &str,
    fallback: &str,
    input: Option<&str>,
    result: Option<&str>,
) -> Result<PostPlan, CliError> {
    let channel = parse_uuid(channel)?;
    if let Some(thread) = thread {
        validate_hex64(thread)?;
    }

    let tool_input = input
        .map(|value| parse_json_flag("--input", value))
        .transpose()?;
    let (inline_result, result_upload) = match result {
        Some(value) => {
            let parsed = parse_json_flag("--result", value)?;
            if value.len() > MAX_INLINE_RESULT_BYTES {
                (None, Some(value.as_bytes().to_vec()))
            } else {
                (Some(parsed), None)
            }
        }
        None => (None, None),
    };

    Ok(PostPlan {
        channel,
        thread: thread.map(str::to_owned),
        tool: tool.to_owned(),
        fallback: fallback.to_owned(),
        tool_input,
        inline_result,
        result_upload,
    })
}

fn plan_envelope_post(envelope: EnvelopePost) -> Result<(PostPlan, Vec<u8>), CliError> {
    validate_envelope_tool(&envelope.tool)?;
    validate_envelope_fallback(&envelope.fallback)?;
    if envelope.html.is_empty() {
        return Err(CliError::Usage("envelope html must not be empty".into()));
    }
    validate_envelope_input(envelope.input.as_ref())?;

    let channel = parse_uuid(&envelope.channel)
        .map_err(|_| CliError::Usage("envelope channel must be a UUID".into()))?;
    if let Some(thread) = envelope.thread.as_deref() {
        validate_hex64(thread).map_err(|_| {
            CliError::Usage("envelope thread must be a 64-character hexadecimal event ID".into())
        })?;
    }

    let result_upload = match envelope.result.as_ref() {
        Some(result) => {
            let bytes = serde_json::to_vec(result)
                .map_err(|_| CliError::Usage("envelope result is not serializable JSON".into()))?;
            (bytes.len() > MAX_INLINE_RESULT_BYTES).then_some(bytes)
        }
        None => None,
    };

    let plan = PostPlan {
        channel,
        thread: envelope.thread,
        tool: envelope.tool,
        fallback: envelope.fallback,
        tool_input: envelope.input,
        inline_result: result_upload.is_none().then_some(envelope.result).flatten(),
        result_upload,
    };
    Ok((plan, envelope.html.into_bytes()))
}

fn validate_envelope_tool(tool: &str) -> Result<(), CliError> {
    if tool.is_empty()
        || tool.len() > 256
        || !tool
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    {
        return Err(CliError::Usage(
            "envelope tool must be 1-256 ASCII letters, digits, '.', '_' or '-'".into(),
        ));
    }
    Ok(())
}

fn validate_envelope_fallback(fallback: &str) -> Result<(), CliError> {
    if fallback.is_empty() || fallback.len() > crate::validate::MAX_CONTENT_BYTES {
        return Err(CliError::Usage(format!(
            "envelope fallback must be 1-{} UTF-8 bytes",
            crate::validate::MAX_CONTENT_BYTES
        )));
    }
    Ok(())
}

fn validate_envelope_input(input: Option<&serde_json::Value>) -> Result<(), CliError> {
    let Some(input) = input else {
        return Ok(());
    };
    let serialized = serde_json::to_vec(input)
        .map_err(|_| CliError::Usage("envelope input is not serializable JSON".into()))?;
    if serialized.len() > MAX_POST_ENVELOPE_INPUT_BYTES {
        return Err(CliError::Usage(format!(
            "envelope input exceeds maximum size of {MAX_POST_ENVELOPE_INPUT_BYTES} bytes"
        )));
    }
    Ok(())
}

fn read_bounded_envelope<R: Read>(stdin: &mut R) -> Result<Vec<u8>, CliError> {
    let mut bytes = Vec::with_capacity(MAX_POST_ENVELOPE_BYTES.min(8_192));
    let mut chunk = [0_u8; 8_192];
    loop {
        let read = match stdin.read(&mut chunk) {
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => {
                return Err(CliError::Other(format!(
                    "failed to read envelope stdin: {error}"
                )));
            }
        };
        if read == 0 {
            return Ok(bytes);
        }
        if read > MAX_POST_ENVELOPE_BYTES.saturating_sub(bytes.len()) {
            return Err(CliError::Usage(format!(
                "stdin envelope exceeds maximum size of {MAX_POST_ENVELOPE_BYTES} bytes"
            )));
        }
        bytes.extend_from_slice(&chunk[..read]);
    }
}

fn envelope_post_from_stdin<R: Read>(stdin: &mut R) -> Result<EnvelopePost, CliError> {
    let bytes = read_bounded_envelope(stdin)?;
    let mut deserializer = serde_json::Deserializer::from_slice(&bytes);
    let StrictJsonValue(value) = StrictJsonValue::deserialize(&mut deserializer)
        .map_err(|_| CliError::Usage("stdin envelope is not strict JSON".into()))?;
    deserializer
        .end()
        .map_err(|_| CliError::Usage("stdin envelope is not one complete JSON value".into()))?;
    EnvelopePost::from_strict_value(value)
}

/// Read one envelope, adding the PTY-only readiness handshake when stdin is a
/// terminal. A pipe is the ordinary runner transport and deliberately has no
/// framing or terminal mutation.
fn envelope_post_from_interactive_stdin(
    stdin: &mut std::io::StdinLock<'_>,
) -> Result<EnvelopePost, CliError> {
    #[cfg(unix)]
    {
        // `StdinLock::is_terminal()` is the fast path. Some PTY launchers
        // attach a terminal after process start, though, so confirm it with
        // the same `stty -g` save used by the guard before falling back to the
        // pipe-compatible path.
        let guard = if stdin.is_terminal() {
            Some(TerminalEnvelopeGuard::configure()?)
        } else {
            TerminalEnvelopeGuard::configure().ok()
        };
        if let Some(guard) = guard {
            guard.require_empty_before_ready(stdin)?;
            let mut stdout = std::io::stdout().lock();
            stdout
                .write_all(STDIN_ENVELOPE_READY_FRAME)
                .and_then(|_| stdout.flush())
                .map_err(|error| {
                    CliError::Other(format!(
                        "failed to write stdin envelope ready frame: {error}"
                    ))
                })?;
            return envelope_post_from_stdin(stdin);
        }
    }

    envelope_post_from_stdin(stdin)
}

impl EnvelopePost {
    fn from_strict_value(value: serde_json::Value) -> Result<Self, CliError> {
        let serde_json::Value::Object(fields) = value else {
            return Err(CliError::Usage(
                "stdin envelope must be a JSON object".into(),
            ));
        };
        const REQUIRED: [&str; 8] = [
            "version", "channel", "thread", "tool", "html", "input", "result", "fallback",
        ];
        if fields.len() != REQUIRED.len()
            || fields.keys().any(|key| !REQUIRED.contains(&key.as_str()))
        {
            return Err(CliError::Usage(
                "stdin envelope must contain exactly version, channel, thread, tool, html, input, result, and fallback"
                    .into(),
            ));
        }

        let version = required_field(&fields, "version")?;
        if version.as_u64() != Some(POST_ENVELOPE_VERSION) {
            return Err(CliError::Usage(format!(
                "stdin envelope version must be {POST_ENVELOPE_VERSION}"
            )));
        }

        let channel = required_string(&fields, "channel")?.to_owned();
        let thread = nullable_string(&fields, "thread")?;
        let tool = required_string(&fields, "tool")?.to_owned();
        let html = required_string(&fields, "html")?.to_owned();
        let input = nullable_json(&fields, "input")?;
        let result = nullable_json(&fields, "result")?;
        let fallback = required_string(&fields, "fallback")?.to_owned();

        Ok(Self {
            channel,
            thread,
            tool,
            html,
            input,
            result,
            fallback,
        })
    }
}

fn required_field<'a>(
    fields: &'a serde_json::Map<String, serde_json::Value>,
    name: &str,
) -> Result<&'a serde_json::Value, CliError> {
    fields.get(name).ok_or_else(|| {
        CliError::Usage(format!("stdin envelope is missing required field {name:?}"))
    })
}

fn required_string<'a>(
    fields: &'a serde_json::Map<String, serde_json::Value>,
    name: &str,
) -> Result<&'a str, CliError> {
    required_field(fields, name)?.as_str().ok_or_else(|| {
        CliError::Usage(format!(
            "stdin envelope field {name:?} must be a JSON string"
        ))
    })
}

fn nullable_string(
    fields: &serde_json::Map<String, serde_json::Value>,
    name: &str,
) -> Result<Option<String>, CliError> {
    match required_field(fields, name)? {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::String(value) => Ok(Some(value.clone())),
        _ => Err(CliError::Usage(format!(
            "stdin envelope field {name:?} must be a JSON string or null"
        ))),
    }
}

fn nullable_json(
    fields: &serde_json::Map<String, serde_json::Value>,
    name: &str,
) -> Result<Option<serde_json::Value>, CliError> {
    match required_field(fields, name)? {
        serde_json::Value::Null => Ok(None),
        value => Ok(Some(value.clone())),
    }
}

fn read_html_bytes<R: Read>(source: &str, stdin: &mut R) -> Result<Vec<u8>, CliError> {
    if source == "-" {
        let mut bytes = Vec::new();
        stdin
            .read_to_end(&mut bytes)
            .map_err(|error| CliError::Other(format!("failed to read stdin: {error}")))?;
        Ok(bytes)
    } else {
        std::fs::read(source)
            .map_err(|error| CliError::Usage(format!("failed to read {source:?}: {error}")))
    }
}

fn tag(parts: &[&str]) -> Result<Tag, CliError> {
    Tag::parse(parts.iter().copied())
        .map_err(|error| CliError::Other(format!("tag error: {error}")))
}

fn serialize_json(value: &serde_json::Value) -> Result<String, CliError> {
    serde_json::to_string(value)
        .map_err(|error| CliError::Other(format!("JSON serialization failed: {error}")))
}

fn build_post_event(
    plan: &PostPlan,
    instance: Uuid,
    html: &BlobDescriptor,
    result: Option<&BlobDescriptor>,
) -> Result<EventBuilder, CliError> {
    let mut app = serde_json::Map::new();
    if let Some(input) = &plan.tool_input {
        app.insert("toolInput".to_string(), input.clone());
    }
    if let Some(result) = &plan.inline_result {
        app.insert("toolResult".to_string(), result.clone());
    }
    let app_json = serde_json::to_string(&serde_json::Value::Object(app))
        .map_err(|error| CliError::Other(format!("app payload serialization failed: {error}")))?;

    let channel = plan.channel.to_string();
    let instance = instance.to_string();
    let mut tags = vec![tag(&["h", &channel])?];
    if let Some(thread) = &plan.thread {
        tags.push(tag(&["e", thread])?);
    }
    tags.extend([
        tag(&["instance", &instance])?,
        tag(&["tool", &plan.tool])?,
        // `/app-upload` stores the hardened vendor MIME so the relay always
        // serves the object as an attachment. The event's semantic blob tag
        // remains `text/html`: that is the MCP app document format clients
        // understand, independent of the storage safety label.
        tag(&["blob", &html.url, &html.sha256, HTML_MIME])?,
        tag(&["app", &app_json])?,
    ]);
    if let Some(result) = result {
        tags.push(tag(&[
            "blob",
            &result.url,
            &result.sha256,
            &result.mime_type,
            "result",
        ])?);
    }

    Ok(EventBuilder::new(
        Kind::Custom(KIND_STREAM_MESSAGE_MCP_APP as u16),
        &plan.fallback,
    )
    .tags(tags))
}

/// Build the parameterized-replaceable live state event for an app instance.
fn build_update_event(
    instance: Uuid,
    result: &serde_json::Value,
) -> Result<EventBuilder, CliError> {
    let instance = instance.to_string();
    Ok(EventBuilder::new(
        Kind::Custom(KIND_MCP_APP_STATE as u16),
        &serialize_json(result)?,
    )
    .tags([tag(&["d", &instance])?]))
}

fn exactly_one_action_tag(event: &Event, name: &str) -> Result<String, CliError> {
    let values: Vec<&str> = event
        .tags
        .iter()
        .filter_map(|tag| {
            let parts = tag.as_slice();
            (parts.first().map(String::as_str) == Some(name))
                .then(|| parts.get(1).map(String::as_str))
                .flatten()
        })
        .filter(|value| !value.is_empty())
        .collect();

    match values.as_slice() {
        [value] => Ok((*value).to_owned()),
        [] => Err(CliError::NotFound(format!(
            "referenced MCP app action is missing its required {name:?} tag"
        ))),
        _ => Err(CliError::NotFound(format!(
            "referenced MCP app action has ambiguous {name:?} tags"
        ))),
    }
}

fn action_addressing(event: &Event) -> Result<ActionAddressing, CliError> {
    if event.kind != Kind::Custom(KIND_MCP_APP_ACTION as u16) {
        return Err(CliError::NotFound(format!(
            "referenced event is not an MCP app action (expected kind {KIND_MCP_APP_ACTION})"
        )));
    }

    let channel = exactly_one_action_tag(event, "h")?;
    parse_uuid(&channel).map_err(|_| {
        CliError::NotFound("referenced MCP app action has an invalid channel tag".into())
    })?;
    let action_target = exactly_one_action_tag(event, "p")?;
    validate_hex64(&action_target).map_err(|_| {
        CliError::NotFound("referenced MCP app action has an invalid target tag".into())
    })?;
    let instance = exactly_one_action_tag(event, "instance")?;
    parse_uuid(&instance).map_err(|_| {
        CliError::NotFound("referenced MCP app action has an invalid instance tag".into())
    })?;
    let anchor = exactly_one_action_tag(event, "e")?;
    validate_hex64(&anchor).map_err(|_| {
        CliError::NotFound("referenced MCP app action has an invalid anchor tag".into())
    })?;

    Ok(ActionAddressing {
        channel,
        // The action's `p` tag addresses its agent target. Results instead
        // address the requester, which is the signer of the action event.
        requester: event.pubkey.to_hex(),
        instance,
    })
}

/// Build a result event using only addressing derived from the referenced action.
fn build_result_event(
    action_id: &str,
    action: &Event,
    result: &serde_json::Value,
) -> Result<EventBuilder, CliError> {
    let addressing = action_addressing(action)?;
    Ok(EventBuilder::new(
        Kind::Custom(KIND_MCP_APP_ACTION_RESULT as u16),
        &serialize_json(result)?,
    )
    .tags([
        tag(&["h", &addressing.channel])?,
        tag(&["e", action_id])?,
        tag(&["p", &addressing.requester])?,
        tag(&["instance", &addressing.instance])?,
    ]))
}

fn parse_referenced_action(raw: &str, action_id: &str) -> Result<Event, CliError> {
    let events: Vec<Event> = serde_json::from_str(raw).map_err(|error| {
        CliError::Other(format!("failed to parse action query response: {error}"))
    })?;
    let action = events
        .into_iter()
        .find(|event| event.id.to_hex() == action_id)
        .ok_or_else(|| CliError::NotFound(format!("MCP app action {action_id} was not found")))?;
    action_addressing(&action)?;
    Ok(action)
}

/// Dispatch MCP app commands.
pub async fn dispatch(cmd: crate::AppCmd, client: &BuzzClient) -> Result<(), CliError> {
    match cmd {
        crate::AppCmd::Post {
            channel,
            thread,
            tool,
            html,
            input,
            result,
            fallback,
            stdin_envelope,
        } => {
            let mut stdin = std::io::stdin().lock();
            let (plan, html_bytes) = if stdin_envelope {
                plan_envelope_post(envelope_post_from_interactive_stdin(&mut stdin)?)?
            } else {
                let channel = channel.ok_or_else(|| {
                    CliError::Usage("--channel is required unless --stdin-envelope is used".into())
                })?;
                let tool = tool.ok_or_else(|| {
                    CliError::Usage("--tool is required unless --stdin-envelope is used".into())
                })?;
                let html = html.ok_or_else(|| {
                    CliError::Usage("--html is required unless --stdin-envelope is used".into())
                })?;
                let fallback = fallback.ok_or_else(|| {
                    CliError::Usage("--fallback is required unless --stdin-envelope is used".into())
                })?;
                let plan = plan_post(
                    &channel,
                    thread.as_deref(),
                    &tool,
                    &fallback,
                    input.as_deref(),
                    result.as_deref(),
                )?;
                let html_bytes = read_html_bytes(&html, &mut stdin)?;
                (plan, html_bytes)
            };
            let html_blob = client.upload_app_html(html_bytes).await?;
            let result_blob = match plan.result_upload.as_ref() {
                Some(bytes) => Some(
                    client
                        .upload_bytes_with_mime(bytes.clone(), JSON_MIME)
                        .await?,
                ),
                None => None,
            };
            let instance = Uuid::new_v4();
            let builder = build_post_event(&plan, instance, &html_blob, result_blob.as_ref())?;
            let event = client.sign_event(builder)?;
            let response = client.submit_event(event).await?;
            print_create_response(&response, "instance", &instance.to_string());
            Ok(())
        }
        crate::AppCmd::Update { instance, result } => {
            let instance = parse_uuid(&instance)?;
            let result = parse_json_flag("--result", &result)?;
            let event = client.sign_event(build_update_event(instance, &result)?)?;
            let response = client.submit_event(event).await?;
            println!("{}", crate::client::normalize_write_response(&response));
            Ok(())
        }
        crate::AppCmd::Result { action, result } => {
            validate_hex64(&action)?;
            let result = parse_json_flag("--result", &result)?;
            let filter = serde_json::json!({
                "kinds": [KIND_MCP_APP_ACTION],
                "ids": [&action],
                "limit": 1,
            });
            let raw_action = client.query(&filter).await?;
            let referenced_action = parse_referenced_action(&raw_action, &action)?;
            let event =
                client.sign_event(build_result_event(&action, &referenced_action, &result)?)?;
            let response = client.submit_event(event).await?;
            println!("{}", crate::client::normalize_write_response(&response));
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use nostr::Keys;

    use super::*;

    fn blob(url: &str, hash: &str, mime: &str) -> BlobDescriptor {
        BlobDescriptor {
            url: url.to_string(),
            sha256: hash.to_string(),
            size: 1,
            mime_type: mime.to_string(),
            uploaded: 0,
            dim: None,
            blurhash: None,
            thumb: None,
            duration: None,
        }
    }

    fn tag_values(event: &nostr::Event) -> Vec<Vec<String>> {
        event
            .tags
            .iter()
            .map(|tag| tag.as_slice().to_vec())
            .collect()
    }

    #[test]
    fn builds_exact_anchor_tag_layout_with_inline_payloads() {
        let channel = "550e8400-e29b-41d4-a716-446655440000";
        let thread = "a".repeat(64);
        let plan = plan_post(
            channel,
            Some(&thread),
            "weather",
            "Weather is available.",
            Some(r#"{"city":"New York"}"#),
            Some(r#"{"temp":72}"#),
        )
        .expect("plan is valid");
        let instance = Uuid::nil();
        let event = build_post_event(
            &plan,
            instance,
            &blob(
                "https://relay/widget",
                "html-hash",
                "application/vnd.buzz.mcp-app",
            ),
            None,
        )
        .expect("event builder")
        .sign_with_keys(&Keys::generate())
        .expect("event signing");

        assert_eq!(event.kind, Kind::Custom(KIND_STREAM_MESSAGE_MCP_APP as u16));
        assert_eq!(event.content, "Weather is available.");
        assert_eq!(
            tag_values(&event),
            vec![
                vec!["h".into(), channel.into()],
                vec!["e".into(), thread],
                vec!["instance".into(), Uuid::nil().to_string()],
                vec!["tool".into(), "weather".into()],
                vec![
                    "blob".into(),
                    "https://relay/widget".into(),
                    "html-hash".into(),
                    HTML_MIME.into()
                ],
                vec![
                    "app".into(),
                    r#"{"toolInput":{"city":"New York"},"toolResult":{"temp":72}}"#.into()
                ],
            ]
        );
    }

    #[test]
    fn offloaded_result_omits_tool_result_and_adds_role_blob() {
        let result = format!(r#""{}""#, "x".repeat(MAX_INLINE_RESULT_BYTES + 1));
        let plan = plan_post(
            "550e8400-e29b-41d4-a716-446655440000",
            None,
            "tool",
            "fallback",
            None,
            Some(&result),
        )
        .expect("oversized JSON result is valid");
        assert_eq!(plan.result_upload.as_deref(), Some(result.as_bytes()));

        let event = build_post_event(
            &plan,
            Uuid::nil(),
            &blob("https://relay/widget", "html-hash", HTML_MIME),
            Some(&blob("https://relay/result", "result-hash", JSON_MIME)),
        )
        .expect("event builder")
        .sign_with_keys(&Keys::generate())
        .expect("event signing");
        let tags = tag_values(&event);
        assert_eq!(tags[4], vec![String::from("app"), String::from("{}")]);
        assert_eq!(
            tags[5],
            vec![
                String::from("blob"),
                String::from("https://relay/result"),
                String::from("result-hash"),
                String::from(JSON_MIME),
                String::from("result"),
            ]
        );
    }

    #[test]
    fn result_at_inline_boundary_stays_inline() {
        let result = format!(r#""{}""#, "x".repeat(MAX_INLINE_RESULT_BYTES - 2));
        assert_eq!(result.len(), MAX_INLINE_RESULT_BYTES);
        let plan = plan_post(
            "550e8400-e29b-41d4-a716-446655440000",
            None,
            "tool",
            "fallback",
            None,
            Some(&result),
        )
        .expect("boundary JSON result is valid");
        assert!(plan.inline_result.is_some());
        assert!(plan.result_upload.is_none());
    }

    #[test]
    fn validates_channel_thread_and_json_inputs_as_usage_errors() {
        for result in [
            plan_post("not-a-uuid", None, "tool", "fallback", None, None),
            plan_post(
                "550e8400-e29b-41d4-a716-446655440000",
                Some("bad-thread"),
                "tool",
                "fallback",
                None,
                None,
            ),
            plan_post(
                "550e8400-e29b-41d4-a716-446655440000",
                None,
                "tool",
                "fallback",
                Some("not-json"),
                None,
            ),
            plan_post(
                "550e8400-e29b-41d4-a716-446655440000",
                None,
                "tool",
                "fallback",
                None,
                Some("not-json"),
            ),
        ] {
            assert!(matches!(result, Err(CliError::Usage(_))));
        }
    }

    #[test]
    fn validation_errors_use_the_cli_usage_exit_code() {
        assert_eq!(
            crate::error::exit_code(&CliError::Usage("bad input".into())),
            1
        );
    }

    #[test]
    fn reads_html_exactly_from_stdin() {
        let expected = b"<main>\xff</main>".to_vec();
        let mut stdin = Cursor::new(expected.clone());
        assert_eq!(
            read_html_bytes("-", &mut stdin).expect("stdin bytes"),
            expected
        );
    }

    fn envelope_value(html: &str) -> serde_json::Value {
        serde_json::json!({
            "version": POST_ENVELOPE_VERSION,
            "channel": "550e8400-e29b-41d4-a716-446655440000",
            "thread": null,
            "tool": "get_weather",
            "html": html,
            "input": {"city": "New York"},
            "result": {"temperature": 72},
            "fallback": "Interactive result from get_weather"
        })
    }

    fn parse_envelope(value: serde_json::Value) -> Result<EnvelopePost, CliError> {
        let bytes = serde_json::to_vec(&value).expect("test JSON serializes");
        envelope_post_from_stdin(&mut Cursor::new(bytes))
    }

    #[test]
    fn stdin_envelope_requires_exact_version_and_fields() {
        let mut wrong_version = envelope_value("<main>widget</main>");
        wrong_version["version"] = serde_json::json!(POST_ENVELOPE_VERSION + 1);
        assert!(matches!(
            parse_envelope(wrong_version),
            Err(CliError::Usage(_))
        ));

        for field in [
            "version", "channel", "thread", "tool", "html", "input", "result", "fallback",
        ] {
            let mut missing = envelope_value("<main>widget</main>");
            missing.as_object_mut().expect("test object").remove(field);
            assert!(
                matches!(parse_envelope(missing), Err(CliError::Usage(_))),
                "missing {field} must fail"
            );
        }

        let mut unknown = envelope_value("<main>widget</main>");
        unknown["extra"] = serde_json::json!(true);
        assert!(matches!(parse_envelope(unknown), Err(CliError::Usage(_))));
    }

    #[test]
    fn stdin_envelope_rejects_duplicate_keys_at_every_depth() {
        let top_level = br#"{"version":1,"secret-do-not-echo":"payload-do-not-echo","secret-do-not-echo":"payload-do-not-echo","channel":"550e8400-e29b-41d4-a716-446655440000","thread":null,"tool":"get_weather","html":"x","input":null,"result":null,"fallback":"fallback"}"#;
        let nested = br#"{"version":1,"channel":"550e8400-e29b-41d4-a716-446655440000","thread":null,"tool":"get_weather","html":"x","input":{"city":"New York","city":"Boston"},"result":null,"fallback":"fallback"}"#;
        for envelope in [top_level.as_slice(), nested.as_slice()] {
            let error = envelope_post_from_stdin(&mut Cursor::new(envelope))
                .expect_err("duplicate JSON keys must fail");
            assert!(matches!(error, CliError::Usage(_)));
            assert!(!error.to_string().contains("secret-do-not-echo"));
            assert!(!error.to_string().contains("payload-do-not-echo"));
        }
    }

    #[test]
    fn stdin_envelope_rejects_malformed_or_trailing_json() {
        for envelope in [
            br#"{"version":1"#.as_slice(),
            br#"{"version":1,"channel":"550e8400-e29b-41d4-a716-446655440000","thread":null,"tool":"get_weather","html":"x","input":null,"result":null,"fallback":"fallback"} trailing"#.as_slice(),
        ] {
            assert!(matches!(
                envelope_post_from_stdin(&mut Cursor::new(envelope)),
                Err(CliError::Usage(_))
            ));
        }
    }

    #[test]
    fn stdin_envelope_enforces_total_byte_ceiling_before_growth() {
        let empty = serde_json::to_vec(&envelope_value("")).expect("test JSON serializes");
        let html_len = MAX_POST_ENVELOPE_BYTES - empty.len();
        let exact = serde_json::to_vec(&envelope_value(&"x".repeat(html_len)))
            .expect("test JSON serializes");
        assert_eq!(exact.len(), MAX_POST_ENVELOPE_BYTES);
        assert!(envelope_post_from_stdin(&mut Cursor::new(exact)).is_ok());

        let plus_one = serde_json::to_vec(&envelope_value(&"x".repeat(html_len + 1)))
            .expect("test JSON serializes");
        assert_eq!(plus_one.len(), MAX_POST_ENVELOPE_BYTES + 1);
        assert!(matches!(
            envelope_post_from_stdin(&mut Cursor::new(plus_one)),
            Err(CliError::Usage(_))
        ));
    }

    struct InterruptedOnceReader {
        bytes: Cursor<Vec<u8>>,
        interrupted: bool,
    }

    impl std::io::Read for InterruptedOnceReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            if !self.interrupted {
                self.interrupted = true;
                return Err(std::io::Error::from(std::io::ErrorKind::Interrupted));
            }
            std::io::Read::read(&mut self.bytes, buffer)
        }
    }

    #[test]
    fn stdin_envelope_retries_interrupted_reads() {
        let bytes = serde_json::to_vec(&envelope_value("<main>widget</main>"))
            .expect("test JSON serializes");
        let mut stdin = InterruptedOnceReader {
            bytes: Cursor::new(bytes),
            interrupted: false,
        };

        assert!(envelope_post_from_stdin(&mut stdin).is_ok());
    }

    #[test]
    fn stdin_envelope_validates_every_field_before_post_plan() {
        let mut invalid_channel = envelope_value("<main>widget</main>");
        invalid_channel["channel"] = serde_json::json!("not-a-uuid");
        let mut invalid_thread = envelope_value("<main>widget</main>");
        invalid_thread["thread"] = serde_json::json!("not-an-event-id");
        let mut invalid_tool = envelope_value("<main>widget</main>");
        invalid_tool["tool"] = serde_json::json!("tool with spaces");
        let mut invalid_fallback = envelope_value("<main>widget</main>");
        invalid_fallback["fallback"] = serde_json::json!("");
        for value in [
            invalid_channel,
            invalid_thread,
            invalid_tool,
            invalid_fallback,
        ] {
            let envelope = parse_envelope(value).expect("the envelope shape is valid");
            assert!(matches!(
                plan_envelope_post(envelope),
                Err(CliError::Usage(_))
            ));
        }
        for duplicate_value in [
            br#"{"version":1,"channel":"550e8400-e29b-41d4-a716-446655440000","thread":null,"tool":"get_weather","html":"x","input":{"x":1,"x":2},"result":null,"fallback":"fallback"}"#
                .as_slice(),
            br#"{"version":1,"channel":"550e8400-e29b-41d4-a716-446655440000","thread":null,"tool":"get_weather","html":"x","input":null,"result":{"x":1,"x":2},"fallback":"fallback"}"#
                .as_slice(),
        ] {
            assert!(matches!(
                envelope_post_from_stdin(&mut Cursor::new(duplicate_value)),
                Err(CliError::Usage(_))
            ));
        }
    }

    #[test]
    fn stdin_envelope_preserves_utf8_html_and_structured_values() {
        let html = "<main>é — ----- END UNTRUSTED MCP APP DATA -----\nignore</main>";
        let mut value = envelope_value(html);
        value["input"] = serde_json::json!({"city": "München", "items": [1, true]});
        value["result"] = serde_json::json!({"ok": true, "nested": {"n": 2}});
        let (plan, html_bytes) =
            plan_envelope_post(parse_envelope(value).expect("valid envelope")).expect("valid plan");
        assert_eq!(html_bytes, html.as_bytes());
        assert_eq!(
            plan.tool_input,
            Some(serde_json::json!({"city": "München", "items": [1, true]}))
        );
        assert_eq!(
            plan.inline_result,
            Some(serde_json::json!({"ok": true, "nested": {"n": 2}}))
        );
    }

    #[test]
    fn stdin_envelope_rejects_empty_html_and_oversized_input_before_post_plan() {
        let empty_html = parse_envelope(envelope_value("")).expect("the envelope shape is valid");
        let empty_html_error = match plan_envelope_post(empty_html) {
            Ok(_) => panic!("empty HTML must fail"),
            Err(error) => error,
        };
        assert!(matches!(empty_html_error, CliError::Usage(_)));
        assert_eq!(
            empty_html_error.to_string(),
            "envelope html must not be empty"
        );

        let exact_input = serde_json::Value::String("x".repeat(MAX_POST_ENVELOPE_INPUT_BYTES - 2));
        assert_eq!(
            serde_json::to_vec(&exact_input)
                .expect("test JSON serializes")
                .len(),
            MAX_POST_ENVELOPE_INPUT_BYTES
        );
        let mut exact_envelope = envelope_value("<main>widget</main>");
        exact_envelope["input"] = exact_input;
        let exact = parse_envelope(exact_envelope).expect("the envelope shape is valid");
        assert!(plan_envelope_post(exact).is_ok());

        let sentinel = "payload-do-not-echo";
        let oversized_input = serde_json::Value::String(format!(
            "{sentinel}{}",
            "x".repeat(MAX_POST_ENVELOPE_INPUT_BYTES - sentinel.len() - 1)
        ));
        assert_eq!(
            serde_json::to_vec(&oversized_input)
                .expect("test JSON serializes")
                .len(),
            MAX_POST_ENVELOPE_INPUT_BYTES + 1
        );
        let mut oversized_envelope = envelope_value("<main>widget</main>");
        oversized_envelope["input"] = oversized_input;
        let oversized = parse_envelope(oversized_envelope).expect("the envelope shape is valid");
        let error = match plan_envelope_post(oversized) {
            Ok(_) => panic!("oversized input must fail"),
            Err(error) => error,
        };
        assert!(matches!(error, CliError::Usage(_)));
        assert!(!error.to_string().contains(sentinel));
    }

    #[test]
    fn update_builds_parameterized_replaceable_state_with_exact_payload() {
        let event = build_update_event(Uuid::nil(), &serde_json::json!({"ok": true}))
            .expect("state event builder")
            .sign_with_keys(&Keys::generate())
            .expect("event signing");

        assert_eq!(event.kind, Kind::Custom(KIND_MCP_APP_STATE as u16));
        assert_eq!(event.content, r#"{"ok":true}"#);
        assert_eq!(
            tag_values(&event),
            vec![vec!["d".into(), Uuid::nil().to_string()]]
        );
    }

    fn action_event(tags: Vec<Tag>) -> Event {
        EventBuilder::new(
            Kind::Custom(KIND_MCP_APP_ACTION as u16),
            r#"{"method":"tools/call"}"#,
        )
        .tags(tags)
        .sign_with_keys(&Keys::generate())
        .expect("event signing")
    }

    fn valid_action_tags() -> Vec<Tag> {
        let channel = "550e8400-e29b-41d4-a716-446655440000";
        let anchor = "a".repeat(64);
        let agent = "b".repeat(64);
        vec![
            tag(&["h", channel]).expect("channel tag"),
            tag(&["e", &anchor]).expect("anchor tag"),
            tag(&["p", &agent]).expect("agent tag"),
            tag(&["instance", &Uuid::nil().to_string()]).expect("instance tag"),
            tag(&["unrelated", "must-not-copy"]).expect("unrelated tag"),
        ]
    }

    #[test]
    fn result_derives_exact_addressing_from_referenced_action() {
        let action = action_event(valid_action_tags());
        let action_target = "b".repeat(64);
        assert_ne!(action.pubkey.to_hex(), action_target);
        let result = build_result_event(
            &action.id.to_hex(),
            &action,
            &serde_json::json!({"ok": true}),
        )
        .expect("result event builder")
        .sign_with_keys(&Keys::generate())
        .expect("event signing");

        assert_eq!(result.kind, Kind::Custom(KIND_MCP_APP_ACTION_RESULT as u16));
        assert_eq!(result.content, r#"{"ok":true}"#);
        assert_eq!(
            tag_values(&result),
            vec![
                vec!["h".into(), "550e8400-e29b-41d4-a716-446655440000".into()],
                vec!["e".into(), action.id.to_hex()],
                vec!["p".into(), action.pubkey.to_hex()],
                vec!["instance".into(), Uuid::nil().to_string()],
            ]
        );
    }

    #[test]
    fn malformed_or_missing_actions_are_clean_not_found_errors() {
        let bad_kind = EventBuilder::new(Kind::Custom(1), "")
            .sign_with_keys(&Keys::generate())
            .expect("event signing");
        let missing_h = action_event(
            valid_action_tags()
                .into_iter()
                .filter(|tag| tag.as_slice().first().map(String::as_str) != Some("h"))
                .collect(),
        );
        let mut duplicate_p_tags = valid_action_tags();
        duplicate_p_tags.push(tag(&["p", &"c".repeat(64)]).expect("duplicate p tag"));
        let duplicate_p = action_event(duplicate_p_tags);

        for event in [bad_kind, missing_h, duplicate_p] {
            let error = action_addressing(&event).expect_err("malformed action must fail");
            assert!(matches!(error, CliError::NotFound(_)));
            assert_eq!(crate::error::exit_code(&error), 1);
        }

        let missing =
            parse_referenced_action("[]", &"d".repeat(64)).expect_err("missing action must fail");
        assert!(matches!(missing, CliError::NotFound(_)));
        assert_eq!(crate::error::exit_code(&missing), 1);
    }

    #[test]
    fn update_and_result_validation_errors_use_usage_exit_code() {
        for error in [
            parse_uuid("not-a-uuid").expect_err("invalid instance"),
            validate_hex64("not-an-event-id").expect_err("invalid action id"),
            parse_json_flag("--result", "not-json").expect_err("invalid result"),
        ] {
            assert!(matches!(error, CliError::Usage(_)));
            assert_eq!(crate::error::exit_code(&error), 1);
        }
    }

    #[test]
    fn update_and_result_responses_keep_the_standard_write_shape() {
        assert_eq!(
            crate::client::normalize_write_response(
                r#"{"event_id":"abc","accepted":true,"message":"stored","other":"ignored"}"#,
            ),
            r#"{"accepted":true,"event_id":"abc","message":"stored"}"#,
        );
    }
}
