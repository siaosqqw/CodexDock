//! Correlation only. These observations never initiate a request or affect routing.
use axum::http::HeaderMap;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{io, sync::LazyLock};

use super::diagnostics::DiagnosticContext;

// A process-local key keeps low-entropy messages and client IDs out of the log.
// A restart can still display existing chains, but cannot join new turns to old ones.
static KEY: LazyLock<hmac::Key> =
    LazyLock::new(|| hmac::Key::new(hmac::HMAC_SHA256, &rand::random::<[u8; 32]>()));

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct ResendEvidence {
    pub scope: String,
    pub turn: Option<String>,
    pub input: Option<String>,
    pub last_user: Option<String>,
    pub items: usize,
    pub anchored: bool,
    pub full_input_requested: bool,
    pub can_retry: bool,
}

// Never allocate a second copy of a long transcript for optional diagnostics.
struct BoundedMac {
    context: hmac::Context,
    remaining: usize,
}

impl io::Write for BoundedMac {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.remaining = self
            .remaining
            .checked_sub(bytes.len())
            .ok_or(io::ErrorKind::FileTooLarge)?;
        self.context.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn digest(value: impl Serialize, limit: usize) -> Option<String> {
    let mut writer = BoundedMac {
        context: hmac::Context::with_key(&KEY),
        remaining: limit,
    };
    serde_json::to_writer(&mut writer, &value).ok()?;
    Some(URL_SAFE_NO_PAD.encode(writer.context.sign().as_ref()))
}

fn user_message(item: &Value) -> bool {
    if item["role"] != "user" || !(item["type"].is_null() || item["type"] == "message") {
        return false;
    }
    let content = &item["content"];
    content.as_str().is_some_and(|text| !text.trim().is_empty())
        || content.as_array().is_some_and(|parts| {
            !parts.is_empty()
                && parts.iter().all(|part| {
                    part["type"] == "input_text"
                        && part["text"].as_str().is_some_and(|s| !s.trim().is_empty())
                })
        })
}

impl ResendEvidence {
    pub(super) fn observe(key_id: &str, headers: &HeaderMap, body: &Value) -> Option<Self> {
        let (thread, turn) = super::identity::acp_ids(headers, body).ok()?;
        let scope = digest(("thread", key_id, thread?), 8192)?;
        let turn = match turn {
            Some(id) => Some(digest(("turn", id), 4096)?),
            None => None,
        };
        let items = body["input"].as_array();
        let anchored = body["previous_response_id"]
            .as_str()
            .is_some_and(|id| !id.trim().is_empty());
        let mut observation = Self {
            scope,
            turn,
            input: None,
            last_user: None,
            items: items.map_or(0, Vec::len),
            anchored,
            full_input_requested: false,
            can_retry: false,
        };
        // Keep a boundary for unrelated turns in this thread, even when the
        // request is not eligible for matching.
        if body["background"] == true
            || !body["conversation"].is_null()
            || !body["conversation_id"].is_null()
            || headers.contains_key("conversation_id")
            || super::identity::is_summary_request(headers, body).ok()?
        {
            return Some(observation);
        }
        if let Some(last) = items
            .and_then(|items| items.last())
            .filter(|item| user_message(item))
        {
            observation.last_user = digest(("user", last), 32 * 1024);
        }
        let has_user_input = observation.last_user.is_some()
            || body["input"]
                .as_str()
                .is_some_and(|text| !text.trim().is_empty());
        if observation.turn.is_some() && has_user_input {
            // Include continuation anchor, instructions, tools and generation
            // options. A changed prompt in the same turn starts a separate chain.
            observation.input = digest(("request", body), 128 * 1024);
        }
        Some(observation)
    }

    pub(super) fn finish(&mut self, context: &DiagnosticContext, status: u16, success: bool) {
        let blocked = context
            .attempts
            .last()
            .and_then(|a| a.switch_blocked_reason.as_deref());
        self.full_input_requested |= blocked == Some("full_input_requested");
        self.can_retry = !success
            && status >= 400
            && status != 499
            && !context.attempts_truncated
            && context.response_timing.first_text_ms.is_none()
            && (self.full_input_requested
                || (context.first_response_ms.is_none()
                    && !matches!(blocked, Some("output_started" | "execution_uncertain"))));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body() -> Value {
        json!({"model":"m","input":[{"role":"user","content":"private text"}],
            "client_metadata":{"thread_id":"private thread","turn_id":"private turn"}})
    }

    #[test]
    fn desk_resend_scopes_and_request_fingerprints_are_private_and_bounded() {
        let headers = HeaderMap::new();
        let observe = |body: &Value| ResendEvidence::observe("key", &headers, body).unwrap();
        let mut request = body();
        let first = observe(&request);
        assert!(first.input.is_some() && first.last_user.is_some());
        assert_eq!(first, observe(&request));
        assert_ne!(
            first.scope,
            ResendEvidence::observe("other", &headers, &request)
                .unwrap()
                .scope
        );
        assert!(!serde_json::to_string(&first).unwrap().contains("private"));
        let context = DiagnosticContext {
            resend: Some(first.clone()),
            ..Default::default()
        };
        let public = serde_json::to_string(&context).unwrap();
        assert!(!public.contains("resend") && !public.contains(&first.scope));
        request["previous_response_id"] = json!("anchor");
        assert_ne!(first.input, observe(&request).input);
        request["instructions"] = json!("x".repeat(200_000));
        let large = observe(&request);
        assert!(large.input.is_none());
        assert_eq!(large.last_user, first.last_user);
        request["input"] = json!([{"type":"function_call_output","output":"private text"}]);
        let tool = observe(&request);
        assert!(tool.input.is_none() && tool.last_user.is_none());
        request["client_metadata"] = Value::Null;
        assert!(ResendEvidence::observe("key", &headers, &request).is_none());
    }

    #[test]
    fn desk_resend_does_not_link_after_cancellation_success_or_output() {
        let mut evidence = ResendEvidence::observe("key", &HeaderMap::new(), &body()).unwrap();
        let mut context = DiagnosticContext::default();
        evidence.finish(&context, 503, false);
        assert!(evidence.can_retry);
        for (status, success) in [(499, false), (200, true)] {
            evidence.finish(&context, status, success);
            assert!(!evidence.can_retry);
        }
        context.first_response_ms = Some(0);
        evidence.finish(&context, 503, false);
        assert!(!evidence.can_retry);
        evidence.full_input_requested = true;
        context.response_timing.first_text_ms = Some(0);
        evidence.finish(&context, 429, false);
        assert!(!evidence.can_retry);
    }
}
