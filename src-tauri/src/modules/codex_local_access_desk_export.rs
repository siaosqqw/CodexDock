// Small, process-local projections for the popover and floating card. Do not load accounts,
// read the persistent profile or start a listener from either of these surfaces.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskGatewayPulse {
    running: bool,
    active: Option<usize>,
    account_id: Option<String>,
    chars_per_second: Option<u64>,
    cooling: usize,
    pending: usize,
}

fn gateway_pulse(runtime: &GatewayRuntime) -> DeskGatewayPulse {
    let active = runtime
        .actual_port
        .filter(|_| runtime.running)
        .and_then(crate::modules::codex_native_api::desk_live::active_turns);
    let state = runtime.desk_pool.state();
    let now = now_ms();
    let mut cooling = 0;
    let mut pending = 0;
    for entry in state.data.entries.values() {
        if entry.testing || entry.retry_at <= now {
            pending += 1;
        } else {
            cooling += 1;
        }
    }
    DeskGatewayPulse {
        running: runtime.running,
        active: active.as_ref().map(|turns| turns.count),
        chars_per_second: active.as_ref().and_then(|turns| turns.chars_per_second),
        account_id: active.and_then(|turns| turns.account_id),
        cooling,
        pending,
    }
}

// Count each known identity once, within the shared pool only. Key-specific
// permissions, model mappings and prices are checked in the route preview.
fn gateway_service_summary(runtime: &GatewayRuntime) -> Option<String> {
    if !runtime.running {
        return Some("未运行".into());
    }
    let collection = runtime.collection.as_ref()?;
    let health = gateway_account_availability(runtime);
    let reserve = build_quota_reserve_status(collection, &runtime.desk_pool)
        .filter(|reserve| reserve.blocked);
    let state = runtime.desk_pool.state();
    let members: HashSet<_> = collection.account_ids.iter().collect();
    let paused: HashSet<_> = collection.paused_account_ids.iter().collect();
    let mut ready = HashSet::new();
    let mut cooling = HashSet::new();
    let mut pending = HashSet::new();
    let now = now_ms();
    for row in &health {
        let id = &row.account_id;
        if !members.contains(id) || paused.contains(id) || is_hidden_chatgpt_plan_member(id) {
            continue;
        }
        if row.scheduler_reason.as_deref() == Some("state_refreshing") {
            return None;
        }
        let source = state.source(id);
        match state.status(source, now) {
            DeskOverloadStatus::Cooling { .. } => { cooling.insert(source); }
            DeskOverloadStatus::Testing | DeskOverloadStatus::Ready { .. } => { pending.insert(source); }
            DeskOverloadStatus::Normal if row.available => {
                let reserved = !collection.official_account_bindings.contains_key(id)
                    && reserve.as_ref().is_some_and(|r| {
                        state.source(&r.account_id) == source || r.shared_account_ids.contains(id)
                    });
                if !reserved { ready.insert(source); }
            }
            DeskOverloadStatus::Normal => {}
        }
    }
    let active = runtime.actual_port.and_then(crate::modules::codex_native_api::desk_live::active_turn_count);
    Some(gateway_service_title(ready.len(), active, cooling.len(), pending.len()))
}

fn gateway_service_title(ready: usize, active: Option<usize>, cooling: usize, pending: usize) -> String {
    let mut title = format!("运行 · 可用 {ready}");
    if let Some(count) = active {
        title.push_str(&format!(" · 并发 {count}"));
    }
    title.push_str(&format!(" · 满载 {cooling}"));
    if pending > 0 {
        title.push_str(&format!(" · 待验 {pending}"));
    }
    title
}

#[cfg(test)]
#[test]
fn desk_gateway_summary_distinguishes_idle_from_unknown_concurrency() {
    assert_eq!(gateway_service_title(3, Some(0), 0, 0), "运行 · 可用 3 · 并发 0 · 满载 0");
    assert_eq!(gateway_service_title(1, Some(34), 2, 1), "运行 · 可用 1 · 并发 34 · 满载 2 · 待验 1");
    assert_eq!(gateway_service_title(0, None, 1, 0), "运行 · 可用 0 · 满载 1");
}

pub(crate) fn gateway_status_text() -> Option<String> {
    let runtime = gateway_runtime().try_lock().ok()?;
    gateway_service_summary(&runtime)
}

pub(crate) fn gateway_menu_title() -> String {
    let Ok(runtime) = gateway_runtime().try_lock() else {
        return "API 服务".into();
    };
    let Some(summary) = gateway_service_summary(&runtime) else {
        return "API 服务 · 更新中".into();
    };
    format!("API 服务 · {summary}")
}

#[cfg(test)]
#[test]
fn desk_gateway_summary_counts_only_distinct_available_shared_members() {
    let mut runtime = GatewayRuntime::default();
    assert_eq!(gateway_service_summary(&runtime).as_deref(), Some("未运行"));
    runtime.running = true;
    runtime.collection = Some(serde_json::from_value(json!({
        "enabled": true, "port": 1455, "apiKey": "fixture",
        "accountIds": ["a", "alias", "paused", "quota", "busy", "trial"],
        "pausedAccountIds": ["paused"], "createdAt": 1, "updatedAt": 1,
        "apiKeys": [{"id":"test","key":"fixture","label":"test","accountIds":["other"],
            "inheritAccountPool":false}]
    })).unwrap());
    let now = now_ms();
    runtime.account_quota_cooldowns.insert("quota".into(), AccountQuotaCooldown {
        exhausted: true, reset_at_ms: None, updated_at_ms: now,
    });
    {
        let mut state = runtime.desk_pool.state();
        state.members = Some(HashMap::from([("alias".into(), "a".into())]));
        state.isolate("busy", CodexOverloadReason::Manual, None, now, None, false);
        state.isolate("trial", CodexOverloadReason::Manual, None, now - 301_000, None, false);
    }
    assert_eq!(gateway_service_summary(&runtime).as_deref(), Some("运行 · 可用 1 · 满载 1 · 待验 1"));
    assert_eq!(gateway_pulse(&runtime).cooling, 1);
    assert_eq!(gateway_pulse(&runtime).pending, 1);

    // A reserve with no fresh verification fails closed, including aliases.
    let collection = runtime.collection.as_mut().unwrap();
    collection.bound_oauth_account_id = Some("a".into());
    collection.bound_oauth_quota_reserve = Some(serde_json::from_value(json!({
        "hourlyPercent": 15, "weeklyPercent": 10
    })).unwrap());
    assert_eq!(gateway_service_summary(&runtime).as_deref(), Some("运行 · 可用 0 · 满载 1 · 待验 1"));
}

#[tauri::command]
pub(crate) async fn desk_gateway_pulse() -> DeskGatewayPulse {
    let runtime = gateway_runtime().lock().await;
    gateway_pulse(&runtime)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskArchiveReceipt {
    path: PathBuf,
    rows: usize,
}

// Fixed numeric fields and a closed set of outcomes only. No free-form text, identifiers,
// labels, hostnames, diagnostic bodies or user-supplied model names leave the database.
fn archive_result(status: Option<u16>, success: bool, code: &str) -> &'static str {
    if success {
        return "success";
    }
    if status == Some(499) || is_client_canceled_error_category(code) {
        return "interrupted";
    }
    match code {
        "websocket_initial_timeout" => "first_frame_timeout",
        "upstream_idle_timeout" => "idle_timeout",
        "websocket_send_timeout" => "write_timeout",
        "client_websocket_send_timeout" => "client_write_timeout",
        "upstream_total_timeout" => "total_timeout",
        "overload_pool_full" => "pool_full",
        "usage_limit_reached" | "insufficient_quota" | "quota_exceeded" => "quota",
        _ => "failed",
    }
}

fn write_desk_archive(
    database: &Path,
    destination: &Path,
    days: u8,
    end: i64,
) -> Result<DeskArchiveReceipt, String> {
    use flate2::{write::GzEncoder, Compression};
    use std::io::{BufWriter, Write};
    if !matches!(days, 1 | 7 | 30) {
        return Err("请选择最近 24 小时、7 天或 30 天".into());
    }
    if !database.try_exists().map_err(|e| e.to_string())? {
        return Err("暂无请求日志可归档".into());
    }
    crate::modules::data_paths::validate_desk_path(destination)?;
    let db = Connection::open_with_flags(database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("无法打开请求日志：{e}"))?;
    db.busy_timeout(Duration::from_millis(250))
        .map_err(|e| e.to_string())?;
    let start = end - i64::from(days) * 86_400_000;
    let mut statement = db
        .prepare(
            "SELECT timestamp,success,http_status,error_category,latency_ms,first_response_ms,
                input_tokens,output_tokens,cached_tokens,total_tokens
         FROM request_logs WHERE timestamp BETWEEN ?1 AND ?2 ORDER BY timestamp,id",
        )
        .map_err(|e| e.to_string())?;
    let mut records = statement
        .query_map(params![start, end], |row| {
            let success: bool = row.get(1)?;
            let status: Option<u16> = row.get(2)?;
            let code: String = row.get(3)?;
            Ok(serde_json::json!({
                "timestampMs":row.get::<_,i64>(0)?, "status":status,
                "result":archive_result(status, success, &code),
                "latencyMs":row.get::<_,i64>(4)?, "firstResponseMs":row.get::<_,Option<i64>>(5)?,
                "inputTokens":row.get::<_,i64>(6)?, "outputTokens":row.get::<_,i64>(7)?,
                "cachedTokens":row.get::<_,i64>(8)?, "totalTokens":row.get::<_,i64>(9)?
            }))
        })
        .map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(destination).map_err(|e| e.to_string())?;
    let mut out = GzEncoder::new(BufWriter::new(file.as_file_mut()), Compression::fast());
    let mut rows = 0;
    for record in &mut records {
        let value = record.map_err(|e| e.to_string())?;
        serde_json::to_writer(&mut out, &value).map_err(|e| e.to_string())?;
        out.write_all(b"\n").map_err(|e| e.to_string())?;
        rows += 1;
    }
    if rows == 0 {
        return Err("所选时间内没有请求记录".into());
    }
    out.finish()
        .and_then(|mut writer| writer.flush())
        .map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    let path = destination.join(format!("CodexDock-{days}d-{end}.jsonl.gz"));
    file.persist_noclobber(&path)
        .map_err(|e| format!("无法保存归档：{e}"))?;
    Ok(DeskArchiveReceipt { path, rows })
}

#[tauri::command]
pub(crate) async fn desk_archive_requests(
    directory: PathBuf,
    days: u8,
) -> Result<DeskArchiveReceipt, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_desk_archive(&local_access_logs_db_path()?, &directory, days, now_ms())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod desk_archive_tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn desk_archive_limits_dates_and_never_exports_arbitrary_fields_or_replaces_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs.sqlite");
        let db = open_local_access_logs_db_once(&path, true).unwrap();
        let end = now_ms();
        for (key, timestamp, status) in [
            ("previous", end - 86_400_001, 401),
            ("recent", end - 1, 499),
            ("latest", end, 503),
        ] {
            db.execute("INSERT INTO request_logs(event_key,timestamp,http_status,email,api_key_label,
                account_id,request_id,model_id,error_message,error_category) VALUES
                (?1,?2,?3,'sensitive','sensitive','sensitive','sensitive','sensitive','sensitive','sensitive')",
                params![key, timestamp, status]).unwrap();
        }
        let receipt = write_desk_archive(&path, dir.path(), 1, end).unwrap();
        assert_eq!(receipt.rows, 2);
        let mut text = String::new();
        flate2::read::GzDecoder::new(std::fs::File::open(&receipt.path).unwrap())
            .read_to_string(&mut text)
            .unwrap();
        assert!(!text.contains("sensitive"));
        let rows = text
            .lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["result"], "interrupted");
        assert_eq!(rows[1]["result"], "failed");
        assert!(write_desk_archive(&path, dir.path(), 1, end).is_err());
        assert!(write_desk_archive(&path, dir.path(), 2, end).is_err());
        assert!(write_desk_archive(&path, dir.path(), 1, end - 172_800_000).is_err());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM request_logs", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            3
        );
    }
}
