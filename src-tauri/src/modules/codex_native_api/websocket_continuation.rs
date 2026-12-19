//! One same-account replay for an explicitly rejected, unexecuted continuation.
use super::*;
use super::super::diagnostics::ContinuationSource;
use sha2::{Digest, Sha256};

pub(super) fn rejection(event: &Value) -> bool {
    if !matches!(
        super::super::events::response_terminal_kind(event),
        Some("error" | "response.failed")
    ) || !super::super::bootstrap::pre_execution(event)
    {
        return false;
    }
    let error = super::super::diagnostics::error_object(event);
    let code = error
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if code == "previous_response_not_found" {
        return true;
    }
    // Some Codex upstreams omit both code and param. Keep the message fallback
    // exact so unrelated malformed requests never enter replay.
    (code.is_empty() || code == "invalid_request_error")
        && error
            .get("message")
            .and_then(Value::as_str)
            .is_some_and(|text| {
                matches!(
                    text.trim().trim_end_matches('.'),
                    "Invalid `previous_response_id`" | "Invalid previous_response_id"
                )
            })
}

pub(super) fn initial_rejection(initial: &[UpstreamMessage]) -> Option<Value> {
    let (last, metadata) = initial.split_last()?;
    for message in metadata {
        let UpstreamMessage::Text(text) = message else {
            return None;
        };
        let event = serde_json::from_str::<Value>(text.as_str()).ok()?;
        if !super::super::bootstrap::handshake(&event) {
            return None;
        }
    }
    let UpstreamMessage::Text(text) = last else {
        return None;
    };
    let event = serde_json::from_str::<Value>(text.as_str()).ok()?;
    rejection(&event).then_some(event)
}

pub(super) async fn recover(
    state: &AppState,
    prepared: &mut Prepared,
    tracker: &mut RequestTracker,
    event: &Value,
    deadline: Deadline,
    reason: &'static str,
    full_replay_parent: Option<&str>,
    history: &history::History,
) -> Result<bool, ServiceError> {
    if prepared.continuation_recovered
        || !rejection(event)
        || !prepared.execution.policy.account_switch_rebuild
        || prepared.route.chatgpt_plan
        || prepared.compact
        || prepared.raw_chat.is_some()
        || prepared.route.wire_api != super::super::contract::WireApi::Responses
    {
        return Ok(false);
    }
    if let Some(previous) = full_replay_parent.filter(|_| {
        prepared.replay_body().get("previous_response_id").is_none_or(Value::is_null)
            && prepared.replay_body().get("input").and_then(Value::as_array)
                .is_some_and(|input| !input.is_empty())
    }) {
        // The caller already supplied the complete source, which the transport
        // retained untouched. A proven pre-execution cache miss gets one full
        // same-account retry; never reduce that recovery request again.
        let digest = format!("{:x}", Sha256::digest(previous.as_bytes()));
        tracker.attempt_error(&super::super::output_error::event_failure(event, 400));
        tracker.continuation_source(ContinuationSource::Original);
        prepared.continuation_recovered = true;
        prepared.reasoning_ceiling_proof = None;
        prepared.execution = prepared.execution.renew_open();
        tracing::info!(target: "codex_api", "[NativeAPI][continuation] request_id={} reason={} previous_digest={} history=complete recovery=retry_original_full_source",
            tracker.diagnostic_request_id(), reason, &digest[..16]);
        return Ok(true);
    }
    let Some(previous) = prepared
        .replay_body()
        .get("previous_response_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return Ok(false);
    };
    let digest = format!("{:x}", Sha256::digest(previous.as_bytes()));
    let can_restore_source = !prepared.rebuild_applied
        && prepared.bridge_body.is_none()
        && !prepared.transport_pinned;
    let mut source = ContinuationSource::Durable;
    let result = deadline::timeout_at(deadline, async {
        let result = mapping::recover_previous(state, prepared).await;
        if result.as_ref().is_err_and(|error| error.code == "continuation_history_incomplete")
            && can_restore_source
        {
            // A complete turn can exceed the durable cache's compressed byte
            // budget. Only this connection's matching, finished parent can fill
            // that gap. Revalidate the full transcript before touching the wire.
            if let Some(full) = history.completed_rejection_replay(prepared)? {
                source = ContinuationSource::Socket;
                return mapping::recover_socket_previous(state, prepared, full).await;
            }
        }
        result
    }).await;
    match result {
        Ok(Ok(())) => {
            let error = super::super::output_error::event_failure(event, 400);
            tracker.continuation_source(source);
            tracker.attempt_error(&error);
            tracker.routed(&prepared.caller, &prepared.route, &prepared.request.model);
            tracker.track_rebuild(prepared.binding.rebuild_abort_handle());
            tracker.prepared_metadata(prepared);
            tracing::info!(target: "codex_api", "[NativeAPI][continuation] request_id={} reason={} previous_digest={} history=complete recovery=retry_same_account source={}",
                tracker.diagnostic_request_id(), reason, &digest[..16], if source == ContinuationSource::Socket { "socket" } else { "durable" });
            Ok(true)
        }
        Ok(Err(error)) if !state.stop.stopped() && tokio::time::Instant::now() < deadline => {
            if error.code == "continuation_history_incomplete"
                && can_restore_source
                && mapping::accepts_full_input_resend(&prepared.source_headers, &prepared.source_body)
            {
                // Keep the rejected attempt in diagnostics. Only the client can
                // supply the missing history; never dispatch a delta by itself.
                tracker.attempt_error(&super::super::output_error::event_failure(event, 400));
                tracker.continuation_source(ContinuationSource::FullInputRequested);
                tracker.switch_blocked("full_input_requested");
                tracing::info!(target: "codex_api", "[NativeAPI][continuation] request_id={} reason={} previous_digest={} recovery=request_full_input code={}",
                    tracker.diagnostic_request_id(), reason, &digest[..16], error.code);
                return Err(ServiceError::new(
                    400,
                    "previous_response_not_found",
                    "上一轮回复已无法续接，网关缺少完整记录。请在原会话发送「继续」，让客户端重新提交上下文。",
                ));
            }
            if error.code == "continuation_history_incomplete" {
                tracker.continuation_source(ContinuationSource::Missing);
            }
            tracing::info!(target: "codex_api", "[NativeAPI][continuation] request_id={} reason={} previous_digest={} recovery=skipped code={}",
                tracker.diagnostic_request_id(), reason, &digest[..16], error.code);
            Ok(false)
        }
        Ok(Err(error)) => Err(error),
        Err(_) => Err(super::super::retry::total_timeout()),
    }
}
