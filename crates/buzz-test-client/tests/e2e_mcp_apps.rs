//! End-to-end coverage for MCP App relay events.
//!
//! These tests require a running relay instance. By default they are marked
//! `#[ignore]` so that `cargo test` does not fail in CI when the relay is not
//! available.

use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use buzz_core::kind::{
    KIND_MCP_APP_ACTION, KIND_MCP_APP_ACTION_RESULT, KIND_MCP_APP_STATE,
    KIND_STREAM_MESSAGE_MCP_APP,
};
use buzz_test_client::{BuzzTestClient, RelayMessage, TestClientError};
use nostr::{
    Alphabet, EventBuilder, Filter, JsonUtil, Keys, Kind, SingleLetterTag, Tag, Timestamp, ToBech32,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn relay_url() -> String {
    std::env::var("RELAY_URL").unwrap_or_else(|_| "ws://localhost:3000".to_string())
}

fn relay_http_url() -> String {
    relay_url()
        .replace("wss://", "https://")
        .replace("ws://", "http://")
        .trim_end_matches('/')
        .to_string()
}

fn relay_server() -> String {
    let relay = relay_http_url();
    relay
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .split('/')
        .next()
        .expect("relay URL has an authority")
        .to_string()
}

fn sub_id(name: &str) -> String {
    format!("e2e-{name}-{}", uuid::Uuid::new_v4())
}

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("buzz-test-client lives under the workspace crates directory")
        .to_path_buf()
}

/// Resolve the candidate CLI built from this worktree for a subprocess transcript.
///
/// The explicit override lets an isolated relay runner point the test at its just-built
/// candidate. The default is the ordinary workspace debug target, not a system `buzz`
/// installation, so this test never exercises an unrelated CLI.
fn buzz_cli_binary() -> PathBuf {
    if let Some(path) = std::env::var_os("BUZZ_CLI_BIN") {
        return PathBuf::from(path);
    }

    let target_dir = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .map(|path| {
            if path.is_absolute() {
                path
            } else {
                workspace_root().join(path)
            }
        })
        .unwrap_or_else(|| workspace_root().join("target"));
    target_dir
        .join("debug")
        .join(if cfg!(windows) { "buzz.exe" } else { "buzz" })
}

/// Run the actual candidate CLI with the ephemeral agent identity for this transcript.
async fn run_buzz_cli(
    buzz_cli: &Path,
    relay_http: &str,
    agent_nsec: &str,
    args: &[&str],
) -> std::process::Output {
    tokio::process::Command::new(buzz_cli)
        .args(args)
        .env("BUZZ_RELAY_URL", relay_http)
        .env("BUZZ_PRIVATE_KEY", agent_nsec)
        .env_remove("BUZZ_AUTH_TAG")
        .output()
        .await
        .expect("run candidate buzz CLI")
}

fn accepted_cli_response(output: std::process::Output, operation: &str) -> Value {
    assert!(
        output.status.success(),
        "{operation} failed with status {:?}: {}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let response: Value = serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|error| panic!("{operation} returned non-JSON output: {error}"));
    assert_eq!(
        response["accepted"].as_bool(),
        Some(true),
        "{operation} response was not accepted: {response}"
    );
    response
}

fn assert_exact_tag(event: &nostr::Event, name: &str, expected: &str) {
    let values: Vec<&str> = event
        .tags
        .iter()
        .filter(|tag| tag.kind().to_string() == name)
        .filter_map(|tag| tag.content())
        .collect();
    assert_eq!(
        values,
        [expected],
        "kind:{} must have exactly one {name:?} tag matching the transcript",
        event.kind
    );
}

struct TempWidgetHtml {
    path: PathBuf,
}

impl TempWidgetHtml {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("buzz-mcp-app-{}.html", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            "<!doctype html><html><body>headless MCP App transcript</body></html>",
        )
        .expect("write widget HTML fixture");
        Self { path }
    }
}

impl Drop for TempWidgetHtml {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn blossom_upload_auth(keys: &Keys, sha256: &str, server: Option<&str>) -> String {
    let expiration = (Timestamp::now().as_secs() + 300).to_string();
    let mut tags = vec![
        Tag::parse(["t", "upload"]).expect("upload verb tag"),
        Tag::parse(["x", sha256]).expect("upload hash tag"),
        Tag::parse(["expiration", expiration.as_str()]).expect("expiration tag"),
    ];
    if let Some(server) = server {
        tags.push(Tag::parse(["server", server]).expect("server tag"));
    }
    let event = EventBuilder::new(Kind::from(24242), "MCP App widget upload")
        .tags(tags)
        .sign_with_keys(keys)
        .expect("sign Blossom upload auth");
    format!(
        "Nostr {}",
        URL_SAFE_NO_PAD.encode(event.as_json().as_bytes())
    )
}

/// Submit an event via the HTTP bridge and return (accepted, message).
async fn submit_event_http(
    client: &reqwest::Client,
    keys: &Keys,
    event: &nostr::Event,
) -> (bool, String) {
    let resp = client
        .post(format!("{}/events", relay_http_url()))
        .header("X-Pubkey", keys.public_key().to_hex())
        .header("Content-Type", "application/json")
        .body(serde_json::to_string(event).expect("serialize event"))
        .send()
        .await
        .expect("submit event");
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.expect("parse response");
    if status == 200 {
        (
            body["accepted"].as_bool().unwrap_or(false),
            body["message"].as_str().unwrap_or("").to_string(),
        )
    } else {
        (false, body["error"].as_str().unwrap_or("").to_string())
    }
}

/// Create an open channel through the existing E2E HTTP bridge pattern.
async fn create_test_channel(keys: &Keys) -> String {
    let channel_id = uuid::Uuid::new_v4().to_string();
    let channel_name = format!("mcp-app-{channel_id}");
    let event = EventBuilder::new(Kind::Custom(9007), "")
        .tags([
            Tag::parse(["h", channel_id.as_str()]).expect("h tag"),
            Tag::parse(["name", channel_name.as_str()]).expect("name tag"),
            Tag::parse(["channel_type", "stream"]).expect("channel type tag"),
            Tag::parse(["visibility", "open"]).expect("visibility tag"),
        ])
        .sign_with_keys(keys)
        .expect("sign channel event");
    let (accepted, message) = submit_event_http(&reqwest::Client::new(), keys, &event).await;
    assert!(accepted, "channel creation rejected: {message}");
    channel_id
}

/// Add a channel member through the same signed kind:9000 E2E pattern as e2e_relay.
async fn add_channel_member(owner: &Keys, channel_id: &str, member: &Keys) {
    let event = EventBuilder::new(Kind::Custom(9000), "")
        .tags([
            Tag::parse(["h", channel_id]).expect("h tag"),
            Tag::parse(["p", member.public_key().to_hex().as_str()]).expect("p tag"),
        ])
        .sign_with_keys(owner)
        .expect("sign add-member event");
    let (accepted, message) = submit_event_http(&reqwest::Client::new(), owner, &event).await;
    assert!(accepted, "add member rejected: {message}");
}

async fn query_events(
    client: &mut BuzzTestClient,
    filter: Filter,
    name: &str,
) -> Vec<nostr::Event> {
    let sid = sub_id(name);
    client
        .subscribe(&sid, vec![filter])
        .await
        .expect("subscribe");

    let mut events = Vec::new();
    loop {
        match client
            .recv_event(Duration::from_secs(5))
            .await
            .expect("receive subscription response")
        {
            RelayMessage::Event {
                subscription_id,
                event,
            } if subscription_id == sid => events.push(*event),
            RelayMessage::Eose { subscription_id } if subscription_id == sid => return events,
            RelayMessage::Closed {
                subscription_id,
                message,
            } if subscription_id == sid => {
                panic!("subscription unexpectedly closed: {message}")
            }
            _ => {}
        }
    }
}

/// kind:40009 preserves its MCP App tag vocabulary and is queryable by kind + #h.
#[tokio::test]
#[ignore]
async fn mcp_app_stream_message_round_trips_tags() {
    let url = relay_url();
    let keys = Keys::generate();
    let channel_id = create_test_channel(&keys).await;
    let anchor = "a".repeat(64);
    let instance = uuid::Uuid::new_v4().to_string();
    let blob_sha256 = "d".repeat(64);
    let app_payload = r#"{"toolInput":{"message":"hello"}}"#;
    let event = EventBuilder::new(
        Kind::Custom(KIND_STREAM_MESSAGE_MCP_APP as u16),
        "MCP App unavailable: open this message in a supporting Buzz client.",
    )
    .tags([
        Tag::parse(["h", channel_id.as_str()]).expect("h tag"),
        Tag::parse(["e", anchor.as_str()]).expect("e tag"),
        Tag::parse(["instance", instance.as_str()]).expect("instance tag"),
        Tag::parse(["tool", "example.echo"]).expect("tool tag"),
        Tag::parse([
            "blob",
            "https://relay.example.test/media/mcp-app.html",
            blob_sha256.as_str(),
            "text/html",
        ])
        .expect("blob tag"),
        Tag::parse(["app", app_payload]).expect("app tag"),
    ])
    .sign_with_keys(&keys)
    .expect("sign MCP App stream message");
    let event_id = event.id;

    let mut client = BuzzTestClient::connect(&url, &keys).await.expect("connect");
    let ok = client
        .send_event(event)
        .await
        .expect("submit MCP App stream message");
    assert!(ok.accepted, "kind:40009 rejected: {}", ok.message);

    let events = query_events(
        &mut client,
        Filter::new()
            .kind(Kind::Custom(KIND_STREAM_MESSAGE_MCP_APP as u16))
            .custom_tags(
                SingleLetterTag::lowercase(Alphabet::H),
                [channel_id.as_str()],
            ),
        "mcp-app-stream-message",
    )
    .await;
    let stored = events
        .into_iter()
        .find(|candidate| candidate.id == event_id)
        .expect("query returns submitted kind:40009");
    for (name, expected) in [
        ("h", channel_id.as_str()),
        ("e", anchor.as_str()),
        ("instance", instance.as_str()),
        ("tool", "example.echo"),
        ("app", app_payload),
    ] {
        assert!(
            stored
                .tags
                .iter()
                .any(|tag| tag.kind().to_string() == name && tag.content() == Some(expected)),
            "stored kind:40009 lost {name} tag"
        );
    }
    assert!(
        stored.tags.iter().any(|tag| {
            tag.kind().to_string() == "blob"
                && tag.as_slice()
                    == [
                        "blob",
                        "https://relay.example.test/media/mcp-app.html",
                        blob_sha256.as_str(),
                        "text/html",
                    ]
        }),
        "stored kind:40009 lost blob tag"
    );

    client.disconnect().await.expect("disconnect");
}

/// kind:30178 uses NIP-33 latest-wins semantics for one author + d-tag slot.
#[tokio::test]
#[ignore]
async fn mcp_app_state_latest_wins_and_rejects_stale_replacement() {
    let url = relay_url();
    let keys = Keys::generate();
    let channel_id = create_test_channel(&keys).await;
    let instance = format!("instance-{}", uuid::Uuid::new_v4());
    let now = Timestamp::now();
    let build = |content: &str, created_at: Timestamp| {
        EventBuilder::new(Kind::Custom(KIND_MCP_APP_STATE as u16), content)
            .tags([
                Tag::parse(["h", channel_id.as_str()]).expect("h tag"),
                Tag::parse(["d", instance.as_str()]).expect("d tag"),
            ])
            .custom_created_at(created_at)
            .sign_with_keys(&keys)
            .expect("sign MCP App state")
    };

    let mut client = BuzzTestClient::connect(&url, &keys).await.expect("connect");
    let v1 = build("state v1", now + 10u64);
    let v2 = build("state v2", now + 20u64);
    let stale = build("state stale", now + 5u64);
    let v2_id = v2.id;
    for event in [v1, v2] {
        let ok = client
            .send_event(event)
            .await
            .expect("submit MCP App state");
        assert!(ok.accepted, "kind:30178 rejected: {}", ok.message);
    }
    let _stale = client
        .send_event(stale)
        .await
        .expect("submit stale MCP App state");

    let events = query_events(
        &mut client,
        Filter::new()
            .kind(Kind::Custom(KIND_MCP_APP_STATE as u16))
            .author(keys.public_key())
            .custom_tags(SingleLetterTag::lowercase(Alphabet::D), [instance.as_str()]),
        "mcp-app-state",
    )
    .await;
    assert_eq!(events.len(), 1, "one state event survives latest-wins");
    assert_eq!(events[0].id, v2_id, "stale state cannot replace v2");
    assert_eq!(events[0].content, "state v2");

    client.disconnect().await.expect("disconnect");
}

/// MCP App actions and results are queryable through their #e anchor.
#[tokio::test]
#[ignore]
async fn mcp_app_actions_round_trip_e_anchor() {
    // Gate f85a69c5 / D6 permits a result authored by a different principal than
    // the action author. This intentionally exercises that forged-author shape;
    // do not add signer-equality enforcement for kind:43101.
    let url = relay_url();
    let requester_keys = Keys::generate();
    let agent_keys = Keys::generate();
    let result_keys = Keys::generate();
    let channel_id = create_test_channel(&requester_keys).await;
    add_channel_member(&requester_keys, &channel_id, &agent_keys).await;
    add_channel_member(&requester_keys, &channel_id, &result_keys).await;
    let instance = uuid::Uuid::new_v4().to_string();
    let action_anchor = "c".repeat(64);
    let action = EventBuilder::new(
        Kind::Custom(KIND_MCP_APP_ACTION as u16),
        r#"{"method":"tools/call","params":{"name":"example.echo"}}"#,
    )
    .tags([
        Tag::parse(["h", channel_id.as_str()]).expect("action h tag"),
        Tag::parse(["e", action_anchor.as_str()]).expect("action e tag"),
        Tag::parse(["p", agent_keys.public_key().to_hex().as_str()]).expect("action p tag"),
        Tag::parse(["instance", instance.as_str()]).expect("action instance tag"),
    ])
    .sign_with_keys(&requester_keys)
    .expect("sign action");
    let action_id = action.id.to_hex();
    let result = EventBuilder::new(
        Kind::Custom(KIND_MCP_APP_ACTION_RESULT as u16),
        r#"{"content":[{"type":"text","text":"complete"}]}"#,
    )
    .tags([
        Tag::parse(["h", channel_id.as_str()]).expect("result h tag"),
        Tag::parse(["e", action_id.as_str()]).expect("result e tag"),
        Tag::parse(["p", requester_keys.public_key().to_hex().as_str()]).expect("result p tag"),
        Tag::parse(["instance", instance.as_str()]).expect("result instance tag"),
    ])
    .sign_with_keys(&result_keys)
    .expect("sign forged-author result");
    let result_id = result.id;

    let mut action_client = BuzzTestClient::connect(&url, &requester_keys)
        .await
        .expect("connect action author");
    let action_ok = action_client
        .send_event(action)
        .await
        .expect("submit action");
    assert!(
        action_ok.accepted,
        "kind:43100 rejected: {}",
        action_ok.message
    );
    action_client
        .disconnect()
        .await
        .expect("disconnect action author");

    let mut result_client = BuzzTestClient::connect(&url, &result_keys)
        .await
        .expect("connect result author");
    let result_ok = result_client
        .send_event(result)
        .await
        .expect("submit result");
    assert!(
        result_ok.accepted,
        "kind:43101 rejected: {}",
        result_ok.message
    );

    let anchor_filter = SingleLetterTag::lowercase(Alphabet::E);
    let action_events = query_events(
        &mut result_client,
        Filter::new()
            .kind(Kind::Custom(KIND_MCP_APP_ACTION as u16))
            .custom_tags(anchor_filter, [action_anchor.as_str()]),
        "mcp-app-action",
    )
    .await;
    assert!(
        action_events.iter().any(|event| {
            event.id.to_hex() == action_id
                && event.tags.iter().any(|tag| {
                    tag.kind().to_string() == "e" && tag.content() == Some(action_anchor.as_str())
                })
                && event.tags.iter().any(|tag| {
                    tag.kind().to_string() == "h" && tag.content() == Some(channel_id.as_str())
                })
                && event.tags.iter().any(|tag| {
                    tag.kind().to_string() == "p"
                        && tag.content() == Some(agent_keys.public_key().to_hex().as_str())
                })
                && event.tags.iter().any(|tag| {
                    tag.kind().to_string() == "instance" && tag.content() == Some(instance.as_str())
                })
        }),
        "kind:43100 is queryable by its e anchor"
    );
    let result_events = query_events(
        &mut result_client,
        Filter::new()
            .kind(Kind::Custom(KIND_MCP_APP_ACTION_RESULT as u16))
            .custom_tags(anchor_filter, [action_id.as_str()]),
        "mcp-app-action-result",
    )
    .await;
    assert!(
        result_events.iter().any(|event| {
            event.id == result_id
                && event.tags.iter().any(|tag| {
                    tag.kind().to_string() == "e" && tag.content() == Some(action_id.as_str())
                })
                && event.tags.iter().any(|tag| {
                    tag.kind().to_string() == "h" && tag.content() == Some(channel_id.as_str())
                })
                && event.tags.iter().any(|tag| {
                    tag.kind().to_string() == "p"
                        && tag.content() == Some(requester_keys.public_key().to_hex().as_str())
                })
                && event.tags.iter().any(|tag| {
                    tag.kind().to_string() == "instance" && tag.content() == Some(instance.as_str())
                })
        }),
        "kind:43101 is queryable by its e anchor"
    );

    result_client
        .disconnect()
        .await
        .expect("disconnect result author");
}

/// Full headless MCP App transcript through the candidate `buzz` binary.
///
/// Requires a relay plus media store and a candidate binary built from this
/// worktree (`cargo build -p buzz-cli`). Set `BUZZ_CLI_BIN` to override the
/// default `<workspace>/target/debug/buzz` path. This test intentionally
/// remains ignored with the other live relay transcripts; `just test` keeps
/// its normal Postgres/Redis-only contract.
#[tokio::test]
#[ignore]
async fn mcp_app_cli_full_loop() {
    let buzz_cli = buzz_cli_binary();
    assert!(
        buzz_cli.is_file(),
        "candidate buzz CLI is missing at {}; build it from this worktree with `cargo build -p buzz-cli` or set BUZZ_CLI_BIN",
        buzz_cli.display()
    );

    let url = relay_url();
    let relay_http = relay_http_url();
    let requester_keys = Keys::generate();
    let agent_keys = Keys::generate();
    let agent_nsec = agent_keys
        .secret_key()
        .to_bech32()
        .expect("encode ephemeral agent nsec");
    let channel_id = create_test_channel(&requester_keys).await;
    add_channel_member(&requester_keys, &channel_id, &agent_keys).await;

    // 1. The agent posts the widget using the real candidate CLI. The returned
    // event id and instance are the anchors for every subsequent event.
    let html = TempWidgetHtml::new();
    let html_path = html.path.to_str().expect("temporary HTML path is UTF-8");
    let post = accepted_cli_response(
        run_buzz_cli(
            &buzz_cli,
            &relay_http,
            &agent_nsec,
            &[
                "app",
                "post",
                "--channel",
                &channel_id,
                "--tool",
                "example.echo",
                "--html",
                html_path,
                "--input",
                r#"{"message":"hello"}"#,
                "--fallback",
                "MCP App unavailable",
            ],
        )
        .await,
        "buzz app post",
    );
    let post_id = post["event_id"]
        .as_str()
        .expect("post response has event_id")
        .to_owned();
    let instance = post["instance"]
        .as_str()
        .expect("post response has instance")
        .to_owned();
    assert_eq!(post_id.len(), 64, "post event id is a hex event id");
    uuid::Uuid::parse_str(&instance).expect("post instance is a UUID");

    let mut requester_client = BuzzTestClient::connect(&url, &requester_keys)
        .await
        .expect("connect requester");
    let post_events = query_events(
        &mut requester_client,
        Filter::new()
            .kind(Kind::Custom(KIND_STREAM_MESSAGE_MCP_APP as u16))
            .custom_tags(
                SingleLetterTag::lowercase(Alphabet::H),
                [channel_id.as_str()],
            ),
        "mcp-app-cli-post",
    )
    .await;
    let posted = post_events
        .iter()
        .find(|event| event.id.to_hex() == post_id)
        .expect("candidate CLI-posted kind:40009 is queryable");
    assert_eq!(posted.pubkey, agent_keys.public_key());
    assert_exact_tag(posted, "h", &channel_id);
    assert_exact_tag(posted, "instance", &instance);

    // 2. A synthetic desktop action targets the agent but is signed by the
    // requester. `buzz app result` must use that signer—not the target—as its
    // result `p` tag.
    let action = EventBuilder::new(
        Kind::Custom(KIND_MCP_APP_ACTION as u16),
        r#"{"method":"tools/call","params":{"name":"example.echo"}}"#,
    )
    .tags([
        Tag::parse(["h", channel_id.as_str()]).expect("action h tag"),
        Tag::parse(["e", post_id.as_str()]).expect("action e tag"),
        Tag::parse(["p", agent_keys.public_key().to_hex().as_str()]).expect("action p tag"),
        Tag::parse(["instance", instance.as_str()]).expect("action instance tag"),
    ])
    .sign_with_keys(&requester_keys)
    .expect("sign synthetic MCP app action");
    let action_id = action.id.to_hex();
    let action_ok = requester_client
        .send_event(action)
        .await
        .expect("submit synthetic MCP app action");
    assert!(
        action_ok.accepted,
        "synthetic kind:43100 rejected: {}",
        action_ok.message
    );

    // 3. The candidate CLI queries the precise action and emits the matching
    // result. CLI completion is a relay response; query EOSE below is the only
    // wait used to observe the stored result.
    let result = accepted_cli_response(
        run_buzz_cli(
            &buzz_cli,
            &relay_http,
            &agent_nsec,
            &[
                "app",
                "result",
                "--action",
                &action_id,
                "--result",
                r#"{"content":[{"type":"text","text":"complete"}]}"#,
            ],
        )
        .await,
        "buzz app result",
    );
    let result_id = result["event_id"]
        .as_str()
        .expect("result response has event_id");
    let result_events = query_events(
        &mut requester_client,
        Filter::new()
            .kind(Kind::Custom(KIND_MCP_APP_ACTION_RESULT as u16))
            .custom_tags(
                SingleLetterTag::lowercase(Alphabet::E),
                [action_id.as_str()],
            ),
        "mcp-app-cli-result",
    )
    .await;
    assert_eq!(
        result_events.len(),
        1,
        "one CLI-generated result is stored for this synthetic action"
    );
    let stored_result = &result_events[0];
    assert_eq!(stored_result.id.to_hex(), result_id);
    assert_eq!(stored_result.pubkey, agent_keys.public_key());
    assert_exact_tag(stored_result, "h", &channel_id);
    assert_exact_tag(stored_result, "e", &action_id);
    assert_exact_tag(stored_result, "p", &requester_keys.public_key().to_hex());
    assert_exact_tag(stored_result, "instance", &instance);

    // 4. Two CLI state writes occupy the same parameterized-replaceable slot.
    // Query EOSE proves latest-only state without a timing delay or polling.
    let first_state = r#"{"toolResult":{"value":1}}"#;
    let second_state = r#"{"toolResult":{"value":2}}"#;
    let first_update = accepted_cli_response(
        run_buzz_cli(
            &buzz_cli,
            &relay_http,
            &agent_nsec,
            &[
                "app",
                "update",
                "--instance",
                &instance,
                "--result",
                first_state,
            ],
        )
        .await,
        "first buzz app update",
    );
    let first_update_id = first_update["event_id"]
        .as_str()
        .expect("first update response has event_id")
        .to_owned();
    let first_state_events = query_events(
        &mut requester_client,
        Filter::new()
            .kind(Kind::Custom(KIND_MCP_APP_STATE as u16))
            .author(agent_keys.public_key())
            .custom_tags(SingleLetterTag::lowercase(Alphabet::D), [instance.as_str()]),
        "mcp-app-cli-first-state",
    )
    .await;
    assert_eq!(
        first_state_events.len(),
        1,
        "the first CLI update creates its parameterized-replaceable state slot"
    );
    assert_eq!(first_state_events[0].id.to_hex(), first_update_id);
    let first_state_created_at = first_state_events[0].created_at;
    let second_update = accepted_cli_response(
        run_buzz_cli(
            &buzz_cli,
            &relay_http,
            &agent_nsec,
            &[
                "app",
                "update",
                "--instance",
                &instance,
                "--result",
                second_state,
            ],
        )
        .await,
        "second buzz app update",
    );
    let second_update_id = second_update["event_id"]
        .as_str()
        .expect("second update response has event_id");
    let state_events = query_events(
        &mut requester_client,
        Filter::new()
            .kind(Kind::Custom(KIND_MCP_APP_STATE as u16))
            .author(agent_keys.public_key())
            .custom_tags(SingleLetterTag::lowercase(Alphabet::D), [instance.as_str()]),
        "mcp-app-cli-state",
    )
    .await;
    assert_eq!(
        state_events.len(),
        1,
        "two CLI updates leave one latest kind:30178 state event"
    );
    let state = &state_events[0];
    let expected_state_id = if state.created_at > first_state_created_at {
        second_update_id
    } else if state.created_at == first_state_created_at {
        // NIP-16/33's same-second tiebreaker is the lexicographically lowest
        // event id. The CLI cannot override created_at, so this avoids a
        // timing-dependent expectation while still proving replacement.
        std::cmp::min(first_update_id.as_str(), second_update_id)
    } else {
        panic!("a later update cannot make the live state timestamp older")
    };
    assert_eq!(state.id.to_hex(), expected_state_id);
    assert_exact_tag(state, "d", &instance);
    let expected_state = if expected_state_id == first_update_id {
        first_state
    } else {
        second_state
    };
    assert_eq!(
        serde_json::from_str::<Value>(&state.content).expect("state content is JSON"),
        serde_json::from_str::<Value>(expected_state).expect("expected state is JSON"),
        "only the canonical latest CLI update remains in the state slot"
    );
    eprintln!(
        "MCP App CLI transcript: post={post_id} action={action_id} result={result_id} instance={instance} state={}",
        state.id
    );

    requester_client
        .disconnect()
        .await
        .expect("disconnect requester");
}

/// Unauthenticated WebSocket clients cannot submit any MCP App event kind.
#[tokio::test]
#[ignore]
async fn unauthenticated_mcp_app_submissions_are_rejected() {
    let url = relay_url();
    let keys = Keys::generate();
    let channel_id = uuid::Uuid::new_v4().to_string();
    let anchor = "b".repeat(64);
    let instance = uuid::Uuid::new_v4().to_string();

    for (kind, tags) in [
        (
            KIND_STREAM_MESSAGE_MCP_APP,
            vec![
                Tag::parse(["h", channel_id.as_str()]).expect("h tag"),
                Tag::parse(["instance", instance.as_str()]).expect("instance tag"),
                Tag::parse(["tool", "example.echo"]).expect("tool tag"),
                Tag::parse([
                    "blob",
                    "https://relay.example.test/media/mcp-app.html",
                    "d41d8cd98f00b204e9800998ecf8427e",
                    "text/html",
                ])
                .expect("blob tag"),
                Tag::parse(["app", r#"{"toolInput":{}}"#]).expect("app tag"),
            ],
        ),
        (
            KIND_MCP_APP_STATE,
            vec![
                Tag::parse(["h", channel_id.as_str()]).expect("h tag"),
                Tag::parse(["d", "unauthenticated-instance"]).expect("d tag"),
            ],
        ),
        (
            KIND_MCP_APP_ACTION,
            vec![
                Tag::parse(["h", channel_id.as_str()]).expect("h tag"),
                Tag::parse(["e", anchor.as_str()]).expect("e tag"),
                Tag::parse(["p", keys.public_key().to_hex().as_str()]).expect("p tag"),
                Tag::parse(["instance", instance.as_str()]).expect("instance tag"),
            ],
        ),
        (
            KIND_MCP_APP_ACTION_RESULT,
            vec![
                Tag::parse(["h", channel_id.as_str()]).expect("h tag"),
                Tag::parse(["e", anchor.as_str()]).expect("e tag"),
                Tag::parse(["p", keys.public_key().to_hex().as_str()]).expect("p tag"),
                Tag::parse(["instance", instance.as_str()]).expect("instance tag"),
            ],
        ),
    ] {
        let event = EventBuilder::new(Kind::Custom(kind as u16), r#"{"test":"unauthenticated"}"#)
            .tags(tags)
            .sign_with_keys(&keys)
            .expect("sign unauthenticated event");
        let mut client = BuzzTestClient::connect_unauthenticated(&url)
            .await
            .expect("connect unauthenticated");
        tokio::time::sleep(Duration::from_millis(200)).await;

        match client.send_event(event).await {
            Ok(ok) => assert!(!ok.accepted, "relay accepted unauthenticated kind:{kind}"),
            Err(TestClientError::ConnectionClosed | TestClientError::Timeout) => {}
            Err(error) => panic!("unexpected unauthenticated kind:{kind} error: {error}"),
        }
        let _ = client.disconnect().await;
    }
}

/// Dedicated widget upload transcript covering the exact content, auth, and
/// non-executable-serving contracts. Requires a running relay and media store.
#[tokio::test]
#[ignore]
async fn mcp_app_upload_hardening_transcript() {
    let client = reqwest::Client::new();
    let keys = Keys::generate();
    let mut html =
        b"<!doctype html><html><body><script>window.widget = true</script></body></html>".to_vec();
    html.resize(1024 * 1024, b' ');
    let sha256 = hex::encode(Sha256::digest(&html));
    let server = relay_server();
    let authorization = blossom_upload_auth(&keys, &sha256, Some(&server));

    let upload = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header("Authorization", &authorization)
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &sha256)
        .body(html.clone())
        .send()
        .await
        .expect("PUT /app-upload");
    assert_eq!(upload.status(), reqwest::StatusCode::OK, "widget upload");
    let descriptor: Value = upload.json().await.expect("widget descriptor");
    assert_eq!(descriptor["sha256"], sha256);
    assert_eq!(descriptor["size"].as_u64(), Some(html.len() as u64));
    assert_eq!(descriptor["type"], "application/vnd.buzz.mcp-app");
    assert!(
        descriptor["url"]
            .as_str()
            .is_some_and(|url| url.ends_with(".mcpapp")),
        "widget URL must use the attachment-only sidecar extension"
    );

    let media = client
        .get(descriptor["url"].as_str().expect("widget media URL"))
        .send()
        .await
        .expect("GET widget media");
    assert_eq!(media.status(), reqwest::StatusCode::OK, "widget media read");
    assert_eq!(
        media
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/vnd.buzz.mcp-app")
    );
    assert_eq!(
        media
            .headers()
            .get("content-disposition")
            .and_then(|value| value.to_str().ok()),
        Some("attachment")
    );
    assert_eq!(
        media
            .headers()
            .get("x-content-type-options")
            .and_then(|value| value.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        media
            .headers()
            .get("content-security-policy")
            .and_then(|value| value.to_str().ok()),
        Some("default-src 'none'")
    );
    assert_eq!(
        media.bytes().await.expect("widget media bytes").as_ref(),
        html.as_slice()
    );

    let unauthenticated = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &sha256)
        .body(html.clone())
        .send()
        .await
        .expect("unauthenticated app upload");
    assert_eq!(unauthenticated.status(), reqwest::StatusCode::UNAUTHORIZED);

    let invalid_auth = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header("Authorization", "Nostr not-valid-base64")
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &sha256)
        .body(html.clone())
        .send()
        .await
        .expect("invalid-auth app upload");
    assert_eq!(invalid_auth.status(), reqwest::StatusCode::UNAUTHORIZED);

    let wrong_sha256 = "f".repeat(64);
    let hash_mismatch = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header(
            "Authorization",
            blossom_upload_auth(&keys, &wrong_sha256, None),
        )
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &wrong_sha256)
        .body(html.clone())
        .send()
        .await
        .expect("hash-mismatch app upload");
    assert_eq!(hash_mismatch.status(), reqwest::StatusCode::UNAUTHORIZED);

    let tag_only_sha256 = "e".repeat(64);
    let header_only_sha256 = "d".repeat(64);
    let x_tag_mismatch = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header(
            "Authorization",
            blossom_upload_auth(&keys, &tag_only_sha256, None),
        )
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &header_only_sha256)
        .body(html.clone())
        .send()
        .await
        .expect("x-tag-mismatch app upload");
    assert_eq!(x_tag_mismatch.status(), reqwest::StatusCode::UNAUTHORIZED);

    let server_mismatch = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header(
            "Authorization",
            blossom_upload_auth(&keys, &sha256, Some("invalid.example.test")),
        )
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &sha256)
        .body(html.clone())
        .send()
        .await
        .expect("server-mismatch app upload");
    assert_eq!(server_mismatch.status(), reqwest::StatusCode::UNAUTHORIZED);

    let over_limit = vec![b'x'; 1024 * 1024 + 1];
    let over_limit_sha256 = hex::encode(Sha256::digest(&over_limit));
    let too_large = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header(
            "Authorization",
            blossom_upload_auth(&keys, &over_limit_sha256, None),
        )
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &over_limit_sha256)
        .body(over_limit)
        .send()
        .await
        .expect("oversized app upload");
    assert_eq!(too_large.status(), reqwest::StatusCode::PAYLOAD_TOO_LARGE);

    let non_utf8 = b"<!doctype html>\xff";
    let non_utf8_sha256 = hex::encode(Sha256::digest(non_utf8));
    let rejected_utf8 = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header(
            "Authorization",
            blossom_upload_auth(&keys, &non_utf8_sha256, None),
        )
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &non_utf8_sha256)
        .body(non_utf8.to_vec())
        .send()
        .await
        .expect("non-UTF-8 app upload");
    assert_eq!(
        rejected_utf8.status(),
        reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE
    );

    let header_rejected_html = b"<!doctype html><title>wrong type</title>";
    let header_rejected_sha256 = hex::encode(Sha256::digest(header_rejected_html));
    for content_type in [
        None,
        Some("text/html; charset=utf-8"),
        Some("Text/HTML"),
        Some("application/xhtml+xml"),
    ] {
        let mut request = client
            .put(format!("{}/app-upload", relay_http_url()))
            .header(
                "Authorization",
                blossom_upload_auth(&keys, &header_rejected_sha256, None),
            )
            .header("X-SHA-256", &header_rejected_sha256);
        if let Some(content_type) = content_type {
            request = request.header("Content-Type", content_type);
        }
        let response = request
            .body(header_rejected_html.to_vec())
            .send()
            .await
            .expect("wrong content-type app upload");
        assert_eq!(
            response.status(),
            reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Content-Type {content_type:?} must not enter the widget pipeline"
        );
    }
    let absent_sidecar = client
        .get(format!(
            "{}/media/{header_rejected_sha256}.mcpapp",
            relay_http_url()
        ))
        .send()
        .await
        .expect("GET rejected app sidecar");
    assert_eq!(absent_sidecar.status(), reqwest::StatusCode::NOT_FOUND);

    for html_attempt in [
        b"<!doctype html><html><body>canonical</body></html>".as_slice(),
        "\u{feff}\n<ScRiPt>alert(1)</ScRiPt>".as_bytes(),
        b"  <section data-widget=\"1\">fragment</section>".as_slice(),
    ] {
        let attempt_sha256 = hex::encode(Sha256::digest(html_attempt));
        let attempt_auth = blossom_upload_auth(&keys, &attempt_sha256, None);
        for route in ["/upload", "/media/upload"] {
            let response = client
                .put(format!("{}{}", relay_http_url(), route))
                .header("Authorization", &attempt_auth)
                .header("Content-Type", "text/html")
                .header("X-SHA-256", &attempt_sha256)
                .body(html_attempt.to_vec())
                .send()
                .await
                .unwrap_or_else(|error| panic!("PUT {route}: {error}"));
            assert_eq!(
                response.status(),
                reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "generic {route} must keep rejecting HTML"
            );
        }
    }
}

/// Run this row against a relay started with `BUZZ_REQUIRE_RELAY_MEMBERSHIP=1`.
/// The request carries valid BUD-02 auth but its signer is intentionally absent
/// from the host-resolved tenant's `relay_members` table.
#[tokio::test]
#[ignore]
async fn mcp_app_upload_rejects_non_member_on_closed_relay() {
    let client = reqwest::Client::new();
    let keys = Keys::generate();
    let html = b"<!doctype html><title>membership denial</title>";
    let sha256 = hex::encode(Sha256::digest(html));
    let response = client
        .put(format!("{}/app-upload", relay_http_url()))
        .header("Authorization", blossom_upload_auth(&keys, &sha256, None))
        .header("Content-Type", "text/html")
        .header("X-SHA-256", &sha256)
        .body(html.to_vec())
        .send()
        .await
        .expect("closed-relay membership denial request");
    assert_eq!(response.status(), reqwest::StatusCode::FORBIDDEN);
}
