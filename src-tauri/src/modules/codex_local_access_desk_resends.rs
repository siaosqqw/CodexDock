use crate::models::codex_local_access::{RequestResendChain, RequestResendEntry};
use crate::modules::codex_native_api::ResendEvidence;

struct DeskResendRow {
    evidence: ResendEvidence,
    key: String,
    model: String,
    entry: RequestResendEntry,
}

impl DeskResendRow {
    fn followed_by(&self, next: &Self) -> bool {
        let first = &self.entry;
        let a = &self.evidence;
        let b = &next.evidence;
        if first.success
            || first.canceled
            || first.first_text_ms.is_some()
            || !a.can_retry
            || a.scope != b.scope
            || self.key != next.key
            || self.model != next.model
            || a.turn != b.turn
            || next.entry.started_at_ms <= first.started_at_ms
        {
            return false;
        }
        let elapsed = next.entry.started_at_ms.abs_diff(first.started_at_ms);
        if !elapsed
            .checked_sub(first.latency_ms)
            .is_some_and(|gap| gap <= 120_000)
        {
            return false;
        }

        // An ordinary follow-up in the same conversation is not a resend.
        let identical_turn = a.turn.is_some() && a.input.is_some() && a.input == b.input;
        // After an explicit full-input request the history prefix necessarily changes.
        // Only an identical, single user delta can prove the expansion without a turn ID.
        let expanded = a.full_input_requested
            && a.anchored
            && !b.anchored
            && a.items == 1
            && b.items > a.items
            && a.last_user.is_some()
            && a.last_user == b.last_user;
        identical_turn || expanded
    }
}

fn desk_resend_switches(raw: &str) -> Option<usize> {
    let attempts: Vec<CodexLocalAccessRequestAttempt> = serde_json::from_str(raw).ok()?;
    recorded_upstream_retry_count(&attempts)?;
    if attempts
        .iter()
        .any(|a| recorded_upstream_dispatch(a) && a.account_id.trim().is_empty())
    {
        return None;
    }
    Some(desk_account_switches(&attempts).count())
}

fn desk_resend_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<DeskResendRow>> {
    // A missing usage row is a boundary, including while the two writers catch up.
    if !row.get::<_, bool>("tracked")? {
        return Ok(None);
    }
    let key: String = row.get("caller")?;
    let model: String = row.get("model")?;
    if key.is_empty() || model.is_empty() {
        return Ok(None);
    }
    let index = row.as_ref().column_index("resend_json")?;
    let json: String = row.get(index)?;
    let mut evidence: ResendEvidence = serde_json::from_str(&json).map_err(|error| {
        SqliteError::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(error))
    })?;
    if row.get::<_, bool>("has_output")? {
        evidence.can_retry = false;
    }
    let http_status = row.get("status")?;
    let category: String = row.get("category")?;
    let attempts: Option<String> = row.get("attempts")?;
    let entry = RequestResendEntry {
        started_at_ms: row.get("captured_at_ms")?,
        latency_ms: row.get("latency")?,
        first_text_ms: row.get("first_text")?,
        success: row.get("success")?,
        canceled: http_status == Some(499) || is_client_canceled_error_category(&category),
        http_status,
        switches: attempts.as_deref().and_then(desk_resend_switches),
    };
    Ok(Some(DeskResendRow {
        evidence,
        key,
        model,
        entry,
    }))
}

// Detail and aggregate views must use the same identity and output evidence.
const DESK_RESEND_FACTS: &str = "(l.id IS NULL) <> (r.id IS NULL) AS tracked,
                    COALESCE(l.api_key_id, r.api_key_id) AS caller,
                    COALESCE(l.requested_model, r.requested_model) AS model,
                    COALESCE(l.http_status, r.http_status) AS status,
                    COALESCE(l.error_category, r.error_category) AS category,
                    COALESCE(l.latency_ms, r.latency_ms) AS latency,
                    COALESCE(l.success, 0) AS success, COALESCE(l.output_tokens > 0, 0) AS has_output,
                    CASE WHEN json_valid(l.response_timing_json)
                         THEN json_extract(l.response_timing_json, '$.firstTextMs') END AS first_text
             FROM request_diagnostics d
             LEFT JOIN request_logs l ON l.request_id = d.request_id
             LEFT JOIN request_log_rejections r ON r.request_id = d.request_id";

fn read_desk_resend_chain(
    conn: &Connection,
    detail: &CodexLocalAccessRequestDetail,
    oldest: i64,
) -> rusqlite::Result<Option<RequestResendChain>> {
    let Some(evidence) = &detail.resend else {
        return Ok(None);
    };
    let mut entries = Vec::new();
    let mut current_index = 0;
    // Seek in both directions from this request. Do not filter by input/turn in
    // SQL: the first unrelated request in this scope must stop the chain.
    for (comparison, order) in [("<=", "DESC"), (">=", "ASC")] {
        let mut stmt = conn.prepare(&format!(
            "SELECT d.request_id, d.captured_at_ms, d.resend_json,
                    CASE WHEN COALESCE(d.attempts_truncated, d.truncated) = 0
                           AND length(CAST(d.attempts_json AS BLOB)) <= 65536
                         THEN d.attempts_json END AS attempts,
                    {DESK_RESEND_FACTS}
             WHERE d.resend_json IS NOT NULL AND json_extract(d.resend_json, '$.scope') = ?1
               AND d.captured_at_ms >= ?2 AND (d.captured_at_ms, d.request_id) {comparison} (?3, ?4)
             ORDER BY d.captured_at_ms {order}, d.request_id {order}"
        ))?;
        let mut rows = stmt.query(params![
            evidence.scope,
            oldest,
            detail.captured_at_ms,
            detail.request_id
        ])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let Some(mut current) = desk_resend_row(row)? else {
            return Ok(None);
        };
        let backwards = order == "DESC";
        if backwards {
            entries.push(current.entry.clone());
        }
        while let Some(row) = rows.next()? {
            let Some(neighbor) = desk_resend_row(row)? else {
                break;
            };
            let linked = if backwards {
                neighbor.followed_by(&current)
            } else {
                current.followed_by(&neighbor)
            };
            if !linked {
                break;
            }
            entries.push(neighbor.entry.clone());
            current = neighbor;
        }
        if backwards {
            entries.reverse();
            current_index = entries.len() - 1;
        }
    }
    Ok((entries.len() > 1).then_some(RequestResendChain {
        current_index,
        entries,
    }))
}

#[cfg(test)]
mod desk_resend_tests {
    use super::*;
    use crate::modules::codex_native_api::diagnostics::{DiagnosticAttempt, ResponseTiming};

    fn sample() -> ResendEvidence {
        ResendEvidence {
            scope: "opaque-scope".into(),
            turn: Some("opaque-turn".into()),
            input: Some("opaque-input".into()),
            last_user: Some("opaque-user".into()),
            items: 1,
            anchored: false,
            full_input_requested: false,
            can_retry: true,
        }
    }

    fn save(db: &Connection, id: &str, at: i64, status: u16, evidence: ResendEvidence) {
        let success = status == 200;
        let rejection = status == 400;
        let context = NativeDiagnosticContext {
            request_id: id.into(),
            started_at_ms: at,
            resend: Some(evidence),
            attempts: vec![
                DiagnosticAttempt {
                    sequence: 1,
                    account_id: "a".into(),
                    transport: "websocket".into(),
                    status: Some(429),
                    ..Default::default()
                },
                DiagnosticAttempt {
                    sequence: 2,
                    account_id: "b".into(),
                    transport: "websocket".into(),
                    status: Some(status),
                    success,
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        let event = CodexLocalAccessUsageEvent {
            request_id: id.into(),
            timestamp: at,
            request_kind: CodexLocalAccessRequestKind::Text,
            requested_model: "model".into(),
            api_key_id: "key".into(),
            latency_ms: 20,
            http_status: Some(status),
            response_timing: success.then_some(ResponseTiming {
                first_text_ms: Some(0),
                ..Default::default()
            }),
            success,
            local_rejection: rejection,
            ..Default::default()
        };
        if rejection {
            let event = CodexLocalAccessUsageEvent {
                rejection_diagnostics: Some(Box::new(native_rejection_diagnostic(context))),
                ..event
            };
            insert_live_usage_event_in_transaction(db, &event, None).unwrap();
        } else {
            insert_local_access_usage_event_with_identity(db, &event, None).unwrap();
            insert_request_diagnostic(db, native_diagnostic_detail(context, false)).unwrap();
        }
    }

    fn chain(db: &Connection, id: &str) -> Option<RequestResendChain> {
        let detail = read_request_diagnostic(db, id).unwrap().unwrap();
        read_desk_resend_chain(db, &detail, 0).unwrap()
    }

    #[test]
    fn desk_unresolved_pages_exclude_verified_resends_and_client_cancellations() {
        use super::desk_diagnostic_filter_tests::query;
        use CodexRequestDiagnosticFilter::{SwitchedFailed, SwitchedSuccess, Unresolved};

        let db = open_local_access_logs_db_once(Path::new(":memory:"), true).unwrap();
        let at = now_ms() - 10_000;
        save(&db, "failure", at, 503, sample());
        save(&db, "recovered", at + 100, 200, sample());
        save(&db, "interrupted", at + 200, 503, sample());
        save(&db, "canceled", at + 300, 499, sample());
        save(&db, "unrelated", at + 400, 503, sample());
        save(&db, "new-turn", at + 500, 200, ResendEvidence {
            turn: Some("other".into()), ..sample()
        });
        save(&db, "rejection", at + 600, 400, sample());
        // A chain must be evaluated even when its successful resend is
        // excluded from the result page by a status filter.
        let first = query(&db, Unresolved, 1, 1);
        let second = query(&db, Unresolved, 2, 1);
        assert_eq!((first.total, second.total_pages), (2, 2));
        assert_eq!(first.events[0].request_id, "rejection");
        assert_eq!(second.events[0].request_id, "unrelated");
        let failed = query(&db, SwitchedFailed, 1, 10);
        assert_eq!(failed.events.iter().find(|e| e.request_id == "failure").unwrap().recovery, Some(RequestRecovery::Resent));
        assert_eq!(failed.events.iter().find(|e| e.request_id == "unrelated").unwrap().recovery, None);
        let successes = query(&db, SwitchedSuccess, 1, 10);
        assert_eq!(successes.events[0].recovery, Some(RequestRecovery::Switched));
        assert_eq!(successes.events[1].recovery, Some(RequestRecovery::Resent));
        db.execute("UPDATE request_logs SET output_tokens=1 WHERE request_id='failure'", []).unwrap();
        assert_eq!(query(&db, Unresolved, 1, 10).total, 3);
    }

    #[test]
    fn desk_resend_turn_summary_counts_expanded_recovery_once_and_separates_cancellation() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("turns.db");
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        save(&db, "failed", 1000, 503, sample());
        save(&db, "resent", 1200, 429, sample());
        save(&db, "success", 1400, 200, sample());
        save(&db, "other", 1800, 503, sample());
        save(&db, "cancel", 2400, 499, sample());
        save(
            &db,
            "different",
            2600,
            200,
            ResendEvidence {
                scope: "unrelated".into(),
                ..sample()
            },
        );
        let result = read_desk_account_impact(&path, 3000).unwrap();
        assert_eq!(result.turns.resent, 1);
        assert_eq!(result.turns.canceled, 1);
        assert_eq!(result.turns.switched, 1);
        assert_eq!(result.turns.failed, 0);
        let account = result
            .accounts
            .iter()
            .find(|a| a.account_id == "a")
            .unwrap();
        assert_eq!(
            (account.requests, account.recovered, account.attempts),
            (3, 2, 5)
        );
        assert!(matches!(
            account.recent[0].outcome,
            DeskTurnOutcome::Switched
        ));
        let json = serde_json::to_string(&result).unwrap();
        assert!(!json.contains("opaque-") && !json.contains("unrelated"));
        db.execute(
            "UPDATE request_logs SET output_tokens=1 WHERE request_id='resent'",
            [],
        )
        .unwrap();
        let result = read_desk_account_impact(&path, 3000).unwrap();
        assert_eq!(
            (
                result.turns.resent,
                result.turns.failed,
                result.turns.switched
            ),
            (0, 1, 2)
        );
    }

    #[test]
    fn desk_resend_bidirectional_recovery_ignores_bodies_and_omits_evidence() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("logs.db");
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        save(&db, "a", 1000, 503, sample());
        save(&db, "b", 1200, 429, sample());
        save(&db, "c", 1400, 200, sample());
        save(&db, "d", 1500, 200, sample());
        insert_request_diagnostic(
            &db,
            CodexLocalAccessRequestDetail {
                request_id: "b".into(),
                captured_at_ms: 1200,
                ..Default::default()
            },
        )
        .unwrap();
        db.execute(
            "UPDATE request_logs SET response_timing_json='' WHERE request_id='a'",
            [],
        )
        .unwrap();
        for (i, id) in ["a", "b", "c"].iter().enumerate() {
            let result = chain(&db, id).unwrap();
            assert_eq!(result.current_index, i);
            assert_eq!(result.entries.len(), 3);
            assert!(result.entries[2].success);
            assert_eq!(result.entries[2].first_text_ms, Some(0));
            assert_eq!(result.entries[2].switches, Some(1));
        }
        assert!(chain(&db, "d").is_none());
        db.execute(
            "UPDATE request_diagnostics SET payloads_json='invalid' WHERE request_id!='b'",
            [],
        )
        .unwrap();
        drop(db);
        let db =
            Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let mut detail = read_request_diagnostic(&db, "b").unwrap().unwrap();
        detail.resend_chain = read_desk_resend_chain(&db, &detail, 1100).unwrap();
        let mut serialized = serde_json::to_value(&detail).unwrap();
        assert_eq!(serialized["resendChain"]["currentIndex"], 0);
        assert_eq!(
            serialized["resendChain"]["entries"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(serialized["resendChain"]["entries"][1]["firstTextMs"], 0);
        assert!(!serialized.to_string().contains("opaque-"));
        serialized["resend"] = json!(sample());
        let untrusted: CodexLocalAccessRequestDetail = serde_json::from_value(serialized).unwrap();
        assert!(untrusted.resend.is_none() && untrusted.resend_chain.is_none());
    }

    #[test]
    fn desk_resend_preflight_requires_explicit_expansion_of_same_user_delta() {
        let db = open_local_access_logs_db_once(Path::new(":memory:"), true).unwrap();
        let before = ResendEvidence {
            anchored: true,
            full_input_requested: true,
            turn: None,
            input: None,
            ..sample()
        };
        let after = ResendEvidence {
            turn: None,
            input: None,
            items: 4,
            ..sample()
        };
        save(&db, "preflight", 1000, 400, before.clone());
        save(&db, "full", 1020, 200, after.clone());
        let result = chain(&db, "full").unwrap();
        assert_eq!(result.current_index, 1);
        assert_eq!(result.entries[0].http_status, Some(400));
        assert_eq!(result.entries[0].switches, None);
        for invalid in [
            ResendEvidence {
                full_input_requested: false,
                ..before.clone()
            },
            ResendEvidence {
                anchored: false,
                ..before.clone()
            },
            ResendEvidence {
                items: 2,
                ..before.clone()
            },
            ResendEvidence {
                last_user: Some("another-user-message".into()),
                ..before.clone()
            },
            ResendEvidence {
                turn: Some("new-turn".into()),
                ..before.clone()
            },
        ] {
            save(&db, "preflight", 1000, 400, invalid);
            assert!(chain(&db, "full").is_none());
        }
    }

    #[test]
    fn desk_resend_respects_boundaries_and_stops_on_cancellation() {
        let db = open_local_access_logs_db_once(Path::new(":memory:"), true).unwrap();
        save(&db, "failed", 1000, 503, sample());
        save(&db, "next", 121020, 499, sample());
        save(&db, "later", 121080, 200, sample());
        let result = chain(&db, "failed").unwrap();
        assert_eq!(result.entries.len(), 2);
        assert!(result.entries[1].canceled);
        assert!(chain(&db, "later").is_none());
        for statement in [
            "UPDATE request_logs SET api_key_id='other' WHERE request_id='next'",
            "UPDATE request_logs SET requested_model='other' WHERE request_id='next'",
            "UPDATE request_logs SET error_category='client_interrupted' WHERE request_id='failed'",
            "UPDATE request_logs SET output_tokens=1 WHERE request_id='failed'",
            "UPDATE request_logs SET response_timing_json='{\"firstTextMs\":0}' WHERE request_id='failed'",
            "UPDATE request_diagnostics SET captured_at_ms=121021 WHERE request_id='next'",
            "UPDATE request_diagnostics SET captured_at_ms=1019 WHERE request_id='next'",
            "UPDATE request_diagnostics SET resend_json=json_set(resend_json,'$.input','changed') WHERE request_id='next'",
            "UPDATE request_diagnostics SET resend_json=json_set(resend_json,'$.turn','changed') WHERE request_id='next'",
            "UPDATE request_diagnostics SET resend_json=json_set(resend_json,'$.scope','changed') WHERE request_id='next'",
            "DELETE FROM request_logs WHERE request_id='next'",
        ] {
            let tx = db.unchecked_transaction().unwrap();
            tx.execute(statement, []).unwrap();
            assert!(chain(&tx, "failed").is_none(), "{statement}");
            tx.rollback().unwrap();
        }
    }

    #[test]
    fn desk_resend_legacy_reads_and_intervening_turn() {
        let db = open_local_access_logs_db_once(Path::new(":memory:"), true).unwrap();
        create_request_diagnostics_table(&db).unwrap();
        db.execute_batch(
            "DROP INDEX idx_request_diagnostics_resend;
            ALTER TABLE request_diagnostics DROP COLUMN resend_json;
            INSERT INTO request_diagnostics(request_id, captured_at_ms) VALUES('legacy', 200);",
        )
        .unwrap();
        assert!(chain(&db, "legacy").is_none());
        save(&db, "failed", 1000, 503, sample());
        save(
            &db,
            "other",
            1050,
            503,
            ResendEvidence {
                input: None,
                ..sample()
            },
        );
        save(&db, "later", 1100, 200, sample());
        for id in ["failed", "other", "later", "legacy"] {
            assert!(chain(&db, id).is_none());
        }
    }
}
