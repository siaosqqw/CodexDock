use super::*;
use serde_json::{json, Value};

fn row(workspace: &str, user: &str, issued: i64) -> Value {
    let payload = URL_SAFE_NO_PAD.encode(
        json!({
            "email": "sample@example.invalid",
            "iat": issued, "exp": 4102444800_i64,
            "https://api.openai.com/auth": {
                "chatgpt_user_id": user,
                "chatgpt_account_id": workspace,
                "organization_id": "organization"
            }
        })
        .to_string(),
    );
    let token = format!("fixture.{payload}.fixture");
    json!({ "access_token": token, "id_token": token })
}

#[test]
fn desk_duplicate_import_json_selects_latest_for_each_workspace() {
    let old = row("a", "user", 10);
    let new = row("a", "user", 20);
    let other = row("b", "user", 15);
    for input in [
        vec![old.clone(), new.clone(), other.clone()],
        vec![new.clone(), old.clone(), other.clone()],
    ] {
        assert_eq!(
            unique_json_import_rows(input).unwrap(),
            vec![new.clone(), other.clone()]
        );
    }
    let mut web = row("a", "user", 50);
    web["account"] = json!({ "id": "a" });
    for input in [vec![web.clone(), old.clone()], vec![old.clone(), web]] {
        assert_eq!(unique_json_import_rows(input).unwrap(), vec![old.clone()]);
    }
    let mut complete = new.clone();
    complete["refresh_token"] = json!("fixture-only");
    let rows = unique_json_import_rows(vec![new.clone(), complete.clone(), new]).unwrap();
    assert_eq!(rows, vec![complete]);
}

#[tokio::test]
async fn desk_duplicate_import_preview_and_write_guard() {
    const CHILD: &str = "CODEXDOCK_TEST_IMPORT_DEDUP_DIR";
    let Some(root) = std::env::var_os(CHILD) else {
        let dir = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("desk_duplicate_import_preview_and_write_guard")
            .env(CHILD, dir.path())
            .env("COCKPIT_TOOLS_TEST_DATA_DIR", dir.path())
            .env("COCKPIT_TOOLS_DATA_DIR", dir.path())
            .env("CODEX_HOME", dir.path().join("profile"))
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
    assert_eq!(account::get_data_dir().unwrap(), PathBuf::from(root));
    let old = row("a", "user", 10);
    let current = row("a", "user", 20);
    let next = row("a", "user", 30);
    let rows = json!([current, old, current]);
    let imported = import_from_json(&rows.to_string()).await.unwrap();
    assert_eq!(imported.len(), 1);
    let saved = &imported[0];
    assert_eq!(import_credential_issued_at(&saved.tokens), Some(20));
    let mut web = row("a", "user", 50);
    web["account"] = json!({ "id": "a" });
    assert!(import_from_json(&web.to_string())
        .await
        .unwrap_err()
        .contains("网页会话"));
    let payload = URL_SAFE_NO_PAD.encode(json!({
        "iat": 5, "exp": 4102444800_i64,
        "https://api.openai.com/auth": {
            "chatgpt_user_id": "user", "chatgpt_account_id": "a", "organization_id": "organization"
        }
    }).to_string());
    let no_email = json!({ "access_token": format!("fixture.{payload}.fixture") });
    assert!(import_from_json(&no_email.to_string())
        .await
        .unwrap_err()
        .contains("早于"));
    let mut scan = CodexBatchImportScan {
        accounts: load_account_index_inner(false),
        seen: ImportChoices::default(),
        replaced: None,
    };
    let mut items: Vec<CodexBatchImportCachedItem> = Vec::new();
    for (position, value) in [
        old.clone(),
        next.clone(),
        next.clone(),
        row("b", "user", 20),
        row("b", "user", 40),
        row("a", "other", 30),
        no_email,
        web,
    ]
    .into_iter()
    .enumerate()
    {
        let item = build_codex_batch_import_item(
            "test",
            position,
            "fixture".into(),
            value,
            false,
            &mut scan,
            position,
        )
        .await;
        if let Some(replaced) = scan.replaced.take() {
            mark_batch_duplicate(&mut items[replaced].preview);
        }
        items.push(item);
    }
    let expected = [
        ("stale", false, false),
        ("existing", true, false),
        ("duplicate", false, false),
        ("duplicate", false, false),
        ("ready", true, true),
        ("invalid", false, false),
        ("stale", false, false),
        ("invalid", false, false),
    ];
    for (item, expected) in items.iter().zip(expected) {
        let preview = &item.preview;
        assert_eq!(
            (
                preview.status.as_str(),
                preview.selectable,
                preview.default_selected
            ),
            expected
        );
    }
    let late_update = import_from_json(&row("a", "user", 40).to_string())
        .await
        .unwrap();
    assert_eq!(late_update[0].id, saved.id);
    assert!(import_from_json(&next.to_string())
        .await
        .unwrap_err()
        .contains("早于"));
    let bad = row("a", "other", 50);
    assert!(import_from_json(&bad.to_string())
        .await
        .unwrap_err()
        .contains("不一致"));
    let access_only = json!({ "access_token": old["access_token"] });
    assert!(import_from_json(&access_only.to_string())
        .await
        .unwrap_err()
        .contains("早于"));
    assert_eq!(
        import_credential_issued_at(&load_account(&saved.id).unwrap().tokens),
        Some(40)
    );
    assert_eq!(load_account_index_checked().unwrap().accounts.len(), 1);

    let key = "only-a-local-fixture";
    let legacy = CodexAccount::new_api_key(
        "legacy-card".into(),
        "legacy@example.invalid".into(),
        key.into(),
        CodexApiProviderMode::OpenaiBuiltin,
        None,
        None,
        None,
        Vec::new(),
    );
    save_account(&legacy).unwrap();
    let mut index = load_account_index_inner(false).unwrap();
    index.accounts.push(account_summary_from_account(&legacy));
    save_account_index(&index).unwrap();

    let value = json!({ "auth_mode": "apikey", "OPENAI_API_KEY": key });
    let mut scan = CodexBatchImportScan {
        accounts: load_account_index_inner(false),
        seen: ImportChoices::default(),
        replaced: None,
    };
    let preview = build_codex_batch_import_item(
        "key",
        0,
        "fixture".into(),
        value.clone(),
        false,
        &mut scan,
        0,
    )
    .await
    .preview;
    assert_eq!(preview.status, "existing");
    assert_eq!(preview.account_id.as_deref(), Some(legacy.id.as_str()));
    assert!(!preview.default_selected);
    let different = json!({ "auth_mode": "apikey", "OPENAI_API_KEY": key, "api_base_url": "https://other.example.invalid/v1", "api_provider_mode": "custom" });
    let draft = api_key_draft_from_value(&different, None).unwrap().unwrap();
    let foreign = preview_account_for_draft(&draft).unwrap();
    assert!(existing_api_key_import(&index, &foreign, key)
        .unwrap()
        .is_none());
    let updated = import_from_json(&value.to_string()).await.unwrap();
    assert_eq!(updated[0].id, legacy.id);
    assert!(load_account_checked(&build_api_key_account_id(key))
        .unwrap()
        .is_none());

    // 窗口一预览新增，窗口二先写入。批量确认必须在持锁保存时拒绝覆盖。
    let full = row("parallel-oauth", "user", 200);
    let access = json!({ "access_token": row("parallel-access", "user", 200)["access_token"] });
    let api = json!({ "auth_mode": "apikey", "OPENAI_API_KEY": "parallel-local-fixture" });
    for (position, value) in [full, access, api].into_iter().enumerate() {
        let cached = build_codex_batch_import_item(
            "parallel",
            position,
            "fixture".into(),
            value.clone(),
            false,
            &mut scan,
            position,
        )
        .await;
        assert_eq!(cached.preview.status, "ready");
        let written = import_from_json(&value.to_string()).await.unwrap();
        let account = &written[0];
        let error =
            write_batch_import_draft(cached.draft.unwrap(), &cached.preview, false).unwrap_err();
        assert!(error.contains("预览后本机账号已变更"));
        assert_eq!(
            load_account(&account.id).unwrap().token_generation,
            account.token_generation
        );
    }
}
