use super::*;

fn card(id: &str, workspace: &str, issued: i64) -> CodexAccount {
    let payload = URL_SAFE_NO_PAD.encode(json!({
        "email":"test@example.invalid", "iat":issued, "exp":4102444800_i64,
        "https://api.openai.com/auth":{"chatgpt_user_id":"user","chatgpt_account_id":workspace,"organization_id":"org"}
    }).to_string());
    let jwt = format!("local.{payload}.fixture");
    let mut a = CodexAccount::new(
        id.into(),
        "test@example.invalid".into(),
        CodexTokens {
            access_token: jwt.clone(),
            id_token: jwt,
            refresh_token: Some(format!("local-only-{id}")),
        },
    );
    a.user_id = Some("user".into());
    a.account_id = Some(workspace.into());
    a.organization_id = Some("org".into());
    a.tags = Some(vec![id.to_owned()]);
    a.account_note = Some(format!("note-{id}"));
    a.created_at = issued;
    a
}

#[test]
fn desk_duplicate_identity_domains_and_credential_selection() {
    let mut a = card("a", "first", 20);
    let mut b = card("b", "first", 30);
    let other = card("c", "second", 30);
    let mut unknown = a.clone();
    unknown.id = "unknown".into();
    unknown.user_id = None;
    let groups = duplicate_groups(&[a.clone(), b.clone(), other.clone()], None);
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0].recommended_id.as_deref(), Some("b"));
    assert_eq!(groups[1].kind, "differentWorkspace");
    assert_eq!(
        duplicate_groups(&[a.clone(), unknown], None)[0].kind,
        "suspected"
    );
    let mut conflict = other.clone();
    conflict.account_id = a.account_id.clone();
    assert!(confirmed_duplicate_key(&conflict).is_none());
    conflict.tokens.id_token.clear();
    assert!(confirmed_duplicate_key(&conflict).is_none());
    b.usage_updated_at = Some(90);
    b.quota_error = Some(crate::models::codex::CodexQuotaErrorInfo {
        code: Some("token_revoked".into()),
        message: "revoked".into(),
        timestamp: 90,
    });
    let merged = merged_card(&a, &[&a, &b]);
    assert_eq!(merged.tokens.access_token, a.tokens.access_token);
    assert!(api_account_auth_allows_routing(&merged));
    a.token_source_mode = CODEX_TOKEN_SOURCE_WEB_SESSION.into();
    assert!(confirmed_duplicate_key(&a).is_none());
}

#[test]
fn desk_duplicate_simultaneous_windows_keep_reset_duration_and_raw_precision_in_both_orders() {
    let a: crate::models::codex::CodexQuota = serde_json::from_value(json!({
        "hourly_percentage": 12, "hourly_reset_time": 500, "hourly_window_minutes": 300,
        "weekly_percentage": 79, "weekly_reset_time": 900, "weekly_window_minutes": 10080,
        "raw_data": {"rate_limit": {
            "primary_window": {"used_percent":88.25}, "secondary_window": {"used_percent":21.2}
        }}
    })).unwrap();
    let b: crate::models::codex::CodexQuota = serde_json::from_value(json!({
        "hourly_percentage": 48, "hourly_reset_time": 700, "hourly_window_minutes": 180,
        "weekly_percentage": 30, "weekly_reset_time": 950, "weekly_window_minutes": 9000,
        "hourly_window_present": true, "weekly_window_present": true,
        "raw_data": {"rate_limit": {
            "primary_window": {"used_percent":52.75}, "secondary_window": {"used_percent":70.1}
        }}
    })).unwrap();
    for (mut base, other) in [(a.clone(), &b), (b.clone(), &a)] {
        base.merge_simultaneous(other, 100);
        assert_eq!((base.hourly_percentage, base.hourly_reset_time, base.hourly_window_minutes), (12, Some(500), Some(300)));
        assert_eq!((base.weekly_percentage, base.weekly_reset_time, base.weekly_window_minutes), (30, Some(950), Some(9000)));
        assert_eq!((base.hourly_window_present, base.weekly_window_present), (Some(true), Some(true)));
        let raw = base.raw_data.unwrap();
        assert_eq!(raw["rate_limit"]["primary_window"]["used_percent"], 88.25);
        assert_eq!(raw["rate_limit"]["secondary_window"]["used_percent"], 70.1);
    }
}

#[test]
fn desk_duplicate_simultaneous_windows_prefer_live_then_later_or_unknown_reset() {
    let mut a: crate::models::codex::CodexQuota = serde_json::from_value(json!({
        "hourly_percentage": 0, "hourly_reset_time": 100,
        "weekly_percentage": 25, "weekly_reset_time": 600,
        "raw_data": {"rate_limit":{"primary_window":{"used_percent":100.0}}}
    })).unwrap();
    let mut b: crate::models::codex::CodexQuota = serde_json::from_value(json!({
        "hourly_percentage": 42, "hourly_reset_time": 200, "hourly_window_present": true,
        "weekly_percentage": 0
    })).unwrap();
    a.merge_simultaneous(&b, 100);
    assert_eq!((a.hourly_percentage, a.weekly_percentage), (42, 25));
    assert_eq!(a.weekly_window_present, Some(true));
    assert!(a.raw_data.as_ref().unwrap()["rate_limit"].get("primary_window").is_none());
    b.weekly_percentage = 25;
    b.weekly_window_present = Some(true);
    b.weekly_reset_time = Some(800);
    a.merge_simultaneous(&b, 100);
    assert_eq!(a.weekly_reset_time, Some(800));
    b.weekly_reset_time = None;
    a.merge_simultaneous(&b, 100);
    assert_eq!(a.weekly_reset_time, None);
}

#[test]
fn desk_duplicate_merged_card_combines_same_second_windows_and_ignores_missing_snapshots() {
    let mut a = card("a", "workspace", 1);
    let mut b = card("b", "workspace", 1);
    let mut missing = card("missing", "workspace", 1);
    missing.usage_updated_at = Some(1000);
    a.usage_updated_at = Some(120);
    b.usage_updated_at = Some(120);
    a.quota = Some(serde_json::from_value(json!({
        "hourly_percentage": 12, "weekly_percentage": 79, "raw_data": {"plan_type":"team"}
    })).unwrap());
    b.quota = Some(serde_json::from_value(json!({
        "hourly_percentage": 48, "weekly_percentage": 30
    })).unwrap());
    for keep in [&a, &b, &missing] {
        let merged = merged_card(keep, &[&missing, &b, &a]);
        assert_eq!(merged.usage_updated_at, Some(120));
        let quota = merged.quota.unwrap();
        assert_eq!((quota.hourly_percentage, quota.weekly_percentage), (12, 30));
        assert_eq!(quota.raw_data.unwrap()["plan_type"], "team");
    }
    b.usage_updated_at = Some(121);
    let merged = merged_card(&a, &[&a, &b]);
    assert_eq!(merged.quota.unwrap().hourly_percentage, 48);
}

#[test]
fn desk_duplicate_changes_preserve_null_and_missing_after_roundtrip() {
    let mut value = json!({"a":null,"b":true});
    let after = json!({"b":null,"c":3});
    let saved = serde_json::to_string(&ReferencePatch::between(&value, &after)).unwrap();
    let patch: ReferencePatch = serde_json::from_str(&saved).unwrap();
    assert!(patch.apply(&mut value, false, "fixture").unwrap());
    assert_eq!(value, after);
    assert!(patch.apply(&mut value, true, "fixture").unwrap());
    assert_eq!(value, json!({"a":null,"b":true}));
}

#[test]
fn desk_duplicate_merge_storage_and_undo() {
    const CHILD: &str = "CODEXDOCK_MERGE_TEST_ROOT";
    let Some(root) = std::env::var_os(CHILD) else {
        let dir = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("desk_duplicate_merge_storage_and_undo")
            .arg("--nocapture")
            .env(CHILD, dir.path())
            .env("CODEX_DESK_DATA_DIR", dir.path().join("data"))
            .env("HOME", dir.path())
            .env("CFFIXED_USER_HOME", dir.path())
            .env("CODEX_HOME", dir.path().join("official"))
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    };
    let root = PathBuf::from(root);
    assert_eq!(account::get_data_dir().unwrap(), root.join("data"));
    fs::create_dir_all(root.join("official")).unwrap();
    let official = root.join("official/config.toml");
    fs::write(&official, "# unchanged").unwrap();
    let mut a = card("keep", "first", 30);
    a.plan_type = Some("team".into());
    a.tokens.access_token = "expired".into();
    a.requires_reauth = true;
    a.egress_proxy_url = Some("http://localhost:1234".into());
    let b = card("second", "first", 20);
    let other = card("third", "other", 40);
    let mut provider = CodexAccount::new_api_key(
        "provider".into(),
        "example".into(),
        "local-api".into(),
        CodexApiProviderMode::OpenaiBuiltin,
        None,
        None,
        None,
        Vec::new(),
    );
    provider.bound_oauth_account_id = Some(b.id.clone());
    let mut index = CodexAccountIndex::new();
    for row in [&a, &b, &other, &provider] {
        save_account(row).unwrap();
        index.accounts.push(account_summary_from_account(row));
    }
    index.current_account_id = Some(b.id.clone());
    save_account_index(&index).unwrap();
    let store = account_groups_store::store(account_groups_store::CODEX).unwrap();
    let groups = json!([{"id":"one","name":"One","accountIds":["second","third","keep"]},{"id":"two","name":"Two","accountIds":["second"]}]);
    store.replace_json(&groups.to_string(), None).unwrap();
    let mut instances = codex_instance::load_instance_store().unwrap();
    instances.default_settings.bind_account_id = Some(b.id.clone());
    instances.default_settings.follow_local_account = false;
    codex_instance::save_instance_store(&instances).unwrap();
    let scope_path = codex_local_access::local_access_file_path().unwrap();
    let scope = json!({"apiKey":"local-only","port":38129,"enabled":false,"accountIds":["second","keep","third"],
        "nativeGatewayDefaultMigrated":true,"gatewayMode":"native","createdAt":10,"updatedAt":10,
        "apiKeys":[{"id":"scope","key":"local-only-scope","label":"scope","inheritAccountPool":false,
        "accountIds":["second"],"priorityAccountIds":["second"],"createdAt":10,"updatedAt":10}]});
    fs::write(&scope_path, scope.to_string()).unwrap();
    let shown = scan_duplicates().unwrap();
    assert!(!shown.recovery_required);
    let ids = shown.groups[0].account_ids.clone();
    assert_eq!(ids, vec!["keep", "second"]);
    assert!(preview_merge("keep", &["keep".into(), "third".into()]).is_err());
    let preview = preview_merge("keep", &ids).unwrap();
    assert_eq!(preview.groups, ["One", "Two"]);
    assert_eq!(preview.instances, ["默认实例"]);
    assert!(preview.current_reassigned && preview.service_changed);
    assert_eq!((preview.key_scopes, preview.linked_accounts), (1, 1));
    let serialized = serde_json::to_string(&preview).unwrap();
    assert!(!serialized.contains("local-only") && !serialized.contains("note-second"));
    let mut changed_groups = groups.clone();
    changed_groups[1]["accountIds"] = json!(["third", "second"]);
    store.replace_json(&changed_groups.to_string(), None).unwrap();
    assert!(matches!(merge_duplicates("keep", &ids, &preview.revision), Err(message) if message.contains("预览后")));
    assert!(latest_backup().unwrap().is_none());
    assert!(load_account("second").is_some());
    store.replace_json(&groups.to_string(), None).unwrap();
    let report = merge_duplicates("keep", &ids, &preview.revision).unwrap();
    assert!(!report.recovery_required);
    let backup = report.backup.unwrap();
    assert!(!report.groups.iter().any(|g| g.kind == "confirmed"));
    let merged = load_account("keep").unwrap();
    assert_eq!(merged.tokens.access_token, b.tokens.access_token);
    assert_eq!(
        merged.account_note.as_deref(),
        Some("note-keep\nnote-second")
    );
    assert_eq!(merged.created_at, a.created_at);
    assert_eq!(merged.tags.as_ref().unwrap(), &ids);
    assert_eq!(merged.egress_proxy_url, a.egress_proxy_url);
    assert_eq!(
        merged_history_sources(&merged).unwrap(),
        vec![(
            b.id.clone(),
            crate::modules::codex_quota_history::account_identity(&b)
        )]
    );
    assert!(load_account("second").is_none());
    assert!(save_account(&b).is_err());
    assert_eq!(
        read_saved_account_index()
            .unwrap()
            .unwrap()
            .current_account_id
            .as_deref(),
        Some("keep")
    );
    assert_eq!(
        codex_instance::load_default_settings()
            .unwrap()
            .bind_account_id
            .as_deref(),
        Some("keep")
    );
    assert_eq!(
        load_account("provider")
            .unwrap()
            .bound_oauth_account_id
            .as_deref(),
        Some("keep")
    );
    let api = || serde_json::from_slice::<Value>(&fs::read(&scope_path).unwrap()).unwrap();
    assert_eq!(api()["apiKeys"][0]["accountIds"], json!(["keep"]));
    assert_eq!(api()["accountIds"], json!(["keep", "third"]));
    let updated_groups = || serde_json::from_str::<Value>(&store.snapshot().unwrap().data).unwrap();
    assert_eq!(updated_groups()[0]["accountIds"], json!(["keep", "third"]));
    assert_eq!(updated_groups()[1]["accountIds"], json!(["keep"]));
    let (path, mut interrupted) = latest_backup().unwrap().unwrap();
    let encrypted = fs::read_to_string(&path).unwrap();
    assert!(!encrypted.contains("local-only") && !encrypted.contains("note-keep"));
    let mut conflicted = merged.clone();
    conflicted.account_note = Some("later edit".into());
    save_account(&conflicted).unwrap();
    assert!(restore_merge(&backup.id).is_err());
    assert!(load_account("second").is_none());
    assert_eq!(scan_duplicates().unwrap().backup.unwrap().id, backup.id);
    save_account(&merged).unwrap();
    // Simulate an exit after the account files changed but before the final backup commit.
    interrupted.committed = false;
    interrupted.write(&path).unwrap();
    let pending = scan_duplicates().unwrap();
    assert!(pending.recovery_required);
    assert!(pending.groups.is_empty());
    assert_eq!(pending.backup.unwrap().id, backup.id);
    assert!(matches!(merge_duplicates("keep", &ids, &preview.revision), Err(message) if message.contains("请先恢复")));
    let restored = restore_merge(&backup.id).unwrap();
    assert!(!restored.recovery_required);
    assert!(restored.backup.is_none());
    assert_eq!(restored.groups[0].account_ids, ids);
    assert_eq!(updated_groups(), groups);
    assert_eq!(api()["apiKeys"][0]["accountIds"], json!(["second"]));
    assert_eq!(
        load_account("provider")
            .unwrap()
            .bound_oauth_account_id
            .as_deref(),
        Some("second")
    );
    assert_eq!(
        codex_instance::load_default_settings()
            .unwrap()
            .bind_account_id
            .as_deref(),
        Some("second")
    );
    assert_eq!(load_account("keep").unwrap().account_note, a.account_note);
    assert_eq!(load_account("keep").unwrap().plan_type, a.plan_type);
    assert!(merged_history_sources(&a).unwrap().is_empty());
    assert_eq!(
        load_account("second").unwrap().tokens.access_token,
        b.tokens.access_token
    );
    assert_eq!(fs::read_to_string(official).unwrap(), "# unchanged");
    assert!(!root.join("official/auth.json").exists());
    assert!(restore_merge(&backup.id).is_err());
}
