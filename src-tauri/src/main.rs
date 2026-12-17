// Normal startup and the early Windows workers must never allocate a console.
#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

fn main() {
    // Resolve inherited Codex profile variables together in data_paths.
    for key in [
        "CODEX_SQLITE_HOME",
        "COCKPIT_TOOLS_DATA_DIR",
        "COCKPIT_TOOLS_PROFILE",
        "COCKPIT_TOOLS_TEST_DATA_DIR",
        "COCKPIT_TEST_DATA_DIR",
    ] {
        std::env::remove_var(key);
    }
    #[cfg(target_os = "windows")]
    if let Some(code) = antigravity_cockpit_tools_lib::try_run_codex_package_launcher() {
        std::process::exit(code);
    }
    if let Some(code) = antigravity_cockpit_tools_lib::try_run_codex_cli_resume() {
        std::process::exit(code);
    }
    antigravity_cockpit_tools_lib::run()
}
