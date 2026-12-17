// HTTP/2 transport and credential-refresh futures need the same trait-checking
// depth in Windows production builds as in the test harness.
#![recursion_limit = "256"]

mod commands;
use modules::{desk_migration, desk_official_codex};
pub mod error;
mod models;
mod modules;
mod utils;
mod frontend_smoke;
#[cfg(target_os = "macos")]
mod macos_login_restore;

#[cfg(target_os = "windows")]
pub fn try_run_codex_package_launcher() -> Option<i32> {
    modules::process::codex_package_launcher::try_run()
}

pub fn try_run_codex_cli_resume() -> Option<i32> {
    use commands::codex_instance::cli_resume::{run_from_terminal, RUN_ARG};
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(RUN_ARG)) {
        return None;
    }
    let instance = args.next().and_then(|arg| arg.into_string().ok());
    let data_dir = args.next();
    let codex_home = args.next();
    let result = match (instance, data_dir, codex_home, args.next()) {
        (Some(instance), Some(data_dir), Some(codex_home), None) => {
            // Resolve the selected instance from the same CodexDock registry as the launcher.
            std::env::set_var("CODEX_DESK_DATA_DIR", data_dir);
            run_from_terminal(&instance, std::path::Path::new(&codex_home))
        }
        _ => Err("缺少要续跑的 Codex 实例或目录".into()),
    };
    Some(result.unwrap_or_else(|error| {
        eprintln!("Codex session resume: {error}");
        1
    }))
}

use modules::config::CloseWindowBehavior;
use modules::logger;
use std::sync::OnceLock;
use tauri::RunEvent;
use tauri::WindowEvent;
use tauri::{Emitter, Manager};
use tracing::info;

/// 全局 AppHandle 存储
static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

/// 获取全局 AppHandle
pub fn get_app_handle() -> Option<&'static tauri::AppHandle> {
    APP_HANDLE.get()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn raise_process_file_descriptor_limit() {
    const TARGET_NOFILE_LIMIT: libc::rlim_t = 4096;

    unsafe {
        let mut limit = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) != 0 {
            logger::log_warn(&format!(
                "[Startup] 读取进程文件句柄上限失败: {}",
                std::io::Error::last_os_error()
            ));
            return;
        }

        let target = if limit.rlim_max == libc::RLIM_INFINITY {
            TARGET_NOFILE_LIMIT
        } else {
            TARGET_NOFILE_LIMIT.min(limit.rlim_max)
        };
        if target <= limit.rlim_cur || target == 0 {
            return;
        }

        let previous = limit.rlim_cur;
        limit.rlim_cur = target;
        if libc::setrlimit(libc::RLIMIT_NOFILE, &limit) == 0 {
            logger::log_info(&format!(
                "[Startup] 已提升进程文件句柄软限制: {} -> {}",
                previous, target
            ));
        } else {
            logger::log_warn(&format!(
                "[Startup] 提升进程文件句柄软限制失败: {} -> {}, error={}",
                previous,
                target,
                std::io::Error::last_os_error()
            ));
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn raise_process_file_descriptor_limit() {}

fn should_hide_startup_minimized_window(
    config: &modules::config::UserConfig,
    is_macos: bool,
    is_windows: bool,
    tray_available: bool,
) -> bool {
    config.startup_minimized
        && ((is_macos && config.hide_dock_icon)
            || (is_windows && config.show_tray_icon && tray_available))
}

#[cfg(test)]
mod startup_minimized_tests {
    use super::should_hide_startup_minimized_window;
    use crate::modules::config::UserConfig;

    #[test]
    fn hides_on_windows_only_when_start_minimized_and_tray_can_restore_the_window() {
        let mut config = UserConfig::default();
        config.startup_minimized = true;
        config.show_tray_icon = true;
        assert!(should_hide_startup_minimized_window(&config, false, true, true));
        assert!(!should_hide_startup_minimized_window(&config, false, true, false));
        assert!(!should_hide_startup_minimized_window(&config, false, false, true));
        config.show_tray_icon = false;
        assert!(!should_hide_startup_minimized_window(&config, false, true, true));
        config.startup_minimized = false;
        config.show_tray_icon = true;
        assert!(!should_hide_startup_minimized_window(&config, false, true, true));
    }

    #[test]
    fn macos_respects_the_dock_preference() {
        let mut config = UserConfig::default();
        config.startup_minimized = true;
        config.hide_dock_icon = true;
        assert!(should_hide_startup_minimized_window(&config, true, false, false));
        config.hide_dock_icon = false;
        assert!(!should_hide_startup_minimized_window(&config, true, false, true));
    }
}

fn should_preserve_main_window_for_menu_bar_refresh(
    is_macos: bool,
    menu_bar_quota_enabled: bool,
) -> bool {
    is_macos && menu_bar_quota_enabled
}

pub(crate) fn has_enabled_periodic_account_refresh(config: &modules::config::UserConfig) -> bool {
    config.codex_auto_refresh_minutes > 0
}

fn should_preserve_main_window_for_background_refresh(
    is_macos: bool,
    is_windows: bool,
    menu_bar_quota_enabled: bool,
    config: &modules::config::UserConfig,
) -> bool {
    should_preserve_main_window_for_menu_bar_refresh(is_macos, menu_bar_quota_enabled)
        || (is_windows && has_enabled_periodic_account_refresh(config))
}

fn apply_startup_minimized(app: &tauri::AppHandle) {
    let config = modules::config::get_user_config();
    if !config.startup_minimized {
        return;
    }

    let should_hide = should_hide_startup_minimized_window(
        &config,
        cfg!(target_os = "macos"),
        cfg!(target_os = "windows"),
        app.tray_by_id(modules::tray::TRAY_ID).is_some(),
    );
    let Some(window) = app.get_webview_window("main") else {
        logger::log_warn("[Window] 启动后自动最小化失败: main window not found");
        return;
    };

    let (result, action_label) = if should_hide {
        (window.hide(), "隐藏")
    } else {
        (window.minimize(), "最小化")
    };

    #[cfg(target_os = "windows")]
    if result.is_ok() {
        modules::process_memory::sync_main_webview_memory_target(app);
    }
    match result {
        Ok(()) => logger::log_info(&format!("[Window] 启动后已自动{}主窗口", action_label)),
        Err(err) => logger::log_warn(&format!("[Window] 启动后自动最小化失败: {}", err)),
    }
}

fn apply_tray_visibility(app: &tauri::AppHandle, visible: bool) -> Result<(), String> {
    modules::tray::set_tray_visibility(app, visible)
}

fn finish_main_window_startup(
    app: &tauri::AppHandle,
    state: Option<modules::main_window_state::MainWindowState>,
) {
    // The initial size is already in the config. Restore placement before startup minimize.
    if let (Some(main), Some(state)) = (app.get_webview_window("main"), state) {
        modules::main_window_state::restore_saved_placement(&main, state);
    }
    apply_startup_minimized(app);
}

fn show_startup_floating_card(app: &tauri::AppHandle) {
    if let Err(err) = modules::floating_card_window::show_floating_card_window_on_startup(app) {
        logger::log_warn(&format!("[FloatingCard] 启动时显示悬浮卡片失败: {}", err));
    }
}

fn configure_main_window_decorations(config: &mut tauri::Config, is_linux: bool) {
    if is_linux {
        if let Some(main) = config.app.windows.iter_mut().find(|window| window.label == "main") {
            main.decorations = false;
        }
    }
}

fn create_app_context() -> tauri::Context<tauri::Wry> {
    // A single expansion embeds the macOS Info.plist symbol once.
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if frontend_smoke::try_run() {
        return;
    }
    if let Some(code) = modules::codex_continuity_worker::try_run() {
        std::process::exit(code);
    }
    #[cfg(target_os = "macos")]
    if modules::desk_versions::cancel_legacy_handoff() {
        return;
    }
    let data_root = match modules::data_paths::resolve_data_dir() {
        Ok(root) => root,
        Err(error) => {
            eprintln!("CodexDock 数据目录不可用: {error}");
            std::process::exit(1);
        }
    };
    #[cfg(target_os = "macos")]
    let launch_probe = macos_login_restore::probe();
    logger::init_logger();
    modules::diagnostics::install_panic_hook();
    raise_process_file_descriptor_limit();
    // 启动时先加载一次配置，确保进程级代理环境与用户设置同步。
    let _ = modules::config::get_user_config();

    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
            logger::log_info("[Linux] 设置 WEBKIT_DISABLE_DMABUF_RENDERER=1");
        }
    }

    // Tauri and the tray's window recreation both read this configuration.
    let mut context = create_app_context();
    configure_main_window_decorations(context.config_mut(), cfg!(target_os = "linux"));
    let startup_main_window_state = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
        .and_then(modules::main_window_state::apply_state_to_window_config);
    #[cfg(target_os = "macos")]
    let window_probe = macos_login_restore::prepare(context.config_mut(), launch_probe);
    #[cfg(target_os = "macos")]
    let defer_windows = window_probe.is_some();
    #[cfg(not(target_os = "macos"))]
    let defer_windows = false;
    if !defer_windows {
        modules::diagnostics::start_frontend_ready_watchdog();
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Err(err) = modules::floating_card_window::show_main_window(app) {
                logger::log_warn(&format!("[Window] 单实例唤起恢复主窗口失败: {}", err));
            }
        }))
        .setup(move |app| {
            std::fs::create_dir_all(&data_root)?;
            modules::desk_migration::separate_legacy_default(&data_root)?;
            info!("CodexDock 启动...");
            let current_exe = std::env::current_exe()
                .map(|path| path.display().to_string())
                .unwrap_or_else(|err| format!("unknown: {}", err));
            let build_mode = if cfg!(debug_assertions) {
                "debug"
            } else {
                "release"
            };
            logger::log_info(&format!(
                "[Startup] 启动诊断: marker=tray-diagnostics-v1, version={}, mode={}, exe={}",
                env!("CARGO_PKG_VERSION"),
                build_mode,
                current_exe
            ));

            // 存储全局 AppHandle
            let _ = APP_HANDLE.set(app.handle().clone());
            modules::codex_quota_history::start_maintenance();
            modules::acp_storage::start_maintenance();

            if let Err(err) = modules::app_lifecycle::install_system_shutdown_listener() {
                logger::log_warn(&format!("[Lifecycle] 安装系统关机监听失败: {}", err));
            }

            // Recover pending user operations before maintaining managed catalogs.
            std::thread::spawn(|| {
                // Recover interrupted explicit imports before other model maintenance
                // can touch the same profiles. None of this gates the main window.
                modules::codex_account::recover_pending_model_config_imports_for_known_profiles();
                let rebuilt = modules::codex_account::rebuild_stale_managed_model_catalogs();
                if rebuilt > 0 {
                    logger::log_info(&format!(
                        "[Codex模型目录] 启动校验已重建落后模型目录: profiles={}",
                        rebuilt
                    ));
                }
            });

            #[cfg(desktop)]
            {
                app.handle().plugin(tauri_plugin_process::init())?;
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_autostart::init(
                    tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                    None::<Vec<&'static str>>,
                ))?;
            }

            tauri::async_runtime::spawn(modules::codex_proxy_catalog::auto_refresh_loop());
            tauri::async_runtime::spawn(modules::codex_subscription_refresh::run());
            tauri::async_runtime::spawn(modules::codex_proxy_desktop_router::restore_on_startup());
            tauri::async_runtime::spawn(modules::ssh_server::run_api_service_sync());
            if modules::config::get_user_config().ws_enabled {
                tauri::async_runtime::spawn(modules::websocket::start_server());
            }
            if modules::config::get_user_config().report_enabled {
                tauri::async_runtime::spawn(async {
                    if let Err(error) = modules::web_report::apply_server_config().await {
                        logger::log_warn(&format!("[WebReport] 无法启动本机额度报表：{error}"));
                    }
                });
            }
            tauri::async_runtime::spawn(modules::codex_model_catalog::initialize());
            tauri::async_runtime::spawn(async {
                modules::codex_local_access::restore_local_access_gateway().await;
            });
            tauri::async_runtime::spawn(async {
                modules::codex_local_access::restore_instance_gateways_on_startup().await;
            });

            commands::codex_instance::start_mixed_model_gateway_watchdog(app.handle().clone());

            // Restore requested enhancements for recognized profiles.
            let profile_app = app.handle().clone();
            std::thread::spawn(move || {
                if let Err(error) = modules::codex_app_injection::restore_running_profiles(profile_app) {
                    logger::log_warn(&format!("[CodexDock] 恢复受管实例增强失败：{error}"));
                }
            });

            // Restore a pending CodexDock login, without attaching to running external clients.
            let oauth_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                modules::codex_oauth::restore_pending_oauth_listener(oauth_app);
            });

            modules::provider_token_keeper::ensure_started(app.handle().clone());
            modules::auto_local_import::ensure_started(app.handle().clone());
            // 官方客户端临时登录会留下一次性 profile，成功/失败/取消都会清理；
            // 这里额外启动巡检，兜住异常退出后残留的临时目录与钥匙串条目。
            modules::codex_temp_login::ensure_cleanup_loop_started();
            modules::codex_quota_sync::ensure_started();

            {
                let app_handle = app.handle().clone();
                std::thread::spawn(move || {
                    modules::codex_wakeup_scheduler::ensure_started(app_handle.clone());
                    modules::codex_wakeup_scheduler::trigger_startup_tasks_if_needed(app_handle);
                });
            }

            #[cfg(target_os = "macos")]
            modules::app_presence::apply_configured_policy(&app.handle());
            #[cfg(target_os = "macos")]
            modules::macos_native_menu::start_service_status_refresh(app.handle().clone());

            if modules::config::get_user_config().show_tray_icon {
                // 创建骨架托盘（无账号文件 I/O，秒出）
                if let Err(err) = modules::tray::set_tray_visibility(app.handle(), true) {
                    logger::log_error(&format!("[Tray] 创建骨架托盘失败: {}", err));
                }

                #[cfg(target_os = "macos")]
                {
                    let tray_app_handle = app.handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(800));
                        if let Err(err) = modules::tray::apply_tray_icon_style(&tray_app_handle) {
                            logger::log_warn(&format!(
                                "[Tray] macOS 启动后重应用菜单栏图标样式失败: {}",
                                err
                            ));
                        }
                    });
                }
            }

            if defer_windows {
                #[cfg(target_os = "macos")]
                if let Some(probe) = window_probe {
                    macos_login_restore::schedule(app.handle(), startup_main_window_state, probe);
                }
            } else {
                show_startup_floating_card(app.handle());
                finish_main_window_startup(app.handle(), startup_main_window_state);
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if window.label() != "main" {
                    return;
                }
                // Always snapshot geometry before close / tray-destroy / quit.
                modules::main_window_state::capture_and_save_from_window_handle(window);
                let config = modules::config::get_user_config();

                match config.close_behavior {
                    CloseWindowBehavior::Minimize => {
                        api.prevent_close();
                        if !config.show_tray_icon {
                            if let Err(err) = window.minimize() {
                                logger::log_warn(&format!("[Window] 最小化主窗口失败: {}", err));
                            }
                            return;
                        }
                        let preserve_for_menu_bar =
                            should_preserve_main_window_for_menu_bar_refresh(
                                cfg!(target_os = "macos"),
                                config.menu_bar_quota_enabled,
                            );
                        let preserve_for_background_refresh = cfg!(target_os = "windows")
                            && has_enabled_periodic_account_refresh(&config);
                        if should_preserve_main_window_for_background_refresh(
                            cfg!(target_os = "macos"),
                            cfg!(target_os = "windows"),
                            config.menu_bar_quota_enabled,
                            &config,
                        ) {
                            // Keep the WebView alive so its configured quota refresh
                            // scheduler can continue updating the native menu bar.
                            if let Err(err) = window.hide() {
                                modules::logger::log_warn(&format!(
                                    "[Window] 隐藏主窗口失败，回退为销毁 WebView: {}",
                                    err
                                ));
                                if let Err(destroy_err) =
                                    modules::floating_card_window::destroy_main_window_to_tray(
                                        window,
                                    )
                                {
                                    modules::logger::log_warn(&format!(
                                        "[Window] 销毁主窗口 WebView 失败: {}",
                                        destroy_err
                                    ));
                                }
                            } else {
                                #[cfg(target_os = "windows")]
                                modules::process_memory::sync_main_webview_memory_target(
                                    window.app_handle(),
                                );
                                let _ = modules::tray::update_tray_menu(window.app_handle());
                                if preserve_for_menu_bar {
                                    info!("[Window] 主窗口已隐藏到托盘，保留 WebView 以刷新菜单栏额度");
                                } else if preserve_for_background_refresh {
                                    info!("[Window] 主窗口已隐藏到托盘，保留 WebView 以继续后台额度刷新");
                                } else {
                                    info!("[Window] 主窗口已隐藏到托盘");
                                }
                            }
                        } else if let Err(err) =
                            modules::floating_card_window::destroy_main_window_to_tray(window)
                        {
                            // Full #686 behavior: destroy main WebView, keep tray process alive.
                            modules::logger::log_warn(&format!(
                                "[Window] 销毁主窗口 WebView 失败，回退为隐藏: {}",
                                err
                            ));
                            let _ = window.hide();
                            #[cfg(target_os = "windows")]
                            modules::process_memory::sync_main_webview_memory_target(
                                window.app_handle(),
                            );
                            modules::process_memory::trim_idle_process_memory();
                        } else {
                            info!("[Window] 窗口已关闭到托盘");
                        }
                    }
                    CloseWindowBehavior::Quit => {
                        modules::floating_card_window::request_app_exit();
                        info!("[Window] 用户选择退出应用");
                        window.app_handle().exit(0);
                    }
                    CloseWindowBehavior::Ask => {
                        api.prevent_close();
                        let _ = window.emit("window:close_requested", config.show_tray_icon);
                        info!("[Window] 等待用户选择关闭行为");
                    }
                }
            }
            WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                if window.label() == "main" {
                    #[cfg(target_os = "windows")]
                    if matches!(event, WindowEvent::Resized(_)) {
                        modules::process_memory::sync_main_webview_memory_target(
                            window.app_handle(),
                        );
                    }
                    modules::main_window_state::capture_and_save_from_window_handle_debounced(
                        window,
                    );
                }
            }
            #[cfg(target_os = "windows")]
            WindowEvent::Focused(true) if window.label() == "main" => {
                modules::process_memory::sync_main_webview_memory_target(window.app_handle());
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::instance_storage_cleanup::read_cached_storage_overview,
            commands::instance_storage_cleanup::refresh_storage_overview,
            commands::instance_storage_cleanup::cancel_storage_overview_scan,
            commands::instance_storage_cleanup::scan_orphan_instance_dirs,
            commands::instance_storage_cleanup::delete_orphan_instance_dirs,
            commands::client_extensions::client_extensions_reload,
            commands::client_extensions::client_extensions_get_mcp_snapshot,
            commands::client_extensions::client_extensions_sync_mcp,
            commands::client_extensions::client_extensions_toggle_mcp,
            commands::client_extensions::client_extensions_remove_mcp,
            commands::client_extensions::client_extensions_get_skills_snapshot,
            commands::client_extensions::client_extensions_get_skill_detail,
            commands::client_extensions::client_extensions_sync_skill,
            commands::client_extensions::client_extensions_remove_skill,
            commands::client_extensions::client_extensions_save_mcp_library,
            commands::client_extensions::client_extensions_remove_mcp_library,
            commands::client_extensions::client_extensions_import_skill,
            commands::client_extensions::client_extensions_import_skill_path,
            commands::client_extensions::client_extensions_search_skills,
            commands::client_extensions::client_extensions_install_remote_skill,
            commands::client_extensions::client_extensions_remove_skill_library,
            modules::codex_session_manager::desk_check_session_compatibility,
            desk_migration::desk_migration_preview,
            desk_migration::desk_migrate,
            desk_migration::desk_data_status,
            modules::desk_health::desk_check_configuration,
            modules::desk_health::desk_build_info,
            modules::desk_versions::desk_select_version,
            modules::desk_versions::desk_switch_version,
            modules::desk_versions::desk_version_busy,
            commands::update::get_update_settings,
            commands::update::patch_update_settings,
            modules::desk_update::desk_check_update,
            modules::desk_update::desk_download_update,
            modules::desk_update::desk_install_update,
            modules::codex_native_api::desk_live::desk_live_requests,
            modules::codex_local_access::desk_request_insights,
            modules::codex_local_access::desk_account_impact,
            modules::codex_local_access::desk_overload_settings,
            modules::codex_local_access::desk_speed_dispatch,
            modules::codex_local_access::desk_route_preview,
            modules::codex_local_access::desk_gateway_pulse,
            modules::codex_local_access::desk_pool_pause_members,
            modules::codex_local_access::desk_archive_requests,
            modules::desk_versions::desk_previous_version,
            modules::codex_local_access::desk_overload_members,
            modules::codex_local_access::desk_overload_history,
            desk_migration::desk_backup_database,
            desk_migration::desk_restore_previous,
            desk_official_codex::desk_official_codex_status,
            desk_official_codex::desk_connect_official_codex,
            desk_official_codex::desk_restore_official_codex,
            // ACP source lists and quota refresh are also used by the Codex gateway.
            commands::account::list_accounts,
            commands::account::fetch_account_quota,
            commands::platform_account_proxy::platform_account_proxy_list,
            commands::platform_account_proxy::platform_account_proxy_get,
            commands::platform_account_proxy::platform_account_proxy_bind,
            commands::platform_account_proxy::platform_account_proxy_clear,
            commands::account::fetch_account_note_mail_url,
            commands::account::load_account_group_revision,
            commands::account::load_account_group_snapshot,
            commands::account::seed_account_groups,
            commands::account::load_account_groups,
            commands::account::save_account_groups,
            commands::account::load_platform_account_groups,
            commands::account::save_platform_account_groups,
            commands::provider_current::get_provider_current_account_id,
            commands::system::open_data_folder,
            commands::system::get_data_directory_settings,
            commands::system::set_data_directory,
            commands::system::open_local_path,
            commands::system::windows_elevated_close_processes,
            commands::system::save_text_file,
            commands::system::get_downloads_dir,
            commands::system::get_auto_backup_settings,
            commands::system::save_auto_backup_settings,
            commands::system::update_auto_backup_last_run,
            commands::system::write_auto_backup_file,
            commands::system::read_auto_backup_file,
            commands::system::copy_auto_backup_file,
            commands::system::list_auto_backup_files,
            commands::system::find_mfa_recovery_records,
            commands::system::read_mfa_vault,
            commands::system::read_legacy_webkit_vault,
            commands::system::create_mfa_recovery_checkpoint,
            commands::system::verify_mfa_recovery_checkpoint,
            commands::system::restore_mfa_recovery_checkpoint,
            commands::system::import_mfa_vault_batch,
            commands::system::change_mfa_vault,
            commands::system::delete_auto_backup_file,
            commands::system::cleanup_auto_backup_files,
            commands::system::open_auto_backup_dir,
            commands::system::get_backup_usage,
            commands::system::preview_backup_directory_change,
            commands::system::change_backup_directory,
            commands::system::cancel_backup_directory_change,
            commands::system::cleanup_behavior_backups,
            commands::system::get_webdav_sync_settings,
            commands::system::save_webdav_sync_settings,
            commands::system::test_webdav_sync_connection,
            commands::system::upload_auto_backup_to_webdav,
            commands::system::list_webdav_backup_files,
            commands::system::read_webdav_backup_file,
            commands::system::delete_webdav_backup_file,
            commands::system::external_import_take_pending,
            commands::system::external_import_fetch_import_url,
            commands::system::get_network_config,
            commands::system::get_global_proxy_config,
            commands::system::save_global_proxy_config,
            commands::system::get_platform_proxy_config,
            commands::system::get_platform_proxy_overrides,
            commands::system::save_platform_proxy_config,
            commands::system::save_network_config,
            commands::system::get_diagnostics_config,
            commands::system::save_diagnostics_config,
            commands::system::diagnostics_frontend_stage,
            commands::system::diagnostics_frontend_ready,
            commands::system::diagnostics_capture_event,
            commands::system::get_general_config,
            commands::system::get_available_terminals,
            commands::system::patch_general_config,
            commands::system::scan_auto_local_import,
            commands::system::codex_ssh_list_servers,
            commands::system::codex_ssh_upsert_server,
            commands::system::codex_ssh_delete_server,
            commands::system::codex_ssh_select_server,
            commands::system::codex_ssh_test_connection,
            commands::system::codex_ssh_sync_current,
            commands::system::codex_managed_lb_provider_id,
            commands::system::save_refresh_interval_config,
            commands::system::save_tray_platform_layout,
            commands::system::set_app_path,
            commands::cli_launch_path::inspect_cli_launch_path,
            commands::cli_launch_path::get_platform_launch_path,
            commands::cli_launch_path::scan_platform_launch_paths,
            commands::cli_launch_path::save_cli_launch_path,
            commands::desktop_cli::desktop_cli_status,
            commands::desktop_cli::desktop_cli_install,
            commands::desktop_cli::desktop_cli_add_to_path,
            commands::desktop_cli::desktop_cli_mcp_config,
            commands::desktop_cli::desktop_cli_export_skill,
            commands::system::validate_codex_app_path,
            commands::system::set_codex_launch_on_switch,
            commands::system::set_codex_local_access_entry_visible,
            commands::system::detect_app_path,
            commands::system::scan_app_launch_targets,
            commands::system::handle_window_close,
            commands::system::main_window_take_pending_navigation,
            commands::system::show_floating_card_window,
            commands::system::show_instance_floating_card_window,
            commands::system::get_floating_card_context,
            commands::system::get_local_timezone,
            commands::system::hide_floating_card_window,
            commands::system::hide_current_floating_card_window,
            commands::system::set_floating_card_always_on_top,
            commands::system::update_floating_card_appearance,
            commands::system::resize_current_floating_card_window,
            commands::system::set_current_floating_card_window_always_on_top,
            commands::system::set_floating_card_confirm_on_close,
            commands::system::save_floating_card_position,
            commands::system::show_main_window_and_navigate,
            commands::system::open_folder,
            commands::system::delete_corrupted_file,
            commands::system::load_user_memory,
            commands::system::mark_user_memory_dismissed,
            commands::system::save_user_memory_list,
            commands::system::load_ui_preferences,
            commands::system::migrate_ui_preference_values,
            commands::system::update_ui_preference,
            commands::system::save_ui_preferences,
            commands::logs::logs_get_snapshot,
            commands::logs::logs_open_log_directory,
            commands::wakeup::wakeup_validate_crontab,
            commands::wakeup::wakeup_take_failure_alerts,
            commands::codex::list_codex_accounts,
            commands::codex::scan_codex_account_duplicates,
            commands::codex::merge_codex_account_duplicates,
            commands::codex::preview_codex_account_merge,
            commands::codex::restore_codex_account_merge,
            commands::codex::get_codex_account,
            commands::codex::get_current_codex_account,
            commands::codex::get_codex_profile_lifetime_tokens,
            commands::codex::get_codex_config_toml_path,
            commands::codex::get_codex_storage_paths,
            commands::codex::open_codex_config_toml,
            commands::codex::get_codex_quick_config,
            commands::codex::get_codex_model_instructions,
            commands::codex::set_codex_model_instructions,
            commands::codex::get_codex_subagent_defaults,
            commands::codex::set_codex_subagent_defaults,
            commands::codex::save_codex_context_management,
            commands::codex::save_codex_quick_config,
            commands::codex::save_codex_model_catalog,
            commands::codex::restore_codex_active_takeover_if_enabled,
            commands::codex::get_codex_app_speed_config,
            commands::codex::save_codex_app_speed,
            commands::codex::get_codex_api_service_app_speed_config,
            commands::codex::save_codex_api_service_app_speed,
            commands::codex::update_codex_account_app_speed,
            commands::codex::refresh_codex_account_profile,
            commands::codex::force_refresh_codex_tokens,
            commands::codex::switch_codex_account,
            commands::codex::codex_cancel_account_switch,
            commands::codex::active_switch::codex_defer_active_switch,
            commands::codex::list_codex_recycled_accounts,
            commands::codex::export_codex_recycled_accounts,
            commands::codex::restore_codex_recycled_account,
            commands::codex::delete_codex_recycled_account,
            commands::codex::empty_codex_recycle_bin,
            commands::codex::delete_codex_account,
            commands::codex::delete_codex_accounts,
            commands::codex::start_codex_batch_delete,
            commands::codex::get_codex_batch_delete,
            commands::codex::resume_codex_batch_delete,
            commands::codex::pause_codex_batch_delete,
            commands::codex::retry_failed_codex_batch_delete,
            commands::codex::clear_codex_batch_delete,
            commands::codex::import_codex_access_token_account,
            commands::codex::import_codex_from_local,
            commands::codex::start_codex_temp_login,
            commands::codex::cancel_codex_temp_login,
            commands::codex::retry_codex_temp_login_import,
            commands::codex::cleanup_codex_temp_login_artifacts,
            commands::codex::import_codex_from_json,
            commands::codex::export_codex_accounts,
            commands::codex::import_codex_from_files,
            commands::codex::start_codex_batch_import_from_files,
            commands::codex::cancel_codex_batch_import,
            commands::codex::resume_codex_batch_import,
            commands::codex::get_codex_batch_import_preview,
            commands::codex::confirm_codex_batch_import,
            commands::codex::refresh_codex_quota,
            modules::codex_quota_sync::set_codex_quota_sync_disabled_emails,
            modules::codex_quota_history::get_codex_quota_history,
            modules::platform_quota_history::get_platform_quota_history,
            modules::codex_quota_history::management::codex_quota_history_settings,
            modules::codex_quota_history::management::set_codex_quota_history_settings,
            modules::codex_quota_history::management::codex_quota_history_stats,
            modules::codex_quota_history::management::codex_quota_history_cleanup_preview,
            modules::codex_quota_history::management::codex_quota_history_cleanup,
            modules::codex_quota_recovery::codex_quota_recovery_enabled,
            modules::codex_quota_recovery::codex_quota_recovery_set_token,
            modules::codex_device_restrictions::codex_list_device_restrictions,
            modules::codex_device_restrictions::codex_allow_device_restriction_retry,
            commands::codex::refresh_codex_quotas_batch,
            commands::codex::refresh_codex_quotas_detailed,
            commands::codex::get_codex_reset_credits,
            commands::codex::get_codex_reset_credit_confirmation,
            commands::codex::get_codex_reset_credit_history,
            commands::codex::get_codex_reset_usage_history,
            commands::codex::consume_codex_reset_credit,
            commands::codex::refresh_codex_subscription_info,
            commands::codex::refresh_all_codex_quotas,
            commands::codex::refresh_current_codex_quota,
            commands::codex::codex_oauth_login_start,
            commands::chatgpt_plan::chatgpt_plan_list_accounts,
            commands::codex::codex_oauth_device_auth_start,
            modules::authorization_browser::authorization_list_browsers,
            modules::authorization_browser::authorization_validate_browser,
            commands::codex::codex_oauth_open_browser,
            modules::authorization_browser::authorization_open_link,
            commands::codex::codex_oauth_open_incognito_window,
            commands::codex::codex_oauth_open_incognito_browser,
            commands::codex::codex_oauth_login_completed,
            commands::codex::codex_oauth_submit_callback_url,
            commands::codex::codex_oauth_login_cancel,
            commands::codex::add_codex_account_with_token,
            commands::codex::add_codex_account_with_api_key,
            commands::codex::add_codex_account_from_grok,
            commands::codex::codex_acp_preview,
            modules::codex_native_api::acp_runtime::codex_acp_runtime_ready,
            commands::codex::codex_save_acp_launch,
            commands::codex::codex_refresh_acp_models,
            commands::codex::add_codex_account_from_zcode,
            commands::codex::update_codex_account_name,
            commands::codex::update_codex_account_egress_proxy,
            commands::codex::use_codex_client_proxy_defaults,
            commands::codex_proxy_country::get_codex_proxy_country_policy,
            commands::codex_proxy_country::set_codex_proxy_country_policy,
            commands::codex_proxy_country::reset_damaged_codex_proxy_country_policies,
            commands::codex_proxy_country::get_codex_proxy_env,
            commands::codex_proxy_country::set_codex_proxy_env,
            commands::codex_proxy_country::get_codex_proxy_country_checks,
            commands::codex_proxy_country::check_codex_proxy_country,
            commands::codex::test_codex_account_egress_proxy,
            commands::codex::cancel_codex_account_egress_proxy,
            commands::codex::get_codex_account_proxy_status,
            commands::codex::measure_codex_account_proxy_latency,
            commands::codex::restore_codex_account_proxy_entry,
            commands::codex_proxy_catalog::codex_proxy_catalog_list,
            commands::codex_proxy_catalog::codex_proxy_catalog_reorder,
            commands::codex_proxy_catalog::codex_proxy_catalog_import,
            commands::codex_proxy_catalog::codex_proxy_catalog_preview,
            commands::codex_proxy_catalog::codex_proxy_catalog_network,
            commands::codex_proxy_catalog::codex_proxy_catalog_insecure,
            commands::codex_proxy_catalog::codex_proxy_catalog_group_insecure,
            commands::codex_proxy_catalog::codex_proxy_catalog_rename,
            commands::codex_proxy_catalog::codex_proxy_catalog_latency,
            commands::codex_proxy_catalog::codex_proxy_catalog_refresh,
            commands::codex_proxy_catalog::codex_proxy_catalog_cancel,
            commands::codex_proxy_catalog::codex_proxy_catalog_dependencies,
            commands::codex_proxy_catalog::codex_proxy_catalog_remove,
            commands::codex_proxy_catalog::codex_proxy_catalog_set_auto_update,
            commands::codex_proxy_catalog::codex_proxy_catalog_set_default,
            commands::codex_proxy_catalog::codex_proxy_catalog_clear_default,
            commands::codex_proxy_catalog::codex_proxy_catalog_bind,
            commands::codex_proxy_catalog::codex_proxy_catalog_probe,
            commands::codex_proxy_catalog::codex_proxy_strategy_save,
            commands::codex_proxy_catalog::codex_proxy_strategy_remove,
            commands::codex_proxy_engine::codex_proxy_engine_status,
            commands::codex_proxy_engine::codex_proxy_engine_preflight,
            commands::codex_proxy_engine::codex_proxy_instance_preflight,
            commands::codex_proxy_engine::codex_proxy_activity_snapshot,
            commands::codex_proxy_engine::codex_proxy_activity_summary,
            commands::codex_proxy_engine::codex_proxy_activity_set_enabled,
            commands::codex_proxy_engine::codex_proxy_activity_clear,
            commands::codex_client_proxy::codex_proxy_target_get,
            commands::codex_client_proxy::codex_proxy_direct_hosts_get,
            commands::codex_client_proxy::codex_proxy_direct_hosts_save,
            commands::codex_unified_proxy::codex_unified_proxy_get,
            commands::codex_unified_proxy::codex_unified_proxy_preview,
            commands::codex_unified_proxy::codex_unified_proxy_apply,
            commands::codex_unified_proxy::codex_unified_proxy_disable,
            commands::codex_proxy_engine::codex_proxy_engine_install,
            commands::codex_proxy_engine::codex_proxy_engine_cancel,
            commands::codex::update_codex_api_key_credentials,
            commands::codex::sync_codex_api_key_provider_accounts,
            commands::codex::update_codex_api_key_bound_oauth_account,
            commands::codex::is_codex_oauth_port_in_use,
            commands::codex::close_codex_oauth_port,
            commands::codex::update_codex_account_tags,
            commands::codex::update_codex_account_note,
            commands::codex::update_codex_account_api_model_mappings,
            commands::codex::update_codex_account_instance_access,
            commands::codex::create_pending_codex_oauth_account,
            commands::codex::fetch_codex_account_note_mail_url,
            commands::codex::codex_wakeup_get_cli_status,
            #[cfg(any(unix, windows))]
            modules::codex_cli_daemon::codex_restart_cli_daemon,
            commands::codex::codex_wakeup_update_runtime_config,
            commands::codex::codex_wakeup_get_overview,
            commands::codex::codex_wakeup_get_state,
            commands::codex::codex_wakeup_get_pool_accounts,
            commands::codex::codex_wakeup_save_state,
            commands::codex::codex_wakeup_load_history,
            commands::codex::codex_wakeup_clear_history,
            commands::codex::codex_wakeup_cancel_scope,
            commands::codex::codex_wakeup_release_scope,
            commands::codex::codex_wakeup_test,
            commands::codex::codex_wakeup_pending_confirmations,
            commands::codex::codex_wakeup_respond_confirmation,
            commands::codex::codex_wakeup_run_task,
            commands::codex::codex_wakeup_run_enabled_tasks,
            commands::codex::load_codex_account_groups,
            commands::codex::save_codex_account_groups,
            commands::codex::load_codex_model_providers,
            commands::codex::save_codex_model_providers,
            commands::codex::codex_test_model_provider_connection,
            commands::codex::codex_model_provider_chat_test_batch,
            commands::codex::codex_cancel_model_provider_chat_test,
            commands::codex::codex_list_model_provider_models,
            commands::codex::get_codex_model_reasoning_efforts,
            commands::codex::get_codex_base_catalog_source,
            commands::codex::preview_codex_model_config_import,
            commands::codex::import_codex_model_config,
            commands::codex::export_codex_model_config,
            commands::codex::codex_query_model_provider_usage,
            commands::codex::codex_discover_remote_service,
            commands::codex::codex_query_remote_key_data,
            commands::codex::codex_local_access_get_state,
            commands::codex::codex_local_access_refresh_model_data,
            commands::codex::codex_local_access_preview_claude_code_settings,
            commands::codex::codex_local_access_apply_claude_code_settings,
            commands::codex::codex_local_access_restore_claude_code_settings,
            commands::codex::codex_local_access_query_overload_counts,
            commands::codex::codex_local_access_query_overload_attempts,
            commands::codex::codex_local_access_get_request_detail,
            commands::codex::codex_local_access_clear_request_affinity,
            commands::codex::codex_local_access_get_request_payload_logging,
            commands::codex::codex_local_access_get_request_payload_logging_status,
            commands::codex::codex_local_access_update_request_payload_logging,
            commands::codex::codex_local_access_clear_request_payloads,
            commands::codex::codex_list_instance_gateways,
            commands::codex::codex_stop_instance_gateway,
            commands::codex::codex_restart_instance_gateway,
            commands::codex::codex_local_access_save_accounts,
            commands::codex::codex_local_access_append_accounts,
            commands::codex::codex_local_access_remove_account,
            commands::codex::codex_local_access_remove_members,
            commands::codex::codex_local_access_update_member_rule,
            commands::codex::codex_local_access_recover_accounts,
            commands::codex::codex_local_access_clear_pool_failure,
            commands::codex::codex_local_access_rotate_api_key,
            commands::codex::codex_local_access_update_bound_oauth_account,
            commands::codex::codex_local_access_clear_stats,
            commands::codex::codex_local_access_query_stats,
            commands::codex::codex_local_access_monthly_token_alert,
            commands::codex::codex_local_access_query_account_window_stats,
            commands::codex::codex_local_access_query_request_logs,
            commands::codex::codex_account_proxy_recent_requests,
            commands::codex::codex_local_access_prepare_restart,
            commands::codex::codex_local_access_resume_after_failed_update,
            commands::codex::codex_local_access_restart_sidecar,
            commands::codex::codex_local_access_kill_port,
            commands::codex::codex_local_access_change_random_port,
            commands::codex::codex_local_access_update_port,
            commands::codex::codex_local_access_update_routing_strategy,
            commands::codex::codex_local_access_update_custom_routing,
            commands::codex::codex_local_access_update_account_model_rules,
            commands::codex::codex_local_access_update_account_quota_floor,
            commands::codex::codex_local_access_update_account_speed,
            commands::codex::codex_local_access_update_account_concurrency_limit,
            commands::codex::codex_local_access_update_model_rules,
            commands::codex::codex_local_access_update_model_pricings,
            commands::codex::codex_local_access_reprice_request_logs,
            commands::codex::codex_local_access_update_routing_options,
            commands::codex::codex_local_access_update_timeouts,
            commands::codex::codex_local_access_update_timeout_presets,
            commands::codex::codex_local_access_update_upstream_proxy_config,
            commands::codex::codex_local_access_update_debug_logs,
            commands::codex::codex_local_access_update_image_generation_model,
            commands::codex::codex_local_access_update_image_generation_model_catalog,
            commands::codex::codex_local_access_update_image_generation_main_model,
            commands::codex::codex_local_access_update_image_generation_accounts,
            commands::codex::codex_local_access_update_access_scope,
            commands::codex::codex_local_access_update_client_base_url_host,
            commands::codex::codex_local_access_create_api_key,
            commands::codex::codex_local_access_save_account_pool,
            commands::codex::codex_local_access_delete_account_pool,
            commands::codex::codex_local_access_detach_api_key_from_pool,
            commands::codex::codex_local_access_update_api_key,
            commands::codex::codex_local_access_set_api_key_account_priority,
            commands::codex::codex_local_access_rotate_named_api_key,
            commands::codex::codex_local_access_delete_api_key,
            commands::codex::codex_local_access_set_enabled,
            commands::codex::codex_local_access_activate,
            commands::codex::codex_local_access_test_models,
            commands::codex::codex_local_access_test,
            commands::codex::codex_local_access_chat_test,
            commands::codex::codex_local_access_chat_test_stream,
            commands::ssh_server::list_ssh_servers,
            commands::ssh_server::upsert_ssh_server,
            commands::ssh_server::delete_ssh_server,
            commands::ssh_server::select_ssh_servers,
            commands::ssh_server::set_ssh_server_selected,
            commands::ssh_server::test_ssh_server_connection,
            commands::ssh_server::sync_current_codex_account_to_ssh_server,
            commands::workbuddy::list_workbuddy_accounts,
            commands::workbuddy::refresh_workbuddy_token,
            commands::zcode::list_zcode_accounts,
            commands::grok::list_grok_accounts,
            commands::grok::refresh_grok_account,
            commands::grok::force_refresh_grok_account,
            commands::codex_instance::codex_get_instance_defaults,
            commands::codex_instance::codex_list_instances,
            commands::codex_instance::codex_get_instance_quick_config,
            commands::codex_instance::codex_save_instance_context_management,
            commands::codex_instance::codex_save_instance_quick_config,
            commands::codex_instance::codex_save_instance_model_catalog,
            commands::codex_instance::codex_save_instance_configuration,
            commands::codex_instance::codex_open_instance_config_toml,
            commands::codex_instance::codex_sync_threads_across_instances,
            commands::codex_instance::codex_sync_sessions_to_instance,
            commands::codex_instance::codex_repair_session_visibility_across_instances,
            commands::codex_instance::codex_list_session_visibility_repair_providers,
            commands::codex_instance::codex_list_session_visibility_repair_instances,
            commands::codex_instance::codex_list_sessions_across_instances,
            commands::codex_instance::codex_get_session_token_stats_across_instances,
            commands::codex_instance::codex_query_session_usage,
            commands::codex_session_usage::codex_query_session_usage_requests,
            commands::codex_instance::codex_sync_session_usage,
            commands::codex_instance::codex_move_sessions_to_trash_across_instances,
            commands::codex_instance::codex_list_trashed_sessions_across_instances,
            commands::codex_instance::codex_restore_sessions_from_trash_across_instances,
            commands::codex_instance::codex_delete_trashed_sessions_across_instances,
            commands::codex_instance::codex_empty_session_trash_across_instances,
            commands::codex_instance::codex_preview_session_export,
            commands::codex_instance::codex_export_sessions,
            commands::codex_instance::codex_preview_session_import,
            commands::codex_instance::codex_validate_session_import_paths,
            commands::codex_instance::codex_import_sessions,
            commands::codex_instance::codex_open_session_location,
            commands::codex_instance::codex_open_session_rollout,
            commands::codex_instance::codex_get_session_resume_settings,
            commands::codex_instance::codex_retry_desktop_resume,
            commands::codex_instance::codex_cancel_pending_resume,
            commands::codex_instance::codex_save_session_resume_settings,
            commands::codex_instance::codex_create_instance,
            commands::codex_instance::codex_update_instance,
            commands::codex_instance::profile_switch::codex_switch_instance_account,
            commands::codex_instance::codex_delete_instance,
            commands::codex_instance::codex_start_instance,
            commands::codex_instance::codex_cancel_instance_start,
            commands::codex_instance::codex_stop_instance,
            commands::codex_instance::codex_open_instance_window,
            commands::codex_instance::codex_focus_runtime_owner,
            commands::codex_instance::codex_close_all_instances,
            commands::codex_instance::codex_preview_instance_launch_command,
            commands::codex_instance::codex_get_instance_launch_command,
            commands::codex_instance::codex_execute_instance_launch_command,
        ])
        .build(context)
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        match &event {
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                let args: Vec<_> = urls.iter().map(ToString::to_string).collect();
                modules::external_import::handle_external_import_args(app_handle, &args, "macos-opened");
            }
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } if label == "main" => {
                modules::floating_card_window::resume_requested_main_window_restore(app_handle);
            }
            RunEvent::ExitRequested { api, .. } => {
                if modules::floating_card_window::should_keep_alive_after_main_window_destroyed()
                    && !modules::app_lifecycle::is_shutdown_started()
                {
                    api.prevent_exit();
                    modules::logger::log_info("[Window] 主窗口已销毁，应用继续在托盘运行");
                } else {
                    let first_shutdown = modules::app_lifecycle::begin_shutdown();
                    let wait_for_native =
                        first_shutdown && modules::codex_local_access::native_api_running();
                    if wait_for_native {
                        api.prevent_exit();
                        // An async timeout cannot preempt a synchronous filesystem/process probe.
                        let watchdog_app = app_handle.clone();
                        if let Err(error) = std::thread::Builder::new()
                            .name("native-api-exit-watchdog".into())
                            .spawn(move || {
                                std::thread::sleep(std::time::Duration::from_secs(20));
                                watchdog_app.exit(0);
                            })
                        {
                            modules::logger::log_warn(&format!(
                                "Unable to start API exit watchdog: {error}"
                            ));
                            app_handle.exit(0);
                        }
                    }
                    if first_shutdown {
                        if let Some(main) = app_handle.get_webview_window("main") {
                            modules::main_window_state::capture_and_save_main_window(&main);
                        }
                        commands::codex_instance::restore_mixed_model_profiles_for_app_exit();
                    }
                    modules::codex_app_injection::stop_all();
                    modules::codex_proxy_engine::shutdown_all();
                    let app_to_exit = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        if tokio::time::timeout(
                            std::time::Duration::from_secs(20),
                            modules::codex_local_access::shutdown_local_access_gateway_for_app_exit(
                            ),
                        )
                        .await
                        .is_err()
                        {
                            modules::logger::log_warn(
                                "API service shutdown exceeded the exit deadline",
                            );
                        }
                        if wait_for_native {
                            app_to_exit.exit(0);
                        }
                    });
                }
            }
            RunEvent::Exit => {
                let first_shutdown = modules::app_lifecycle::begin_shutdown();
                if first_shutdown {
                    commands::codex_instance::restore_mixed_model_profiles_for_app_exit();
                }
                modules::codex_app_injection::stop_all();
                modules::codex_proxy_engine::shutdown_all();
                tauri::async_runtime::spawn(async {
                    modules::codex_local_access::shutdown_local_access_gateway_for_app_exit().await;
                });
            }
            _ => {}
        }

        #[cfg(target_os = "macos")]
        {
            match event {
                RunEvent::Reopen { .. } => {
                    if let Err(err) = modules::floating_card_window::show_main_window(app_handle) {
                        logger::log_warn(&format!("[Window] Dock 重新打开主窗口失败: {}", err));
                    }
                }
                _ => {}
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (app_handle, event);
        }
    });
}
