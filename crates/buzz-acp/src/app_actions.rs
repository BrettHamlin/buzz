//! MCP App action validation, prompt construction, and delivery deduplication.
//!
//! The harness never opens an MCP connection. It turns a relay-delivered app
//! action into instructions for the managed agent, which performs the tool
//! call and publishes the result from its own session.

use std::collections::{HashSet, VecDeque};

use nostr::Event;
use serde::Deserialize;

/// Relay kind for an MCP App action.
///
/// Kept local until `buzz-core` exports the shared kind constant on this
/// branch. The wire value is part of the MCP App event contract.
pub(crate) const KIND_MCP_APP_ACTION: u32 = 43_100;

const ACTION_DEDUP_LIMIT: usize = 12_000;

/// A successfully validated tool-call action.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AppAction {
    instance_id: String,
    tool_name: String,
    arguments: serde_json::Value,
}

/// Why an MCP App action cannot become an agent turn.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub(crate) enum AppActionError {
    #[error("action is not p-tagged to this managed agent")]
    WrongRecipient,
    #[error("action content is not valid JSON: {0}")]
    InvalidJson(String),
    #[error("action method must be tools/call")]
    UnsupportedMethod,
    #[error("action params.name must be a non-empty string")]
    MissingToolName,
    #[error("action is missing a valid instance UUID tag")]
    MissingInstance,
}

#[derive(Debug, Deserialize)]
struct ActionPayload {
    method: String,
    params: ToolCallParams,
}

#[derive(Debug, Deserialize)]
struct ToolCallParams {
    name: String,
    #[serde(default)]
    arguments: serde_json::Value,
}

/// Returns whether an event uses the MCP App action kind.
pub(crate) fn is_app_action(event: &Event) -> bool {
    event.kind.as_u16() as u32 == KIND_MCP_APP_ACTION
}

/// Validate a kind-43100 event addressed to `agent_pubkey_hex`.
pub(crate) fn parse(event: &Event, agent_pubkey_hex: &str) -> Result<AppAction, AppActionError> {
    let addressed_to_agent = event.tags.iter().any(|tag| {
        let values = tag.as_slice();
        values.first().map(|value| value.as_str()) == Some("p")
            && values
                .get(1)
                .is_some_and(|value| value.as_str().eq_ignore_ascii_case(agent_pubkey_hex))
    });
    if !addressed_to_agent {
        return Err(AppActionError::WrongRecipient);
    }

    parse_payload(event)
}

/// Parse the fixed prompt inputs after the caller has verified the `p` tag.
///
/// Queue formatting reuses this to keep normal dispatch and native steer on
/// the same prompt construction path.
pub(crate) fn parse_verified(event: &Event) -> Result<AppAction, AppActionError> {
    parse_payload(event)
}

fn parse_payload(event: &Event) -> Result<AppAction, AppActionError> {
    let payload: ActionPayload = serde_json::from_str(&event.content)
        .map_err(|error| AppActionError::InvalidJson(error.to_string()))?;
    if payload.method != "tools/call" {
        return Err(AppActionError::UnsupportedMethod);
    }
    if payload.params.name.trim().is_empty() {
        return Err(AppActionError::MissingToolName);
    }

    let instance_id = event
        .tags
        .iter()
        .find_map(|tag| {
            let values = tag.as_slice();
            (values.first().map(|value| value.as_str()) == Some("instance"))
                .then(|| values.get(1).map(|value| value.as_str()))
                .flatten()
        })
        .filter(|value| uuid::Uuid::parse_str(value).is_ok())
        .ok_or(AppActionError::MissingInstance)?
        .to_owned();

    Ok(AppAction {
        instance_id,
        tool_name: payload.params.name.trim().to_owned(),
        arguments: payload.params.arguments,
    })
}

/// Render the fixed instruction delivered to the managed agent.
pub(crate) fn format_prompt(event: &Event, action: &AppAction) -> String {
    let arguments = serde_json::to_string(&action.arguments).unwrap_or_else(|_| "null".into());
    format!(
        "MCP App action on instance `{}`: call `{}` with `{arguments}`, then publish the result with `buzz app result --action {} --result <json>`.",
        action.instance_id,
        action.tool_name,
        event.id.to_hex(),
    )
}

/// Bounded, process-local deduplication for accepted action event IDs.
///
/// Relay reconnect handling may replay an event. Normal queue deduplication is
/// intentionally mode-dependent, so app actions use their own id-based guard.
pub(crate) struct ActionDedup {
    seen: HashSet<String>,
    order: VecDeque<String>,
}

impl ActionDedup {
    pub(crate) fn new() -> Self {
        Self {
            seen: HashSet::new(),
            order: VecDeque::new(),
        }
    }

    /// Returns true only when the id has not been accepted previously.
    pub(crate) fn insert_if_new(&mut self, event_id: String) -> bool {
        if !self.seen.insert(event_id.clone()) {
            return false;
        }
        self.order.push_back(event_id);
        if self.order.len() > ACTION_DEDUP_LIMIT {
            if let Some(expired) = self.order.pop_front() {
                self.seen.remove(&expired);
            }
        }
        true
    }

    pub(crate) fn contains(&self, event_id: &str) -> bool {
        self.seen.contains(event_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{EventBuilder, Keys, Kind, Tag};

    fn action_event(agent: &str, content: &str, instance: &str) -> Event {
        EventBuilder::new(Kind::Custom(KIND_MCP_APP_ACTION as u16), content)
            .tags([
                Tag::parse(["p", agent]).expect("p tag"),
                Tag::parse(["instance", instance]).expect("instance tag"),
            ])
            .sign_with_keys(&Keys::generate())
            .expect("event")
    }

    #[test]
    fn valid_action_builds_fixed_agent_prompt() {
        let agent = "ab".repeat(32);
        let instance = uuid::Uuid::new_v4().to_string();
        let event = action_event(
            &agent,
            r#"{"method":"tools/call","params":{"name":"weather","arguments":{"city":"New York"}}}"#,
            &instance,
        );

        let action = parse(&event, &agent).expect("valid action");
        assert_eq!(
            format_prompt(&event, &action),
            format!(
                "MCP App action on instance `{instance}`: call `weather` with `{{\"city\":\"New York\"}}`, then publish the result with `buzz app result --action {} --result <json>`.",
                event.id.to_hex(),
            )
        );
    }

    #[test]
    fn wrong_recipient_and_malformed_payload_are_rejected() {
        let agent = "ab".repeat(32);
        let other = "cd".repeat(32);
        let instance = uuid::Uuid::new_v4().to_string();
        let wrong_recipient = action_event(
            &other,
            r#"{"method":"tools/call","params":{"name":"weather"}}"#,
            &instance,
        );
        assert_eq!(
            parse(&wrong_recipient, &agent),
            Err(AppActionError::WrongRecipient)
        );

        let malformed = action_event(&agent, "not json", &instance);
        assert!(matches!(
            parse(&malformed, &agent),
            Err(AppActionError::InvalidJson(_))
        ));
    }

    #[test]
    fn action_ids_are_accepted_once() {
        let mut dedup = ActionDedup::new();
        assert!(dedup.insert_if_new("action-id".into()));
        assert!(!dedup.insert_if_new("action-id".into()));
    }
}
