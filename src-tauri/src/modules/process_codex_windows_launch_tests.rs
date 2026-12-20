use super::*;

const EXE: &str =
    r"C:\Program Files\WindowsApps\OpenAI.Codex_1.0.0.0_x64__publisher\app\ChatGPT.exe";
const APP: &str = r#"<Application Id="App" Executable="app/ChatGPT.exe"></Application>"#;
const SKYDIVE: &str =
    r#"<Application Id="Skydive" Executable="app\ChatGPT.exe" uap10:Parameters="--open-skydive"/>"#;

fn manifest(entries: &str) -> String {
    format!(
        r#"<Package xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10"><Applications>{entries}</Applications></Package>"#
    )
}

fn registration(entries: serde_json::Value) -> Result<Option<CodexRegisteredLaunch>, String> {
    let package = serde_json::json!({"family_name": "OpenAI.Codex_publisher", "entries": entries});
    parse_codex_registered_launch(&format!("{CODEX_REGISTRATION_RESULT_PREFIX}{package}"))
}

fn entry(id: &str, exe: &str) -> serde_json::Value {
    serde_json::json!({
        "app_id": id,
        "executable": exe, "has_parameters": id == "Skydive"
    })
}

#[test]
fn shared_executable_selects_app_in_either_order_and_revalidates_it() {
    let path = Path::new(EXE);
    let root = path.parent().unwrap().parent().unwrap();
    for entries in [format!("{APP}{SKYDIVE}"), format!("{SKYDIVE}{APP}")] {
        let xml = manifest(&entries);
        assert_eq!(
            appx_manifest_gui_executable_from_text(&xml).as_deref(),
            Some("app/ChatGPT.exe")
        );
        let hint = codex_package_hint_from_manifest(path, &xml).unwrap();
        assert_eq!(hint.app_id, "App");
        let mut request = codex_package_launch_request(
            &hint,
            None,
            None,
            &[],
            &[],
            PathBuf::new(),
            String::new(),
        );
        let valid = |request: &codex_package_launcher::LaunchRequest| {
            codex_package_launcher::matches_package_entry(request, &hint.family_name, root, &xml)
        };
        assert!(valid(&request));
        request.app_id = "Skydive".into();
        assert!(!valid(&request));
    }
    let entries = serde_json::json!([entry("Skydive", EXE), entry("App", EXE)]);
    assert_eq!(registration(entries).unwrap().unwrap().app_id, "App");
}

#[test]
fn single_and_missing_entries_keep_their_original_behavior() {
    let alternate = APP.replace("\"App\"", "\"Desktop\"");
    let hint = codex_package_hint_from_manifest(Path::new(EXE), &manifest(&alternate)).unwrap();
    assert_eq!(hint.app_id, "Desktop");
    let single = registration(serde_json::json!([entry("Desktop", EXE)]));
    assert_eq!(single.unwrap().unwrap().app_id, "Desktop");
    let missing = format!("{CODEX_REGISTRATION_RESULT_PREFIX}null");
    assert!(parse_codex_registered_launch(&missing).unwrap().is_none());
    assert!(codex_package_hint_from_manifest(Path::new(EXE), &manifest("")).is_none());
}

#[test]
fn ambiguous_or_parameterized_primary_still_fails_closed() {
    let parameterized = APP.replace("Id=", r#"uap10:Parameters="--other" Id="#);
    for entries in [
        format!("{APP}{APP}"),
        format!("{SKYDIVE}{parameterized}"),
        format!("{SKYDIVE}{}", APP.replace("\"App\"", "\"Desktop\"")),
    ] {
        assert!(codex_package_hint_from_manifest(Path::new(EXE), &manifest(&entries)).is_none());
    }
    let mut parameterized_app = entry("App", EXE);
    parameterized_app["has_parameters"] = true.into();
    for entries in [
        serde_json::json!([entry("App", EXE), entry("App", EXE)]),
        serde_json::json!([entry("Desktop", EXE), entry("Skydive", EXE)]),
        serde_json::json!([
            entry("App", EXE),
            entry("Skydive", r"C:\elsewhere\ChatGPT.exe")
        ]),
        serde_json::json!([parameterized_app, entry("Skydive", EXE)]),
    ] {
        assert_eq!(
            registration(entries).unwrap_err(),
            "Ambiguous registered Codex GUI applications"
        );
    }
}

#[test]
fn registration_probe_keeps_entries_as_an_array_on_powershell_51() {
    let script = build_codex_registered_launch_probe(Path::new(EXE));
    assert!(script.contains("$entryJson = @($entries | ForEach-Object"));
    assert!(script.contains("\"entries\":[{1}]"));
    assert!(script.contains("(^|:)Parameters$"));
}

#[test]
#[ignore = "requires the installed OpenAI.Codex Store package with App and Skydive"]
fn installed_store_manifest_and_registration_agree_without_launching() {
    let package = codex_store_packages()
        .into_iter()
        .find(|pkg| pkg.family_name.starts_with("OpenAI.Codex_"))
        .expect("OpenAI.Codex is not installed");
    let path = codex_store_gui_exe_in(&package.install_location).unwrap();
    let hint = codex_package_hint_from_path(&path).unwrap();
    let script = build_codex_registered_launch_probe(&path);
    let output = codex_launch_powershell_output(&script).unwrap();
    assert!(output.contains("Skydive"));
    let registered = parse_codex_registered_launch(&output).unwrap().unwrap();
    assert_eq!(hint.app_id, "App");
    assert_eq!(registered.app_id, hint.app_id);
    assert!(registered
        .family_name
        .eq_ignore_ascii_case(&hint.family_name));
    assert!(registered.executable.eq_ignore_ascii_case(&hint.executable));
}
