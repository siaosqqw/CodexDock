//! Connection-local steering acknowledgements and automatic successor ownership.
use super::{mapping::Prepared, ServiceError};
use crate::models::codex_local_access::CodexReasoningLevel;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};

pub(super) fn is_steer(text: &str) -> bool {
    #[derive(serde::Deserialize)]
    struct Kind<'a> {
        #[serde(rename = "type", borrow)]
        kind: &'a str,
    }
    serde_json::from_str::<Kind<'_>>(text).is_ok_and(|v| v.kind == "response.steer")
}

struct Submission {
    order: u64,
    parent: String,
    event_id: Option<Value>,
    accepted: Option<String>,
    successor: Option<String>,
    permit: Option<std::sync::Arc<dyn Send + Sync>>,
    reasoning_ceiling_proof: Option<CodexReasoningLevel>,
}
struct RetiredInterrupt {
    response_id: String,
    event_id: Option<Value>,
    at: tokio::time::Instant,
}

#[derive(Default)]
pub(super) struct Steering {
    retired_interrupt: Option<RetiredInterrupt>,
    next_order: u64,
    submissions: VecDeque<Submission>,
    parents: HashMap<String, Prepared>,
    order: VecDeque<String>,
    waiting: Option<String>,
}
impl Steering {
    pub fn parent(&self, body: &Value) -> Result<Prepared, ServiceError> {
        if self.submissions.len() >= 16 {
            return Err(ServiceError::new(
                429,
                "websocket_queue_full",
                "Too many outstanding steering requests",
            ));
        }
        let parent = body["previous_response_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                ServiceError::new(
                    400,
                    "steer_parent_required",
                    "response.steer requires previous_response_id",
                )
            })?;
        self.snapshot(parent).ok_or_else(|| {
            ServiceError::new(
                409,
                "unknown_steer_response",
                "Steering must refer to a response on this upstream connection",
            )
        })
    }
    pub fn remember(&mut self, id: &str, prepared: &Prepared) {
        if self.parents.contains_key(id) {
            return;
        }
        let snapshot = prepared.steering_snapshot();
        self.parents.insert(id.to_owned(), snapshot);
        self.order.push_back(id.to_owned());
        // Outstanding submissions retain their parents independently of the LRU.
        while self.order.len() > 32 {
            let Some(index) = self
                .order
                .iter()
                .position(|id| !self.submissions.iter().any(|s| &s.parent == id))
            else {
                break;
            };
            if let Some(id) = self.order.remove(index) {
                self.parents.remove(&id);
            }
        }
    }
    pub fn submitted(
        &mut self,
        body: &Value,
        permit: Option<std::sync::Arc<dyn Send + Sync>>,
        reasoning_ceiling_proof: Option<CodexReasoningLevel>,
    ) {
        let order = self.next_control_order();
        self.submissions.push_back(Submission {
            order,
            parent: body["previous_response_id"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            event_id: body.get("event_id").cloned(),
            accepted: None,
            successor: None,
            permit,
            reasoning_ceiling_proof,
        });
    }
    pub fn next_control_order(&mut self) -> u64 {
        let order = self.next_order;
        self.next_order += 1;
        order
    }
    // A completed turn can win the race with its interrupt. Only keep the
    // most recent outstanding acknowledgement on this upstream connection.
    pub fn retire_interrupt(&mut self, target: &str, event_id: Option<Value>) {
        self.retired_interrupt = Some(RetiredInterrupt {
            response_id: target.to_owned(),
            event_id,
            at: tokio::time::Instant::now(),
        });
    }

    pub fn new_connection(&mut self) {
        self.retired_interrupt = None;
        self.parents.clear();
        self.order.clear();
        self.submissions.clear();
        self.waiting = None;
    }

    pub fn late_interrupt(
        &mut self,
        event: &Value,
        active_id: Option<&str>,
        create_id: Option<&Value>,
    ) -> bool {
        let Some(retired) = self.retired_interrupt.as_ref() else {
            return false;
        };
        if !no_longer_active(event) || retired.at.elapsed() > std::time::Duration::from_secs(10) {
            return false;
        }
        let target = control_target(event);
        let id = control_id(event);
        if target.is_none() && id.is_none()
            || (id.is_none()
                && self
                    .submissions
                    .iter()
                    .any(|s| s.accepted.is_none() && Some(s.parent.as_str()) == target))
            || target.is_some_and(|value| value != retired.response_id || Some(value) == active_id)
            || id.is_some_and(|value| {
                Some(value) != retired.event_id.as_ref()
                    || Some(value) == create_id
                    || self
                        .submissions
                        .iter()
                        .any(|s| s.event_id.as_ref() == Some(value))
            })
        {
            return false;
        }
        self.retired_interrupt = None;
        true
    }

    pub fn interrupt_rejected(
        &self,
        event: &Value,
        pending: Option<&(u64, Option<Value>)>,
        active_id: Option<&str>,
    ) -> bool {
        let Some((order, event_id)) = pending else {
            return false;
        };
        if no_longer_active(event) {
            let id = control_id(event);
            let target = control_target(event);
            return !id.is_some_and(|id| Some(id) != event_id.as_ref())
                && !target.is_some_and(|target| Some(target) != active_id)
                && (id.is_some() || target.is_some())
                && !self
                    .submissions
                    .iter()
                    .any(|s| s.accepted.is_none() && (id.is_none() || s.event_id.as_ref() == id));
        }
        if !super::protocol::is_interrupt_rejection(event) {
            return false;
        }
        // Native-lane errors omit the event kind/ID. Attribute them in the
        // actual write order, rather than consuming an unrelated later steer.
        if event.pointer("/error/code").and_then(Value::as_str)
            != Some("unsupported_native_inflight_message")
        {
            return true;
        }
        if event
            .get("event_id")
            .is_some_and(|id| Some(id) == event_id.as_ref())
        {
            return true;
        }
        if event.pointer("/error/param").and_then(Value::as_str) == Some("response.steer")
            || event
                .pointer("/error/message")
                .and_then(Value::as_str)
                .is_some_and(|message| message.contains("response.steer"))
            || event.get("event_id").is_some_and(|id| {
                self.submissions
                    .iter()
                    .any(|s| s.event_id.as_ref() == Some(id))
            })
        {
            return false;
        }
        !self
            .submissions
            .iter()
            .any(|s| s.accepted.is_none() && s.order < *order)
    }
    pub fn ready(&self) -> bool {
        self.submissions.iter().all(|s| {
            s.accepted.is_some()
                && s.successor.is_none()
                && self.waiting.as_deref() == Some(&s.parent)
        })
    }
    pub fn waiting(&self) -> Option<&str> {
        self.waiting.as_deref()
    }
    fn snapshot(&self, id: &str) -> Option<Prepared> {
        let mut snapshot = self.parents.get(id)?.clone();
        snapshot.route.permit = self
            .submissions
            .iter()
            .find(|s| s.parent == id)
            .and_then(|s| s.permit.clone());
        Some(snapshot)
    }
    pub fn waiting_parent(&self) -> Option<Prepared> {
        self.waiting.as_ref().and_then(|id| self.snapshot(id))
    }
    pub fn control_event(&mut self, event: &mut Value, active: bool) -> bool {
        let kind = event["type"].as_str().unwrap_or_default();
        let steer_event = kind.starts_with("response.steer.");
        // The Codex native lane rejects in-flight controls using only this
        // code, without param/event_id. Correlate it only while a submitted
        // steer is awaiting acknowledgement; it is not a generation terminal.
        let native_control_rejection = event.pointer("/error/code").and_then(Value::as_str)
            == Some("unsupported_native_inflight_message")
            && self
                .submissions
                .iter()
                .any(|submission| submission.accepted.is_none());
        // An idle upstream has no active generation to fail. A single pending
        // steer may be rejected after its parent completed without an event ID.
        let idle_steer_rejection = !active
            && no_longer_active(event)
            && control_id(event).is_none()
            && self
                .submissions
                .iter()
                .filter(|s| s.accepted.is_none())
                .count()
                == 1
            && self.submissions.iter().any(|s| {
                s.accepted.is_none() && control_target(event).is_none_or(|id| id == s.parent)
            });
        let explicit_error = kind == "error"
            && (idle_steer_rejection
                || native_control_rejection
                || event.pointer("/error/param").and_then(Value::as_str) == Some("response.steer")
                || event
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .is_some_and(|v| v.contains("response.steer"))
                || control_id(event).is_some_and(|id| {
                    self.submissions
                        .iter()
                        .any(|s| s.event_id.as_ref() == Some(id))
                }));
        if !steer_event && !explicit_error {
            return false;
        }
        let id = event.pointer("/steer/id").and_then(Value::as_str);
        let parent = event
            .pointer("/steer/previous_response_id")
            .and_then(Value::as_str)
            .or_else(|| (kind == "error").then(|| control_target(event)).flatten());
        let index = self
            .submissions
            .iter()
            .position(|s| id.is_some() && s.accepted.as_deref() == id)
            .or_else(|| {
                self.submissions.iter().position(|s| {
                    s.accepted.is_none()
                        && parent.is_none_or(|p| p == s.parent)
                        && control_id(event).is_none_or(|id| s.event_id.as_ref() == Some(id))
                })
            });
        if no_longer_active(event) && index.is_none() {
            return false;
        }
        if let Some(index) = index {
            let event_id = self.submissions[index].event_id.clone();
            match kind {
                "response.steer.accepted" => {
                    self.submissions[index].accepted = id.map(str::to_owned)
                }
                "response.steer.pending" => {
                    self.waiting = Some(self.submissions[index].parent.clone());
                    if self.submissions[index].accepted.is_none() {
                        self.submissions[index].accepted = id.map(str::to_owned);
                    }
                }
                "response.steer.failed" | "error" => {
                    self.submissions.remove(index);
                }
                _ => {}
            }
            if event.get("event_id").is_none() {
                if let Some(event_id) = event_id {
                    event["event_id"] = event_id;
                }
            }
        }
        if self.submissions.is_empty() {
            self.waiting = None;
        }
        true
    }
    pub fn successor(&mut self, event: &Value) -> Option<Prepared> {
        let id = event.pointer("/response/id").and_then(Value::as_str)?;
        let parent = event
            .pointer("/response/previous_response_id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty());
        let parent = self
            .submissions
            .iter()
            .find(|s| {
                s.accepted.is_some()
                    && s.successor.is_none()
                    && parent.is_none_or(|p| p == s.parent)
            })?
            .parent
            .clone();
        let mut snapshot = self.snapshot(&parent)?;
        let mut proof = Some(CodexReasoningLevel::None);
        for s in &mut self.submissions {
            if s.parent == parent && s.accepted.is_some() && s.successor.is_none() {
                s.successor = Some(id.to_owned());
                proof = proof
                    .zip(s.reasoning_ceiling_proof)
                    .map(|(current, next)| current.max(next));
            }
        }
        snapshot.reasoning_ceiling_proof = proof;
        self.waiting = None;
        Some(snapshot)
    }
    pub fn completed(&mut self, id: Option<&str>) {
        if let Some(id) = id {
            self.submissions
                .retain(|s| s.successor.as_deref() != Some(id));
        }
        if self.submissions.is_empty() {
            self.waiting = None;
        }
    }
    pub fn lost(&mut self) -> Vec<Value> {
        let ids = self
            .submissions
            .drain(..)
            .filter_map(|s| s.event_id)
            .collect();
        self.new_connection();
        ids
    }
}

fn no_longer_active(event: &Value) -> bool {
    event["type"] == "error" && event["error"]["code"] == "response_not_in_progress"
}

fn control_target(event: &Value) -> Option<&str> {
    event
        .get("response_id")
        .or_else(|| event.pointer("/error/response_id"))
        .and_then(Value::as_str)
}

fn control_id(event: &Value) -> Option<&Value> {
    event
        .get("event_id")
        .or_else(|| event.pointer("/error/event_id"))
        .filter(|id| id.is_string())
}

#[cfg(test)]
mod desk_interrupt_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn consumes_only_matching_late_control_once_on_the_same_socket() {
        let mut controls = Steering::default();
        controls.retire_interrupt("r1", Some(json!("stop")));
        let mut error = json!({"type":"error","error":{"code":"response_not_in_progress"}});
        assert!(!controls.late_interrupt(&error, Some("r2"), None));
        error["response_id"] = json!("r2");
        assert!(!controls.late_interrupt(&error, Some("r2"), None));
        error["response_id"] = json!("r1");
        error["event_id"] = json!("wrong");
        assert!(!controls.late_interrupt(&error, Some("r2"), None));
        error["event_id"] = json!("stop");
        assert!(!controls.late_interrupt(&error, Some("r2"), Some(&json!("stop"))));
        assert!(controls.late_interrupt(&error, Some("r2"), None));
        assert!(!controls.late_interrupt(&error, Some("r2"), None));
        controls.retire_interrupt("r1", Some(json!("stop")));
        controls.new_connection();
        assert!(!controls.late_interrupt(&error, None, None));
    }

    #[test]
    fn keeps_unrelated_generation_failure_and_releases_idle_steer() {
        let mut controls = Steering::default();
        let mut error = json!({"type":"error","error":{"code":"response_not_in_progress"}});
        let pending = (0, Some(json!("stop")));
        assert!(!controls.interrupt_rejected(&error, Some(&pending), Some("r1")));
        error["response_id"] = json!("r1");
        assert!(controls.interrupt_rejected(&error, Some(&pending), Some("r1")));
        controls.retire_interrupt("r1", Some(json!("stop")));
        controls.submitted(
            &json!({"previous_response_id":"r1","event_id":"steer"}),
            None,
            None,
        );
        assert!(!controls.late_interrupt(&error, None, None));
        assert!(!controls.control_event(&mut error, true));
        assert!(controls.control_event(&mut error, false));
        assert_eq!(error["event_id"], "steer");
        assert!(controls.ready());
        controls.submitted(
            &json!({"previous_response_id":"r1","event_id":"steer2"}),
            None,
            None,
        );
        let mut nested =
            json!({"type":"error","error":{"code":"response_not_in_progress","event_id":"steer2"}});
        assert!(controls.control_event(&mut nested, false));
        assert_eq!(nested["event_id"], "steer2");
        assert!(controls.ready());
    }
}
