//! On-demand checks only. Never use the normalizing loaders or start a client here.
use super::{
    codex_config_format, codex_instance, codex_local_access as gateway, config, data_paths,
    desk_official_codex as official, instance_registry, process, web_report,
};
use crate::models::codex_local_access::CodexLocalAccessCollection;
use serde::{de::DeserializeOwned, Serialize};
use std::{fs, io::ErrorKind, path::Path};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BuildInfo {
    version: &'static str,
    platform: &'static str,
    arch: &'static str,
    path: String,
    sha256: String,
}

#[tauri::command]
pub(crate) async fn desk_build_info() -> Result<BuildInfo, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let exe = std::env::current_exe().map_err(|e| format!("无法定位当前应用：{e}"))?;
        let (_, sha256) = super::codex_session_manager::sha256_file(&exe)?;
        let path = exe
            .ancestors()
            .find(|p| p.extension().is_some_and(|ext| ext == "app"))
            .unwrap_or(&exe);
        Ok(BuildInfo {
            version: env!("CARGO_PKG_VERSION"),
            platform: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            path: path.display().to_string(),
            sha256,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Level {
    Ok,
    Info,
    Warning,
    Error,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Section {
    Data,
    Client,
    Instances,
    Api,
    Network,
}

#[derive(Debug, Serialize)]
pub(crate) struct Check {
    section: Section,
    level: Level,
    title: String,
    detail: String,
}

fn check(
    section: Section,
    level: Level,
    title: impl Into<String>,
    detail: impl Into<String>,
) -> Check {
    Check {
        section,
        level,
        title: title.into(),
        detail: detail.into(),
    }
}

// serde_json and TOML error messages can contain configuration values, including secrets.
fn read_config<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法检查配置文件（{e}）")),
        Ok(meta) if !meta.is_file() => return Err("路径不是普通文件，请核对位置或链接".into()),
        Ok(_) => {}
    }
    let bytes = fs::read(path).map_err(|e| format!("读取文件失败（{e}）"))?;
    serde_json::from_slice(&bytes).map(Some).map_err(|e| {
        format!(
            "配置格式异常，请检查第 {} 行、第 {} 列",
            e.line(),
            e.column()
        )
    })
}

fn directory_problem(dir: &Path) -> Option<String> {
    if !dir.is_absolute() {
        return Some("请使用绝对路径".into());
    }
    match fs::read_dir(dir) {
        Ok(_) => None,
        Err(e) if e.kind() == ErrorKind::NotFound => Some("目录不存在".into()),
        Err(e) => Some(format!("无法访问目录（{e}）")),
    }
}

fn client_configuration(home: &Path) -> Result<Option<toml_edit::Document>, String> {
    let path = home.join("config.toml");
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(m) if !m.is_file() => return Err("config.toml 不是普通文件，请核对路径或链接".into()),
        Err(e) => return Err(format!("无法检查 config.toml（{e}）")),
        Ok(_) => {}
    }
    let doc = codex_config_format::read_codex_config_doc(&path)
        .map_err(|_| "无法读取或解析 config.toml，请检查文件权限和 TOML 语法".to_string())?;
    if doc
        .get("model_provider")
        .is_some_and(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return Err("config.toml 的 model_provider 需要填写服务商名称".into());
    }
    if doc
        .get("model_providers")
        .is_some_and(|v| v.as_table_like().is_none())
    {
        return Err("config.toml 的 model_providers 必须为表".into());
    }
    Ok(Some(doc))
}

fn instances(root: &Path, default: &Path, report: &mut Vec<Check>) {
    let path = root.join(codex_instance::CODEX_INSTANCES_FILE);
    let Ok((store, _)) = instance_registry::read(&path, None) else {
        report.push(check(
            Section::Instances,
            Level::Error,
            "实例登记",
            "无法读取实例登记，请检查数据目录及实例库",
        ));
        return;
    };
    let check_workdir = |name: &str, workdir: Option<&str>, report: &mut Vec<Check>| {
        if let Some(dir) = workdir.filter(|s| !s.trim().is_empty()) {
            if let Some(reason) = directory_problem(Path::new(dir)) {
                report.push(check(
                    Section::Instances,
                    Level::Warning,
                    format!("{name} · 工作目录"),
                    format!("{reason} · {dir}"),
                ));
            }
        }
    };
    let before = report.len();
    check_workdir(
        "默认实例",
        store.default_settings.working_dir.as_deref(),
        report,
    );
    for profile in &store.instances {
        let dir = Path::new(&profile.user_data_dir);
        let issue = if data_paths::validate_instance_directory(dir, default).is_err() {
            Some("目录与默认实例重叠或路径不受支持".to_string())
        } else {
            directory_problem(dir)
        };
        if let Some(issue) = issue {
            report.push(check(
                Section::Instances,
                Level::Error,
                format!("{} · 实例目录", profile.name),
                format!("{issue} · {}", dir.display()),
            ));
        } else if let Err(error) = client_configuration(dir) {
            report.push(check(
                Section::Instances,
                Level::Error,
                format!("{} · 实例配置", profile.name),
                error,
            ));
        }
        check_workdir(&profile.name, profile.working_dir.as_deref(), report);
    }
    if before == report.len() {
        let count = store.instances.len();
        report.push(if count == 0 {
            check(
                Section::Instances,
                Level::Info,
                "多开实例",
                "未登记独立实例",
            )
        } else {
            check(
                Section::Instances,
                Level::Ok,
                "多开实例",
                format!("{count} 个实例目录可访问，已检查现有配置和工作目录"),
            )
        });
    }
}

fn port_check(
    section: Section,
    name: &str,
    host: &str,
    port: u16,
    actual: Option<u16>,
    enabled: bool,
) -> Check {
    let title = format!("{name} · {port}");
    if port == 0 {
        return check(section, Level::Error, title, "请选择 1 到 65535 之间的端口");
    }
    if let Some(active) = actual {
        if active != port {
            return check(
                section,
                Level::Warning,
                title,
                format!("实际监听 {active}，与配置端口不一致"),
            );
        }
        return if enabled {
            check(section, Level::Ok, title, "当前由本应用监听")
        } else {
            check(
                section,
                Level::Warning,
                title,
                "配置已关闭，但服务仍在监听，请核对运行状态",
            )
        };
    }
    match gateway::is_local_access_port_bindable(host, port) {
        Ok(false) => check(
            section,
            Level::Warning,
            title,
            "端口已被占用，请核对其他服务或更换端口",
        ),
        Ok(true) if enabled => check(
            section,
            Level::Warning,
            title,
            "已启用，尚未监听。启动中请稍后重新检查",
        ),
        Ok(true) => check(section, Level::Info, title, "服务已关闭，端口可用"),
        Err(e) => check(section, Level::Error, title, format!("无法检查端口（{e}）")),
    }
}

fn settings(root: &Path, report: &mut Vec<Check>) {
    let config = match read_config::<config::UserConfig>(&root.join(config::USER_CONFIG_FILE)) {
        Err(error) => {
            report.push(check(Section::Data, Level::Error, "CodexDock 配置", error));
            return;
        }
        Ok(Some(config)) => {
            report.push(check(
                Section::Data,
                Level::Ok,
                "CodexDock 配置",
                "config.json 可读取，格式有效",
            ));
            config
        }
        Ok(None) => {
            report.push(check(
                Section::Data,
                Level::Info,
                "CodexDock 配置",
                "尚未保存配置文件，检查当前运行设置",
            ));
            config::get_user_config()
        }
    };
    let manual = config.codex_app_path.trim();
    let path = if manual.is_empty() {
        process::detect_codex_exec_path()
    } else {
        Some(manual.into())
    };
    let title = "官方 Codex 启动路径";
    report.push(match path {
        Some(path) if process::validate_codex_app_path(&path.to_string_lossy()).is_ok() => check(
            Section::Client,
            Level::Ok,
            title,
            path.display().to_string(),
        ),
        Some(path) => check(
            Section::Client,
            Level::Warning,
            title,
            format!("请重新选择可启动的桌面应用 · {}", path.display()),
        ),
        None => check(
            Section::Client,
            Level::Info,
            title,
            "未检测到桌面应用。仅使用 CLI 时可忽略",
        ),
    });
    if config.ws_enabled {
        report.push(port_check(
            Section::Network,
            "管理 WebSocket",
            "127.0.0.1",
            config.ws_port,
            config::get_actual_port(),
            true,
        ));
    }
    if config.report_enabled {
        report.push(port_check(
            Section::Network,
            "网页额度报表",
            "127.0.0.1",
            config.report_port,
            web_report::get_actual_port(),
            true,
        ));
    }
}

fn service_status(
    service: &CodexLocalAccessCollection,
    actual: Option<u16>,
    report: &mut Vec<Check>,
) {
    report.push(port_check(
        Section::Api,
        "API 服务",
        gateway::bind_host_for_collection(service),
        service.port,
        actual,
        service.enabled,
    ));
    if !service.enabled {
        return;
    }
    let Some(key) = service
        .api_keys
        .iter()
        .find(|k| k.enabled && !k.key.trim().is_empty() && k.key == service.api_key)
    else {
        report.push(check(
            Section::Api,
            Level::Error,
            "客户端 Key",
            "当前服务密钥不可用，请在「客户端 Key」中启用并选择密钥",
        ));
        return;
    };
    if key.provider_gateway.is_none()
        && !key
            .model_routing
            .as_ref()
            .is_some_and(|routing| !routing.routes.is_empty())
        && gateway::native_scoped_account_ids(service, Some(key)).is_empty()
    {
        report.push(check(
            Section::Api,
            Level::Warning,
            "API 账号池",
            "当前客户端 Key 未配置供应商路由，账号池为空或成员均已暂停",
        ));
    }
}

fn connection(
    home: &Path,
    file: &Path,
    service: Option<&CodexLocalAccessCollection>,
    actual: Option<u16>,
) -> Check {
    let title = "官方 Codex 接入";
    let result = |level, text| check(Section::Api, level, title, text);
    let doc = match client_configuration(home) {
        Ok(doc) => doc,
        Err(reason) => return check(Section::Client, Level::Error, "官方 Codex 配置", reason),
    };
    let selected = doc
        .as_ref()
        .and_then(|d| d.get("model_provider"))
        .and_then(|v| v.as_str());
    let mode = if selected == Some(gateway::CODEX_LOCAL_ACCESS_RUNTIME_PROVIDER_ID) {
        if doc
            .as_ref()
            .is_some_and(|d| gateway::running_instance_gateway_matches(home, d))
        {
            return result(
                Level::Info,
                "当前使用实例专属网关，端口和密钥与运行中的实例匹配",
            );
        }
        let profile = gateway::inspect_local_access_profile_attachment(home, service);
        if profile.error.is_some() || !profile.config_attached || !profile.auth_attached {
            return result(
                Level::Warning,
                "本机 API 的配置或登录不匹配，请核对切换状态与恢复记录",
            );
        }
        "已配置 API 切换，服务地址和配置密钥与当前库匹配"
    } else {
        match official::inspect_connection(home, file, service) {
            Err(_) => {
                return result(
                    Level::Error,
                    "接入条目或恢复记录异常，请在 API 服务中核对，未改动原配置",
                )
            }
            Ok((_, true)) => {
                return result(
                    Level::Warning,
                    "已有接入记录与当前配置不一致，请更新接入或恢复",
                )
            }
            Ok((false, false)) => {
                return result(Level::Info, "当前未接入 CodexDock，可继续使用原服务商")
            }
            Ok((true, false)) => "已配置原窗口接入，服务商与当前库匹配",
        }
    };
    if service.is_some_and(|s| s.enabled && actual == Some(s.port)) {
        result(Level::Ok, mode)
    } else {
        result(
            Level::Warning,
            "官方客户端指向本机 API，但网关未就绪。请启用服务或恢复原配置",
        )
    }
}

fn inspect(root: &Path, home: &Path, actual: Option<u16>) -> Vec<Check> {
    let mut report = Vec::new();
    if let Some(reason) = directory_problem(root) {
        report.push(check(
            Section::Data,
            Level::Error,
            "数据目录",
            format!("{reason} · {}", root.display()),
        ));
        return report;
    }
    report.push(check(
        Section::Data,
        Level::Ok,
        "数据目录",
        root.display().to_string(),
    ));
    settings(root, &mut report);
    let file = root.join(gateway::CODEX_LOCAL_ACCESS_FILE);
    let service = match read_config::<CodexLocalAccessCollection>(&file) {
        Ok(Some(mut service)) => {
            // Resolve named scopes in this read-only snapshot, as the gateway does.
            gateway::apply_named_account_pool_scopes(&mut service);
            service_status(&service, actual, &mut report);
            Some(service)
        }
        Ok(None) => {
            report.push(check(
                Section::Api,
                if actual.is_some() {
                    Level::Warning
                } else {
                    Level::Info
                },
                "API 服务",
                "未找到本机服务配置",
            ));
            None
        }
        Err(error) => {
            report.push(check(Section::Api, Level::Error, "API 服务配置", error));
            None
        }
    };
    if let Some(reason) = directory_problem(home) {
        if !home.try_exists().is_ok_and(|exists| !exists) {
            report.push(check(
                Section::Client,
                Level::Error,
                "官方 Codex 目录",
                format!("{reason} · {}", home.display()),
            ));
        } else {
            report.push(check(
                Section::Client,
                Level::Info,
                "官方 Codex 目录",
                "目录尚未创建，请先启动官方客户端",
            ));
        }
    } else {
        report.push(connection(home, &file, service.as_ref(), actual));
    }
    instances(root, home, &mut report);
    report
}

#[tauri::command]
pub(crate) async fn desk_check_configuration() -> Result<Vec<Check>, String> {
    let actual = gateway::running_gateway_port().await;
    tauri::async_runtime::spawn_blocking(move || {
        let root = data_paths::resolve_data_dir()?;
        let home = data_paths::default_codex_home();
        Ok(inspect(&root, &home, actual))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::net::TcpListener;
    use tempfile::tempdir;

    #[test]
    fn desk_health_port_checks_ignore_our_listener_and_flag_conflicts() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let probe = |actual, enabled| {
            port_check(Section::Api, "API", "127.0.0.1", port, actual, enabled).level
        };
        assert_eq!(probe(None, false), Level::Warning);
        assert_eq!(probe(Some(port), true), Level::Ok);
        assert_eq!(probe(Some(port), false), Level::Warning);
        assert_eq!(probe(Some(port - 1), true), Level::Warning);
        drop(listener);
        assert_eq!(probe(None, false), Level::Info);
        assert_eq!(probe(None, true), Level::Warning);
    }

    #[test]
    fn desk_health_inspection_does_not_repair_or_expose_malformed_files() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("library");
        let home = tmp.path().join("official");
        let dir = tmp.path().join("second");
        for d in [&home, &dir, &root] {
            fs::create_dir(d).unwrap();
        }
        let registry = json!({"instances":[
            {"id":"a","name":"A","userDataDir":dir,"workingDir":tmp.path().join("gone"),"extraArgs":"","createdAt":123},
            {"id":"b","name":"B","userDataDir":tmp.path().join("lost"),"extraArgs":"","createdAt":123}
        ]});
        let files = [
            (
                root.join(codex_instance::CODEX_INSTANCES_FILE),
                registry.to_string(),
            ),
            (
                root.join(config::USER_CONFIG_FILE),
                r#"{"ws_port":"private-field"}"#.into(),
            ),
            (
                root.join(gateway::CODEX_LOCAL_ACCESS_FILE),
                r#"{"apiKey":"private-field","enabled":6}"#.into(),
            ),
            (
                home.join("config.toml"),
                "model_provider = 'private-field".into(),
            ),
            (dir.join("config.toml"), "model_provider = 3".into()),
        ];
        for (path, data) in &files {
            fs::write(path, data).unwrap();
        }
        let report = inspect(&root, &home, None);
        for title in [
            "CodexDock 配置",
            "API 服务配置",
            "官方 Codex 配置",
            "A · 实例配置",
            "A · 工作目录",
            "B · 实例目录",
        ] {
            assert!(
                report.iter().any(|item| item.title == title
                    && matches!(item.level, Level::Warning | Level::Error)),
                "{title}: {report:?}"
            );
        }
        assert!(!serde_json::to_string(&report)
            .unwrap()
            .contains("private-field"));
        for (path, data) in &files {
            assert_eq!(&fs::read_to_string(path).unwrap(), data);
        }
        assert_eq!(fs::read_dir(root).unwrap().count(), 3);
        assert_eq!(fs::read_dir(home).unwrap().count(), 1);
        assert!(!tmp.path().join("lost").exists());
    }

    #[test]
    fn desk_health_checks_the_selected_key_and_its_active_members() {
        let provider =
            json!({"baseUrl":"http://127.0.0.1:1111","apiKey":"test","upstreamModel":"test"});
        let mut config = json!({
            "port":54201, "enabled":true, "apiKey":"selected", "accountIds":["other"],
            "createdAt":1, "updatedAt":1,
            "apiKeys":[
                {"id":"a","label":"primary","key":"selected","accountPoolId":"pool"},
                {"id":"b","label":"other","key":"disabled","enabled":false,"providerGateway":provider}
            ],
            "accountPools":[{"id":"pool","label":"named","accountIds":[]}]
        });
        let lacks_route = |config: &serde_json::Value| {
            let mut service: CodexLocalAccessCollection =
                serde_json::from_value(config.clone()).unwrap();
            gateway::apply_named_account_pool_scopes(&mut service);
            let mut report = Vec::new();
            service_status(&service, Some(service.port), &mut report);
            report
                .iter()
                .any(|row| row.title == "API 账号池" && row.level == Level::Warning)
        };
        assert!(lacks_route(&config));
        config["accountPools"][0]["accountIds"] = json!(["member"]);
        assert!(!lacks_route(&config));
        config["pausedAccountIds"] = json!(["member"]);
        assert!(lacks_route(&config));
        config["apiKeys"][0]["providerGateway"] = provider.clone();
        assert!(!lacks_route(&config));
        config["apiKeys"][0]["providerGateway"] = json!(null);
        config["apiKeys"][0]["modelRouting"] = json!({
            "defaultRoute":"p","failurePolicy":"stop",
            "routes":[{"id":"p","namespace":"p","providerAccountId":"member","providerGateway":provider}]
        });
        assert!(!lacks_route(&config));
    }

    #[test]
    fn desk_health_detects_missing_key_and_orphaned_connection() {
        let tmp = tempdir().unwrap();
        let home = tmp.path();
        let file = home.join("api.json");
        let service: CodexLocalAccessCollection = serde_json::from_value(json!({
            "port":54201, "enabled":true, "apiKey":"private-field", "accountIds":["acct"], "createdAt":1, "updatedAt":1
        })).unwrap();
        assert_eq!(
            connection(home, &file, Some(&service), None).level,
            Level::Info
        );
        assert_eq!(fs::read_dir(home).unwrap().count(), 0);
        let mut report = Vec::new();
        service_status(&service, Some(service.port), &mut report);
        assert!(report
            .iter()
            .any(|row| row.title == "客户端 Key" && row.level == Level::Error));
        let managed = "model_provider = 'codexdock'\n";
        fs::write(home.join("config.toml"), managed).unwrap();
        assert_eq!(
            connection(home, &file, Some(&service), Some(service.port)).level,
            Level::Error
        );
        assert_eq!(
            connection(home, &file, Some(&service), None).level,
            Level::Error
        );
        assert_eq!(
            fs::read_to_string(home.join("config.toml")).unwrap(),
            managed
        );
    }
}
