// macOS Native Menu：Background refresh, account switching and window actions。
// 通过 include! 保持原 imp 模块作用域和 Objective-C FFI 调用路径。
fn normalize_provider_base_url(value: &str) -> String {
    let value = value.trim().trim_end_matches('/').to_ascii_lowercase();
    if value == "https://api.openai.com" {
        "https://api.openai.com/v1".to_string()
    } else {
        value
    }
}

fn codex_provider_account_base_url(account: &crate::models::codex::CodexAccount) -> Option<&str> {
    account.api_base_url.as_deref().map(str::trim).filter(|value| !value.is_empty())
        .or_else(|| (account.api_provider_mode == crate::models::codex::CodexApiProviderMode::OpenaiBuiltin)
            .then_some("https://api.openai.com/v1"))
}

fn find_codex_provider_for_account(
    providers: &[Value],
    account: &crate::models::codex::CodexAccount,
) -> Option<Value> {
    let provider_id = account
        .api_provider_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let active = |provider: &Value| !provider.get("deletedAt").and_then(Value::as_f64).is_some_and(|value| value > 0.0);
    if let Some(provider_id) = provider_id {
        if let Some(provider) = providers.iter().find(|provider| {
            json_path(Some(provider), &["id"])
                .and_then(Value::as_str)
                .map(str::trim)
                == Some(provider_id)
        }) {
            return active(provider).then(|| provider.clone());
        }
        if modules::codex_account::is_saved_codex_model_provider_id(provider_id) {
            return None;
        }
    }
    let account_base = codex_provider_account_base_url(account)
        .map(normalize_provider_base_url)
        .filter(|value| !value.is_empty())?;
    let matches: Vec<_> = providers
        .iter()
        .filter(|provider| active(provider))
        .filter(|provider| {
            json_path(Some(provider), &["baseUrl"])
                .and_then(Value::as_str)
                .map(normalize_provider_base_url)
                .as_deref() == Some(account_base.as_str())
        })
        .collect();
    if let [provider] = matches.as_slice() {
        return Some((*provider).clone());
    }
    let api_key = account.openai_api_key.as_deref().map(str::trim).filter(|key| !key.is_empty())?;
    let mut owners = matches.into_iter().filter(|provider| {
        provider.get("apiKeys").and_then(Value::as_array).is_some_and(|keys| {
            keys.iter().any(|key| key.get("apiKey").and_then(Value::as_str).map(str::trim) == Some(api_key))
        })
    });
    let provider = owners.next()?;
    owners.next().is_none().then(|| provider.clone())
}

async fn save_detected_codex_provider_integration_type(
    provider_id: &str,
    mode: &str,
) -> Result<(), String> {
    if mode != "new_api" && mode != "sub2api" {
        return Ok(());
    }
    let raw = commands::codex::load_codex_model_providers().await?;
    let mut providers: Value =
        serde_json::from_str(&raw).map_err(|err| format!("解析 Codex 模型供应商失败: {}", err))?;
    let Some(items) = providers.as_array_mut() else {
        return Ok(());
    };
    let mut changed = false;
    for provider in items {
        if provider.get("deletedAt").and_then(Value::as_f64).is_some_and(|value| value > 0.0) { continue; }
        let id_matches = json_path(Some(provider), &["id"])
            .and_then(Value::as_str)
            .map(str::trim) == Some(provider_id);
        if id_matches {
            if provider
                .get("integrationType")
                .and_then(Value::as_str)
                .map(str::trim)
                != Some(mode)
            {
                if let Some(object) = provider.as_object_mut() {
                    object.insert(
                        "integrationType".to_string(),
                        Value::String(mode.to_string()),
                    );
                    object.insert(
                        "updatedAt".to_string(),
                        Value::Number(serde_json::Number::from(
                            chrono::Utc::now().timestamp_millis(),
                        )),
                    );
                    changed = true;
                }
            }
            break;
        }
    }
    if changed {
        let data = serde_json::to_string_pretty(&providers)
            .map_err(|err| format!("序列化 Codex 模型供应商失败: {}", err))?;
        commands::codex::save_codex_model_providers(data).await?;
    }
    Ok(())
}

async fn refresh_codex_api_key_usage_for_menu(
    app: AppHandle,
    account_id: String,
) -> Result<(), String> {
    let lookup_id = account_id.clone();
    let account = tokio::task::spawn_blocking(move || modules::codex_account::load_account_checked(&lookup_id))
        .await.map_err(|error| error.to_string())??
        .ok_or_else(|| "未找到 Codex API Key 账号".to_string())?;
    if !account.is_api_key_auth() {
        commands::codex::refresh_codex_quota(app, account_id).await?;
        return Ok(());
    }
    if modules::codex_quota::account_relay_balance_disabled(&account) {
        return Ok(());
    }
    let api_key = account
        .openai_api_key
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Codex API Key 为空".to_string())?;
    let providers_raw = commands::codex::load_codex_model_providers().await?;
    let providers: Vec<Value> = serde_json::from_str(&providers_raw).unwrap_or_default();
    let provider = find_codex_provider_for_account(&providers, &account);
    let base_url = provider
        .as_ref()
        .and_then(|provider| json_path(Some(provider), &["baseUrl"]))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| codex_provider_account_base_url(&account))
        .ok_or_else(|| "Codex API Base URL 为空".to_string())?
        .to_string();
    let integration_type = provider
        .as_ref()
        .and_then(|provider| json_path(Some(provider), &["integrationType"]))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let usage_api_key = provider.as_ref()
        .and_then(|provider| provider.get("apiKeys"))
        .and_then(Value::as_array)
        .and_then(|keys| keys.iter().find(|key| key.get("apiKey").and_then(Value::as_str).map(str::trim) == Some(api_key)))
        .and_then(|key| key.get("usageApiKey"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let summary = commands::codex::codex_query_model_provider_usage(
        base_url.clone(),
        api_key.to_string(),
        integration_type,
        usage_api_key,
        Some(true),
        Some(account_id),
        provider.as_ref().and_then(|value| value.get("customUsage"))
            .filter(|value| !value.is_null())
            .map(|value| serde_json::from_value(value.clone()))
            .transpose().map_err(|_| "PROVIDER_CUSTOM_USAGE_SETTINGS_INVALID")?,
    )
    .await;
    let summary = match summary {
        Err(error) if error == modules::codex_quota::RELAY_BALANCE_DISABLED => return Ok(()),
        result => result?,
    };
    if let Some(mode) = summary.mode.as_deref() {
        let provider_id = provider
            .as_ref()
            .and_then(|provider| json_path(Some(provider), &["id"]))
            .and_then(Value::as_str);
        if let Some(provider_id) = provider_id {
            save_detected_codex_provider_integration_type(provider_id, mode).await?;
        }
    }
    let _ = crate::modules::tray::update_tray_menu(&app);
    Ok(())
}

async fn refresh_all_codex_usage_for_menu(app: AppHandle) -> Result<i32, String> {
    let accounts = modules::codex_account::list_accounts();
    let mut refreshed = 0;
    let mut last_error: Option<String> = None;
    for account in accounts {
        match refresh_codex_api_key_usage_for_menu(app.clone(), account.id.clone()).await {
            Ok(_) => refreshed += 1,
            Err(err) => last_error = Some(err),
        }
    }
    if refreshed > 0 {
        Ok(refreshed)
    } else {
        Err(last_error.unwrap_or_else(|| "没有可刷新的 Codex 账号".to_string()))
    }
}

async fn refresh_codex_api_service_pool_for_menu(app: AppHandle) -> Result<i32, String> {
    let target_ids = modules::codex_local_access::api_service_refreshable_account_ids();
    if target_ids.is_empty() {
        return Err("API 服务账号池暂无可刷新的额度".to_string());
    }
    let success_count = commands::codex::refresh_codex_quotas_batch(
        app.clone(),
        target_ids,
        Some(true),
        Some(false),
        Some(true),
    )
    .await?;
    if success_count <= 0 {
        return Err("API 服务账号池额度刷新失败".to_string());
    }
    let _ = crate::modules::tray::update_tray_menu(&app);
    Ok(success_count)
}

fn spawn_refresh(account_id: Option<String>) {
    let Some(app) = crate::get_app_handle().cloned() else {
        return;
    };

    tauri::async_runtime::spawn(async move {
        let result = match account_id {
            Some(id) if modules::codex_instance::is_api_service_bind_account_id(&id) => {
                refresh_codex_api_service_pool_for_menu(app).await
            }
            Some(id) => refresh_codex_api_key_usage_for_menu(app, id).await.map(|_| 0),
            None => refresh_all_codex_usage_for_menu(app).await,
        };
        if let Err(error) = result {
            modules::logger::log_warn(&format!("[Tray][Codex] 刷新失败: {error}"));
        }
        refresh_native_menu_snapshot();
    });
}

fn refresh_native_menu_snapshot() {
    let Some(snapshot) = build_snapshot() else {
        return;
    };
    let Ok(snapshot_json) = serde_json::to_string(&snapshot) else {
        return;
    };
    let snapshot_json = to_cstring(&snapshot_json);
    unsafe {
        macos_native_menu_update_snapshot(snapshot_json.as_ptr());
    }
    if let Some(app) = crate::get_app_handle() {
        let _ = update_status_item(app);
    }
}

fn spawn_switch_account(account_id: String) {
    let Some(app) = crate::get_app_handle().cloned() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let result = if modules::codex_instance::is_api_service_bind_account_id(&account_id) {
            commands::codex::codex_local_access_activate(app.clone(), None, None, None, None)
                .await
                .map(|_| ())
        } else {
            commands::codex::switch_codex_account(
                app.clone(), account_id, None, None, None, None, None, None,
            ).await.map(|_| ())
        };
        if let Err(error) = result {
            modules::logger::log_warn(&format!("[Tray][Codex] 切换失败: {error}"));
        }
        let _ = update_status_item(&app);
    });
}

fn open_main_window_page(page: &str) {
    if let Some(app) = crate::get_app_handle() {
        let _ = modules::floating_card_window::show_main_window_and_navigate(app, page);
    }
}

fn open_main_window() {
    if let Some(app) = crate::get_app_handle() {
        let _ = modules::floating_card_window::show_main_window(app);
    }
}
