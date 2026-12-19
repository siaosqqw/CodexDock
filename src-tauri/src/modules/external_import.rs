use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime};
use url::Url;

use crate::modules::{floating_card_window, logger};

pub const EXTERNAL_PROVIDER_IMPORT_EVENT: &str = "external:provider-import";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalProviderImportPayload {
    pub provider_id: String,
    pub page: String,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_base_url: Option<String>,
    pub auto_import: bool,
    pub activate: bool,
    pub source: String,
}

// The event only wakes the main webview. The password-bearing payload stays
// here until the listener is mounted, including during a cold start.
static PENDING: Mutex<VecDeque<Result<ExternalProviderImportPayload, String>>> =
    Mutex::new(VecDeque::new());

fn normalize_lookup_key(value: &str) -> String {
    value
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '_' })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

fn parse_boolean_like(value: Option<&String>) -> bool {
    let Some(value) = value else {
        return false;
    };
    let normalized = value.trim().to_ascii_lowercase();
    matches!(normalized.as_str(), "1" | "true" | "yes" | "on")
}

fn parse_query_map(url: &Url) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for (key, value) in url.query_pairs() {
        let normalized_key = normalize_lookup_key(key.as_ref());
        if normalized_key.is_empty() {
            continue;
        }
        map.entry(normalized_key)
            .or_insert_with(|| value.into_owned());
    }
    map
}

fn parse_external_import_url_with_reason(
    raw_url: &str,
    source: &str,
) -> Result<ExternalProviderImportPayload, String> {
    let parsed = Url::parse(raw_url).map_err(|_| "无法解析 CodexDock 导入链接")?;
    if parsed.scheme() != "codexdock"
        || !matches!(
            parsed.host_str(),
            Some("import" | "provider-import" | "account-import")
        )
        || !parsed.path().trim_matches('/').is_empty()
    {
        return Err("不支持此导入链接".into());
    }

    let query = parse_query_map(&parsed);
    let provider_raw = query
        .get("provider")
        .or_else(|| query.get("provider_id"))
        .or_else(|| query.get("providerid"))
        .or_else(|| query.get("platform"))
        .or_else(|| query.get("platform_id"))
        .or_else(|| query.get("platformid"))
        .or_else(|| query.get("target"))
        .or_else(|| query.get("page"))
        .ok_or_else(|| "缺少平台参数（provider/platform/target/page）".to_string())?;
    if !provider_raw.trim().eq_ignore_ascii_case("codex") {
        return Err("此链接不属于 Codex，未导入任何账号".into());
    }

    let token = query
        .get("token")
        .or_else(|| query.get("import_token"))
        .or_else(|| query.get("importtoken"))
        .or_else(|| query.get("payload"))
        .or_else(|| query.get("import_payload"))
        .or_else(|| query.get("importpayload"))
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    let import_url = query
        .get("import_url")
        .or_else(|| query.get("importurl"))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let api_base_url = query
        .get("api_base_url")
        .or_else(|| query.get("apibaseurl"))
        .or_else(|| query.get("base_url"))
        .or_else(|| query.get("baseurl"))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if token.is_empty() && import_url.is_none() {
        return Err(
            "缺少内容参数（token/import_token/payload/import_payload/import_url）".to_string(),
        );
    }
    if !token.is_empty() && import_url.is_some() {
        return Err("内容参数不能同时包含 token/payload 与 import_url".to_string());
    }
    if let Some(version) = query
        .get("min_app_version")
        .or_else(|| query.get("minappversion"))
    {
        // Import format compatibility follows the upstream 1.6.0 code line,
        // independently of the standalone app's release number.
        let mut parts = [0u32; 3];
        for (index, raw) in version
            .trim()
            .trim_start_matches(['v', 'V'])
            .split('.')
            .enumerate()
        {
            let slot = parts.get_mut(index).ok_or("导入链接要求的版本格式无效")?;
            *slot = raw.parse().map_err(|_| "导入链接要求的版本格式无效")?;
        }
        if parts > [1, 6, 0] {
            return Err("此链接要求更新的导入格式，当前兼容到原版 1.6.0".into());
        }
    }

    let auto_import = parse_boolean_like(
        query
            .get("auto_import")
            .or_else(|| query.get("autoimport"))
            .or_else(|| query.get("auto_submit"))
            .or_else(|| query.get("autosubmit")),
    );
    let activate = parse_boolean_like(
        query
            .get("activate")
            .or_else(|| query.get("auto_activate"))
            .or_else(|| query.get("autoactivate")),
    );

    Ok(ExternalProviderImportPayload {
        provider_id: "codex".into(),
        page: "codex".into(),
        token,
        import_url,
        api_base_url,
        auto_import,
        activate,
        source: source.to_owned(),
    })
}

pub fn take_pending_external_import() -> Result<Option<ExternalProviderImportPayload>, String> {
    PENDING
        .lock()
        .map_err(|_| "导入队列不可用")?
        .pop_front()
        .transpose()
}

pub fn handle_external_import_args<R: Runtime>(
    app: &AppHandle<R>,
    args: &[String],
    source: &str,
) -> bool {
    let requests = args
        .iter()
        .filter(|arg| arg.starts_with("codexdock://"))
        .map(|arg| parse_external_import_url_with_reason(arg, source))
        .collect::<Vec<_>>();
    if requests.is_empty() {
        return false;
    }
    match PENDING.lock() {
        Ok(mut pending) => pending.extend(requests),
        Err(_) => {
            logger::log_warn("[ExternalImport] 导入队列不可用");
            return false;
        }
    }
    if let Err(error) = floating_card_window::show_main_window(app) {
        logger::log_warn(&format!("[ExternalImport] 唤醒主窗口失败：{error}"));
    }
    if let Err(error) = app.emit_to("main", EXTERNAL_PROVIDER_IMPORT_EVENT, ()) {
        logger::log_warn(&format!("[ExternalImport] 通知主窗口失败：{error}"));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_codexdock_and_compatible_codex_requests() {
        let url = "codexdock://import?provider=codex&min_app_version=v1.6.0&activate=1&token=demo";
        let payload = parse_external_import_url_with_reason(url, "test").unwrap();
        assert!(payload.activate);
        assert_eq!(payload.token, "demo");
        for invalid in [
            url.replace("codexdock:", "cockpit-tools:"),
            url.replace("provider=codex", "provider=other"),
            url.replace("v1.6.0", "1.6.1"),
            url.replace("v1.6.0", "invalid"),
            format!("{url}&import_url=https%3A%2F%2Fexample.invalid"),
        ] {
            assert!(parse_external_import_url_with_reason(&invalid, "test").is_err());
        }
    }

    #[test]
    fn remote_bundle_and_api_destination_are_independent() {
        let url = "codexdock://import?provider=codex&import_url=https%3A%2F%2Fdownload.invalid%2Fa&api_base_url=https%3A%2F%2Fapi.invalid%2Fv1";
        let payload = parse_external_import_url_with_reason(url, "test").unwrap();
        assert_eq!(
            payload.import_url.as_deref(),
            Some("https://download.invalid/a")
        );
        assert_eq!(
            payload.api_base_url.as_deref(),
            Some("https://api.invalid/v1")
        );
        assert!(!payload.activate);
    }
}
