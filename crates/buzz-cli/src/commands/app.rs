use std::io::Read;

use buzz_core::kind::KIND_STREAM_MESSAGE_MCP_APP;
use nostr::{EventBuilder, Kind, Tag};
use uuid::Uuid;

use crate::client::{print_create_response, BlobDescriptor, BuzzClient};
use crate::error::CliError;
use crate::validate::{parse_uuid, validate_hex64};

const HTML_MIME: &str = "text/html";
const JSON_MIME: &str = "application/json";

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
        } => {
            let plan = plan_post(
                &channel,
                thread.as_deref(),
                &tool,
                &fallback,
                input.as_deref(),
                result.as_deref(),
            )?;
            let mut stdin = std::io::stdin().lock();
            let html_bytes = read_html_bytes(&html, &mut stdin)?;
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
}
