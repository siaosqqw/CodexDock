//! Explicit local-only handoff between separately installed CodexDock bundles.
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalVersion {
    version: String,
    path: PathBuf,
    sha256: String,
}

#[cfg(target_os = "macos")]
pub(crate) use mac::{cancel_legacy_handoff, prepare_update_handoff, uses_custom_profile};

#[tauri::command]
pub(crate) async fn desk_select_version(
    app: tauri::AppHandle,
) -> Result<Option<LocalVersion>, String> {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || mac::pick(app))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    Err("本机版本切换仅支持 macOS".into())
}

#[tauri::command]
pub(crate) async fn desk_previous_version() -> Result<LocalVersion, String> {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(mac::previous)
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    Err("本机版本切换仅支持 macOS".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VersionActivity {
    running: bool,
    busy: bool,
    active_turns: Option<usize>,
}

// Display chat turns on the main listener, but wait for all listeners and
// downstream deliveries. The actual handoff rechecks the atomic idle gate.
#[tauri::command]
pub(crate) async fn desk_version_busy() -> VersionActivity {
    use super::codex_native_api::desk_live;
    let port = super::codex_local_access::running_gateway_port().await;
    let active_turns = port.and_then(desk_live::active_turn_count);
    VersionActivity {
        running: port.is_some(),
        busy: active_turns.is_some_and(|n| n > 0) || desk_live::has_active_requests(),
        active_turns,
    }
}

#[tauri::command]
pub(crate) async fn desk_switch_version(
    app: tauri::AppHandle,
    choice: LocalVersion,
) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    return mac::switch(app, choice).await;
    #[cfg(not(target_os = "macos"))]
    Err("本机版本切换仅支持 macOS".into())
}

#[cfg(target_os = "macos")]
mod mac {
    use super::LocalVersion;
    use crate::{
        commands::update::{macos_update_bundle, schedule_macos_relaunch},
        modules::{
            codex_local_access as gateway, codex_native_api::desk_live,
            codex_session_manager::sha256_file, floating_card_window, process,
            process_timeout::output_with_timeout,
        },
    };
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;
    use std::{
        env,
        path::{Path, PathBuf},
        process::Command,
        sync::Mutex,
        time::{Duration, Instant},
    };
    use tauri_plugin_dialog::DialogExt;

    const PREVIOUS_RELEASE: &str = "0.11.0";
    const IDENTIFIER: &str = "io.github.siaosqqw.codexdock";
    const BINARY: &str = "Contents/MacOS/codex-desk";
    static CHOICE: Mutex<Option<LocalVersion>> = Mutex::new(None);

    pub(crate) fn uses_custom_profile() -> bool {
        use crate::modules::data_paths;
        data_paths::is_dev_profile()
            || data_paths::environment_data_dir().is_some()
            || env::var_os("CODEX_HOME").is_some_and(|_| {
                dirs::home_dir()
                    .is_none_or(|home| data_paths::default_codex_home() != home.join(".codex"))
            })
    }

    fn current_bundle() -> Result<PathBuf, String> {
        let exe = env::current_exe().map_err(|e| e.to_string())?;
        macos_update_bundle(&exe)
            .ok_or("请从打包的 CodexDock.app 打开")?
            .canonicalize()
            .map_err(|e| e.to_string())
    }

    fn version_at(bundle: &Path) -> Result<String, String> {
        let info = plist::Value::from_file(bundle.join("Contents/Info.plist"))
            .map_err(|_| "无法读取所选应用的 Info.plist")?;
        let field = |key: &str| info.as_dictionary()?.get(key)?.as_string();
        if field("CFBundleIdentifier") != Some(IDENTIFIER)
            || field("CFBundleExecutable") != Some("codex-desk")
        {
            return Err("请选择 CodexDock 本机版应用".into());
        }
        let version = field("CFBundleShortVersionString").ok_or("缺少应用版本号")?;
        if version.split('.').count() != 3
            || !version.split('.').all(|part| {
                !part.is_empty()
                    && part.bytes().all(|b| b.is_ascii_digit())
                    && part.parse::<u32>().is_ok()
            })
        {
            return Err("无法识别所选应用的版本号".into());
        }
        Ok(version.to_string())
    }

    fn verify(bundle: &Path, current: &Path) -> Result<LocalVersion, String> {
        let path = bundle
            .canonicalize()
            .map_err(|e| format!("无法定位应用：{e}"))?;
        if path == current {
            return Err("该应用就是当前运行的版本".into());
        }
        if path.extension().is_none_or(|ext| ext != "app") {
            return Err("请选择已解压的 CodexDock.app".into());
        }
        let version = version_at(&path)?;
        // Early builds rewrote instance records without officialProfile.
        let mut parts = version
            .split('.')
            .map(|s| s.parse::<u32>().expect("validated version"));
        if parts.next() == Some(0) && parts.next().is_some_and(|minor| minor < 2) {
            return Err("此旧版不支持当前实例配置，请选择 0.2.0 或更高版本".into());
        }
        let binary = path.join(BINARY);
        if binary.canonicalize().map_err(|_| "找不到主程序")? != binary {
            return Err("应用主程序不能指向其他位置".into());
        }
        let valid = output_with_timeout(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(&path),
            Duration::from_secs(15),
        )
        .map_err(|e| format!("无法检查应用签名：{e}"))?;
        if !valid.status.success() {
            return Err("应用签名验证未通过，请重新解压可信版本".into());
        }
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x86_64"
        };
        let compatible = output_with_timeout(
            Command::new("/usr/bin/lipo")
                .arg(&binary)
                .args(["-verify_arch", arch]),
            Duration::from_secs(5),
        )
        .map_err(|e| format!("无法检查应用架构：{e}"))?;
        if !compatible.status.success() {
            return Err(format!("所选应用不支持 {arch}"));
        }
        let (_, sha256) = sha256_file(&binary)?;
        Ok(LocalVersion {
            version,
            path,
            sha256,
        })
    }

    pub(super) fn pick(app: tauri::AppHandle) -> Result<Option<LocalVersion>, String> {
        if uses_custom_profile() {
            return Err("当前进程指定了独立数据目录，请在相同环境中手动启动目标版本".into());
        }
        let current = current_bundle()?;
        *CHOICE.lock().map_err(|e| e.to_string())? = None;
        let Some(file) = app
            .dialog()
            .file()
            .set_title("选择可信的 CodexDock.app")
            .add_filter("macOS 应用", &["app"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let selected = verify(&file.into_path().map_err(|e| e.to_string())?, &current)?;
        *CHOICE.lock().map_err(|e| e.to_string())? = Some(selected.clone());
        Ok(Some(selected))
    }

    fn previous_path() -> Result<PathBuf, String> {
        Ok(crate::modules::account::get_data_dir()?.join("codexdock-previous-version.json"))
    }

    // If no handoff was recorded, only look beside a versioned local release.
    fn previous_release(current: &Path) -> Option<PathBuf> {
        let folder = current.parent()?;
        let release = format!("CodexDock-{}", env!("CARGO_PKG_VERSION"));
        (folder.file_name()?.to_str()? == release).then(|| {
            folder
                .with_file_name(format!("CodexDock-{PREVIOUS_RELEASE}"))
                .join("CodexDock.app")
        })
    }

    pub(super) fn previous() -> Result<LocalVersion, String> {
        if uses_custom_profile() {
            return Err("当前进程指定了独立数据目录，请在相同环境中手动启动目标版本".into());
        }
        *CHOICE.lock().map_err(|e| e.to_string())? = None;
        let current = current_bundle()?;
        let path = previous_path()?;
        let saved = match std::fs::read(&path) {
            Ok(bytes) => Some(
                serde_json::from_slice::<LocalVersion>(&bytes)
                    .map_err(|e| format!("上个版本的记录已损坏，请手动选择应用：{e}"))?,
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("无法读取上个版本的记录：{e}")),
        };
        let selected = match saved.filter(|item| item.path != current) {
            Some(recorded) => {
                let checked = verify(&recorded.path, &current)?;
                if checked != recorded {
                    return Err("上个应用已变更，请重新选择并核对".into());
                }
                checked
            }
            None => {
                let path = previous_release(&current)
                    .filter(|path| path.is_dir())
                    .ok_or("没有可用的上个版本记录，请通过「选择本机版本」指定应用")?;
                let checked = verify(&path, &current)?;
                if checked.version != PREVIOUS_RELEASE || checked.path != path {
                    return Err("回退目录与应用版本不匹配，请手动选择".into());
                }
                checked
            }
        };
        *CHOICE.lock().map_err(|e| e.to_string())? = Some(selected.clone());
        Ok(selected)
    }

    // Recheck the chosen bundle after confirmation and once more after exit.
    const HANDOFF: &str = r#"
while IFS= read -r line; do :; done
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
target="$1"
info="$target/Contents/Info.plist"
exe="$target/Contents/MacOS/codex-desk"
if [ ! -L "$target" ] && [ ! -L "$exe" ] &&
   [ "$(/usr/bin/plutil -extract CFBundleIdentifier raw "$info")" = "io.github.siaosqqw.codexdock" ] &&
   [ "$(/usr/bin/plutil -extract CFBundleExecutable raw "$info")" = "codex-desk" ] &&
   [ "$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$info")" = "$4" ] &&
   /usr/bin/codesign --verify --deep --strict "$target" &&
   [ "$(/usr/bin/shasum -a 256 < "$exe" | /usr/bin/cut -c 1-64)" = "$2" ] &&
   /usr/bin/open -n "$target"; then
  for delay in 1 1 2; do
    /bin/sleep "$delay"
    if /bin/ps -ax -o comm= | /usr/bin/grep -Fxq -- "$exe"; then
      /bin/mv -f "$5" "$6" || /usr/bin/osascript -e 'display alert "已切换版本，未能保存回退记录" message "需要回退时请手动选择原应用。"'
      exit 0
    fi
  done
fi
/bin/rm -f "$5"
/usr/bin/open -n "$3"
/usr/bin/osascript -e 'display alert "CodexDock 版本切换失败" message "未检测到目标版本启动，已请求重新打开原版本。请核对运行版本和 API 服务状态。"'
"#;

    fn prepare_handoff(
        current: &Path,
        previous_location: &Path,
        selected: &LocalVersion,
    ) -> Result<(Command, tempfile::NamedTempFile), String> {
        let previous = LocalVersion {
            version: version_at(current)?,
            sha256: sha256_file(&current.join(BINARY))?.1,
            path: previous_location.to_owned(),
        };
        let destination = previous_path()?;
        let mut receipt = tempfile::NamedTempFile::new_in(destination.parent().unwrap())
            .map_err(|e| format!("未能创建回退记录：{e}"))?;
        serde_json::to_writer(&mut receipt, &previous)
            .map_err(|e| format!("未能保存回退记录：{e}"))?;
        receipt
            .as_file()
            .sync_all()
            .map_err(|e| format!("未能写入回退记录：{e}"))?;
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", HANDOFF, "codexdock-handoff"])
            .arg(&selected.path)
            .arg(&selected.sha256)
            .arg(previous_location)
            .arg(&selected.version)
            .arg(receipt.path())
            .arg(destination);
        Ok((command, receipt))
    }

    // Validate before swapping. The helper will see the two paths exchanged after exit.
    pub(crate) fn prepare_update_handoff(
        current: &Path,
        staged: &Path,
        version: &str,
    ) -> Result<(Command, tempfile::NamedTempFile), String> {
        let mut selected = verify(staged, current)?;
        if selected.version != version || selected.path != staged {
            return Err("更新包中的应用路径或版本与清单不一致".into());
        }
        selected.path = current.to_owned();
        prepare_handoff(current, staged, &selected)
    }

    pub(super) async fn switch(
        app: tauri::AppHandle,
        choice: LocalVersion,
    ) -> Result<bool, String> {
        let selected = CHOICE
            .lock()
            .map_err(|e| e.to_string())?
            .clone()
            .filter(|selected| *selected == choice)
            .ok_or("选择已变更，请重新选择应用")?;
        if desk_live::has_active_requests() {
            return Ok(false);
        }
        let (command, mut receipt) = tauri::async_runtime::spawn_blocking(move || {
            let current = current_bundle()?;
            if verify(&selected.path, &current)? != selected {
                return Err("应用已变更，请重新选择并核对".to_string());
            }
            prepare_handoff(&current, &current, &selected)
        })
        .await
        .map_err(|e| e.to_string())??;
        if !desk_live::try_pause_when_idle() {
            return Ok(false);
        }
        let prepared = Box::pin(gateway::prepare_local_access_gateway_for_restart())
            .await
            .and_then(|_| schedule_macos_relaunch(command))
            .and_then(|started| {
                started
                    .then_some(())
                    .ok_or_else(|| "已有版本切换正在进行".to_string())
            });
        if let Err(reason) = prepared {
            desk_live::resume_accepting();
            if let Err(recovery) =
                Box::pin(gateway::resume_local_access_after_failed_update()).await
            {
                return Err(format!("{reason}。恢复服务失败：{recovery}"));
            }
            return Err(reason);
        }
        // After EOF the helper publishes the receipt only if the target is running.
        receipt.disable_cleanup(true);
        floating_card_window::request_app_exit();
        app.exit(0);
        Ok(true)
    }

    // Older builds only focus their existing window when another copy starts.
    // Ask before a normal macOS Quit, never signal the official client.
    pub(crate) fn cancel_legacy_handoff() -> bool {
        if uses_custom_profile() || env::args_os().len() != 1 {
            return false;
        }
        let Ok(current) = current_bundle() else {
            return false;
        };
        objc2::rc::autoreleasepool(|_| {
            let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(
                &NSString::from_str(IDENTIFIER),
            );
            let others: Vec<_> = apps
                .to_vec()
                .into_iter()
                .filter(|app| {
                    app.processIdentifier() > 1
                        && app.processIdentifier() as u32 != std::process::id()
                })
                .collect();
            let [app] = others.as_slice() else {
                return false;
            };
            let Some(path) = app
                .bundleURL()
                .and_then(|url| url.path())
                .map(|p| PathBuf::from(p.to_string()))
            else {
                return false;
            };
            let Ok(previous) = path.canonicalize() else {
                return false;
            };
            if previous == current
                || !app
                    .executableURL()
                    .and_then(|url| url.path())
                    .is_some_and(|p| Path::new(&p.to_string()) == previous.join(BINARY))
            {
                return false;
            }
            let Ok(version) = version_at(&previous) else {
                return false;
            };
            if !matches!(
                version.as_str(),
                "0.1.0"
                    | "0.2.0"
                    | "0.3.0"
                    | "0.4.0"
                    | "0.5.0"
                    | "0.5.1"
                    | "0.5.2"
                    | "0.5.3"
                    | "0.6.0"
                    | "0.6.1"
                    | "0.6.2"
            ) {
                return false;
            }
            let message = format!("CodexDock {version} 正在运行。\n{}\n\n将切换到 {}。旧版无法检查在途请求，请先等对话结束。切换会短暂停止本机 API 服务，保留两个应用。",previous.display(),env!("CARGO_PKG_VERSION"));
            let answer = Command::new("/usr/bin/osascript")
                .args(["-e", LEGACY_PROMPT, &message])
                .output();
            if !answer.is_ok_and(|output| {
                output.status.success() && output.stdout.trim_ascii() == "切换".as_bytes()
            }) {
                return false;
            }
            let pid = app.processIdentifier() as u32;
            if app.terminate() {
                let start = Instant::now();
                while start.elapsed() < Duration::from_secs(25) {
                    if !process::is_pid_running(pid) {
                        return false;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
            let _ = Command::new("/usr/bin/osascript").args(["-e", r#"display alert "旧版仍在运行" message "请完全退出旧版后重试。未强制关闭进程。""#]).status();
            true
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::fs;
        use tempfile::tempdir;

        #[test]
        fn desk_version_rollback_only_recognizes_the_local_distribution() {
            assert_eq!(
                previous_release(Path::new("/Applications/CodexDock.app")),
                None
            );
            let current = Path::new("/tmp/releases")
                .join(format!("CodexDock-{}", env!("CARGO_PKG_VERSION")))
                .join("CodexDock.app");
            assert_eq!(
                previous_release(&current),
                Some(PathBuf::from(
                    "/tmp/releases/CodexDock-0.11.0/CodexDock.app"
                ))
            );
        }

        fn info(app: &Path, bundle: &str, exe: &str, version: &str) {
            let mut fields = plist::Dictionary::new();
            for (key, value) in [
                ("CFBundleIdentifier", bundle),
                ("CFBundleExecutable", exe),
                ("CFBundleShortVersionString", version),
            ] {
                fields.insert(key.to_string(), plist::Value::String(value.to_string()));
            }
            plist::to_file_xml(app.join("Contents/Info.plist"), &fields).unwrap();
        }

        #[test]
        fn desk_version_selection_rejects_other_apps_invalid_versions_and_unsigned_bundles() {
            let root = tempdir().unwrap();
            let app = root.path().join("CodexDock test.app");
            fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
            info(&app, "other.bundle", "codex-desk", "0.3.0");
            assert!(version_at(&app).is_err());
            info(&app, IDENTIFIER, "other", "0.3.0");
            assert!(version_at(&app).is_err());
            info(&app, IDENTIFIER, "codex-desk", "0.+2.1");
            assert!(version_at(&app).is_err());
            info(&app, IDENTIFIER, "codex-desk", "0.1.0");
            assert!(verify(&app, root.path()).unwrap_err().contains("0.2.0"));
            info(&app, IDENTIFIER, "codex-desk", "0.3.0");
            assert_eq!(version_at(&app).unwrap(), "0.3.0");
            assert!(verify(&app, &app.canonicalize().unwrap())
                .unwrap_err()
                .contains("当前运行"));
            fs::write(app.join(BINARY), "fixture").unwrap();
            assert!(verify(&app, root.path()).unwrap_err().contains("签名"));
        }

        #[test]
        fn desk_version_handoff_rejects_redirected_executables() {
            let root = tempdir().unwrap();
            let app = root.path().join("CodexDock.app");
            fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
            info(&app, IDENTIFIER, "codex-desk", "0.4.0");
            std::os::unix::fs::symlink("/usr/bin/true", app.join(BINARY)).unwrap();
            assert!(verify(&app, root.path())
                .unwrap_err()
                .contains("指向其他位置"));
        }
    }

    const LEGACY_PROMPT: &str = r#"on run argv
set chosen to button returned of (display dialog (item 1 of argv) with title "CodexDock 版本切换" buttons {"继续使用旧版", "退出旧版并切换"} default button 1 cancel button 1)
if chosen is "退出旧版并切换" then return "切换"
end run"#;
}
