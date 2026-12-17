//! Provider-confirmed quota exhaustion is independent of transient throttling.
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;

use super::{
    contract::{OfficialFallbackFailure, Route, ServiceError},
    deadline::{self, Deadline},
    lifecycle::{stopping_error, RequestTracker},
    server::AppState,
};

pub(super) fn code(value: &Value) -> Option<&'static str> {
    classify(value, None)
}

pub(super) fn with_status(status: u16, value: &Value) -> Option<&'static str> {
    classify(value, Some(status))
}

fn classify(value: &Value, status: Option<u16>) -> Option<&'static str> {
    let error = super::diagnostics::error_object(value);
    [error.get("code"), error.get("type")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .find_map(|code| match code.trim() {
            "usage_limit_reached" => Some("usage_limit_reached"),
            "insufficient_quota" => Some("insufficient_quota"),
            "quota_exceeded" => Some("quota_exceeded"),
            "subscription_sharing_usage_limit_exceeded" => {
                Some("subscription_sharing_usage_limit_exceeded")
            }
            _ => None,
        })
        .or_else(|| {
            // Some Responses errors retain only the standard 429 message.
            // Never match generated prose or override a specific rejection code.
            let message = error.get("message")?.as_str()?.trim();
            if !message
                .strip_suffix('.')
                .unwrap_or(message)
                .eq_ignore_ascii_case("The usage limit has been reached")
                || !matches!(
                    error.get("code").and_then(Value::as_str),
                    None | Some("server_error" | "upstream_websocket_error")
                )
                || !matches!(
                    error.get("type").and_then(Value::as_str),
                    None | Some("error" | "server_error" | "response.error" | "response.failed")
                )
            {
                return None;
            }
            let status = status.or_else(|| {
                super::upstream_errors::chat_failure(value, 0).map(|error| error.status)
            });
            (status == Some(429)).then_some("usage_limit_reached")
        })
}

pub(super) fn record<'a>(
    state: &'a AppState,
    tracker: &'a mut RequestTracker,
    route: &'a Route,
    code: &'static str,
    status: u16,
    retry_after: Option<Duration>,
    deadline: Deadline,
) -> BoxFuture<'a, Result<(), ServiceError>> {
    Box::pin(async move {
        if !tracker.mark_quota_exhausted(&route.account_id) {
            return Ok(());
        }
        let observation = async {
            if route.chatgpt_plan {
                let failure = OfficialFallbackFailure {
                    trigger_stage: "upstream",
                    status: 429,
                    code: code.into(),
                    message: None,
                    retry_after,
                };
                state
                    .host
                    .observe_official_failure(route, &route.model, &failure)
                    .await;
            } else {
                state
                    .host
                    .route_quota_exhausted(route, status, retry_after)
                    .await;
            }
        };
        let mut stop = state.stop.clone();
        tokio::select! {
            _ = stop.wait() => Err(stopping_error()),
            result = deadline::timeout_at(deadline.cap(tokio::time::Instant::now() + state.options.request_timeout),
                observation) =>
                    result.map_err(|_| super::retry::total_timeout()),
        }?;
        tracker.mark_confirmed_quota_cooldown_recorded(&route.account_id);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn quota_message_only_matches_a_confirmed_generic_429() {
        let details = json!({"message":"The usage limit has been reached."});
        assert_eq!(with_status(429, &details), Some("usage_limit_reached"));
        assert_eq!(with_status(503, &details), None);
        assert_eq!(code(&details), None);
        assert_eq!(
            code(&json!({"type":"response.output_text.delta","delta":details["message"]})),
            None
        );
        let mut event = json!({"type":"error","status":429,"error":{"code":"server_error",
            "message":details["message"],"resets_in_seconds":"600.5"}});
        assert_eq!(code(&event), Some("usage_limit_reached"));
        assert_eq!(
            super::super::events::retry_after_event(&event),
            Some(Duration::from_millis(600500))
        );
        assert!(!super::super::overload::event(&event));
        assert_eq!(
            super::super::overload::pool_reason(429, "", Some(&event)),
            None
        );
        event["error"]["code"] = json!("rate_limit_exceeded");
        assert_eq!(code(&event), None);
        assert_eq!(
            super::super::overload::pool_reason(429, "", Some(&event)),
            Some("rateLimit")
        );
    }
}
