// Limit the index walk before filtering canceled or non-text entries. The
// independent analysis never reads request/response bodies or starts a service.
const DESK_INSIGHT_LIMIT: usize = 1000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskInsightRow {
    timestamp: i64,
    latency_ms: u64,
    proxy_route: Option<CodexLocalAccessProxyRoute>,
    account_id: String,
    upstream_model: String,
    success: bool,
    error_category: String,
    http_status: Option<u16>,
    output_tokens: u64,
    output_generation_ms: Option<u64>,
    response_timing: Option<crate::modules::codex_native_api::diagnostics::ResponseTiming>,
    upstream_retry_count: Option<usize>,
    workload: Option<crate::modules::codex_native_api::diagnostics::AttemptWorkload>,
    attempt_first_text_ms: Option<u64>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskOverloadSummary {
    requests: u64,
    attempts: u64,
    recovered: u64,
    failed: u64,
    cancelled: u64,
    pending: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskRecentSwitch {
    timestamp: i64,
    from_account_id: String,
    to_account_id: String,
    reason: &'static str,
    delay_ms: Option<u64>,
    success: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskSwitchSummary {
    recent: Option<DeskRecentSwitch>,
    samples: usize,
    requests: usize,
    hops: usize,
    recovered: usize,
    delay_samples: usize,
    p50_ms: Option<f64>,
    p95_ms: Option<u64>,
    reasons: HashMap<&'static str, usize>,
}

fn desk_switch_reason(attempt: &CodexLocalAccessRequestAttempt) -> &'static str {
    // Older WebSocket diagnostics retained this exact reason without a quota flag.
    if attempt.quota_exhausted
        || (!attempt.overload_detected
            && attempt.status == Some(429)
            && attempt.error_category.as_deref() == Some("upstream_websocket_error")
            && attempt.error_message.as_deref().is_some_and(|message| {
                message
                    .strip_suffix('.')
                    .unwrap_or(message)
                    .eq_ignore_ascii_case("The usage limit has been reached")
            }))
    {
        return "quota";
    }
    match attempt.error_category.as_deref() {
        Some(
            "usage_limit_reached"
            | "quota_exceeded"
            | "insufficient_quota"
            | "subscription_sharing_usage_limit_exceeded",
        ) => "quota",
        Some("invalid_token" | "invalid_api_key" | "authentication_error") => "authorization",
        _ if attempt.status == Some(401) => "authorization",
        Some(
            "queue_full"
            | "server_overloaded"
            | "server_is_overloaded"
            | "flex_unavailable"
            | "overloaded_error"
            | "model_at_capacity"
            | "model_is_at_capacity"
            | "turn_rate_limit_exceeded",
        ) => "overload",
        Some("rate_limit_error" | "rate_limit_exceeded") => "limited",
        _ if attempt.status == Some(429) => "limited",
        _ if attempt.overload_detected => "overload",
        Some(code) if code == "timeout" || code.ends_with("_timeout") => "timeout",
        _ if attempt.status == Some(504) => "timeout",
        _ if attempt.transport_error.is_some()
            || attempt.failure_phase.as_deref() == Some("upstream_connect") =>
        {
            "network"
        }
        _ if matches!(attempt.status, Some(500..=599)) => "upstream",
        _ => "other",
    }
}

impl DeskSwitchSummary {
    fn record(
        &mut self,
        event: &CodexLocalAccessUsageEvent,
        attempts: &[CodexLocalAccessRequestAttempt],
        delays: &mut Vec<u64>,
    ) {
        // The row mapper excludes missing, truncated and non-contiguous histories.
        let Some(retries) = event.upstream_retry_count else {
            return;
        };
        if attempts
            .iter()
            .any(|a| recorded_upstream_dispatch(a) && a.account_id.is_empty())
        {
            return;
        }
        self.samples += 1;
        if retries == 0 {
            return;
        }
        let before = self.hops;
        for (from, to, delay) in desk_account_switches(attempts) {
            let reason = desk_switch_reason(from);
            // The query is newest first. Keep the final hop of that request,
            // without exposing emails, upstream messages or request bodies.
            if before == 0 {
                self.recent = Some(DeskRecentSwitch {
                    timestamp: event.timestamp,
                    from_account_id: from.account_id.clone(),
                    to_account_id: to.account_id.clone(),
                    reason,
                    delay_ms: delay,
                    success: event.success,
                });
            }
            self.hops += 1;
            *self.reasons.entry(reason).or_default() += 1;
            delays.extend(delay);
        }
        if self.hops > before {
            self.requests += 1;
            self.recovered += usize::from(event.success);
        }
    }

    fn finish(&mut self, delays: &mut [u64]) {
        if delays.is_empty() {
            return;
        }
        delays.sort_unstable();
        let n = delays.len();
        self.delay_samples = n;
        self.p50_ms = Some((delays[(n - 1) / 2] as f64 + delays[n / 2] as f64) / 2.0);
        self.p95_ms = Some(delays[n - n / 20 - 1]);
    }
}

fn desk_overload_summary(
    conn: &Connection,
    since: i64,
    until: i64,
) -> rusqlite::Result<DeskOverloadSummary> {
    let available: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='overload_attempts_v1')",
        [],
        |row| row.get(0),
    )?;
    if !available {
        return Ok(DeskOverloadSummary::default());
    }
    // The final outcome is stored on every hop. Count it once per request.
    conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(hops), 0),
                COUNT(CASE WHEN result = 'recovered' THEN 1 END),
                COUNT(CASE WHEN result = 'failed' THEN 1 END),
                COUNT(CASE WHEN result = 'cancelled' THEN 1 END),
                COUNT(CASE WHEN result IS NULL THEN 1 END)
         FROM (SELECT COUNT(*) AS hops, MAX(outcome) AS result
               FROM overload_attempts_v1 WHERE timestamp BETWEEN ?1 AND ?2
               GROUP BY request_id)",
        params![since, until],
        |row| {
            Ok(DeskOverloadSummary {
                requests: row.get(0)?,
                attempts: row.get(1)?,
                recovered: row.get(2)?,
                failed: row.get(3)?,
                cancelled: row.get(4)?,
                pending: row.get(5)?,
            })
        },
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskRequestInsights {
    checked_at: i64,
    limited: bool,
    overload: DeskOverloadSummary,
    switches: DeskSwitchSummary,
    samples: Vec<DeskInsightRow>,
    slowest: Vec<CodexLocalAccessUsageEvent>,
    failed_without_text_count: usize,
    failed_without_text: Vec<CodexLocalAccessUsageEvent>,
}

fn desk_insights_from_db(
    conn: &Connection,
    since: i64,
    snapshot: &mut DeskRequestInsights,
) -> Result<(), String> {
    if !request_logs_table_exists(conn).map_err(|e| e.to_string())? {
        return Ok(());
    }
    snapshot.overload =
        desk_overload_summary(conn, since, snapshot.checked_at).map_err(|e| e.to_string())?;
    let (attempt_columns, attempt_join) = request_logs_attempt_projection(conn)?;
    let mut columns = String::from("request_logs.*");
    if !request_logs_has_service_tier_column(conn).map_err(|e| e.to_string())? {
        columns.push_str(", '' AS service_tier");
    }
    if !request_logs_has_column(conn, "response_timing_json").map_err(|e| e.to_string())? {
        columns.push_str(", NULL AS response_timing_json");
    }
    let sql = format!(
        "SELECT {columns}, {attempt_columns}, src.peer_ip, src.source_kind
         FROM request_logs LEFT JOIN request_connection_sources AS src ON src.log_id = request_logs.id
         {attempt_join}
         WHERE timestamp BETWEEN ?1 AND ?2
         ORDER BY timestamp DESC, id DESC LIMIT ?3"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![since, snapshot.checked_at, DESK_INSIGHT_LIMIT + 1],
            usage_event_with_attempts_from_row,
        )
        .map_err(|e| e.to_string())?;
    let mut delays = Vec::new();
    for (index, row) in rows.enumerate() {
        let (event, attempts) = row.map_err(|e| e.to_string())?;
        if index == DESK_INSIGHT_LIMIT {
            snapshot.limited = true;
            break;
        }
        if event.request_kind != CodexLocalAccessRequestKind::Text
            || event.http_status == Some(499)
            || is_client_canceled_error_category(&event.error_category)
        {
            continue;
        }
        if let Some(attempts) = &attempts {
            snapshot.switches.record(&event, attempts, &mut delays);
        }
        // The end-to-end clock cannot measure an individual replacement account.
        let last = attempts
            .as_ref()
            .filter(|_| event.upstream_retry_count.is_some())
            .and_then(|rows| rows.iter().rev().find(|a| recorded_upstream_dispatch(a)))
            .filter(|a| {
                !a.account_id.is_empty()
                    && a.account_id == event.account_id
                    && a.model_id == event.upstream_model
                    && a.success == event.success
            });
        snapshot.samples.push(DeskInsightRow {
            timestamp: event.timestamp,
            latency_ms: event.latency_ms,
            proxy_route: event.proxy_route.clone(),
            account_id: event.account_id.clone(),
            upstream_model: event.upstream_model.clone(),
            success: event.success,
            error_category: event.error_category.clone(),
            http_status: event.http_status,
            output_tokens: event.output_tokens,
            output_generation_ms: event.output_generation_ms,
            response_timing: event.response_timing,
            upstream_retry_count: event.upstream_retry_count,
            workload: last.and_then(|a| a.workload),
            attempt_first_text_ms: last.and_then(|a| a.first_text_ms),
        });
        // Keep only a handful of complete log records for the existing detail dialog.
        if let Some(ms) = event.response_timing.and_then(|t| t.first_text_ms) {
            let rank = snapshot.slowest.partition_point(|row| {
                row.response_timing.and_then(|t| t.first_text_ms) >= Some(ms)
            });
            if rank < 5 {
                snapshot.slowest.insert(rank, event);
                snapshot.slowest.truncate(5);
            }
        } else if !event.success && event.response_timing.is_some_and(|t| t.stream.is_some()) {
            snapshot.failed_without_text_count += 1;
            let failures = &mut snapshot.failed_without_text;
            let rank = failures.partition_point(|row| row.latency_ms >= event.latency_ms);
            if rank < 5 {
                failures.insert(rank, event);
                failures.truncate(5);
            }
        }
    }
    snapshot.switches.finish(&mut delays);
    Ok(())
}

fn read_desk_insights(
    path: &Path,
    days: u8,
    checked_at: i64,
) -> Result<DeskRequestInsights, String> {
    if !matches!(days, 1 | 7) {
        return Err("请选择最近 24 小时或 7 天".into());
    }
    let mut snapshot = DeskRequestInsights {
        checked_at,
        limited: false,
        overload: DeskOverloadSummary::default(),
        switches: DeskSwitchSummary::default(),
        samples: Vec::new(),
        slowest: Vec::new(),
        failed_without_text_count: 0,
        failed_without_text: Vec::new(),
    };
    let since = checked_at - i64::from(days) * 86_400_000;
    with_desk_insights_db(path, |conn| {
        desk_insights_from_db(conn, since, &mut snapshot)
    })?;
    Ok(snapshot)
}

fn with_desk_insights_db(
    path: &Path,
    read: impl FnOnce(&Connection) -> Result<(), String>,
) -> Result<(), String> {
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("无法读取请求日志（{e}）"))?;
    conn.busy_timeout(Duration::from_millis(100))
        .map_err(|e| e.to_string())?;
    with_request_log_sql_budget(&conn, Duration::from_millis(1500), || read(&conn))
}

#[tauri::command]
pub(crate) async fn desk_request_insights(days: u8) -> Result<DeskRequestInsights, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_desk_insights(&local_access_logs_db_path()?, days, now_ms())
    })
    .await
    .map_err(|e| e.to_string())?
}

include!("codex_local_access_desk_impact.rs");

#[cfg(test)]
mod desk_insights_tests {
    use super::*;
    use crate::modules::codex_native_api::diagnostics::{ResponseStream, ResponseTiming};

    #[test]
    fn desk_insights_read_only_range_and_filtered_slowest() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("insights.sqlite");
        let now = now_ms();
        assert!(read_desk_insights(&path, 1, now)
            .unwrap()
            .samples
            .is_empty());
        assert!(!path.exists());
        assert!(read_desk_insights(&path, 2, now).is_err());
        let conn = open_local_access_logs_db_once(&path, true).unwrap();
        for (i, ms) in [101, 400, 0, 71, 8, 150, 909, 700, 800]
            .into_iter()
            .enumerate()
        {
            let event = CodexLocalAccessUsageEvent {
                timestamp: now - if i == 8 { 86_400_001 } else { i as i64 },
                request_id: format!("id-{i}"),
                request_kind: if i == 7 {
                    CodexLocalAccessRequestKind::ImageEdit
                } else {
                    CodexLocalAccessRequestKind::Text
                },
                success: i != 6,
                http_status: Some(if i == 6 { 499 } else { 200 }),
                response_timing: Some(ResponseTiming {
                    stream: Some(ResponseStream::Sse),
                    first_text_ms: Some(ms),
                    ..Default::default()
                }),
                ..Default::default()
            };
            insert_local_access_usage_event_with_identity(&conn, &event, None).unwrap();
        }
        let result = read_desk_insights(&path, 1, now).unwrap();
        assert_eq!(result.samples.len(), 6);
        assert!(!result.limited);
        assert_eq!(
            result
                .slowest
                .iter()
                .map(|row| row.request_id.as_str())
                .collect::<Vec<_>>(),
            ["id-1", "id-5", "id-0", "id-3", "id-4"]
        );
        assert!(result
            .samples
            .iter()
            .all(|row| row.upstream_retry_count.is_none()));
        let week = read_desk_insights(&path, 7, now).unwrap();
        assert_eq!(week.samples.len(), 7);
        assert_eq!(week.slowest[0].request_id, "id-8");
    }

    #[test]
    fn desk_insights_bound_precedes_filtering_and_preserves_missing_timing() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("insights.sqlite");
        let conn = open_local_access_logs_db_once(&path, false).unwrap();
        conn.execute(
            "WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<=?1)
             INSERT INTO request_logs (timestamp,event_key,request_kind,http_status)
             SELECT 1000, 'key-' || i, 'text', CASE WHEN i=2 THEN 499 ELSE 200 END FROM ids",
            params![DESK_INSIGHT_LIMIT],
        )
        .unwrap();
        let result = read_desk_insights(&path, 1, 1000).unwrap();
        assert!(result.limited);
        assert_eq!(result.samples.len(), DESK_INSIGHT_LIMIT - 1);
        assert!(result.slowest.is_empty());
        assert!(result
            .samples
            .iter()
            .all(|row| row.response_timing.is_none()));
    }

    #[test]
    fn desk_switch_quota_evidence_precedes_capacity_and_is_specific_to_historical_websocket_429() {
        let mut attempt = CodexLocalAccessRequestAttempt {
            status: Some(429),
            error_category: Some("upstream_websocket_error".into()),
            overload_detected: true,
            quota_exhausted: true,
            ..Default::default()
        };
        assert_eq!(desk_switch_reason(&attempt), "quota");
        attempt.quota_exhausted = false;
        attempt.error_message = Some("The usage limit has been reached".into());
        assert_eq!(desk_switch_reason(&attempt), "limited");
        attempt.overload_detected = false;
        for (message, expected) in [
            ("The usage limit has been reached", "quota"),
            ("THE USAGE LIMIT HAS BEEN REACHED.", "quota"),
            ("The usage limit has been reached. Retry later.", "limited"),
            ("Not true: The usage limit has been reached", "limited"),
            ("The usage limit has been reached..", "limited"),
        ] {
            attempt.error_message = Some(message.into());
            assert_eq!(desk_switch_reason(&attempt), expected, "{message}");
        }
        attempt.error_message = Some("The usage limit has been reached".into());
        attempt.error_category = Some("rate_limit_exceeded".into());
        assert_eq!(desk_switch_reason(&attempt), "limited");
        attempt.error_category = Some("upstream_websocket_error".into());
        attempt.status = Some(503);
        attempt.overload_detected = true;
        assert_eq!(desk_switch_reason(&attempt), "overload");
    }

    #[test]
    fn desk_switches_count_only_known_dispatches_and_separate_hops_from_results() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("switches.sqlite");
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        create_request_diagnostics_table(&db).unwrap();
        let attempts = json!([
            {"sequence":1,"transport":"preflight","accountId":"local"},
            {"sequence":2,"transport":"http","accountId":"a","startedAtMs":1,"latencyMs":1},
            {"sequence":3,"transport":"http","accountId":"a","startedAtMs":10,"latencyMs":10,
                "status":503,"overloadDetected":true,"errorMessage":"private upstream text"},
            {"sequence":4,"transport":"websocket","accountId":"b","startedAtMs":20,"latencyMs":5,
                "status":429,"errorCategory":"usage_limit_reached"},
            {"sequence":5,"transport":"websocket","accountId":"c","startedAtMs":38,"success":true,
             "modelId":"test-model","firstTextMs":123,"workload":"long_reasoning"}
        ]);
        let write = |id: &str, status, truncated, rows: &Value| {
            let event = CodexLocalAccessUsageEvent {
                timestamp: 1000,
                request_id: id.to_owned(),
                account_id: "c".into(),
                upstream_model: "test-model".into(),
                request_kind: CodexLocalAccessRequestKind::Text,
                http_status: Some(status),
                success: status == 200,
                ..Default::default()
            };
            insert_local_access_usage_event_with_identity(&db, &event, None).unwrap();
            db.execute(
                "INSERT INTO request_diagnostics (request_id,captured_at_ms,attempts_json,truncated)
                 VALUES (?1,1000,?2,?3)", params![id, rows.to_string(), truncated],
            ).unwrap();
        };
        write("success", 200, false, &attempts);
        write("cancelled", 499, false, &attempts);
        write("truncated", 200, true, &attempts);
        let first = read_desk_insights(&path, 1, 1000).unwrap();
        assert_eq!(
            serde_json::to_value(first.switches.recent).unwrap(),
            json!({
                "timestamp": 1000, "fromAccountId": "b", "toAccountId": "c",
                "reason": "quota", "delayMs": 13, "success": true
            })
        );
        write(
            "failure",
            503,
            false,
            &json!([
                {"sequence":1,"transport":"http","accountId":"a","status":503},
                {"sequence":2,"transport":"http","accountId":"b","status":503}
            ]),
        );
        write(
            "same",
            200,
            false,
            &json!([
                {"sequence":1,"transport":"http","accountId":"a"},
                {"sequence":2,"transport":"http","accountId":"b","failurePhase":"routing"},
                {"sequence":3,"transport":"http","accountId":"a"}
            ]),
        );
        write(
            "missing",
            200,
            false,
            &json!([
                {"sequence":1,"transport":"http","accountId":"a"},
                {"sequence":2,"transport":"http"}
            ]),
        );
        let snapshot = read_desk_insights(&path, 1, 1000).unwrap();
        let stats = &snapshot.switches;
        assert_eq!(
            (stats.samples, stats.requests, stats.hops, stats.recovered),
            (3, 2, 3, 1)
        );
        assert_eq!(
            (stats.delay_samples, stats.p50_ms, stats.p95_ms),
            (2, Some(6.5), Some(13))
        );
        assert_eq!(
            stats.reasons,
            HashMap::from([("overload", 1), ("quota", 1), ("upstream", 1)])
        );
        let json = serde_json::to_value(snapshot).unwrap();
        assert_eq!(json["switches"]["p50Ms"], 6.5);
        assert_eq!(
            json["switches"]["recent"],
            json!({
                "timestamp": 1000, "fromAccountId": "a", "toAccountId": "b",
                "reason": "upstream", "delayMs": null, "success": false
            })
        );
        let measured: Vec<_> = json["samples"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| !row["attemptFirstTextMs"].is_null())
            .collect();
        assert_eq!(measured.len(), 1);
        assert_eq!(measured[0]["attemptFirstTextMs"], 123);
        assert_eq!(measured[0]["workload"], "long_reasoning");
        assert!(!json.to_string().contains("private upstream text"));
    }

    #[test]
    fn desk_overload_counts_hops_but_only_one_outcome_per_request() {
        let db = Connection::open_in_memory().unwrap();
        assert_eq!(desk_overload_summary(&db, 10, 20).unwrap().requests, 0);
        create_overload_attempt_table(&db).unwrap();
        db.execute_batch(
            "INSERT INTO overload_attempts_v1 (request_id, sequence, account_id, model, timestamp, outcome)
             VALUES ('a', 1, 'A', 'm', 10, 'recovered'), ('a', 2, 'B', 'm', 11, 'recovered'),
                    ('b', 1, 'B', 'm', 12, 'failed'), ('c', 1, 'A', 'm', 13, 'cancelled'),
                    ('d', 1, 'A', 'm', 20, NULL), ('old', 1, 'A', 'm', 9, 'failed')",
        ).unwrap();
        let stats = desk_overload_summary(&db, 10, 20).unwrap();
        assert_eq!((stats.requests, stats.attempts), (4, 5));
        assert_eq!(
            (
                stats.recovered,
                stats.failed,
                stats.cancelled,
                stats.pending
            ),
            (1, 1, 1, 1)
        );
    }
}
