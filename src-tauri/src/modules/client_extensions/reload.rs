//! Reload only the running Codex backends belonging to an edited profile.
//! Opening another app-server would acknowledge the RPC but leave the user's threads unchanged.

use crate::modules::{codex_app_injection, codex_cli_daemon, logger, process};
use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::PathBuf, time::Duration};
use tokio::time::timeout;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReloadKind {
    Mcp,
    Skills,
}

impl ReloadKind {
    pub(crate) fn request(self) -> Value {
        match self {
            Self::Mcp => json!({"method":"config/mcpServer/reload"}),
            Self::Skills => json!({"method":"skills/list","params":{"forceReload":true,"cwds":[]}}),
        }
    }

    pub(crate) fn accepted(self, result: &Value) -> bool {
        match self {
            Self::Mcp => result.is_object(),
            Self::Skills => result["data"].as_array().is_some_and(|rows| {
                !rows.is_empty()
                    && rows.iter().all(|row| {
                        row["skills"].is_array()
                            && row["errors"].as_array().is_some_and(Vec::is_empty)
                    })
            }),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ReloadState {
    Absent,
    Unavailable,
    Accepted,
    Failed,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReloadResult {
    target_id: String,
    desktop: ReloadState,
    cli: ReloadState,
}

struct Profile {
    id: String,
    home: PathBuf,
    pid: Option<u32>,
}

// The frontend passes IDs, never a socket address, path or executable.
fn profiles(ids: BTreeSet<String>) -> Result<Vec<Profile>, String> {
    let targets = super::discover_targets()?;
    let processes = process::collect_codex_process_entries();
    ids.into_iter()
        .map(|id| {
            let target = targets
                .iter()
                .find(|target| target.target_id == id)
                .ok_or_else(|| format!("未找到 CodexDock 实例：{id}"))?;
            let config = target.mcp_config_path.as_deref().ok_or("MCP path")?;
            let home = std::path::Path::new(config).parent().ok_or("Codex home")?;
            let pid = process::resolve_codex_pid_from_entries(None, home.to_str(), &processes);
            Ok(Profile {
                id,
                home: home.to_path_buf(),
                pid,
            })
        })
        .collect()
}

async fn bounded(request: impl std::future::Future<Output = ReloadState>) -> ReloadState {
    timeout(Duration::from_secs(6), request)
        .await
        .unwrap_or(ReloadState::Failed)
}

pub async fn reload(
    kind: ReloadKind,
    target_ids: BTreeSet<String>,
) -> Result<Vec<ReloadResult>, String> {
    if target_ids.is_empty() {
        return Ok(vec![]);
    }
    let profiles = timeout(
        Duration::from_secs(4),
        tauri::async_runtime::spawn_blocking(move || profiles(target_ids)),
    )
    .await
    .map_err(|_| "profile timeout")?
    .map_err(|e| e.to_string())??;
    Ok(stream::iter(profiles)
        .map(|profile| async move {
            let (desktop, cli) = tokio::join!(
                bounded(codex_app_injection::reload_extensions(profile.pid, kind)),
                bounded(codex_cli_daemon::reload_extensions(&profile.home, kind))
            );
            let detail = format!(
                "[Extensions] reload {:?} target={} desktop={:?} cli={:?}",
                kind, profile.id, desktop, cli
            );
            if desktop == ReloadState::Failed || cli == ReloadState::Failed {
                logger::log_warn(&detail);
            } else {
                logger::log_info(&detail);
            }
            ReloadResult {
                target_id: profile.id,
                desktop,
                cli,
            }
        })
        .buffer_unordered(4)
        .collect()
        .await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reload_rpc_distinguishes_acknowledgements_from_errors_or_empty_responses() {
        assert_eq!(
            ReloadKind::Mcp.request(),
            json!({"method":"config/mcpServer/reload"})
        );
        assert!(ReloadKind::Mcp.accepted(&json!({})));
        assert!(!ReloadKind::Mcp.accepted(&Value::Null));
        assert_eq!(ReloadKind::Skills.request()["params"]["forceReload"], true);
        assert!(!ReloadKind::Skills.accepted(&json!({"data":[]})));
        assert!(!ReloadKind::Skills.accepted(&json!({"data":[{"errors":["bad"],"skills":[]}]})));
        assert!(ReloadKind::Skills.accepted(&json!({"data":[{"errors":[],"skills":[]}]})));
    }
}
