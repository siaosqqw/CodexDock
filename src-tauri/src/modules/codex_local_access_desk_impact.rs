#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskAccountImpact {
    checked_at: i64,
    samples: usize,
    missing: usize,
    truncated: usize,
    incomplete: usize,
    accounts: Vec<DeskImpactAccount>,
    turns: DeskTurnCounts,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskImpactAccount {
    account_id: String,
    requests: usize,
    attempts: usize,
    recovered: usize,
    latency_ms: u64,
    reasons: HashMap<&'static str, DeskImpactReason>,
    recent: Vec<DeskImpactIncident>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskImpactReason {
    attempts: usize,
    latency_ms: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskTurnCounts {
    switched: usize,
    resent: usize,
    retried: usize,
    failed: usize,
    canceled: usize,
}

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum DeskTurnOutcome {
    Switched,
    Resent,
    Retried,
    Failed,
    Canceled,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskImpactIncident {
    timestamp: i64,
    reason: &'static str,
    status: Option<u16>,
    latency_ms: u64,
    outcome: DeskTurnOutcome,
}

// Walk the bounded diagnostics store once, newest first within each scope.
// Use the same adjacency predicate as the detail view. A missing usage row,
// another turn, or ambiguous timing breaks the chain. No payloads are read.
fn desk_impact_resends(
    conn: &Connection,
    since: i64,
    until: i64,
    page_ids: Option<&str>,
) -> rusqlite::Result<HashMap<String, (String, DeskTurnOutcome)>> {
    let mut linked = HashMap::new();
    let supported: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('request_diagnostics') WHERE name='resend_json')",
        [], |row| row.get(0),
    )?;
    if !supported || !request_logs_has_column(conn, "response_timing_json")? {
        return Ok(linked);
    }
    // The live page only needs the scopes it displays. Keep every neighbor
    // within those scopes, including later results outside the page or filter.
    let scopes = if page_ids.is_some() {
        "AND json_extract(d.resend_json, '$.scope') IN (
             SELECT json_extract(p.resend_json, '$.scope') FROM request_diagnostics p
             WHERE p.resend_json IS NOT NULL AND p.request_id IN (SELECT value FROM json_each(?3)))"
    } else {
        ""
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT d.request_id, d.captured_at_ms, d.resend_json, NULL AS attempts, {DESK_RESEND_FACTS}
         WHERE d.resend_json IS NOT NULL AND d.captured_at_ms BETWEEN ?1 AND ?2 {scopes}
         ORDER BY json_extract(d.resend_json, '$.scope') DESC, d.captured_at_ms DESC, d.request_id DESC"
    ))?;
    let mut rows = match page_ids {
        Some(ids) => stmt.query(params![since, until, ids])?,
        None => stmt.query(params![since, until])?,
    };
    let mut newer: Option<(DeskResendRow, String, DeskTurnOutcome)> = None;
    while let Some(row) = rows.next()? {
        let Some(current) = desk_resend_row(row)? else {
            newer = None;
            continue;
        };
        let id: String = row.get("request_id")?;
        if let Some((next, last_id, outcome)) = &newer {
            if current.followed_by(next) {
                linked.insert(id, (last_id.clone(), *outcome));
                linked
                    .entry(last_id.clone())
                    .or_insert_with(|| (last_id.clone(), *outcome));
                newer = Some((current, last_id.clone(), *outcome));
                continue;
            }
        }
        let outcome = if current.entry.canceled {
            DeskTurnOutcome::Canceled
        } else if current.entry.success {
            DeskTurnOutcome::Resent
        } else {
            DeskTurnOutcome::Failed
        };
        newer = Some((current, id, outcome));
    }
    Ok(linked)
}

// Validate the whole chain before attributing any of it. A missing duration
// deserializes as zero in the log viewer, but is not a measured zero here.
fn desk_impact_attempts(raw: &str, success: bool) -> Option<Vec<CodexLocalAccessRequestAttempt>> {
    let rows: Vec<Value> = serde_json::from_str(raw).ok()?;
    if rows.len() > REQUEST_DIAGNOSTICS_MAX_ATTEMPTS {
        return None;
    }
    let mut attempts = Vec::with_capacity(rows.len());
    let mut last_success = None;
    for row in rows {
        let timed = row.get("latencyMs").is_some();
        let attempt: CodexLocalAccessRequestAttempt = serde_json::from_value(row).ok()?;
        if recorded_upstream_dispatch(&attempt) {
            let category = attempt.error_category.as_deref().map(str::trim);
            let failure = matches!(attempt.status, Some(400..=599))
                || category.is_some_and(|s| !s.is_empty())
                || attempt.transport_error.is_some()
                || attempt.overload_detected
                || attempt.quota_exhausted;
            if attempt.account_id.trim().is_empty()
                || attempt.status == Some(499)
                || category.is_some_and(is_client_canceled_error_category)
                || attempt.success == failure
                || (failure && !timed)
            {
                return None;
            }
            last_success = Some(attempt.success);
        }
        attempts.push(attempt);
    }
    recorded_upstream_retry_count(&attempts)?;
    (last_success == Some(success)).then_some(attempts)
}

fn desk_impact_from_db(conn: &Connection, snapshot: &mut DeskAccountImpact) -> Result<(), String> {
    if !request_logs_table_exists(conn).map_err(|e| e.to_string())? {
        return Ok(());
    }
    let resends = desk_impact_resends(conn, snapshot.checked_at - 86_400_000, snapshot.checked_at, None)
        .map_err(|e| e.to_string())?;
    let (attempt_columns, attempt_join) = request_logs_attempt_projection(conn)?;
    // Read the retained 24-hour window independently of the 1,000-row ranking.
    // Only diagnostic attempts are joined. No payloads or full usage events.
    let sql = format!(
        "SELECT request_logs.request_id, request_logs.timestamp, request_logs.success, request_logs.error_category,
                {attempt_columns}
         FROM request_logs {attempt_join}
         WHERE request_logs.timestamp BETWEEN ?1 AND ?2 AND request_logs.request_kind = 'text'
           AND request_logs.http_status IS NOT 499
         ORDER BY request_logs.timestamp DESC, request_logs.id DESC"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![
            snapshot.checked_at - 86_400_000,
            snapshot.checked_at
        ])
        .map_err(|e| e.to_string())?;
    let mut accounts = HashMap::<String, DeskImpactAccount>::new();
    let mut seen = HashSet::new();
    let mut turns = HashSet::new();
    let mut affected = HashSet::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let category: String = row.get("error_category").map_err(|e| e.to_string())?;
        if is_client_canceled_error_category(&category) {
            continue;
        }
        let truncated: Option<bool> = row.get("attempts_truncated").map_err(|e| e.to_string())?;
        let Some(truncated) = truncated else {
            snapshot.missing += 1;
            continue;
        };
        let id: String = row.get("request_id").map_err(|e| e.to_string())?;
        if !seen.insert(id.clone()) {
            continue;
        }
        let raw: Option<String> = row
            .get("authorization_attempts_json")
            .map_err(|e| e.to_string())?;
        if truncated || raw.is_none() {
            // The bounded SQL projection also rejects oversized histories.
            snapshot.truncated += 1;
            continue;
        }
        let success: bool = row.get("success").map_err(|e| e.to_string())?;
        let Some(attempts) = raw
            .as_deref()
            .and_then(|raw| desk_impact_attempts(raw, success))
        else {
            snapshot.incomplete += 1;
            continue;
        };
        snapshot.samples += 1;
        let (turn_id, outcome) = if let Some((last_id, outcome)) = resends.get(&id) {
            (last_id, *outcome)
        } else if !success {
            (&id, DeskTurnOutcome::Failed)
        } else if desk_account_switches(&attempts).next().is_some() {
            (&id, DeskTurnOutcome::Switched)
        } else {
            (&id, DeskTurnOutcome::Retried)
        };
        let timestamp: i64 = row.get("timestamp").map_err(|e| e.to_string())?;
        for attempt in attempts
            .iter()
            .rev()
            .filter(|a| !a.success && recorded_upstream_dispatch(a))
        {
            if turns.insert(turn_id.clone()) {
                match outcome {
                    DeskTurnOutcome::Switched => snapshot.turns.switched += 1,
                    DeskTurnOutcome::Retried => snapshot.turns.retried += 1,
                    DeskTurnOutcome::Resent => snapshot.turns.resent += 1,
                    DeskTurnOutcome::Failed => snapshot.turns.failed += 1,
                    DeskTurnOutcome::Canceled => snapshot.turns.canceled += 1,
                }
            }
            let account = accounts
                .entry(attempt.account_id.clone())
                .or_insert_with(|| DeskImpactAccount {
                    account_id: attempt.account_id.clone(),
                    ..Default::default()
                });
            if affected.insert((turn_id.clone(), attempt.account_id.clone())) {
                account.requests += 1;
                account.recovered += usize::from(matches!(
                    outcome,
                    DeskTurnOutcome::Switched | DeskTurnOutcome::Resent | DeskTurnOutcome::Retried
                ));
            }
            account.attempts += 1;
            account.latency_ms += attempt.latency_ms;
            let category = desk_switch_reason(attempt);
            // A delayed completion can contain an older attempt than the next log row.
            let at = if attempt.started_at_ms > 0 {
                attempt.started_at_ms
            } else {
                timestamp
            };
            let position = account
                .recent
                .partition_point(|incident| incident.timestamp >= at);
            if position < 10 {
                account.recent.insert(
                    position,
                    DeskImpactIncident {
                        timestamp: at,
                        reason: category,
                        status: attempt.status,
                        latency_ms: attempt.latency_ms,
                        outcome,
                    },
                );
                account.recent.truncate(10);
            }
            let reason = account.reasons.entry(category).or_default();
            reason.attempts += 1;
            reason.latency_ms += attempt.latency_ms;
        }
    }
    snapshot.accounts = accounts.into_values().collect();
    snapshot.accounts.sort_by(|a, b| {
        b.latency_ms
            .cmp(&a.latency_ms)
            .then_with(|| b.attempts.cmp(&a.attempts))
            .then_with(|| a.account_id.cmp(&b.account_id))
    });
    Ok(())
}

fn read_desk_account_impact(path: &Path, checked_at: i64) -> Result<DeskAccountImpact, String> {
    let mut snapshot = DeskAccountImpact {
        checked_at,
        ..Default::default()
    };
    with_desk_insights_db(path, |conn| {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        desk_impact_from_db(&tx, &mut snapshot)
    })?;
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn desk_account_impact() -> Result<DeskAccountImpact, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_desk_account_impact(&local_access_logs_db_path()?, now_ms())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod desk_impact_tests {
    use super::*;

    #[test]
    fn desk_impact_attributes_only_failed_attempts_and_deduplicates_requests() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("impact.sqlite");
        let now = 100_000_000_i64;
        assert!(read_desk_account_impact(&path, now)
            .unwrap()
            .accounts
            .is_empty());
        assert!(!path.exists());
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        create_request_diagnostics_table(&db).unwrap();
        let write = |id: &str, status: u16, attempts: Value| {
            db.execute(
                "INSERT INTO request_logs (timestamp, event_key, request_id, request_kind, success, http_status)
                 VALUES (?1, ?2, ?2, 'text', ?3, ?4)",
                params![now, id, status == 200, status],
            ).unwrap();
            db.execute(
                "INSERT INTO request_diagnostics
                 (request_id,captured_at_ms,attempts_json,truncated,attempts_truncated,payloads_json)
                 VALUES (?1,?2,?3,1,0,'private payload')",
                params![id, now, attempts.to_string()],
            ).unwrap();
        };
        let chain = json!([
            {"sequence":1,"transport":"preflight","accountId":"local","status":503},
            {"sequence":2,"transport":"http","accountId":"a","status":503,"latencyMs":25,
             "overloadDetected":true,"errorMessage":"private upstream","accountEmail":"private@mail"},
            {"sequence":3,"transport":"http","accountId":"a","status":429,"latencyMs":0},
            {"sequence":4,"transport":"websocket","accountId":"b","status":429,"latencyMs":55,
             "quotaExhausted":true,"upstreamSessionId":"private session"},
            {"sequence":5,"transport":"websocket","accountId":"c","success":true,"latencyMs":990}
        ]);
        write("recovered", 200, chain.clone());
        write("cancelled", 499, chain.clone());
        write("disconnect", 200, chain.clone());
        write("old", 200, chain.clone());
        write(
            "failed",
            504,
            json!([
                {"sequence":1,"transport":"http","accountId":"a","status":504,"latencyMs":10}
            ]),
        );
        db.execute_batch(
            "UPDATE request_logs SET error_category='client_disconnected' WHERE request_id='disconnect';
             UPDATE request_logs SET timestamp=13599999 WHERE request_id='old';
             INSERT INTO request_logs (timestamp,event_key,request_id,request_kind,success)
             VALUES (99999999,'duplicate','recovered','text',1);"
        ).unwrap();
        let result = read_desk_account_impact(&path, now).unwrap();
        assert_eq!(result.samples, 2);
        assert_eq!((result.turns.switched, result.turns.failed), (1, 1));
        assert_eq!(result.accounts[1].recent.len(), 3);
        assert_eq!(result.accounts[1].recent[0].reason, "timeout");
        assert_eq!(result.accounts.len(), 2);
        let b = &result.accounts[0];
        assert_eq!(
            (
                b.account_id.as_str(),
                b.requests,
                b.attempts,
                b.recovered,
                b.latency_ms
            ),
            ("b", 1, 1, 1, 55)
        );
        assert_eq!(b.reasons["quota"].latency_ms, 55);
        let a = &result.accounts[1];
        assert_eq!(
            (
                a.account_id.as_str(),
                a.requests,
                a.attempts,
                a.recovered,
                a.latency_ms
            ),
            ("a", 2, 3, 1, 35)
        );
        assert_eq!(a.reasons["overload"].latency_ms, 25);
        assert_eq!(a.reasons["limited"].latency_ms, 0);
        assert_eq!(a.reasons["timeout"].attempts, 1);
        let response = serde_json::to_value(&result).unwrap();
        assert!(!response.to_string().contains("private"));
        assert_eq!(response["accounts"][1]["reasons"]["limited"]["attempts"], 1);
    }

    #[test]
    fn desk_impact_recent_uses_attempt_order_when_requests_finish_out_of_order() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("overlap.sqlite");
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        create_request_diagnostics_table(&db).unwrap();
        for start in 1..=12 {
            let id = format!("overlap-{start}");
            let finished = 30 - start;
            db.execute(
                "INSERT INTO request_logs (timestamp,event_key,request_id,request_kind,success,http_status)
                 VALUES (?1,?2,?2,'text',1,200)",
                params![finished, id],
            ).unwrap();
            let attempts = json!([
                {"sequence":1,"transport":"http","accountId":"a","status":503,"startedAtMs":start,"latencyMs":1},
                {"sequence":2,"transport":"http","accountId":"b","success":true,"startedAtMs":start+1,"latencyMs":finished-start-1}
            ]);
            db.execute(
                "INSERT INTO request_diagnostics (request_id,captured_at_ms,attempts_json,truncated)
                 VALUES (?1,?2,?3,0)",
                params![id, start, attempts.to_string()],
            ).unwrap();
        }
        let snapshot = read_desk_account_impact(&path, 30).unwrap();
        let account = &snapshot.accounts[0];
        assert_eq!(account.attempts, 12);
        assert_eq!(
            account
                .recent
                .iter()
                .map(|row| row.timestamp)
                .collect::<Vec<_>>(),
            (3..=12).rev().collect::<Vec<_>>()
        );
    }

    #[test]
    fn desk_impact_keeps_window_coverage_and_rejects_incomplete_histories() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("coverage.sqlite");
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        db.execute_batch(
            "WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<1006)
             INSERT INTO request_logs (timestamp,event_key,request_id,request_kind,success,http_status)
             SELECT i, 'event-' || i, 'id-' || i, 'text', 0, 503 FROM ids"
        ).unwrap();
        assert_eq!(read_desk_account_impact(&path, 1006).unwrap().missing, 1006);
        create_request_diagnostics_table(&db).unwrap();
        let valid =
            json!({"sequence":1,"transport":"http","accountId":"a","status":503,"latencyMs":20});
        for (id, truncated, rows) in [
            (1, false, json!([valid])),
            (2, true, json!([valid])),
            (
                3,
                false,
                json!([valid, {"sequence":3,"transport":"http","accountId":"a","status":503,"latencyMs":10}]),
            ),
            (
                4,
                false,
                json!([{"sequence":1,"transport":"http","accountId":"a","status":503}]),
            ),
            (
                5,
                false,
                json!([{"sequence":1,"transport":"preflight","accountId":"local"}]),
            ),
            (
                6,
                false,
                json!([{"sequence":1,"transport":"http","accountId":"a","latencyMs":10}]),
            ),
        ] {
            db.execute(
                "INSERT INTO request_diagnostics (request_id,captured_at_ms,attempts_json,truncated)
                 VALUES (?1,1000,?2,?3)",
                params![format!("id-{id}"), rows.to_string(), truncated],
            ).unwrap();
        }
        let result = read_desk_account_impact(&path, 1006).unwrap();
        assert_eq!(
            (
                result.samples,
                result.missing,
                result.truncated,
                result.incomplete
            ),
            (1, 1000, 1, 4)
        );
        assert_eq!(result.accounts[0].latency_ms, 20);
    }
}
