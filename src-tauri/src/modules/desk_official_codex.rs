//! The lightweight provider connection leaves the desktop and login running.
//! The standard API switch uses the upstream takeover backup for the same profile.
use super::{atomic_write::replace_private_string_if_matches, codex_local_access};
use serde::{Deserialize, Serialize};
use std::{fs, io::ErrorKind, path::Path, process::Command, sync::Mutex};
use toml_edit::{value, Array, Document, Item, Table, Value};

pub(crate) const PROVIDER: &str = "codexdock";
const RECOVERY: &str = ".codexdock-provider-backup.json";
// Pass the file and URL as positional arguments, never as shell source. Read
// a single generation and fail closed if the listener moved or stopped.
const HELPER: &str = "/bin/sh";
const READ_KEY: &str = r#"set -eu
data=$(/bin/cat "$1")
field() { printf '%s' "$data" | /usr/bin/plutil -extract "$1" raw -o - -; }
[ "$(field enabled)" = true ] || exit 1
port=$(field port)
[ "$2" = "http://127.0.0.1:$port/v1" ] || [ "$2" = "http://localhost:$port/v1" ] || exit 1
/usr/sbin/lsof -nP -a -c codex-desk -iTCP:"$port" -sTCP:LISTEN -t >/dev/null
field apiKey"#;
static ACCESS: Mutex<()> = Mutex::new(());

#[derive(Serialize, Debug, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    takeover: bool,
    connected: bool,
    can_restore: bool,
    needs_update: bool,
}

#[derive(Serialize, Deserialize, PartialEq)]
struct Endpoint {
    url: String,
    key_file: String,
    // None reproduces the 0.1 provider exactly for ownership checks and restoration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    supports_websockets: Option<bool>,
}

impl Endpoint {
    fn local(url: String, supports_websockets: bool) -> Result<Self, String> {
        let path = codex_local_access::local_access_file_path()?;
        if !path.is_absolute() {
            return Err("API 服务数据目录必须是绝对路径".into());
        }
        Ok(Self {
            url,
            supports_websockets: Some(supports_websockets),
            key_file: path
                .into_os_string()
                .into_string()
                .map_err(|_| "API 服务路径无法写入 TOML")?,
        })
    }

    fn helper_args(&self) -> [&str; 5] {
        ["-c", READ_KEY, "codexdock", &self.key_file, &self.url]
    }

    fn verify_key(&self, key: &str) -> Result<(), String> {
        let output = Command::new(HELPER)
            .args(self.helper_args())
            .output()
            .map_err(|e| format!("无法执行系统密钥读取工具：{e}"))?;
        if !output.status.success()
            || key.is_empty()
            || output.stdout.trim_ascii() != key.as_bytes()
        {
            return Err("无法从当前数据目录读取正在使用的 API 密钥，请检查 API 服务后重试".into());
        }
        Ok(())
    }

    fn provider(&self) -> Table {
        let mut provider = Table::new();
        provider["name"] = value("CodexDock");
        provider["base_url"] = value(&self.url);
        provider["wire_api"] = value("responses");
        provider["requires_openai_auth"] = value(false);
        if let Some(enabled) = self.supports_websockets {
            provider["supports_websockets"] = value(enabled);
            codex_local_access::apply_local_access_client_retry_policy(&mut provider, enabled);
        }
        let mut auth = Table::new();
        auth["command"] = value(HELPER);
        let args: Array = self.helper_args().into_iter().collect();
        auth["args"] = value(args);
        provider["auth"] = Item::Table(auth);
        provider
    }
}

// Save only the original selector and the endpoint we own. A copy of the
// complete config could contain other providers' credentials or stale settings.
#[derive(Serialize, Deserialize)]
struct Recovery {
    previous: Option<String>,
    existed: bool,
    endpoint: Endpoint,
}

enum Action {
    Status(Option<Endpoint>),
    Connect(Endpoint),
    Restore,
}

fn read_file(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法检查 {}：{e}", path.display())),
        Ok(meta) if !meta.is_file() => {
            return Err(format!("{} 不是普通文件，已停止操作", path.display()))
        }
        Ok(_) => {}
    }
    fs::read_to_string(path)
        .map(Some)
        .map_err(|e| format!("无法读取 {}：{e}", path.display()))
}

fn replace(path: &Path, before: Option<&str>, after: Option<&str>) -> Result<(), String> {
    if !replace_private_string_if_matches(path, before, after)? {
        return Err(format!("{} 已被其他程序更改，请重新读取", path.display()));
    }
    Ok(())
}

fn set_selector(doc: &mut Document, mut selection: Value) {
    if let Some(Item::Value(current)) = doc.get_mut("model_provider") {
        *selection.decor_mut() = current.decor().clone();
        *current = selection;
    } else {
        doc["model_provider"] = Item::Value(selection);
    }
}

fn provider_text(provider: &Table) -> String {
    // Include nested auth fields, not just the direct values of the table.
    let mut doc = Document::new();
    doc[PROVIDER] = Item::Table(provider.clone());
    doc.to_string().trim().to_string()
}

fn change(home: &Path, action: Action) -> Result<Status, String> {
    let _guard = ACCESS.lock().map_err(|e| e.to_string())?;
    match fs::symlink_metadata(home) {
        Ok(meta) if !meta.is_dir() => return Err(format!("{} 不是普通目录，已停止操作", home.display())),
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(format!("无法检查 {}：{e}", home.display())),
        _ => {}
    }
    let config_path = home.join("config.toml");
    let backup_path = home.join(RECOVERY);
    let source = read_file(&config_path)?;
    let saved = read_file(&backup_path)?;
    let recovery: Option<Recovery> = saved
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| "CodexDock 恢复记录已损坏，未修改官方配置")?;
    let mut doc = match &source {
        Some(text) => text
            .parse::<Document>()
            .map_err(|_| "无法解析官方 Codex 的 config.toml，请检查 TOML 语法")?,
        None => Document::new(),
    };
    let selected = match doc.get("model_provider") {
        Some(Item::Value(Value::String(v))) => Some(v),
        Some(_) => return Err("官方配置的 model_provider 必须是字符串".into()),
        None => None,
    };
    let connected = selected.is_some_and(|v| v.value() == PROVIDER);
    let providers = doc
        .get("model_providers")
        .map(|v| {
            v.as_table()
                .ok_or("官方配置的 model_providers 需要使用标准 TOML 表")
        })
        .transpose()?;
    let managed = providers.and_then(|p| p.get(PROVIDER));
    match (&recovery, managed) {
        (None, Some(_)) => return Err("官方配置已有名为 codexdock 的服务商，无法覆盖".into()),
        (None, None) if connected => {
            return Err("官方配置已选择 codexdock，但找不到恢复记录".into())
        }
        (Some(old), Some(item))
            if item.as_table().map(provider_text)
                != Some(provider_text(&old.endpoint.provider())) =>
        {
            return Err("官方配置中的 codexdock 服务商已被手动修改，已停止覆盖或删除".into());
        }
        _ => {}
    }

    let had_provider = managed.is_some();
    match action {
        Action::Status(active) => Ok(Status {
            takeover: false,
            connected,
            can_restore: recovery.is_some(),
            needs_update: recovery.is_some_and(|old| {
                !connected || managed.is_none() || active.is_some_and(|ep| ep != old.endpoint)
            }),
        }),
        Action::Connect(endpoint) => {
            let record = Recovery {
                previous: if connected {
                    recovery.as_ref().and_then(|old| old.previous.clone())
                } else {
                    selected.map(|v| v.display_repr().into_owned())
                },
                existed: recovery.map_or(source.is_some(), |old| old.existed),
                endpoint,
            };
            set_selector(&mut doc, Value::from(PROVIDER));
            if !doc.contains_key("model_providers") {
                let mut providers = Table::new();
                providers.set_implicit(true);
                doc["model_providers"] = Item::Table(providers);
            }
            doc["model_providers"][PROVIDER] = Item::Table(record.endpoint.provider());
            let next = doc.to_string();
            let backup = serde_json::to_string(&record).map_err(|e| e.to_string())?;
            replace(&backup_path, saved.as_deref(), Some(&backup))?;
            if let Err(e) = replace(&config_path, source.as_deref(), Some(&next)) {
                replace(&backup_path, Some(&backup), saved.as_deref())
                    .map_err(|rollback| format!("{e}；恢复记录回滚失败，{rollback}"))?;
                return Err(e);
            }
            Ok(Status {
                takeover: false,
                connected: true,
                can_restore: true,
                needs_update: false,
            })
        }
        Action::Restore => {
            let old = recovery.ok_or("没有可恢复的 CodexDock 接入记录")?;
            if connected {
                if let Some(raw) = old.previous {
                    let previous = raw
                        .parse::<Value>()
                        .ok()
                        .filter(|v| v.is_str() && v.as_str() != Some(PROVIDER))
                        .ok_or("原服务商记录无效，未修改官方配置")?;
                    set_selector(&mut doc, previous);
                } else {
                    doc.remove("model_provider");
                }
            }
            if let Some(providers) = doc.get_mut("model_providers").and_then(Item::as_table_mut) {
                providers.remove(PROVIDER);
            }
            let next = doc.to_string();
            if connected || had_provider {
                let replacement = (old.existed || !next.is_empty()).then_some(next.as_str());
                replace(&config_path, source.as_deref(), replacement)?;
            }
            replace(&backup_path, saved.as_deref(), None)
                .map_err(|e| format!("官方配置已恢复，清理恢复记录失败，请重试。{e}"))?;
            Ok(Status {
                takeover: false,
                connected: false,
                can_restore: false,
                needs_update: false,
            })
        }
    }
}

/// Inspect a registered endpoint without executing the auth helper or creating a data directory.
pub(crate) fn inspect_connection(
    home: &Path,
    key_file: &Path,
    service: Option<&crate::models::codex_local_access::CodexLocalAccessCollection>,
) -> Result<(bool, bool), String> {
    let active = service.map(|collection| Endpoint {
        url: codex_local_access::build_collection_base_url(collection),
        key_file: key_file.to_string_lossy().into_owned(),
        supports_websockets: Some(codex_local_access::profile_api_key_supports_websockets(
            collection, &collection.api_key,
        )),
    });
    let status = change(home, Action::Status(active))?;
    Ok((status.connected, status.needs_update))
}

async fn run(action: Action, key: Option<String>) -> Result<Status, String> {
    if !cfg!(target_os = "macos") {
        return Err("接入本机官方 Codex 目前仅支持 macOS".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        if let (Action::Connect(endpoint), Some(key)) = (&action, key) {
            endpoint.verify_key(&key)?;
        }
        let home = super::codex_account::get_codex_home();
        let _lease = match action {
            Action::Status(_) => None,
            _ => Some(super::codex_account::try_acquire_profile_mutation_lease(
                &home, "desk-official-codex",
            )?),
        };
        let (takeover, can_restore) = codex_local_access::official_takeover_status(&home)?;
        if !takeover {
            return change(&home, action);
        }
        match action {
            Action::Status(_) => Ok(Status {
                takeover,
                connected: true,
                can_restore,
                needs_update: false,
            }),
            Action::Connect(_) => Err("默认实例已切换到 API 服务，请先恢复".into()),
            Action::Restore => {
                codex_local_access::restore_official_takeover(&home)?;
                // A lightweight connection may have preceded the standard switch.
                let result = if read_file(&home.join(RECOVERY))?.is_some() {
                    change(&home, Action::Restore)
                        .map_err(|e| format!("已恢复 API 切换前的配置，移除先前接入失败：{e}"))
                } else {
                    change(&home, Action::Status(None))
                };
                codex_local_access::emit_local_access_state_updated();
                result
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn desk_official_codex_status() -> Result<Status, String> {
    // A disabled key must not block restoration of an existing connection.
    let endpoint = match codex_local_access::official_codex_connection().await {
        Some((url, Some(_), ws)) => Some(Endpoint::local(url, ws)?),
        _ => None,
    };
    run(Action::Status(endpoint), None).await
}

#[tauri::command]
pub(crate) async fn desk_connect_official_codex() -> Result<Status, String> {
    let (url, key, ws) = codex_local_access::official_codex_connection()
        .await.ok_or("请先启动 API 服务")?;
    let key = key.ok_or("请先在 API 服务中启用密钥")?;
    run(Action::Connect(Endpoint::local(url, ws)?), Some(key)).await
}

#[tauri::command]
pub(crate) async fn desk_restore_official_codex() -> Result<Status, String> {
    run(Action::Restore, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn local(port: u16) -> Endpoint {
        Endpoint {
            url: format!("http://127.0.0.1:{port}/v1"),
            key_file: "/tmp/CodexDock test/codex_local_access.json".into(),
            supports_websockets: Some(true),
        }
    }

    #[test]
    fn status_is_read_only_and_a_missing_file_round_trips() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join(".codex");
        assert!(
            !change(&home, Action::Status(Some(local(8080))))
                .unwrap()
                .can_restore
        );
        assert!(!home.exists());
        change(&home, Action::Connect(local(8080))).unwrap();
        let actual = change(&home, Action::Status(None)).unwrap();
        assert!(actual.connected && actual.can_restore && !actual.needs_update);
        change(&home, Action::Restore).unwrap();
        assert!(!home.join("config.toml").exists());
        assert!(!home.join(RECOVERY).exists());
    }

    #[test]
    fn port_update_preserves_login_previous_provider_and_subsequent_edits() {
        let dir = TempDir::new().unwrap();
        let home = dir.path();
        let config = home.join("config.toml");
        let original = "# user\nmodel_provider = 'custom' # keep\nmodel = \"mine\"\n\n[model_providers.custom]\nname = 'old'\nenv_key = 'PRIVATE_KEY'\n\n[mcp_servers.example]\ncommand = 'test'\n";
        fs::write(&config, original).unwrap();
        fs::write(home.join("auth.json"), "unchanged").unwrap();
        change(home, Action::Connect(local(5000))).unwrap();
        assert!(!fs::read_to_string(home.join(RECOVERY))
            .unwrap()
            .contains("PRIVATE_KEY"));
        assert!(
            change(home, Action::Status(Some(local(5001))))
                .unwrap()
                .needs_update
        );
        change(home, Action::Connect(local(5001))).unwrap();
        assert!(
            !change(home, Action::Status(Some(local(5001))))
                .unwrap()
                .needs_update
        );
        let current = fs::read_to_string(&config).unwrap();
        assert!(current.contains("127.0.0.1:5001/v1"));
        let appended = "\n[projects.'/tmp/demo']\ntrust_level = \"trusted\"\n";
        fs::write(&config, current + appended).unwrap();
        change(home, Action::Restore).unwrap();
        assert_eq!(
            fs::read_to_string(&config).unwrap(),
            original.to_string() + appended
        );
        assert_eq!(
            fs::read_to_string(home.join("auth.json")).unwrap(),
            "unchanged"
        );
    }

    #[test]
    fn legacy_connection_requires_explicit_upgrade_and_tracks_transport() {
        let dir = TempDir::new().unwrap();
        let home = dir.path();
        let file = home.join("config.toml");
        let mut old = local(8080);
        old.supports_websockets = None;
        change(home, Action::Connect(old)).unwrap();
        let before = fs::read_to_string(&file).unwrap();
        assert!(!before.contains("supports_websockets"));
        assert!(change(home, Action::Status(Some(local(8080)))).unwrap().needs_update);
        assert_eq!(fs::read_to_string(&file).unwrap(), before);
        change(home, Action::Connect(local(8080))).unwrap();
        let next = fs::read_to_string(&file).unwrap();
        assert!(next.contains("supports_websockets = true"));
        assert!(next.contains("stream_max_retries") && next.contains("request_max_retries"));
        let http = || Endpoint { supports_websockets: Some(false), ..local(8080) };
        assert!(change(home, Action::Status(Some(http()))).unwrap().needs_update);
        change(home, Action::Connect(http())).unwrap();
        assert!(fs::read_to_string(&file).unwrap().contains("supports_websockets = false"));
        change(home, Action::Restore).unwrap();
        assert!(!file.exists());
    }

    #[test]
    fn manual_provider_selection_wins_on_restore() {
        let dir = TempDir::new().unwrap();
        let home = dir.path();
        let file = home.join("config.toml");
        fs::write(&file, "model = 'mine'\n").unwrap();
        change(home, Action::Connect(local(8080))).unwrap();
        let next = fs::read_to_string(&file).unwrap().replace(
            "model_provider = \"codexdock\"",
            "model_provider = \"openai\"",
        );
        fs::write(&file, next).unwrap();
        let status = change(home, Action::Status(None)).unwrap();
        assert!(status.needs_update && !status.connected);
        change(home, Action::Restore).unwrap();
        assert_eq!(
            fs::read_to_string(file).unwrap(),
            "model = 'mine'\nmodel_provider = \"openai\"\n"
        );
    }

    #[test]
    fn refuses_collisions_invalid_toml_and_changes_to_managed_auth() {
        let dir = TempDir::new().unwrap();
        let home = dir.path();
        let file = home.join("config.toml");
        for text in [
            "[model_providers.codexdock]\nname='mine'\n",
            "model = [",
            "model_provider = 12",
        ] {
            fs::write(&file, text).unwrap();
            assert!(change(home, Action::Connect(local(8080))).is_err());
            assert_eq!(fs::read_to_string(&file).unwrap(), text);
            assert!(!home.join(RECOVERY).exists());
        }
        fs::write(&file, "model = 'mine'\n").unwrap();
        change(home, Action::Connect(local(8080))).unwrap();
        let edited = fs::read_to_string(&file)
            .unwrap()
            .replace(HELPER, "/custom/tool");
        fs::write(&file, &edited).unwrap();
        assert!(change(home, Action::Restore).is_err());
        assert!(change(home, Action::Connect(local(8081))).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), edited);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links_and_stale_snapshots() {
        let dir = TempDir::new().unwrap();
        let other = dir.path().join("target");
        fs::write(&other, "model = 'changed'\n").unwrap();
        assert!(replace(&other, Some("model = 'old'\n"), None).is_err());
        std::os::unix::fs::symlink(&other, dir.path().join("config.toml")).unwrap();
        assert!(change(dir.path(), Action::Connect(local(8080))).is_err());
        assert_eq!(fs::read_to_string(other).unwrap(), "model = 'changed'\n");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn helper_rejects_disabled_or_moved_gateway() {
        let dir = tempfile::Builder::new()
            .prefix("test gateway ")
            .tempdir()
            .unwrap();
        let path = dir.path().join("codex_local_access.json");
        let mut endpoint = local(8080);
        endpoint.key_file = path.to_str().unwrap().into();
        for json in [
            r#"{"apiKey":"fake-secret","enabled":false,"port":8080}"#,
            r#"{"apiKey":"fake-secret","enabled":true,"port":8081}"#,
        ] {
            fs::write(&path, json).unwrap();
            assert!(endpoint.verify_key("fake-secret").is_err());
        }
        assert!(!provider_text(&endpoint.provider()).contains("fake-secret"));
    }
}
