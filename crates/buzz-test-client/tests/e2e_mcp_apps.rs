//! End-to-end coverage for MCP App relay events.
//!
//! These tests require a running relay instance. By default they are marked
//! `#[ignore]` so that `cargo test` does not fail in CI when the relay is not
//! available.

use std::time::Duration;

use buzz_core::kind::{
    KIND_MCP_APP_ACTION, KIND_MCP_APP_ACTION_RESULT, KIND_MCP_APP_STATE,
    KIND_STREAM_MESSAGE_MCP_APP,
};
use buzz_test_client::{BuzzTestClient, RelayMessage, TestClientError};
use nostr::{Alphabet, EventBuilder, Filter, Keys, Kind, SingleLetterTag, Tag, Timestamp};
use serde_json::Value;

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

fn sub_id(name: &str) -> String {
    format!("e2e-{name}-{}", uuid::Uuid::new_v4())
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
