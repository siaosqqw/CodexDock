#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAccessOverloadAttempt {
    id: i64,
    request_id: String,
    account_id: String,
    model: String,
    sequence: u32,
    timestamp: i64,
    outcome: Option<String>,
    final_account_id: Option<String>,
    next_account_id: Option<String>,
    switch_ms: Option<u64>,
}

fn create_overload_attempt_table(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("
        CREATE TABLE IF NOT EXISTS overload_attempts_v1 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            account_id TEXT NOT NULL,
            model TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            outcome TEXT,
            final_account_id TEXT,
            UNIQUE(request_id, sequence)
        );
        CREATE INDEX IF NOT EXISTS idx_overload_attempts_time ON overload_attempts_v1(timestamp, account_id);
        CREATE INDEX IF NOT EXISTS idx_overload_attempts_account ON overload_attempts_v1(account_id, timestamp, id);
    ")
}

fn queue_overload_attempt(request_id: &str, attempt: &native_api::diagnostics::DiagnosticAttempt) {
    let epoch = REQUEST_LOG_WRITE_EPOCH.load(Ordering::SeqCst);
    queue_request_diagnostic(RequestDiagnosticWrite::OverloadAttempt(
        Box::new(LocalAccessOverloadAttempt {
            id: 0,
            request_id: request_id.to_owned(),
            account_id: attempt.account_id.clone(),
            model: attempt.model_id.clone(),
            sequence: attempt.sequence,
            timestamp: now_ms(),
            outcome: None,
            final_account_id: None,
            next_account_id: None,
            switch_ms: None,
        }),
        epoch,
    ));
}

fn queue_overload_outcome(request_id: &str, outcome: &str, account_id: Option<&str>) {
    queue_request_diagnostic(RequestDiagnosticWrite::OverloadOutcome(
        request_id.to_owned(),
        outcome.to_owned(),
        account_id.map(str::to_owned),
        REQUEST_LOG_WRITE_EPOCH.load(Ordering::SeqCst),
    ));
}

fn write_overload_attempt(
    conn: &Connection,
    attempt: &LocalAccessOverloadAttempt,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO overload_attempts_v1
        (request_id, sequence, account_id, model, timestamp) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            attempt.request_id,
            attempt.sequence,
            attempt.account_id,
            attempt.model,
            attempt.timestamp
        ],
    )?;
    Ok(())
}

fn prune_overload_attempts(conn: &Connection, now: i64) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM overload_attempts_v1 WHERE id IN (
        SELECT id FROM overload_attempts_v1 WHERE timestamp < ?1 ORDER BY timestamp LIMIT ?2
    )",
        params![
            now.saturating_sub(REQUEST_DIAGNOSTICS_RETENTION_MS),
            REQUEST_DIAGNOSTICS_PRUNE_BATCH
        ],
    )?;
    Ok(())
}

pub async fn query_local_access_overload_counts(
    start_at: i64,
    end_at: i64,
) -> Result<HashMap<String, u64>, String> {
    let permit = report_query_slots()
        .clone()
        .try_acquire_owned()
        .map_err(|_| crate::modules::background_maintenance::busy_message())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let conn = open_local_access_logs_db()?;
        let start_at = start_at.max(now_ms().saturating_sub(REQUEST_DIAGNOSTICS_RETENTION_MS));
        with_request_log_sql_budget(&conn, ACCOUNT_WINDOW_QUERY_BUDGET, || {
            let mut stmt = conn
                .prepare(
                    "SELECT account_id, COUNT(*) FROM overload_attempts_v1
                WHERE timestamp BETWEEN ?1 AND ?2 GROUP BY account_id",
                )
                .map_err(|error| error.to_string())?;
            let rows = stmt
                .query_map(params![start_at, end_at], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .map_err(|error| error.to_string())?;
            rows.collect::<rusqlite::Result<HashMap<_, _>>>()
                .map_err(|error| error.to_string())
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn query_local_access_overload_attempts(
    account_id: String,
    start_at: i64,
    end_at: i64,
    before_timestamp: Option<i64>,
    before_id: Option<i64>,
) -> Result<Vec<LocalAccessOverloadAttempt>, String> {
    let permit = report_query_slots()
        .clone()
        .try_acquire_owned()
        .map_err(|_| crate::modules::background_maintenance::busy_message())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let conn = open_local_access_logs_db()?;
        let start_at = start_at.max(now_ms().saturating_sub(REQUEST_DIAGNOSTICS_RETENTION_MS));
        let with_attempts = diagnostics_table_exists(&conn).map_err(|e| e.to_string())?;
        let (attempts, join) = if with_attempts {
            let truncated = diagnostic_attempt_truncation_sql(&conn)?;
            (format!("CASE WHEN {truncated} = 0 THEN d.attempts_json END"), "LEFT JOIN request_diagnostics d ON d.request_id=o.request_id")
        } else {
            ("NULL".to_owned(), "")
        };
        let sql = format!("SELECT o.id, o.request_id, o.account_id, o.model, o.sequence, o.timestamp,
                o.outcome, o.final_account_id, {attempts}
            FROM overload_attempts_v1 o {join}
            WHERE o.account_id = ?1 AND o.timestamp BETWEEN ?2 AND ?3
              AND (o.timestamp, o.id) < (?4, ?5) ORDER BY o.timestamp DESC, o.id DESC LIMIT 51");
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![account_id, start_at, end_at, before_timestamp.unwrap_or(i64::MAX), before_id.unwrap_or(i64::MAX)], |row| {
            let sequence = row.get(4)?;
            let switch = row.get::<_, Option<String>>(8)?
                .map(|raw| desk_overload_switch(&raw, sequence)).transpose()
                .map_err(|e| SqliteError::FromSqlConversionFailure(8, rusqlite::types::Type::Text, Box::new(e)))?
                .flatten();
            Ok(LocalAccessOverloadAttempt {
                id: row.get(0)?, request_id: row.get(1)?, account_id: row.get(2)?, model: row.get(3)?,
                sequence, timestamp: row.get(5)?, outcome: row.get(6)?, final_account_id: row.get(7)?,
                next_account_id: switch.as_ref().map(|(id, _)| id.clone()),
                switch_ms: switch.and_then(|(_, ms)| ms),
            })
        }).map_err(|error| error.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

// Derive timings only from adjacent recorded dispatches. A final account alone
// cannot tell us whether the request switched A → C or A → B → C.
fn desk_overload_switch(raw: &str, sequence: u32) -> serde_json::Result<Option<(String, Option<u64>)>> {
    let attempts: Vec<crate::models::codex_local_access::CodexLocalAccessRequestAttempt> =
        serde_json::from_str(raw)?;
    if recorded_upstream_retry_count(&attempts).is_none() {
        return Ok(None);
    }
    let handoff = desk_account_switches(&attempts)
        .find(|(from, _, _)| from.sequence == sequence)
        .map(|(_, to, delay)| (to.account_id.clone(), delay));
    Ok(handoff)
}

// Callers verify sequence continuity before skipping local preparation records.
// A handoff can be proven even when its clock measurements are unavailable.
fn desk_account_switches(
    attempts: &[CodexLocalAccessRequestAttempt],
) -> impl Iterator<Item = (&CodexLocalAccessRequestAttempt, &CodexLocalAccessRequestAttempt, Option<u64>)> {
    let mut previous = None;
    attempts.iter().filter(|a| recorded_upstream_dispatch(a)).filter_map(move |b| {
        let a = previous.replace(b)?;
        if a.account_id.is_empty() || b.account_id.is_empty() || a.account_id == b.account_id {
            return None;
        }
        let delay = (a.started_at_ms > 0 && b.started_at_ms >= a.started_at_ms)
            .then(|| (b.started_at_ms - a.started_at_ms) as u64)
            .and_then(|elapsed| elapsed.checked_sub(a.latency_ms));
        Some((a, b, delay))
    })
}
