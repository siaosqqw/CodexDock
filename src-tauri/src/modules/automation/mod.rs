use super::automation_protocol::{
    AccountPlatform as Platform, Operation, Outcome, Reply, Request, VERSION,
};
use super::{codex_local_access, config, i18n, logger};
use crate::commands;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;

mod accounts;
mod codebuddy_credits;
pub(crate) mod workbuddy_credits;
mod quotas;
mod rate_limits;

pub(super) async fn proxy_account_matches_scope(platform: &str, id: &str) -> Result<bool, String> {
    let unsupported = || "PROXY_ACCOUNT_UNSUPPORTED".to_owned();
    check_id(id).map_err(|_| unsupported())?;
    #[cfg(target_os = "macos")]
    if platform == super::tray_layout::PLATFORM_GEMINI_DESKTOP {
        let id = id.to_owned();
        return super::gemini_desktop_account::blocking(move |store| {
            Ok(store.index()?.accounts.contains_key(&id))
        })
        .await;
    }
    let platform = if platform == "claude" { "claude_manager" } else { platform };
    let platform = Platform::ALL.iter().copied().find(|p| p.as_str() == platform)
        .ok_or_else(unsupported)?;
    match accounts::lookup(platform, id.to_owned(), |account| match account {
        accounts::StoredAccount::Zcode(account) => account.provider == "zai",
        accounts::StoredAccount::Minimax(account) => account.region.as_deref() == Some("en"),
        _ => true,
    })
    .await
    {
        Ok(eligible) => Ok(eligible),
        Err(error) if error.code == "account_not_found" => Ok(false),
        Err(_) => Err(unsupported()),
    }
}

// Serialize credential changes until the previous launch has read its profile.
static CODEX_SWITCH: Mutex<()> = Mutex::const_new(());

#[derive(Debug)]
struct Failure {
    code: String,
    key: &'static str,
}

impl Failure {
    fn new(code: &str, key: &'static str) -> Self {
        Self {
            code: code.into(),
            key,
        }
    }

    fn host(error: String) -> Self {
        let prefix = error.split(':').next().unwrap_or_default();
        match prefix {
            "account_not_found" | "WORKBUDDY_AI_ACCOUNT_NOT_FOUND" | "GEMINI_ACCOUNT_NOT_FOUND" => {
                Self::new("account_not_found", "common.automation.accountNotFound")
            }
            "APP_PATH_NOT_FOUND" => Self::new(prefix, "common.automation.appPathMissing"),
            "APP_PATH_MISSING_AFTER_SWITCH" => {
                Self::new(prefix, "common.automation.appPathMissingAfterSwitch")
            }
            "CODEX_SWITCH_AUTH_REQUIRED" => Self::new(prefix, "codex.switchAuth.reauthorizeTitle"),
            _ if error.starts_with("API Key 账号不支持刷新配额") => {
                Self::new("quota_unsupported", "common.automation.quotaUnsupported")
            }
            _ => {
                // Provider errors may contain request URLs or credentials. Only
                // the host's structured error code crosses the automation boundary.
                let code = if !prefix.is_empty()
                    && prefix.len() <= 100
                    && prefix.contains('_')
                    && prefix
                        .bytes()
                        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
                {
                    prefix
                } else {
                    "operation_failed"
                };
                logger::log_warn(&format!("[Automation] {code}"));
                Self::new(code, "common.automation.operationFailed")
            }
        }
    }

    fn outcome(self) -> Outcome {
        let locale = config::get_user_config().language;
        Outcome::Error {
            code: self.code,
            message: i18n::translate(&locale, self.key, &[]),
        }
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, Failure> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| Failure::host(error.to_string()))?
        .map_err(Failure::host)
}

fn check_id(id: &str) -> Result<(), Failure> {
    // Several legacy loaders derive a filename directly from an account ID.
    if id.is_empty()
        || id.trim() != id
        || id == "."
        || id == ".."
        || id.contains(['/', '\\', ':'])
        || id.chars().any(char::is_control)
    {
        return Err(Failure::new(
            "invalid_account_id",
            "common.automation.invalidAccountId",
        ));
    }
    Ok(())
}

fn check_ids(ids: &[String]) -> Result<(), Failure> {
    if ids.is_empty() {
        return Err(Failure::new(
            "invalid_account_id",
            "common.automation.invalidAccountId",
        ));
    }
    ids.iter().try_for_each(|id| check_id(id))
}

pub(super) async fn handle(request: Request, authorized: bool) -> Reply {
    let outcome = if !authorized {
        Failure::new("unauthorized", "common.automation.unauthorized").outcome()
    } else if request.version != VERSION {
        Failure::new("version_mismatch", "common.automation.versionMismatch").outcome()
    } else {
        match Box::pin(execute(request.command)).await {
            Ok(data) => Outcome::Ok { data },
            Err(error) => error.outcome(),
        }
    };
    Reply {
        version: VERSION,
        request_id: request.request_id,
        outcome,
    }
}

async fn execute(command: Operation) -> Result<Value, Failure> {
    match command {
        Operation::Health => Ok(json!({
            "connected": true, "protocolVersion": VERSION,
            "targets": [{"id": Platform::Codex, "launch": "optional"}],
        })),
        Operation::Platforms => Ok(json!([Platform::Codex])),
        Operation::List { platform: Platform::Codex } => {
            Ok(json!(accounts::list(Platform::Codex).await?))
        }
        Operation::Quota { platform: Platform::Codex, account_id, refresh } => {
            account_quota(&account_id, refresh).await
        }
        Operation::Switch { platform: Platform::Codex, account_id } => {
            switch_target(account_id, false).await
        }
        Operation::SwitchAndStart { platform: Platform::Codex, account_id } => {
            switch_target(account_id, true).await
        }
        Operation::CodexDefaultStatus => {
            let profile = codex_default_profile().await?;
            Ok(
                json!({"instanceId": profile.id, "boundAccountId": profile.bind_account_id,
                "running": profile.running, "launchMode": profile.launch_mode}),
            )
        }
        Operation::ApiMembers => Ok(json!(codex_local_access::configured_service_members()
            .await
            .map_err(Failure::host)?)),
        Operation::ApiAdd { account_ids } => {
            check_ids(&account_ids)?;
            let result = Box::pin(codex_local_access::append_local_access_accounts(
                account_ids,
            ))
            .await
            .map_err(Failure::host)?;
            if !result.added_account_ids.is_empty() {
                let _ = app()?.emit("codex-local-access-state-updated", ());
            }
            Ok(json!({
                "members": result.state.service_members,
                "addedAccountIds": result.added_account_ids,
                "skippedAccounts": result.skipped_accounts
            }))
        }
        Operation::ApiRemove { account_ids } => {
            check_ids(&account_ids)?;
            let (state, removed_ids) = Box::pin(codex_local_access::remove_local_access_members(
                &account_ids,
            ))
            .await
            .map_err(Failure::host)?;
            if !removed_ids.is_empty() {
                let _ = app()?.emit("codex-local-access-state-updated", ());
            }
            Ok(json!({ "members": state.service_members, "removedAccountIds": removed_ids }))
        }
        _ => Err(Failure::new("unsupported_target", "common.automation.operationFailed")),
    }
}

async fn account_quota(account_id: &str, refresh: bool) -> Result<Value, Failure> {
    let platform = Platform::Codex;
    check_id(account_id)?;
    if refresh {
        accounts::lookup(platform, account_id.to_owned(), |_| ()).await?;
        Box::pin(quotas::refresh(app()?, platform, account_id.to_owned())).await?;
    }
    let snapshot = accounts::lookup(platform, account_id.to_owned(), quotas::snapshot).await?;
    if refresh && snapshot.refresh_failed() {
        return Err(Failure::new(
            "quota_refresh_failed",
            "common.automation.quotaRefreshFailed",
        ));
    }
    Ok(json!({ "platform": platform, "accountId": account_id, "quota": snapshot }))
}

fn app() -> Result<AppHandle, Failure> {
    crate::get_app_handle()
        .cloned()
        .ok_or_else(|| Failure::new("host_unavailable", "common.automation.hostUnavailable"))
}

async fn codex_default_profile(
) -> Result<commands::codex_instance::CodexInstanceProfileView, Failure> {
    commands::codex_instance::codex_list_instances(Some(true))
        .await
        .map_err(Failure::host)?
        .into_iter()
        .find(|instance| instance.is_default)
        .ok_or_else(|| Failure::new("instance_not_found", "common.automation.operationFailed"))
}

async fn switch_target(account_id: String, launch: bool) -> Result<Value, Failure> {
    check_id(&account_id)?;
    let _guard = CODEX_SWITCH
        .try_lock()
        .map_err(|_| Failure::new("switch_busy", "common.automation.switchBusy"))?;
    accounts::lookup(Platform::Codex, account_id.clone(), |_| ()).await?;
    let mode = if launch {
        Some(
            blocking(|| {
                super::codex_instance::load_default_settings().map(|settings| settings.launch_mode)
            })
            .await?,
        )
    } else {
        None
    };
    Box::pin(commands::codex::switch_codex_account(
        app()?, account_id.clone(), None, None, Some(launch), Some(true), None, None,
    ))
    .await
    .map_err(Failure::host)?;
    let effect = match mode {
        Some(crate::models::InstanceLaunchMode::Cli) => "cli_launch_dispatched",
        Some(crate::models::InstanceLaunchMode::App) => "client_started",
        None => "client_credentials_applied",
    };
    Ok(json!({
        "platform": Platform::Codex,
        "accountId": account_id,
        "effect": effect,
        "warnings": []
    }))
}

#[cfg(test)]
mod desk_tests {
    use super::*;

    #[tokio::test]
    async fn automation_only_advertises_and_dispatches_codex() {
        assert_eq!(execute(Operation::Platforms).await.unwrap(), json!(["codex"]));
        let health = execute(Operation::Health).await.unwrap();
        assert_eq!(health["targets"], json!([{"id": "codex", "launch": "optional"}]));
        let result = execute(Operation::List { platform: Platform::Cursor }).await;
        assert_eq!(result.unwrap_err().code, "unsupported_target");
    }
}
