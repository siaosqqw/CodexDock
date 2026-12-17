use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use tauri::AppHandle;
use tokio::sync::Notify;

use crate::modules::{codex_account, config, logger};

const TOKEN_KEEPER_TICK_SECONDS: u64 = 60;
const TOKEN_KEEPER_STARTUP_DELAY_SECONDS: u64 = 5 * 60;
const TOKEN_KEEPER_MAX_REFRESHES_PER_PLATFORM: usize = 3;
const TOKEN_KEEPER_IDLE_SCAN_SECONDS: i64 = 10 * 60;
const TOKEN_KEEPER_ACTIVE_SCAN_SECONDS: i64 = 60;
const REFRESH_FAILURE_BACKOFF_SECONDS: i64 = 15 * 60;
const TOKEN_KEEPER_LIST_TIMEOUT: Duration = Duration::from_secs(15);

static TOKEN_KEEPER_STARTED: AtomicBool = AtomicBool::new(false);
static TOKEN_KEEPER_CONFIG_CHANGED: LazyLock<Notify> = LazyLock::new(Notify::new);
static NEXT_ALLOWED_ATTEMPT_AT: LazyLock<Mutex<HashMap<String, i64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_PLATFORM_SCAN_AT: LazyLock<Mutex<HashMap<&'static str, i64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ACCOUNT_LIST_IN_FLIGHT: LazyLock<Mutex<HashSet<&'static str>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

struct AccountListInFlightGuard(&'static str);

impl Drop for AccountListInFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut in_flight) = ACCOUNT_LIST_IN_FLIGHT.lock() {
            in_flight.remove(self.0);
        }
    }
}

pub fn ensure_started(app_handle: AppHandle) {
    if TOKEN_KEEPER_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    logger::log_info("[TokenKeeper] 后端 OAuth token 保活已启动");
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(TOKEN_KEEPER_STARTUP_DELAY_SECONDS)) => {}
            _ = TOKEN_KEEPER_CONFIG_CHANGED.notified() => {}
        }

        loop {
            run_refresh_cycle(&app_handle).await;
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(TOKEN_KEEPER_TICK_SECONDS)) => {}
                _ = TOKEN_KEEPER_CONFIG_CHANGED.notified() => {}
            }
        }
    });
}

pub fn notify_config_changed(app_handle: AppHandle, enabled: bool) {
    ensure_started(app_handle);
    reset_platform_scan_schedule();
    logger::log_info(&format!(
        "[TokenKeeper] 后台 OAuth token 保活设置已{}，已同步运行时状态",
        if enabled { "启用" } else { "停用" }
    ));
    TOKEN_KEEPER_CONFIG_CHANGED.notify_one();
}

async fn list_accounts_blocking<T, F>(platform: &'static str, list: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    {
        let mut in_flight = ACCOUNT_LIST_IN_FLIGHT
            .lock()
            .map_err(|_| format!("[TokenKeeper][{platform}] 账号列表单飞锁已损坏"))?;
        if !in_flight.insert(platform) {
            return Err(format!(
                "[TokenKeeper][{platform}] 上一次账号列表读取仍在运行，跳过本轮"
            ));
        }
    }

    let task = tauri::async_runtime::spawn_blocking(move || {
        let _in_flight_guard = AccountListInFlightGuard(platform);
        list()
    });
    tokio::time::timeout(TOKEN_KEEPER_LIST_TIMEOUT, task)
        .await
        .map_err(|_| {
            format!(
                "[TokenKeeper][{platform}] 账号列表读取超时({:?})，后台任务完成前不再重复启动",
                TOKEN_KEEPER_LIST_TIMEOUT
            )
        })?
        .map_err(|e| format!("[TokenKeeper][{platform}] 后台读取账号列表失败: {e}"))?
}

// An account selected before a network refresh may no longer own the
// client session. The client writers also compare the disk snapshot at commit.
pub(super) fn same_session(
    old_access: &str,
    old_refresh: Option<&str>,
    live_access: &str,
    live_refresh: Option<&str>,
) -> bool {
    let old_refresh = old_refresh.filter(|s| !s.is_empty());
    let live_refresh = live_refresh.filter(|s| !s.is_empty());
    if old_access.is_empty() || live_access.is_empty() {
        return old_access == live_access && old_refresh.is_some() && old_refresh == live_refresh;
    }
    old_access == live_access
        && match (old_refresh, live_refresh) {
            (Some(previous), Some(current)) => previous == current,
            _ => true,
        }
}

pub(super) fn same_buddy_owner(
    uid: Option<&str>,
    enterprise: Option<&str>,
    live_uid: Option<&str>,
    live_enterprise: Option<&str>,
) -> bool {
    fn non_empty(value: Option<&str>) -> Option<&str> {
        value.map(str::trim).filter(|v| !v.is_empty())
    }
    non_empty(enterprise) == non_empty(live_enterprise)
        && non_empty(uid)
            .zip(non_empty(live_uid))
            .is_none_or(|(a, b)| a.eq_ignore_ascii_case(b))
}

#[test]
fn keeper_refresh_requires_same_session() {
    assert!(same_buddy_owner(Some("user"), None, Some("user"), Some("")));
    assert!(!same_buddy_owner(
        Some("user"),
        Some("one"),
        Some("user"),
        Some("two")
    ));
    assert!(!same_buddy_owner(Some("one"), None, Some("two"), None));
    assert!(same_session("a", Some("r"), "a", Some("r")));
    assert!(same_session("a", Some("r"), "a", None));
    assert!(same_session("", Some("r"), "", Some("r")));
    assert!(!same_session("", None, "", None));
    assert!(!same_session("a", None, "b", None));
    assert!(!same_session("a", Some("r"), "a", Some("rotated")));
    assert!(!same_session("a", Some("r"), "", None));
}

async fn run_refresh_cycle(app_handle: &AppHandle) {
    if !config::get_user_config().token_keeper_enabled {
        return;
    }

    if refresh_platform_if_due("codex", refresh_due_codex_accounts).await {
        let _ = crate::modules::tray::update_tray_menu(app_handle);
    }
}

fn now_ts() -> i64 {
    chrono::Utc::now().timestamp()
}

fn allow_platform_scan(platform: &'static str) -> bool {
    let now = now_ts();
    let Ok(state) = NEXT_PLATFORM_SCAN_AT.lock() else {
        return true;
    };
    state.get(platform).map(|next| *next <= now).unwrap_or(true)
}

fn mark_platform_scan(platform: &'static str, refreshed_any: bool) {
    let next_delay = if refreshed_any {
        TOKEN_KEEPER_ACTIVE_SCAN_SECONDS
    } else {
        TOKEN_KEEPER_IDLE_SCAN_SECONDS
    };
    if let Ok(mut state) = NEXT_PLATFORM_SCAN_AT.lock() {
        state.insert(platform, now_ts() + next_delay);
    }
}

fn reset_platform_scan_schedule() {
    if let Ok(mut state) = NEXT_PLATFORM_SCAN_AT.lock() {
        state.clear();
    }
}

async fn refresh_platform_if_due<F, Fut>(platform: &'static str, refresh: F) -> bool
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = bool>,
{
    // 平台在「平台布局」中被禁用时不参与任何 token 保活活动
    if !crate::modules::tray_layout::is_platform_enabled(platform) {
        return false;
    }

    if !allow_platform_scan(platform) {
        return false;
    }

    let refreshed_any = refresh().await;
    mark_platform_scan(platform, refreshed_any);
    refreshed_any
}

fn reached_platform_refresh_limit(attempted_refreshes: usize) -> bool {
    attempted_refreshes >= TOKEN_KEEPER_MAX_REFRESHES_PER_PLATFORM
}

fn allow_attempt(key: &str) -> bool {
    let now = now_ts();
    let Ok(state) = NEXT_ALLOWED_ATTEMPT_AT.lock() else {
        return true;
    };
    state.get(key).map(|next| *next <= now).unwrap_or(true)
}

fn clear_attempt_backoff(key: &str) {
    if let Ok(mut state) = NEXT_ALLOWED_ATTEMPT_AT.lock() {
        state.remove(key);
    }
}

fn mark_attempt_failure(key: &str) {
    if let Ok(mut state) = NEXT_ALLOWED_ATTEMPT_AT.lock() {
        state.insert(key.to_string(), now_ts() + REFRESH_FAILURE_BACKOFF_SECONDS);
    }
}

async fn refresh_due_codex_accounts() -> bool {
    let accounts = match list_accounts_blocking("codex", codex_account::list_accounts_checked).await
    {
        Ok(accounts) => accounts,
        Err(err) => {
            logger::log_warn(&format!(
                "[TokenKeeper][Codex] 读取账号列表失败，跳过本轮保活: {}",
                err
            ));
            return false;
        }
    };

    let mut refreshed_any = false;
    let mut attempted_refreshes = 0usize;
    for account in accounts
        .into_iter()
        .filter(|account| !account.is_api_key_auth())
    {
        if reached_platform_refresh_limit(attempted_refreshes) {
            break;
        }
        if !account.requires_reauth && !codex_account::is_managed_auth_refresh_due(&account) {
            continue;
        }

        let key = format!("codex:{}", account.id);
        if !allow_attempt(&key) {
            continue;
        }

        match codex_account::keepalive_managed_account(&account.id, "TokenKeeper 授权保活").await
        {
            Ok(codex_account::CodexKeepaliveOutcome::Updated(updated)) => {
                attempted_refreshes += 1;
                clear_attempt_backoff(&key);
                refreshed_any = true;
                logger::log_info(&format!(
                    "[TokenKeeper][Codex] Token 保活成功: account_id={}, email={}",
                    updated.id, updated.email
                ));
            }
            Ok(codex_account::CodexKeepaliveOutcome::Unchanged) => {
                attempted_refreshes += 1;
                clear_attempt_backoff(&key);
            }
            Ok(codex_account::CodexKeepaliveOutcome::DeferredToDefaultProfile) => {
                clear_attempt_backoff(&key);
                logger::log_info(&format!(
                    "[TokenKeeper][Codex] 默认客户端持有同一刷新令牌，由官方客户端续期: account_id={}",
                    account.id
                ));
            }
            Err(err) => {
                attempted_refreshes += 1;
                mark_attempt_failure(&key);
                logger::log_warn(&format!(
                    "[TokenKeeper][Codex] Token 保活失败，进入退避: account_id={}, error={}",
                    account.id, err
                ));
            }
        }
    }

    refreshed_any
}
