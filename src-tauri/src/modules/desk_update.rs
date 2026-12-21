//! Only the main window can request an update. Downloaded bytes stay in Rust,
//! and only a successful signature check can create an installable resource.
use super::{
    codex_local_access as gateway, codex_native_api::desk_live, linux_updater, update_checker,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::Signature;
use serde::Serialize;
use std::{sync::Arc, time::Duration};
use tauri::{ipc::Channel, Manager, Resource, ResourceId, Webview};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

#[cfg(target_os = "macos")]
mod macos;

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum UpdateCheck {
    Current,
    Manual {
        reason: &'static str,
        kind: &'static str,
    },
    Available {
        version: String,
        notes: Option<String>,
        rid: ResourceId,
    },
}

struct VerifiedUpdate {
    release: Arc<Update>,
    bytes: Vec<u8>,
    source_rid: ResourceId,
}

impl Resource for VerifiedUpdate {}

fn require_main(webview: &Webview) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("请在 CodexDock 主窗口中更新".into());
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct ManualUpdateReason {
    reason: &'static str,
    kind: &'static str,
}

fn manual_update(reason: &'static str) -> ManualUpdateReason {
    ManualUpdateReason {
        reason,
        kind: "unsupported",
    }
}

fn installation_target() -> Result<String, ManualUpdateReason> {
    if cfg!(debug_assertions) {
        return Err(manual_update("开发版请从发布页下载正式安装包"));
    }
    let info = linux_updater::get_update_runtime_info();
    #[cfg(target_os = "macos")]
    {
        if super::desk_versions::uses_custom_profile() {
            return Err(manual_update(
                "当前使用自定义运行环境，请从发布页手动更新并使用相同环境启动",
            ));
        }
        let exe = std::env::current_exe()
            .map_err(|_| manual_update("无法定位当前应用"))?;
        if info.macos_translocated || crate::commands::update::macos_update_bundle(&exe).is_none() {
            return Err(manual_update(
                "请将 CodexDock.app 移至“应用程序”后重新打开，再检查更新",
            ));
        }
    }
    #[cfg(target_os = "windows")]
    {
        use tauri::utils::{config::BundleType, platform::bundle_type};
        let exe = std::env::current_exe()
            .map_err(|_| manual_update("无法定位当前应用"))?;
        if exe.with_file_name("CodexDock.portable").is_file() {
            return Err(ManualUpdateReason {
                reason: "当前是 Windows 便携版，请下载新版 ZIP 并替换原目录",
                kind: "portable",
            });
        }
        if !matches!(bundle_type(), Some(BundleType::Msi | BundleType::Nsis)) {
            return Err(manual_update(
                "当前程序不是可自动更新的安装版，请从发布页下载对应安装包",
            ));
        }
    }
    #[cfg(target_os = "linux")]
    {
        use tauri::utils::{config::BundleType, platform::bundle_type};
        // The updater selects the installer by bundle metadata, not the URL.
        // Never let a missing package marker turn a DEB/RPM into an AppImage.
        if !matches!(
            (info.linux_install_kind.as_str(), bundle_type()),
            ("deb", Some(BundleType::Deb))
                | ("rpm", Some(BundleType::Rpm))
                | ("appimage", Some(BundleType::AppImage) | None)
        ) {
            return Err(manual_update("无法确认 Linux 安装格式，请到发布页下载对应的安装包"));
        }
    }
    info.updater_target
        .ok_or_else(|| manual_update("当前平台请从发布页手动更新"))
}

fn is_newer_version(latest: &str, current: &str) -> bool {
    let parse = |value: &str| {
        value
            .split('.')
            .map(|part| part.parse::<u32>().ok())
            .collect::<Option<Vec<_>>>()
    };
    let Some(latest) = parse(latest) else {
        return false;
    };
    let Some(current) = parse(current) else {
        return false;
    };
    for index in 0..latest.len().max(current.len()) {
        match (
            latest.get(index).copied().unwrap_or(0),
            current.get(index).copied().unwrap_or(0),
        ) {
            (latest, current) if latest > current => return true,
            (latest, current) if latest < current => return false,
            _ => {}
        }
    }
    false
}

// Match the release workflow's platform assets and signed metadata. The
// plugin verifies the same signature, including this comment, over the bytes
// before desk_download_update can create a VerifiedUpdate.
fn valid_asset(url: &str, target: &str, version: &str, signature: &str) -> bool {
    let file = match target {
        "darwin-aarch64-app" => "CodexDock_aarch64.app.tar.gz".to_string(),
        "darwin-x86_64-app" => "CodexDock_x64.app.tar.gz".to_string(),
        "windows-x86_64-nsis" => format!("CodexDock_{version}_x64-setup.exe"),
        "windows-x86_64-msi" => format!("CodexDock_{version}_x64_en-US.msi"),
        "linux-x86_64-appimage" => format!("CodexDock_{version}_amd64.AppImage"),
        "linux-x86_64-deb" => format!("CodexDock_{version}_amd64.deb"),
        "linux-x86_64-rpm" => format!("CodexDock-{version}-1.x86_64.rpm"),
        _ => return false,
    };
    let expected =
        format!("https://github.com/siaosqqw/CodexDock/releases/download/v{version}/{file}");
    if url != expected {
        return false;
    }
    let Ok(decoded) = STANDARD.decode(signature) else {
        return false;
    };
    let Ok(text) = std::str::from_utf8(&decoded) else {
        return false;
    };
    let Ok(signature) = Signature::decode(text) else {
        return false;
    };
    signature
        .trusted_comment()
        .ends_with(&format!("\tfile:{file}\tversion:{version}"))
}

fn format_check_error(error: &Error) -> String {
    match error {
        Error::Reqwest(error) if error.is_timeout() => {
            "检查更新超时，请检查网络或代理设置后重试".into()
        }
        Error::Reqwest(error) if error.is_connect() => {
            "无法连接 GitHub，请检查网络或代理设置后重试".into()
        }
        Error::Reqwest(error) if error.is_decode() => {
            "GitHub 更新清单格式无效，请稍后重试".into()
        }
        Error::Serialization(_) => "GitHub 更新清单格式无效，请稍后重试".into(),
        _ => format!("检查更新失败：{error}"),
    }
}

#[tauri::command]
pub(crate) async fn desk_check_update(
    webview: Webview,
    automatic: bool,
) -> Result<Option<UpdateCheck>, String> {
    require_main(&webview)?;
    if automatic && !crate::commands::update::should_check_updates()? {
        return Ok(None);
    }
    let target = match installation_target() {
        Ok(target) => target,
        Err(ManualUpdateReason { reason, kind }) => {
            return Ok(Some(UpdateCheck::Manual { reason, kind }))
        }
    };
    let updater = webview
        .updater_builder()
        .target(target)
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    // Limit startup traffic even when GitHub cannot serve a manifest.
    update_checker::update_last_check_time()?;
    let mut release = match updater.check().await {
        Ok(None) => return Ok(Some(UpdateCheck::Current)),
        Ok(Some(release)) => release,
        Err(Error::ReleaseNotFound) => {
            return Ok(Some(UpdateCheck::Manual {
                reason: "暂时无法获取更新清单，请稍后重试或查看发布页",
                kind: "unavailable",
            }))
        }
        Err(Error::TargetNotFound(_) | Error::TargetsNotFound(_)) => {
            return Ok(Some(UpdateCheck::Manual {
                reason: "最新发布中缺少当前平台的更新包，请查看发布页",
                kind: "unavailable",
            }))
        }
        Err(error) => return Err(format_check_error(&error)),
    };
    if !valid_asset(
        release.download_url.as_str(),
        &release.target,
        &release.version,
        &release.signature,
    ) {
        return Err("更新包来源或签名信息无效，已停止下载".into());
    }
    release.timeout = Some(Duration::from_secs(300));
    Ok(Some(UpdateCheck::Available {
        version: release.version.clone(),
        notes: release.body.clone(),
        rid: webview.resources_table().add(release),
    }))
}

#[tauri::command]
pub(crate) async fn desk_download_update(
    webview: Webview,
    rid: ResourceId,
    on_progress: Channel<u8>,
) -> Result<ResourceId, String> {
    require_main(&webview)?;
    let release = webview
        .resources_table()
        .get::<Update>(rid)
        .map_err(|e| e.to_string())?;
    let mut received = 0u64;
    let mut percent = 0;
    let bytes = release
        .download(
            |chunk, total| {
                received += chunk as u64;
                if let Some(total) = total.filter(|size| *size > 0) {
                    let next = (100 * received / total).min(100) as u8;
                    if next != percent {
                        percent = next;
                        // A disconnected progress listener cannot affect signature verification.
                        let _ = on_progress.send(percent);
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|error| match error {
            Error::Minisign(_) | Error::Base64(_) | Error::SignatureUtf8(_) => {
                "更新包签名验证失败，已停止安装".to_string()
            }
            _ => format!("下载更新失败：{error}"),
        })?;
    Ok(webview.resources_table().add(VerifiedUpdate {
        release,
        bytes,
        source_rid: rid,
    }))
}

async fn install_and_restart(
    app: tauri::AppHandle,
    verified: Arc<VerifiedUpdate>,
) -> Result<(), String> {
    Box::pin(gateway::prepare_local_access_gateway_for_restart()).await?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        return macos::install(&verified.bytes, &verified.release.version);
        #[cfg(not(target_os = "macos"))]
        verified
            .release
            .install(&verified.bytes)
            .map_err(|e| format!("安装更新失败：{e}"))
    })
    .await
    .map_err(|e| e.to_string())??;
    #[cfg(target_os = "macos")]
    {
        super::floating_card_window::request_app_exit();
        app.exit(0);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    crate::commands::update::relaunch_after_update(app)
}

#[tauri::command]
pub(crate) async fn desk_install_update(webview: Webview, rid: ResourceId) -> Result<bool, String> {
    require_main(&webview)?;
    let verified = webview
        .resources_table()
        .get::<VerifiedUpdate>(rid)
        .map_err(|e| e.to_string())?;
    let target = installation_target()
        .map_err(|error| error.reason.to_string())?;
    if target != verified.release.target {
        return Err("安装环境已改变，请重新检查更新".into());
    }
    if !is_newer_version(&verified.release.version, env!("CARGO_PKG_VERSION")) {
        return Err("更新包版本已过期，请重新检查更新".into());
    }
    if !desk_live::try_pause_when_idle() {
        return Ok(false);
    }
    let verified = match webview.resources_table().take::<VerifiedUpdate>(rid) {
        Ok(verified) => verified,
        Err(error) => {
            desk_live::resume_accepting();
            return Err(error.to_string());
        }
    };
    let _ = webview.resources_table().close(verified.source_rid);
    if let Err(reason) = Box::pin(install_and_restart(webview.app_handle().clone(), verified)).await
    {
        desk_live::resume_accepting();
        if let Err(recovery) = Box::pin(gateway::resume_local_access_after_failed_update()).await {
            return Err(format!("{reason}。恢复 API 服务失败：{recovery}"));
        }
        return Err(reason);
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{format_check_error, is_newer_version, valid_asset, Engine, Error, STANDARD};

    // Structural fixture only. Real signature verification is done by the plugin.
    fn encoded_signature(file: &str, version: &str) -> String {
        let mut packet = [0; 74];
        packet[..2].copy_from_slice(b"ED");
        STANDARD.encode(format!(
            "untrusted comment: fixture\n{}\ntrusted comment: timestamp:1\tfile:{file}\tversion:{version}\n{}\n",
            STANDARD.encode(packet), STANDARD.encode([0; 64])
        ))
    }

    #[test]
    fn bind_signature_metadata_to_version_origin_and_platform() {
        let file = "CodexDock_aarch64.app.tar.gz";
        let asset =
            format!("https://github.com/siaosqqw/CodexDock/releases/download/v0.12.1/{file}");
        let target = "darwin-aarch64-app";
        let signature = encoded_signature(file, "0.12.1");
        assert!(valid_asset(&asset, target, "0.12.1", &signature));
        assert!(!valid_asset(&asset, target, "0.12.1", "malformed"));
        assert!(!valid_asset(
            &asset,
            target,
            "0.12.1",
            &encoded_signature(file, "0.12.0")
        ));
        assert!(!valid_asset(
            &asset,
            target,
            "0.12.1",
            &encoded_signature("other.app.tar.gz", "0.12.1")
        ));
        assert!(!valid_asset(
            &asset,
            "darwin-x86_64-app",
            "0.12.1",
            &signature
        ));
        assert!(!valid_asset(
            &asset.replace("siaosqqw", "other"),
            target,
            "0.12.1",
            &signature
        ));
        assert!(!valid_asset(
            &asset.replace("https:", "http:"),
            target,
            "0.12.1",
            &signature
        ));
    }

    #[test]
    fn classify_invalid_update_metadata_without_exposing_parser_details() {
        let error = Error::Serialization(serde_json::from_str::<serde_json::Value>("not-json")
            .expect_err("fixture must be invalid JSON"));
        assert_eq!(
            format_check_error(&error),
            "GitHub 更新清单格式无效，请稍后重试"
        );
    }

    #[test]
    fn reject_same_or_older_install_versions() {
        assert!(is_newer_version("0.12.4", "0.12.3"));
        assert!(is_newer_version("1.0.0", "0.99.9"));
        assert!(!is_newer_version("0.12.3", "0.12.3"));
        assert!(!is_newer_version("0.12.2", "0.12.3"));
        assert!(!is_newer_version("invalid", "0.12.3"));
    }
}
