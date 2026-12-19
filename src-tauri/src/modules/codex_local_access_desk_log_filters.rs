use crate::models::codex_local_access::RequestRecovery;

// These are request-level filters. A successful final response can still have
// an earlier capacity rejection or quota failure on another account.
#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CodexRequestDiagnosticFilter {
    Unresolved,
    SwitchedSuccess,
    SwitchedFailed,
    NotSwitched,
    Quota,
    Overload,
    NoTextFailed,
}

impl CodexRequestDiagnosticFilter {
    fn matches_attempts(self, attempts: &[CodexLocalAccessRequestAttempt]) -> bool {
        if recorded_upstream_retry_count(attempts).is_none() {
            return false;
        }
        let mut sent = attempts
            .iter()
            .filter(|attempt| recorded_upstream_dispatch(attempt));
        match self {
            Self::Quota => sent.any(|a| !a.success && desk_switch_reason(a) == "quota"),
            Self::Overload => sent.any(|a| {
                let reason = desk_switch_reason(a);
                !a.success && (reason == "overload" || (a.overload_detected && reason == "limited"))
            }),
            Self::SwitchedSuccess | Self::SwitchedFailed | Self::NotSwitched => {
                if sent.any(|a| a.account_id.is_empty()) {
                    return false;
                }
                let switched = desk_account_switches(attempts).next().is_some();
                switched == (self != Self::NotSwitched)
            }
            Self::NoTextFailed | Self::Unresolved => false,
        }
    }

    fn append_sql(
        self,
        conn: &Connection,
        clauses: &mut Vec<String>,
        params: &mut Vec<SqlValue>,
    ) -> Result<(), String> {
        clauses.push("http_status IS NOT 499 AND lower(trim(error_category))
            NOT IN ('client_canceled','client_cancelled','client_disconnected','client_interrupted')".into());
        if self != Self::Unresolved {
            clauses.push("request_logs.id > 0".into());
        }
        match self {
            Self::Unresolved => {
                // Filter before COUNT and LIMIT. Successful retries within one
                // request already have success=1. A matched later client resend
                // can also resolve a failure, including a local preflight.
                let linked = desk_impact_resends(conn, now_ms() - REQUEST_DIAGNOSTICS_RETENTION_MS, i64::MAX, None)
                    .map_err(|error| error.to_string())?;
                let resolved: Vec<_> = linked.into_iter()
                    .filter_map(|(id, (_, outcome))| matches!(outcome,
                        DeskTurnOutcome::Resent | DeskTurnOutcome::Canceled).then_some(id))
                    .collect();
                clauses.push("success = 0".into());
                if !resolved.is_empty() {
                    clauses.push("request_logs.request_id NOT IN (SELECT value FROM json_each(?))".into());
                    params.push(SqlValue::Text(serde_json::to_string(&resolved).map_err(|e| e.to_string())?));
                }
                return Ok(());
            }
            Self::NoTextFailed => {
                // A missing timer on historical rows is not evidence of a missing first token.
                let measured = request_logs_has_column(conn, "response_timing_json")
                    .map_err(|e| e.to_string())?;
                clauses.push(if measured {
                    "success = 0 AND request_kind = 'text' AND CASE WHEN json_valid(response_timing_json)
                     THEN json_extract(response_timing_json, '$.stream') IN ('sse','websocket')
                      AND json_type(response_timing_json, '$.firstTextMs') = 'null' ELSE 0 END".into()
                } else {
                    "0".into()
                });
                return Ok(());
            }
            Self::SwitchedSuccess => clauses.push("success = 1".into()),
            Self::SwitchedFailed | Self::NotSwitched => clauses.push("success = 0".into()),
            Self::Quota | Self::Overload => {}
        }

        // Read the bounded diagnostics table once in the page transaction.
        // Both COUNT and LIMIT then use the same indexed request IDs.
        let mut ids = Vec::new();
        let has_diagnostics = diagnostics_table_exists(conn).map_err(|e| e.to_string())?;
        if has_diagnostics {
            let truncated = diagnostic_attempt_truncation_sql(conn)?;
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT request_id, attempts_json FROM request_diagnostics
                 WHERE {truncated} = 0 AND request_id <> '' AND attempts_json <> '[]'
                   AND length(CAST(attempts_json AS BLOB)) <= 65536",
                ))
                .map_err(|e| e.to_string())?;
            let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let raw: String = row.get(1).map_err(|e| e.to_string())?;
                // The normal log reader also treats malformed diagnostics as missing.
                if let Ok(attempts) =
                    serde_json::from_str::<Vec<CodexLocalAccessRequestAttempt>>(&raw)
                {
                    if self.matches_attempts(&attempts) {
                        ids.push(row.get::<_, String>(0).map_err(|e| e.to_string())?);
                    }
                }
            }
        }
        let by_attempt = "request_logs.request_id IN (SELECT value FROM json_each(?))";
        // Final provider codes remain useful after the short-lived diagnostic has expired.
        let known_final = match self {
            Self::Quota => Some("error_category IN ('usage_limit_reached','insufficient_quota','quota_exceeded','subscription_sharing_usage_limit_exceeded')"),
            Self::Overload => Some("error_category IN ('queue_full','server_overloaded','server_is_overloaded','flex_unavailable','overloaded_error','model_at_capacity','model_is_at_capacity','turn_rate_limit_exceeded')"),
            _ => None,
        };
        clauses.push(match known_final {
            Some(reason) if has_diagnostics => format!(
                "({by_attempt} OR (success = 0 AND {reason} AND NOT EXISTS (
                    SELECT 1 FROM request_diagnostics d WHERE d.request_id = request_logs.request_id)))"
            ),
            Some(reason) => format!("success = 0 AND {reason}"),
            None => by_attempt.to_owned(),
        });
        if has_diagnostics || known_final.is_none() {
            params.push(SqlValue::Text(
                serde_json::to_string(&ids).map_err(|e| e.to_string())?,
            ));
        }
        Ok(())
    }
}

fn recorded_log_recovery(attempts: &[CodexLocalAccessRequestAttempt]) -> Option<RequestRecovery> {
    let mut sent = attempts.iter().filter(|attempt| recorded_upstream_dispatch(attempt));
    let last = sent.next_back()?;
    if !last.success || last.account_id.is_empty() {
        return None;
    }
    let mut outcome = None;
    for attempt in sent {
        if attempt.account_id.is_empty() || attempt.success {
            return None;
        }
        if attempt.account_id != last.account_id {
            outcome = Some(RequestRecovery::Switched);
        } else if outcome.is_none() {
            outcome = Some(RequestRecovery::Retried);
        }
    }
    outcome
}

#[cfg(test)]
mod desk_diagnostic_filter_tests {
    use super::*;
    use crate::modules::codex_native_api::diagnostics::{ResponseStream, ResponseTiming};
    use CodexRequestDiagnosticFilter::*;

    pub(super) fn query(
        conn: &Connection,
        filter: CodexRequestDiagnosticFilter,
        page: u32,
        size: u32,
    ) -> CodexLocalAccessUsageEventPage {
        query_local_access_usage_events_blocking(
            conn,
            page,
            size,
            None,
            None,
            None, // range
            None,
            None,
            None,
            None, // model and account
            None,
            None,
            None,
            None, // key, instance and session
            None,
            None,
            None,
            None,
            None,
            None, // gateway through account list
            RequestConnectionSourceFilter::default(),
            Some(filter),
        )
        .unwrap()
    }

    #[test]
    fn diagnostic_filters_count_and_page_real_dispatches_including_earlier_429s() {
        let temp = tempfile::tempdir().unwrap();
        let db = open_local_access_logs_db_once(&temp.path().join("filters.sqlite"), true).unwrap();
        create_request_diagnostics_table(&db).unwrap();
        let switched = json!([
            {"sequence":1,"accountId":"a","transport":"websocket","status":429,
             "errorCategory":"upstream_websocket_error","errorMessage":"The usage limit has been reached.",
             "startedAtMs":10,"latencyMs":8},
            {"sequence":2,"accountId":"skip","transport":"preflight"},
            {"sequence":3,"accountId":"b","transport":"http","status":429,"overloadDetected":true,
             "startedAtMs":21,"latencyMs":2},
            {"sequence":4,"accountId":"c","transport":"http","status":200,"success":true}
        ]);
        let mut same = json!([
            {"sequence":1,"accountId":"a","transport":"http","status":503},
            {"sequence":2,"accountId":"skip","transport":"http","failurePhase":"preparation"},
            {"sequence":3,"accountId":"a","transport":"websocket","status":429}
        ]);
        let write = |name: &str, status: u16, attempts: &Value, truncated: bool| {
            let event = CodexLocalAccessUsageEvent {
                request_id: name.into(),
                timestamp: 1000,
                account_id: "a".into(),
                request_kind: CodexLocalAccessRequestKind::Text,
                http_status: Some(status),
                success: status == 200,
                ..Default::default()
            };
            insert_local_access_usage_event_with_identity(&db, &event, None).unwrap();
            db.execute("INSERT INTO request_diagnostics (request_id,captured_at_ms,attempts_json,truncated)
                        VALUES (?1,1000,?2,?3)", params![name, attempts.to_string(), truncated]).unwrap();
        };
        write("success", 200, &switched, false);
        write("failed", 503, &switched, false);
        write("same", 429, &same, false);
        write("cancelled", 499, &switched, false);
        write("partial", 503, &switched, true);
        write(
            "local",
            429,
            &json!([{"sequence":1,"transport":"preflight","status":429,"quotaExhausted":true}]),
            false,
        );
        same[2]["sequence"] = json!(7);
        write("gap", 503, &same, false);
        let local = CodexLocalAccessUsageEvent {
            request_id: "rejected".into(),
            timestamp: 1000,
            http_status: Some(429),
            error_category: "usage_limit_reached".into(),
            ..Default::default()
        };
        insert_request_rejection(&db, &local).unwrap();
        for (filter, id) in [
            (SwitchedSuccess, "success"),
            (SwitchedFailed, "failed"),
            (NotSwitched, "same"),
        ] {
            let result = query(&db, filter, 1, 20);
            assert_eq!(result.total, 1);
            assert_eq!(result.events[0].request_id, id);
        }
        for filter in [Quota, Overload] {
            let first = query(&db, filter, 1, 1);
            let second = query(&db, filter, 2, 1);
            assert_eq!((first.total, second.total_pages), (2, 2));
            assert_eq!(first.events[0].request_id, "failed");
            assert_eq!(second.events[0].request_id, "success");
        }
        write(
            "conflict",
            429,
            &json!([{"sequence":1,"accountId":"a","transport":"http","status":429,
                "errorCategory":"queue_full","quotaExhausted":true,"overloadDetected":true}]),
            false,
        );
        db.execute("UPDATE request_logs SET error_category = 'queue_full' WHERE request_id IN ('local','conflict')", []).unwrap();
        assert_eq!(query(&db, Quota, 1, 20).total, 3);
        assert_eq!(query(&db, Overload, 1, 20).total, 2);
        db.execute(
            "DELETE FROM request_diagnostics WHERE request_id = 'conflict'",
            [],
        )
        .unwrap();
        assert_eq!(query(&db, Overload, 1, 20).total, 3);
        assert_eq!(
            desk_overload_switch(&switched.to_string(), 1).unwrap(),
            Some(("b".into(), Some(3)))
        );
        assert_eq!(
            desk_overload_switch(&switched.to_string(), 2).unwrap(),
            None
        );
        assert_eq!(desk_overload_switch(&same.to_string(), 1).unwrap(), None);
    }

    #[test]
    fn truncated_payload_preserves_complete_attempts_across_storage_and_legacy_reads() {
        use crate::modules::codex_native_api::diagnostics::{DiagnosticAttempt, DiagnosticPayload};
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("truncation.sqlite");
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        create_request_diagnostics_table(&db).unwrap();
        db.execute(
            "ALTER TABLE request_diagnostics DROP COLUMN attempts_truncated",
            [],
        )
        .unwrap();
        for name in ["legacy", "long", "lost", "overflow"] {
            let event = CodexLocalAccessUsageEvent {
                request_id: name.into(),
                timestamp: 1000,
                account_id: "b".into(),
                request_kind: CodexLocalAccessRequestKind::Text,
                http_status: Some(200),
                success: true,
                ..Default::default()
            };
            insert_local_access_usage_event_with_identity(&db, &event, None).unwrap();
        }
        let mut context = NativeDiagnosticContext {
            request_id: "long".into(),
            started_at_ms: 1000,
            attempts: vec![
                DiagnosticAttempt {
                    sequence: 1,
                    account_id: "a".into(),
                    transport: "websocket".into(),
                    status: Some(429),
                    overload_detected: true,
                    ..Default::default()
                },
                DiagnosticAttempt {
                    sequence: 2,
                    account_id: "b".into(),
                    transport: "websocket".into(),
                    status: Some(200),
                    success: true,
                    ..Default::default()
                },
            ],
            payloads: vec![DiagnosticPayload {
                stage: "client_request".into(),
                body: json!({"input":"x".repeat(REQUEST_DIAGNOSTICS_PAYLOAD_BYTES + 10)})
                    .to_string(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let long = native_diagnostic_detail(context.clone(), true);
        assert!(long.truncated && long.payloads[0].truncated);
        assert_eq!(long.attempts_truncated, Some(false));
        db.execute(
            "INSERT INTO request_diagnostics (request_id,captured_at_ms,attempts_json,truncated) VALUES ('legacy',1000,?1,1)",
            params![serde_json::to_string(&long.attempts).unwrap()],
        ).unwrap();
        assert_eq!(
            read_request_diagnostic(&db, "legacy")
                .unwrap()
                .unwrap()
                .attempts_truncated,
            None
        );
        assert_eq!(query(&db, SwitchedSuccess, 1, 20).total, 0);
        assert_eq!(
            read_desk_insights(&path, 1, 1000)
                .unwrap()
                .switches
                .requests,
            0
        );
        insert_request_diagnostic(&db, long.clone()).unwrap();
        insert_request_diagnostic(&db, long).unwrap();
        context.request_id = "lost".into();
        context.attempts_truncated = true;
        insert_request_diagnostic(&db, native_diagnostic_detail(context.clone(), false)).unwrap();
        context.request_id = "overflow".into();
        context.attempts_truncated = false;
        for sequence in 3..=REQUEST_DIAGNOSTICS_MAX_ATTEMPTS as u32 + 1 {
            context.attempts.push(DiagnosticAttempt {
                sequence,
                account_id: "b".into(),
                transport: "http".into(),
                ..Default::default()
            });
        }
        insert_request_diagnostic(&db, native_diagnostic_detail(context, false)).unwrap();
        for (id, flag) in [
            ("legacy", None),
            ("long", Some(false)),
            ("lost", Some(true)),
            ("overflow", Some(true)),
        ] {
            let detail = read_request_diagnostic(&db, id).unwrap().unwrap();
            assert!(detail.truncated);
            assert_eq!(detail.attempts_truncated, flag);
        }
        for filter in [SwitchedSuccess, Overload] {
            let page = query(&db, filter, 1, 20);
            assert_eq!(page.total, 1);
            assert_eq!(page.events[0].request_id, "long");
            assert_eq!(page.events[0].upstream_retry_count, Some(1));
        }
        assert_eq!(
            read_desk_insights(&path, 1, 1000)
                .unwrap()
                .switches
                .recovered,
            1
        );
    }

    #[test]
    fn failed_before_text_requires_recorded_stream_timing_and_preserves_zero() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("unanswered.sqlite");
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        for index in 0..12 {
            let event = CodexLocalAccessUsageEvent {
                request_id: format!("r-{index}"),
                timestamp: 1000,
                latency_ms: index * 100,
                request_kind: if index == 9 {
                    CodexLocalAccessRequestKind::ImageEdit
                } else {
                    CodexLocalAccessRequestKind::Text
                },
                proxy_route: Some(CodexLocalAccessProxyRoute {
                    kind: "node".into(),
                    name: "north".into(),
                }),
                success: index == 6,
                http_status: Some(if index == 7 {
                    499
                } else if index == 6 {
                    200
                } else {
                    503
                }),
                error_category: if index == 11 {
                    "client_interrupted".into()
                } else {
                    "upstream_http_error".into()
                },
                response_timing: (index != 8).then_some(ResponseTiming {
                    stream: Some(ResponseStream::WebSocket),
                    first_text_ms: (index == 10).then_some(0),
                    ..Default::default()
                }),
                ..Default::default()
            };
            insert_local_access_usage_event_with_identity(&db, &event, None).unwrap();
        }
        assert_eq!(query(&db, NoTextFailed, 1, 20).total, 6);
        assert_eq!(query(&db, NotSwitched, 1, 20).total, 0);
        let snapshot = read_desk_insights(&path, 1, 1000).unwrap();
        assert_eq!(snapshot.failed_without_text_count, 6);
        assert_eq!(
            snapshot
                .failed_without_text
                .iter()
                .map(|e| e.latency_ms)
                .collect::<Vec<_>>(),
            [500, 400, 300, 200, 100]
        );
        assert_eq!(snapshot.slowest[0].request_id, "r-10");
        assert_eq!(
            snapshot.samples[0].proxy_route.as_ref().unwrap().name,
            "north"
        );
        db.execute(
            "ALTER TABLE request_logs DROP COLUMN response_timing_json",
            [],
        )
        .unwrap();
        assert_eq!(query(&db, NoTextFailed, 1, 20).total, 0);
        assert_eq!(
            read_desk_insights(&path, 1, 1000)
                .unwrap()
                .failed_without_text_count,
            0
        );
    }
}
