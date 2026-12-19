//! Import only the Codex subset of a Cockpit library. Source databases are never
//! opened by SQLite in place, even for a preview (opening a WAL can create sidecars).
use super::{
    account_groups_store::{self as groups, GroupStore},
    antigravity_account_index_store::IndexRead,
    atomic_write, codex_account,
    codex_account_index_store::CodexIndexStore,
    codex_local_access, codex_session_manager, codex_session_rollout_reader,
    codex_speed::{AppSpeedPreference, APP_SPEED_PREFERENCE_FILE},
    codex_wakeup::{self, CodexWakeupHistoryItem, CodexWakeupState},
    config::{PlatformProxyConfig, UserConfig},
    data_paths, instance_registry, secure_account_storage as vault,
};
use crate::models::{
    codex::{CodexAccount, CodexAccountIndex},
    codex_local_access::{CodexLocalAccessCollection, CodexLocalAccessScope},
    instance::{DefaultInstanceSettings, InstanceProfile, InstanceStore},
    ssh_server::SshServerStore,
};
use aes_gcm::{Aes256Gcm, KeyInit};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};

const ORIGIN: &str = "desk-origin.json";
const SNAPSHOT: &str = "codexdock-backup.json";
const SNAPSHOT_FORMAT: &str = "codexdock-database-v1";
const REGISTRY: &str = "codex_instances.json";
const SERVICE: &str = "codex_local_access.json";
const RULES: &str = "codex_wakeup_tasks.rules.json";
const SSH_SERVERS: &str = "ssh_servers.json";
const CODEX_SSH_SERVERS: &str = "codex_ssh_servers.json";
const PROXY_SETTINGS: &str = "codex-proxy-preferences.json";
const LAUNCH_ARGS: &str = "codex-launch-arguments.json";
const ACCOUNT_BIN: &str = "codex_account_recycle_bin";
const SESSION_BIN: &str = "codex-desk-session-trash";
const ORIGINAL_SESSION_BIN: &str = "cockpit-tools-codex-session-trash";
const RESET_DB: &str = "codex_reset_journal.sqlite";
const HISTORIES: [&str; 4] = [
    RESET_DB,
    "codex-quota-history-v1.sqlite",
    "codex_local_access_logs.sqlite",
    "codex_wakeup_state.sqlite",
];
const PROVIDERS: &str = "codex_model_providers.json";
const PROXIES: [&str; 5] = [
    "codex-proxy-env",
    "codex-proxy-country",
    "codex-proxy-sources",
    "codex-client-proxies",
    "codex-unified-proxy",
];
const CHANGED: &str = "来源在预览后发生了变化，请退出旧版并重新预览";
static SWITCH: Mutex<()> = Mutex::new(());

// Keep the previous default's path and Electron data intact. Switching the
// registry and recording the upgrade happen in the same SQLite transaction.
fn detach_default(store: &mut InstanceStore, private: &Path, name: &str, keep: bool) {
    let old = std::mem::replace(
        &mut store.default_settings,
        DefaultInstanceSettings {
            official_profile: true,
            follow_local_account: false,
            ..Default::default()
        },
    );
    if !keep {
        return;
    }
    let mut display = name.to_owned();
    let mut suffix = 2;
    while store.instances.iter().any(|i| i.name == display) {
        display = format!("{name} ({suffix})");
        suffix += 1;
    }
    store.instances.push(InstanceProfile {
        id: uuid::Uuid::new_v4().to_string(),
        name: display,
        user_data_dir: private.to_string_lossy().into_owned(),
        working_dir: old.working_dir,
        extra_args: old.extra_args,
        bind_account_id: old.bind_account_id,
        model_routing: old.model_routing,
        launch_mode: old.launch_mode,
        app_speed: old.app_speed,
        created_at: chrono::Utc::now().timestamp(),
        last_launched_at: None,
        last_pid: old.last_pid,
    });
}

pub(crate) fn separate_legacy_default(root: &Path) -> Result<(), String> {
    let private = root.join("codex-home");
    if !exists(&private)? {
        return Ok(());
    }
    let registry = root.join(REGISTRY);
    let (mut store, _) = instance_registry::read(&registry, None)?;
    if store.default_settings.official_profile {
        return Ok(());
    }
    data_paths::validate_instance_directory(&private, &data_paths::default_codex_home())?;
    let mut index = index_at(root, true)?;
    let current = index.current_account_id.take();
    let registered = store.instances.iter().any(|i| Path::new(&i.user_data_dir) == private);
    if !registered {
        if store.default_settings.follow_local_account && current.is_some() {
            store.default_settings.bind_account_id = current.clone();
        }
        let keep = fs::read_dir(&private).map_err(err)?.next().transpose().map_err(err)?.is_some()
            || store.default_settings.bind_account_id.is_some()
            || store.default_settings.model_routing.is_some()
            || !store.default_settings.extra_args.is_empty();
        detach_default(&mut store, &private, "旧版独立实例", keep);
        // Persist the former binding first. On interruption, the existing row
        // prevents duplication while the still-false marker resumes cleanup.
        if current.is_some() {
            store.default_settings.official_profile = false;
            instance_registry::save(&registry, &store, false)?;
        }
    }
    if current.is_some() {
        CodexIndexStore::new(root.to_owned()).replace(&index)?;
    }
    store.default_settings.official_profile = true;
    instance_registry::save(&registry, &store, false)
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskCopyOptions {
    external_session_dirs: Vec<PathBuf>,
    proxy_preferences: bool,
    launch_arguments: bool,
    recycle_bin: bool,
}

#[derive(Deserialize, Serialize)]
struct LaunchArguments {
    name: String,
    args: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct ProxyPreferences {
    global_proxy_url: String,
    global_proxy_no_proxy: String,
    global_proxy_platforms: Option<Vec<String>>,
    platform_proxies: std::collections::BTreeMap<String, PlatformProxyConfig>,
    codex_proxy_direct_hosts: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskPreview {
    source: PathBuf,
    current_root: PathBuf,
    accounts: usize,
    groups: usize,
    instances: usize,
    sessions: usize,
    service_members: usize,
    wakeup_tasks: usize,
    official_bindings: usize,
    has_history: bool,
    from_snapshot: bool,
    has_proxy_preferences: bool,
    launch_arguments: Vec<LaunchArguments>,
    skipped_session_dirs: Vec<PathBuf>,
    ssh_servers: usize,
    has_reset_history: bool,
    recycled_accounts: usize,
    trashed_sessions: usize,
    skipped_trash: usize,
    fingerprint: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskBackupReceipt {
    directory: PathBuf,
    skipped_session_dirs: Vec<PathBuf>,
    skipped_trash: usize,
}

#[derive(Serialize, Deserialize)]
struct CodexSshHosts {
    servers: Vec<super::codex_ssh::CodexSshServer>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DataStatus {
    current_root: PathBuf,
    previous_root: Option<PathBuf>,
}

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn private_directory() -> tempfile::Builder<'static, 'static> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, String> {
    let file = fs::File::open(path).map_err(err)?;
    serde_json::from_reader(file)
        .map_err(|e| format!("无法解析 {}，第 {} 行", path.display(), e.line()))
}

fn save_json(path: &Path, data: &impl Serialize) -> Result<(), String> {
    atomic_write::write_secret_string_atomic(path, &serde_json::to_string(data).map_err(err)?)
}

// Only call with fixed names, validated IDs or paths returned by the rollout walker.
fn exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_symlink() => Err(format!(
            "请使用原始文件，不能导入符号链接 {}",
            path.display()
        )),
        Ok(meta) if meta.is_dir() || meta.is_file() => Ok(true),
        Ok(_) => Err(format!("不支持的文件类型 {}", path.display())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(err(e)),
    }
}

fn stamp(path: &Path) -> Result<(u64, std::time::SystemTime), String> {
    let meta = fs::symlink_metadata(path).map_err(err)?;
    if !meta.is_file() {
        return Err(format!("需要普通文件 {}", path.display()));
    }
    Ok((meta.len(), meta.modified().map_err(err)?))
}

fn copy_stable(from: &Path, to: &Path) -> Result<(), String> {
    let before = stamp(from)?;
    fs::create_dir_all(to.parent().ok_or("无效的目标路径")?).map_err(err)?;
    if fs::copy(from, to).map_err(err)? != before.0 || stamp(from)? != before {
        return Err(CHANGED.into());
    }
    Ok(())
}

fn snapshot_db(source: &Path, dst: &Path, name: &str) -> Result<(), String> {
    let db = source.join(name);
    let wal = source.join(format!("{name}-wal"));
    let journal = source.join(format!("{name}-journal"));
    let state = || -> Result<_, String> {
        if exists(&journal)? && stamp(&journal)?.0 > 0 {
            return Err("来源数据库有未完成的事务，请用原应用正常退出后再导入".into());
        }
        Ok((stamp(&db)?, exists(&wal)?.then(|| stamp(&wal)).transpose()?))
    };
    let initial = state()?;
    let tmp = private_directory().tempdir().map_err(err)?;
    let copy = tmp.path().join(name);
    copy_stable(&db, &copy)?;
    if initial.1.is_some() {
        copy_stable(&wal, &tmp.path().join(format!("{name}-wal")))?;
    }
    if state()? != initial {
        return Err(CHANGED.into());
    }
    let conn = rusqlite::Connection::open(&copy).map_err(err)?;
    let verdict: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(err)?;
    if verdict != "ok" {
        return Err(format!("来源数据库损坏 {name}"));
    }
    conn.backup(rusqlite::DatabaseName::Main, dst.join(name), None)
        .map_err(err)
}

fn index_at(root: &Path, allow_empty: bool) -> Result<CodexAccountIndex, String> {
    match CodexIndexStore::new(root.to_owned()).load()? {
        IndexRead::Active(index) | IndexRead::Legacy(index) => Ok(index),
        IndexRead::Missing if allow_empty => Ok(CodexAccountIndex::new()),
        IndexRead::Missing => {
            Err("未找到 Codex 账号索引，请选择 Cockpit 数据目录或 CodexDock 备份".into())
        }
        IndexRead::InvalidLegacy(reason) => Err(reason),
    }
}

struct Transfer {
    preview: DeskPreview,
    index: CodexAccountIndex,
    groups: String,
    instances: InstanceStore,
    secrets: Vec<(PathBuf, &'static str, Value)>,
    providers: Option<Vec<Value>>,
    service_speed: Option<AppSpeedPreference>,
    service: Option<CodexLocalAccessCollection>,
    tasks: Option<CodexWakeupState>,
    history: Vec<&'static str>,
    wakeup_history: Vec<CodexWakeupHistoryItem>,
    sessions: Vec<(PathBuf, PathBuf)>,
    ssh: Option<SshServerStore>,
    codex_ssh: Option<CodexSshHosts>,
    proxy_preferences: Option<ProxyPreferences>,
    recycled: Vec<(codex_account::CodexRecycledAccount, Value)>,
    trash: Vec<TrashItem>,
    legacy_reset: bool,
}

// The encrypted payload uses the same envelope as a live Codex account, nested
// inside a recycle entry. Never carry the source library key into the new one.
#[derive(Deserialize, Serialize)]
struct RecycleEntry {
    summary: codex_account::CodexRecycledAccount,
    encrypted_account: String,
}

fn sorted_entries(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut paths: Vec<_> = fs::read_dir(dir)
        .map_err(err)?
        .map(|entry| entry.map(|e| e.path()).map_err(err))
        .collect::<Result<_, _>>()?;
    paths.sort();
    Ok(paths)
}

fn recycled_accounts(
    source: &Path,
) -> Result<Vec<(codex_account::CodexRecycledAccount, Value)>, String> {
    use super::account_file_crypto::{decrypt_envelope, read_key, SecureAccountEnvelope};
    let dir = source.join(ACCOUNT_BIN);
    let mut result = Vec::new();
    if !exists(&dir)? {
        return Ok(result);
    }
    for path in sorted_entries(&dir)? {
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        stamp(&path)?;
        let entry: RecycleEntry = read_json(&path)?;
        let summary = entry.summary;
        uuid::Uuid::parse_str(&summary.id).map_err(|_| "账号回收站条目 ID 无效")?;
        if path.file_stem() != Some(std::ffi::OsStr::new(&summary.id)) {
            return Err("账号回收站条目与文件名不一致".into());
        }
        codex_account::validate_recycle_account_id(&summary.account_id)?;
        let envelope: SecureAccountEnvelope =
            serde_json::from_str(&entry.encrypted_account).map_err(|_| "回收账号加密格式无效")?;
        if envelope.kind != "codex" {
            return Err("回收账号类型与 Codex 不符".into());
        }
        let key = read_key(&vault::local_vault_key_path(source))?;
        let data: Value = decrypt_envelope(&envelope, Aes256Gcm::new(&key.into()))?;
        let account: CodexAccount =
            serde_json::from_value(data.clone()).map_err(|_| "回收账号详情格式无效")?;
        if account.id != summary.account_id {
            return Err("回收账号 ID 与清单不一致".into());
        }
        if !codex_account::is_chatgpt_plan_account(&account) {
            result.push((summary, data));
        }
    }
    Ok(result)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrashManifest {
    session_id: String,
    title: String,
    cwd: String,
    instance_id: String,
    instance_name: String,
    instance_root: PathBuf,
    original_rollout_path: PathBuf,
    relative_rollout_path: PathBuf,
    session_index_entry: Value,
    deleted_at: Option<String>,
}

struct TrashItem {
    manifest: TrashManifest,
    file: PathBuf,
    destination: PathBuf,
}

fn session_trash(
    source: &Path,
    instances: &InstanceStore,
    digest: &mut Sha256,
) -> Result<(Vec<TrashItem>, usize), String> {
    let mut items = Vec::new();
    let mut skipped = 0;
    for bin in [SESSION_BIN, ORIGINAL_SESSION_BIN] {
        let dir = source.join(bin);
        if !exists(&dir)? {
            continue;
        }
        for batch in sorted_entries(&dir)? {
            if !exists(&batch)? || !batch.is_dir() {
                continue;
            }
            for entry in sorted_entries(&batch)? {
                if !exists(&entry)? || !entry.is_dir() || !exists(&entry.join("manifest.json"))? {
                    continue;
                }
                let manifest: TrashManifest = read_json(&entry.join("manifest.json"))?;
                digest.update(serde_json::to_vec(&manifest).map_err(err)?);
                if manifest.instance_id != "__default__"
                    && !instances
                        .instances
                        .iter()
                        .any(|i| i.id == manifest.instance_id)
                {
                    skipped += 1;
                    continue;
                }
                // Never follow a path from the manifest. Match only a rollout
                // discovered inside this entry by the existing physical walker.
                let files = entry.join("files");
                let relative = &manifest.relative_rollout_path;
                if !(relative.starts_with("sessions") || relative.starts_with("archived_sessions"))
                {
                    return Err("会话废纸篓清单路径无效".into());
                }
                let file = codex_session_manager::list_rollout_files(&files)?
                    .into_iter()
                    .find(|p| p.strip_prefix(&files).ok() == Some(relative.as_path()))
                    .ok_or("废纸篓清单中的会话文件不存在或路径无效")?;
                digest.update(file.as_os_str().as_encoded_bytes());
                digest.update(format!("{:?}", stamp(&file)?));
                let destination =
                    Path::new(SESSION_BIN).join(entry.strip_prefix(&dir).map_err(err)?);
                items.push(TrashItem {
                    manifest,
                    file,
                    destination,
                });
            }
        }
    }
    Ok((items, skipped))
}

fn write_trash(
    root: &Path,
    backup: bool,
    instances: &InstanceStore,
    item: TrashItem,
) -> Result<(), String> {
    let mut manifest = item.manifest;
    let default = manifest.instance_id == "__default__";
    let detached = root.join("codex-home");
    let dir = if default && backup {
        PathBuf::from("codex-home")
    } else {
        let profile = instances
            .instances
            .iter()
            .find(|profile| {
                if default {
                    Path::new(&profile.user_data_dir) == detached
                } else {
                    profile.id == manifest.instance_id
                }
            })
            .ok_or("找不到废纸篓会话的目标实例")?;
        manifest.instance_id = profile.id.clone();
        manifest.instance_name = profile.name.clone();
        PathBuf::from(&profile.user_data_dir)
    };
    manifest.original_rollout_path = dir.join(&manifest.relative_rollout_path);
    manifest.instance_root = dir;
    let entry = root.join(item.destination);
    if exists(&entry)? {
        return Err("会话废纸篓中存在重复条目".into());
    }
    let target = entry.join("files").join(&manifest.relative_rollout_path);
    copy_stable(&item.file, &target)?;
    let meta = codex_session_rollout_reader::metadata(&target).map_err(err)?;
    if meta
        .as_ref()
        .and_then(codex_session_manager::session_meta_id)
        .as_deref()
        != Some(manifest.session_id.as_str())
    {
        return Err("废纸篓会话 ID 与清单不一致".into());
    }
    save_json(&entry.join("manifest.json"), &manifest)
}

fn session_files(
    home: &Path,
    dest: &Path,
    files: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<usize, String> {
    if !exists(home)? {
        return Ok(0);
    }
    let mut count = 0;
    for name in ["sessions", "archived_sessions"] {
        let root = home.join(name);
        if !exists(&root)? {
            continue;
        }
        for file in codex_session_manager::list_rollout_files(&root)? {
            let target = dest.join(file.strip_prefix(home).map_err(err)?);
            files.push((file, target));
            count += 1;
        }
    }
    let index = home.join("session_index.jsonl");
    if exists(&index)? && count > 0 {
        files.push((index, dest.join("session_index.jsonl")));
    }
    Ok(count)
}

#[cfg(test)]
fn inspect(
    source: &Path,
    current: &Path,
    official_home: Option<&Path>,
) -> Result<Transfer, String> {
    inspect_selected(source, current, official_home, &DeskCopyOptions::default())
}

fn inspect_selected(
    source: &Path,
    current: &Path,
    official_home: Option<&Path>,
    options: &DeskCopyOptions,
) -> Result<Transfer, String> {
    let source = fs::canonicalize(source)
        .map_err(|e| format!("无法打开来源目录 {}，{e}", source.display()))?;
    let current = fs::canonicalize(current).map_err(err)?;
    if current.starts_with(&source) || source.starts_with(&current) {
        return Err("来源不能与当前 CodexDock 数据目录重叠".into());
    }
    let marker = source.join(SNAPSHOT);
    let snapshot = exists(&marker)?;
    if snapshot {
        if read_json::<String>(&marker)? != SNAPSHOT_FORMAT {
            return Err("不支持的 CodexDock 数据库备份格式".into());
        }
        data_paths::validate_desk_path(&source)?;
    }
    let managed = source.join("codex-home");
    let session_home = if snapshot {
        official_home.map(|_| managed.as_path())
    } else {
        official_home
    };
    collect(
        &source,
        Target::Migration(&current),
        session_home,
        snapshot,
        options,
    )
}

#[derive(Clone, Copy)]
enum Target<'a> {
    Migration(&'a Path),
    Backup,
}

fn collect(
    source: &Path,
    target: Target<'_>,
    session_home: Option<&Path>,
    from_snapshot: bool,
    options: &DeskCopyOptions,
) -> Result<Transfer, String> {
    let current = match target {
        Target::Migration(current) => current,
        Target::Backup => source,
    };
    let tmp = private_directory().tempdir().map_err(err)?;
    let scratch = tmp.path();
    for name in [
        "codex_accounts.sqlite",
        "account_groups.sqlite",
        "instance_registry.sqlite",
    ] {
        if exists(&source.join(name))? {
            snapshot_db(&source, scratch, name)?;
        }
    }
    for name in ["codex_accounts.json", "codex_account_groups.json", REGISTRY] {
        if exists(&source.join(name))? {
            copy_stable(&source.join(name), &scratch.join(name))?;
        }
    }
    let details = source.join("codex_accounts");
    let has_details = exists(&details)?;
    let allow_empty = matches!(target, Target::Backup)
        && (!has_details || fs::read_dir(&details).map_err(err)?.next().is_none());
    let original = index_at(scratch, allow_empty)?;
    let mut index = CodexAccountIndex::new();
    let mut secrets = Vec::new();
    let mut digest = Sha256::new();
    digest.update(source.as_os_str().as_encoded_bytes());
    digest.update(current.as_os_str().as_encoded_bytes());
    digest.update([session_home.is_some() as u8, from_snapshot as u8]);
    digest.update(serde_json::to_vec(options).map_err(err)?);
    exists(&source.join("codex_account_tombstones"))?;
    exists(&vault::local_vault_key_path(&source))?;
    for summary in original.accounts {
        codex_account::validate_recycle_account_id(&summary.id)?;
        exists(
            &source
                .join("codex_account_tombstones")
                .join(format!("{}.json", summary.id)),
        )?;
        if matches!(
            codex_account::account_storage_status_in_dir(&source, &summary.id)?,
            codex_account::CodexAccountStorageStatus::Deleted
        ) {
            continue;
        }
        let relative = PathBuf::from("codex_accounts").join(format!("{}.json", summary.id));
        let path = source.join(&relative);
        stamp(&path)?;
        let data: Value = vault::read_at(&source, &path)?;
        let account: CodexAccount =
            serde_json::from_value(data.clone()).map_err(|_| "来源账号详情格式无效")?;
        if account.id != summary.id {
            return Err("账号详情 ID 与索引不一致".into());
        }
        if codex_account::is_chatgpt_plan_account(&account) {
            continue;
        }
        index
            .accounts
            .push(codex_account::account_summary_from_account(&account));
        secrets.push((relative, "codex", data));
    }
    for kind in PROXIES {
        let relative = PathBuf::from(format!("{kind}.json"));
        let path = source.join(&relative);
        if exists(&path)? {
            secrets.push((relative, kind, vault::read_at(&source, &path)?));
        }
    }
    for (path, _, value) in &secrets {
        digest.update(path.as_os_str().as_encoded_bytes());
        digest.update(serde_json::to_vec(value).map_err(err)?);
    }
    let snapshot = GroupStore::new(scratch.to_owned(), groups::filename("codex")).snapshot()?;
    let mut rows = groups::parse_groups(&snapshot.data)?;
    digest.update(&snapshot.data);
    if matches!(target, Target::Migration(_)) {
        for row in &mut rows {
            if let Some(value) = row.get_mut("quotaAutoRefreshMinutes") {
                *value = (-1).into();
            }
        }
    }
    let group_data = serde_json::to_string(&rows).map_err(err)?;
    let (mut instances, _) = instance_registry::read(&scratch.join(REGISTRY), None)?;
    digest.update(serde_json::to_vec(&instances).map_err(err)?);
    let mut launch_arguments: Vec<LaunchArguments> = Vec::new();
    if options.launch_arguments {
        if exists(&source.join(LAUNCH_ARGS))? {
            launch_arguments = read_json(&source.join(LAUNCH_ARGS))?;
        }
        if !from_snapshot {
            for (name, args) in
                std::iter::once(("默认实例", &instances.default_settings.extra_args)).chain(
                    instances
                        .instances
                        .iter()
                        .map(|p| (p.name.as_str(), &p.extra_args)),
                )
            {
                if !args.trim().is_empty() {
                    launch_arguments.retain(|item| item.name != name);
                    launch_arguments.push(LaunchArguments {
                        name: name.into(),
                        args: args.clone(),
                    });
                }
            }
        }
        digest.update(serde_json::to_vec(&launch_arguments).map_err(err)?);
    }
    let mut sessions = Vec::new();
    let mut skipped_session_dirs = Vec::new();
    let mut selected = options
        .external_session_dirs
        .iter()
        .map(PathBuf::as_path)
        .collect::<std::collections::HashSet<_>>();
    if !selected.is_empty() && (session_home.is_none() || from_snapshot) {
        return Err("自定义目录仅用于复制原库会话，恢复快照请移除外部目录".into());
    }
    let mut count = 0;
    if let Some(home) = session_home {
        count += session_files(home, Path::new("codex-home"), &mut sessions)?;
    }
    let backing_up = matches!(target, Target::Backup);
    let locations = source.join("instances/codex");
    if session_home.is_some() && !instances.instances.is_empty() {
        exists(&source.join("instances"))?;
        exists(&locations)?;
    }
    for (position, profile) in instances.instances.iter_mut().enumerate() {
        let target = PathBuf::from("instances/codex").join(format!("profile-{}", position + 1));
        if let Some(home) = session_home {
            if from_snapshot {
                // The registry may contain paths from another machine. Only use the
                // fixed layout relative to this snapshot, never those stored paths.
                count += session_files(&source.join(&target), &target, &mut sessions)?;
            } else {
                let original = Path::new(&profile.user_data_dir);
                if (original.parent() == Some(locations.as_path())
                    && original.file_name().is_some())
                    || (backing_up && original == source.join("codex-home"))
                {
                    count += session_files(original, &target, &mut sessions)?;
                } else if selected.remove(original) {
                    // Match the user-picked path before inspecting it. Never canonicalize
                    // an arbitrary external directory supplied by another library.
                    data_paths::validate_instance_directory(original, home)?;
                    if !exists(original)? || fs::canonicalize(original).map_err(err)? != original {
                        return Err(format!(
                            "自定义实例目录无效或包含链接 {}",
                            original.display()
                        ));
                    }
                    count += session_files(original, &target, &mut sessions)?;
                } else {
                    skipped_session_dirs.push(original.to_owned());
                }
            }
        }
        profile.user_data_dir = target.to_string_lossy().into_owned();
        profile.last_pid = None;
        profile.extra_args.clear();
    }
    if !selected.is_empty() {
        return Err("所选目录与来源登记的自定义实例不匹配，请选择实例根目录".into());
    }
    instances.default_settings.last_pid = None;
    instances.default_settings.extra_args.clear();
    instances.default_settings.auto_sync_threads = false;
    instances.storage_revision = Default::default();
    for (file, _) in &sessions {
        digest.update(file.as_os_str().as_encoded_bytes());
        digest.update(format!("{:?}", stamp(file)?));
    }
    let providers: Option<Vec<Value>> = exists(&source.join(PROVIDERS))?
        .then(|| read_json(&source.join(PROVIDERS)))
        .transpose()?;
    digest.update(serde_json::to_vec(&providers).map_err(err)?);
    // The runtime loader can quarantine corrupt preferences. Preview must be read-only.
    let speed_path = source.join(APP_SPEED_PREFERENCE_FILE);
    let service_speed = if exists(&speed_path)? {
        let content = fs::read_to_string(&speed_path).map_err(err)?;
        AppSpeedPreference::parse(&content)
            .map_err(|e| format!("无法解析 {}，第 {} 行", speed_path.display(), e.line()))?
    } else {
        None
    };
    digest.update(serde_json::to_vec(&service_speed).map_err(err)?);
    let mut service: Option<CodexLocalAccessCollection> = exists(&source.join(SERVICE))?
        .then(|| read_json(&source.join(SERVICE)))
        .transpose()?;
    let mut tasks: Option<CodexWakeupState> = None;
    for name in [RULES, super::codex_wakeup::TASKS_FILE] {
        let path = source.join(name);
        if exists(&path)? {
            tasks = Some(read_json(&path)?);
            digest.update(fs::read(&path).map_err(err)?);
            break;
        }
    }
    if let Some(service) = &mut service {
        // Per-key usage is committed before the aggregate settings file.
        if exists(&source.join("codex_key_budgets"))? {
            for key in &mut service.api_keys {
                let path = codex_local_access::key_budget_path_at(source, &key.id);
                if exists(&path)? {
                    codex_local_access::merge_key_budget_usage(
                        &mut key.budget_usage,
                        &read_json(&path)?,
                    );
                }
            }
        }
        digest.update(serde_json::to_vec(service).map_err(err)?);
    }
    // The history DB is shared across platforms. Only serialize Codex records
    // from a private snapshot, merging pending legacy rows with the same reader.
    let wakeup_db = "wakeup_history.sqlite";
    let legacy = codex_wakeup::HISTORY_FILE;
    let has_db = exists(&source.join(wakeup_db))?;
    let has_legacy = exists(&source.join(legacy))?;
    let wakeup_history = if has_db || has_legacy {
        if has_db {
            snapshot_db(source, scratch, wakeup_db)?;
        }
        if has_legacy {
            copy_stable(&source.join(legacy), &scratch.join(legacy))?;
        }
        super::wakeup_history_store::HistoryStore::new(
            scratch.join(legacy),
            "codex",
            codex_wakeup::MAX_HISTORY_ITEMS,
        )
        .load::<CodexWakeupHistoryItem>()?
    } else {
        Vec::new()
    };
    digest.update(serde_json::to_vec(&wakeup_history).map_err(err)?);
    let mut history = Vec::new();
    for name in HISTORIES {
        if exists(&source.join(name))? {
            history.push(name);
            digest.update(name);
            if name == RESET_DB {
                digest.update(format!("{:?}", stamp(&source.join(name))?));
                let wal = source.join(format!("{name}-wal"));
                if exists(&wal)? {
                    digest.update(format!("{:?}", stamp(&wal)?));
                }
            }
        }
    }
    let ssh = if exists(&source.join(SSH_SERVERS))? {
        let mut store: SshServerStore = read_json(&source.join(SSH_SERVERS))?;
        store.selected_server_ids.clear();
        for server in &mut store.servers {
            server.last_sync = None;
        }
        digest.update(serde_json::to_vec(&store).map_err(err)?);
        Some(store)
    } else {
        None
    };
    // The separate Codex SSH commands have their own store. Keep hosts only,
    // never the previous sync target or authentication files.
    let codex_ssh = if exists(&source.join(CODEX_SSH_SERVERS))? {
        let hosts: CodexSshHosts = read_json(&source.join(CODEX_SSH_SERVERS))?;
        digest.update(serde_json::to_vec(&hosts).map_err(err)?);
        Some(hosts)
    } else {
        None
    };
    let settings_file = source.join(if from_snapshot {
        PROXY_SETTINGS
    } else {
        "config.json"
    });
    let proxy_preferences = if options.proxy_preferences && exists(&settings_file)? {
        let mut prefs: ProxyPreferences = read_json(&settings_file)?;
        prefs
            .platform_proxies
            .retain(|platform, _| platform == "codex");
        for proxy in prefs.platform_proxies.values_mut() {
            proxy.enabled = false;
        }
        if let Some(platforms) = &mut prefs.global_proxy_platforms {
            platforms.retain(|p| p == "codex");
        }
        digest.update(serde_json::to_vec(&prefs).map_err(err)?);
        Some(prefs)
    } else {
        None
    };
    let legacy_reset = exists(&source.join(super::codex_reset_automation::FILE))?;
    if legacy_reset {
        digest.update(format!(
            "{:?}",
            stamp(&source.join(super::codex_reset_automation::FILE))?
        ));
    }
    let recycled = if options.recycle_bin {
        recycled_accounts(source)?
    } else {
        Vec::new()
    };
    for entry in &recycled {
        digest.update(serde_json::to_vec(entry).map_err(err)?);
    }
    let (trash, skipped_trash) = if options.recycle_bin && session_home.is_some() {
        session_trash(source, &instances, &mut digest)?
    } else {
        (Vec::new(), 0)
    };
    let preview = DeskPreview {
        from_snapshot,
        skipped_session_dirs,
        launch_arguments,
        has_proxy_preferences: proxy_preferences.is_some(),
        ssh_servers: ssh.as_ref().map_or(0, |store| store.servers.len())
            + codex_ssh.as_ref().map_or(0, |store| store.servers.len()),
        has_reset_history: history.contains(&RESET_DB) || legacy_reset,
        recycled_accounts: recycled.len(),
        trashed_sessions: trash.len(),
        skipped_trash,
        source: source.to_owned(),
        current_root: current.to_owned(),
        accounts: index.accounts.len(),
        groups: rows.len(),
        instances: instances.instances.len(),
        sessions: count,
        service_members: service.as_ref().map_or(0, |s| s.account_ids.len()),
        wakeup_tasks: tasks.as_ref().map_or(0, |t| t.tasks.len()),
        official_bindings: service
            .as_ref()
            .map_or(0, |s| s.official_account_bindings.len()),
        has_history: !history.is_empty() || !wakeup_history.is_empty(),
        fingerprint: format!("{:x}", digest.finalize()),
    };
    Ok(Transfer {
        preview,
        index,
        groups: group_data,
        instances,
        secrets,
        providers,
        service_speed,
        service,
        tasks,
        history,
        wakeup_history,
        sessions,
        ssh,
        codex_ssh,
        proxy_preferences,
        legacy_reset,
        recycled,
        trash,
    })
}

fn stage(plan: Transfer, expected: &str) -> Result<tempfile::TempDir, String> {
    if plan.preview.fingerprint != expected {
        return Err(CHANGED.into());
    }
    let parent = plan
        .preview
        .current_root
        .parent()
        .ok_or("数据目录没有上级目录")?;
    let temp = private_directory()
        .prefix(".codex-desk-import-")
        .tempdir_in(parent)
        .map_err(err)?;
    data_paths::validate_desk_path(temp.path())?;
    write_copy(plan, temp.path(), false)?;
    Ok(temp)
}

fn write_copy(mut plan: Transfer, root: &Path, backup: bool) -> Result<(), String> {
    fs::create_dir(root.join("codex_accounts")).map_err(err)?;
    fs::create_dir(root.join("codex-home")).map_err(err)?;
    for (relative, kind, data) in plan.secrets {
        let path = root.join(relative);
        vault::write_at(root, &path, kind, &data, &[])?;
        if vault::read_at::<Value>(root, &path)? != data {
            return Err("加密后回读校验失败".into());
        }
    }
    if !plan.recycled.is_empty() {
        use super::account_file_crypto::{read_or_create_key_at, serialize_with_cipher};
        let key = read_or_create_key_at(&vault::local_vault_key_path(root))?;
        let bin = root.join(ACCOUNT_BIN);
        fs::create_dir(&bin).map_err(err)?;
        for (summary, data) in plan.recycled {
            let path = bin.join(format!("{}.json", summary.id));
            let encrypted_account = serialize_with_cipher(
                "codex",
                &serde_json::to_vec(&data).map_err(err)?,
                Aes256Gcm::new(&key.into()),
            )?;
            save_json(
                &path,
                &RecycleEntry {
                    summary,
                    encrypted_account,
                },
            )?;
        }
        if recycled_accounts(root)?.len() != plan.preview.recycled_accounts {
            return Err("回收账号回读校验失败".into());
        }
    }
    CodexIndexStore::new(root.to_owned()).replace(&plan.index)?;
    if index_at(root, false)?
        .accounts
        .iter()
        .map(|a| &a.id)
        .ne(plan.index.accounts.iter().map(|a| &a.id))
    {
        return Err("导入后的账号索引校验失败".into());
    }
    GroupStore::new(root.to_owned(), groups::filename("codex")).replace_json(&plan.groups, None)?;
    for instance in &mut plan.instances.instances {
        let dir = root.join(&instance.user_data_dir);
        fs::create_dir_all(&dir).map_err(err)?;
        if !backup {
            instance.user_data_dir = dir.to_string_lossy().into_owned();
        }
    }
    if !backup {
        let keep = plan
            .sessions
            .iter()
            .any(|(_, dest)| dest.starts_with("codex-home"))
            || plan
                .trash
                .iter()
                .any(|item| item.manifest.instance_id == "__default__")
            || plan.instances.default_settings.bind_account_id.is_some()
            || plan.instances.default_settings.model_routing.is_some();
        detach_default(
            &mut plan.instances,
            &root.join("codex-home"),
            "默认实例副本",
            keep,
        );
    }
    instance_registry::save(&root.join(REGISTRY), &plan.instances, false)?;
    for item in plan.trash {
        write_trash(root, backup, &plan.instances, item)?;
    }
    if let Some(store) = plan.ssh {
        save_json(&root.join(SSH_SERVERS), &store)?;
    }
    if let Some(hosts) = plan.codex_ssh {
        save_json(&root.join(CODEX_SSH_SERVERS), &hosts)?;
    }
    if !plan.preview.launch_arguments.is_empty() {
        save_json(&root.join(LAUNCH_ARGS), &plan.preview.launch_arguments)?;
    }
    if plan.legacy_reset {
        // The journal cursor uses the original source byte count and modification time.
        let name = super::codex_reset_automation::FILE;
        let source = plan.preview.source.join(name);
        let target = root.join(name);
        let time = stamp(&source)?.1;
        copy_stable(&source, &target)?;
        fs::File::open(&target)
            .and_then(|file| file.set_modified(time))
            .map_err(err)?;
    }
    if let Some(providers) = plan.providers {
        save_json(&root.join(PROVIDERS), &providers)?;
    }
    if let Some(speed) = plan.service_speed {
        save_json(&root.join(APP_SPEED_PREFERENCE_FILE), &speed)?;
    }
    if let Some(mut service) = plan.service {
        if !backup {
            service.enabled = false;
            service.access_scope = CodexLocalAccessScope::Localhost;
            service.client_base_url_host = Default::default();
            service.port = codex_local_access::allocate_random_local_port_excluding(
                "127.0.0.1",
                Some(service.port),
            )?;
            codex_local_access::apply_codex_local_only(&mut service)?;
            for id in &service.account_ids {
                if !plan.index.accounts.iter().any(|account| &account.id == id) {
                    service.manual_paused_account_ids.retain(|paused| paused != id);
                    if !service.paused_account_ids.contains(id) {
                        service.paused_account_ids.push(id.clone());
                    }
                }
            }
        }
        save_json(&root.join(SERVICE), &service)?;
    }
    if let Some(mut tasks) = plan.tasks {
        if !backup {
            tasks.enabled = false;
            for task in &mut tasks.tasks {
                task.enabled = false;
                task.next_run_at = None;
            }
        }
        save_json(&root.join(RULES), &tasks)?;
    }
    if !plan.wakeup_history.is_empty() {
        save_json(&root.join(codex_wakeup::HISTORY_FILE), &plan.wakeup_history)?;
    }
    for name in plan.history {
        snapshot_db(&plan.preview.source, root, name)?;
    }
    for (file, relative) in plan.sessions {
        let target = root.join(&relative);
        copy_stable(&file, &target)?;
        if !relative.ends_with("session_index.jsonl")
            && codex_session_rollout_reader::metadata(&target)
                .map_err(err)?
                .is_none()
        {
            return Err(format!(
                "会话缺少 session_meta，未切换数据目录。{}",
                file.display()
            ));
        }
    }
    if backup {
        if let Some(prefs) = &plan.proxy_preferences {
            save_json(&root.join(PROXY_SETTINGS), prefs)?;
        }
        return save_json(&root.join(SNAPSHOT), &SNAPSHOT_FORMAT);
    }
    let mut config = UserConfig {
        codex_auto_refresh_minutes: -1,
        token_keeper_enabled: false,
        codex_auto_switch_enabled: false,
        codex_startup_wakeup_enabled: false,
        codex_auto_restore_takeover_on_launch: false,
        ..UserConfig::default()
    };
    if let Some(prefs) = plan.proxy_preferences {
        config.global_proxy_enabled = false;
        config.global_proxy_url = prefs.global_proxy_url;
        config.global_proxy_no_proxy = prefs.global_proxy_no_proxy;
        config.global_proxy_platforms = prefs.global_proxy_platforms;
        config.platform_proxies = prefs.platform_proxies;
        config.codex_proxy_direct_hosts = prefs.codex_proxy_direct_hosts;
    }
    save_json(&root.join("config.json"), &config)?;
    save_json(&root.join(ORIGIN), &plan.preview.current_root)
}

#[cfg(test)]
fn backup_database(
    current: &Path,
    directory: &Path,
    session_home: Option<&Path>,
) -> Result<PathBuf, String> {
    Ok(backup_selected(
        current,
        directory,
        session_home,
        &DeskCopyOptions::default(),
    )?
    .directory)
}

fn backup_selected(
    current: &Path,
    directory: &Path,
    session_home: Option<&Path>,
    options: &DeskCopyOptions,
) -> Result<DeskBackupReceipt, String> {
    data_paths::validate_desk_path(directory)?;
    let directory = fs::canonicalize(directory).map_err(err)?;
    let current = fs::canonicalize(current).map_err(err)?;
    if directory.starts_with(&current)
        || directory
            .ancestors()
            .any(|path| path.join(SNAPSHOT).is_file())
    {
        return Err("请在当前数据库和已有备份之外选择保存目录".into());
    }
    let plan = collect(&current, Target::Backup, session_home, false, options)?;
    let prefix = chrono::Local::now()
        .format("CodexDock-%Y%m%d-%H%M%S-")
        .to_string();
    let temp = private_directory()
        .prefix(&prefix)
        .tempdir_in(&directory)
        .map_err(err)?;
    let skipped_session_dirs = plan.preview.skipped_session_dirs.clone();
    let skipped_trash = plan.preview.skipped_trash;
    write_copy(plan, temp.path(), true)?;
    Ok(DeskBackupReceipt {
        directory: temp.keep(),
        skipped_session_dirs,
        skipped_trash,
    })
}

#[tauri::command]
pub(crate) async fn desk_backup_database(
    directory: PathBuf,
    include_sessions: bool,
    options: DeskCopyOptions,
) -> Result<DeskBackupReceipt, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = SWITCH.lock().map_err(err)?;
        backup_selected(
            &super::account::get_data_dir()?,
            &directory,
            include_sessions
                .then(data_paths::default_codex_home)
                .as_deref(),
            &options,
        )
    })
    .await
    .map_err(err)?
}

fn prepare(
    source: Option<PathBuf>,
    include_sessions: bool,
    options: &DeskCopyOptions,
) -> Result<Transfer, String> {
    let home = dirs::home_dir().ok_or("无法定位用户主目录")?;
    let source = source.unwrap_or_else(|| home.join(".cockpit_tools"));
    let current = super::account::get_data_dir()?;
    inspect_selected(
        &source,
        &current,
        include_sessions
            .then(data_paths::default_codex_home)
            .as_deref(),
        options,
    )
}

fn check_switch() -> Result<(), String> {
    if data_paths::environment_data_dir().is_some() {
        return Err("当前使用环境变量指定的数据目录，无法切换数据目录".into());
    }
    if let Some(next) = data_paths::read_data_dir_preference()? {
        if next != data_paths::resolve_data_dir()? {
            return Err("数据目录已切换，请先完全退出并重新启动".into());
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn desk_migration_preview(
    source: Option<PathBuf>,
    include_sessions: bool,
    options: DeskCopyOptions,
) -> Result<DeskPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        prepare(source, include_sessions, &options).map(|p| p.preview)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub(crate) async fn desk_migrate(
    source: PathBuf,
    include_sessions: bool,
    fingerprint: String,
    options: DeskCopyOptions,
) -> Result<PathBuf, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = SWITCH.lock().map_err(err)?;
        check_switch()?;
        let plan = prepare(Some(source), include_sessions, &options)?;
        let temp = stage(plan, &fingerprint)?;
        data_paths::save_data_dir_preference(Some(temp.path()))?;
        Ok(temp.keep())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub(crate) fn desk_data_status() -> Result<DataStatus, String> {
    let current_root = super::account::get_data_dir()?;
    let marker = current_root.join(ORIGIN);
    let previous_root = exists(&marker)?.then(|| read_json(&marker)).transpose()?;
    Ok(DataStatus {
        current_root,
        previous_root,
    })
}

#[tauri::command]
pub(crate) fn desk_restore_previous() -> Result<PathBuf, String> {
    let _guard = SWITCH.lock().map_err(err)?;
    check_switch()?;
    let status = desk_data_status()?;
    let previous = status.previous_root.ok_or("没有可用的上一个数据目录")?;
    let home = dirs::home_dir().ok_or("无法定位用户主目录")?;
    let default = if data_paths::is_dev_profile() {
        data_paths::DEV_DATA_DIR
    } else {
        data_paths::DATA_DIR
    };
    if previous.parent() != status.current_root.parent()
        || !(previous == home.join(default)
            || previous
                .file_name()
                .is_some_and(|s| s.to_string_lossy().starts_with(".codex-desk-import-")))
        || fs::canonicalize(&previous).map_err(err)? != previous
    {
        return Err("上一个数据目录不是原来的 CodexDock 数据目录".into());
    }
    data_paths::save_data_dir_preference(Some(&previous))?;
    Ok(previous)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::codex::{CodexApiProviderMode, CodexAppSpeed};
    use crate::modules::codex_speed::get_api_service_app_speed_config;
    use serde_json::json;

    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let source = root.join("source");
        fs::create_dir_all(source.join("codex_accounts")).unwrap();
        fs::create_dir(root.join("active")).unwrap();
        fs::write(root.join("active/keep"), "unchanged").unwrap();
        let account = CodexAccount::new_api_key(
            "fixture".into(),
            "test@example.invalid".into(),
            "local-test-key".into(),
            CodexApiProviderMode::OpenaiBuiltin,
            None,
            None,
            None,
            vec![],
        );
        let mut index = CodexAccountIndex::new();
        index
            .accounts
            .push(codex_account::account_summary_from_account(&account));
        vault::write_at(
            &source,
            &source.join("codex_accounts/fixture.json"),
            "codex",
            &account,
            &[],
        )
        .unwrap();
        CodexIndexStore::new(source.clone())
            .replace(&index)
            .unwrap();
        GroupStore::new(source.clone(),groups::filename("codex")).replace_json(
            r#"[{"id":"g","name":"team","accountIds":["fixture"],"quotaAutoRefreshMinutes":5}]"#,None).unwrap();
        let profile = source.join("instances/codex/one");
        fs::create_dir_all(profile.join("sessions")).unwrap();
        fs::write(
            profile.join("sessions/rollout-one.jsonl"),
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"one\"}}\n",
        )
        .unwrap();
        fs::write(profile.join("auth.json"), "do not copy").unwrap();
        let instances:InstanceStore=serde_json::from_value(json!({"instances":[{
            "id":"one","name":"One","userDataDir":profile,"extraArgs":"--user-data-dir=external",
            "bindAccountId":"fixture","createdAt":1,"lastPid":1234}],"defaultSettings":{"autoSyncThreads":true}})).unwrap();
        instance_registry::save(&source.join(REGISTRY), &instances, false).unwrap();
        save_json(&source.join(SERVICE),&json!({"enabled":true,"port":1455,"apiKey":"fixture","accountIds":["fixture","missing"],"createdAt":1,"updatedAt":1})).unwrap();
        save_json(&source.join(RULES),&json!({"enabled":true,"tasks":[{"id":"job","name":"Job","enabled":true,"accountIds":["fixture"],"schedule":{"kind":"daily","dailyTime":"10:00"},"createdAt":1,"updatedAt":1}]})).unwrap();
        dir
    }

    #[test]
    fn desk_snapshot_restores_selected_directories_and_disabled_preferences() {
        let dir = fixture();
        let base = dir.path().canonicalize().unwrap();
        let source = base.join("source");
        let official = base.join("official");
        fs::create_dir(&official).unwrap();
        let external = base.join("custom");
        fs::rename(source.join("instances/codex/one"), &external).unwrap();
        let mut store = instance_registry::read(&source.join(REGISTRY), None)
            .unwrap()
            .0;
        store.instances[0].user_data_dir = external.to_string_lossy().into_owned();
        instance_registry::save(&source.join(REGISTRY), &store, false).unwrap();
        let preview = inspect(&source, &base.join("active"), Some(&official))
            .unwrap()
            .preview;
        assert_eq!(preview.sessions, 0);
        assert_eq!(preview.skipped_session_dirs, [external.clone()]);
        let mut options = DeskCopyOptions {
            external_session_dirs: vec![external],
            proxy_preferences: true,
            launch_arguments: true,
            recycle_bin: false,
        };
        save_json(
            &source.join("config.json"),
            &json!({
                "global_proxy_enabled": true, "global_proxy_url":"http://localhost:7855",
                "platform_proxies": {
                    "codex":{"enabled":true,"url":"http://localhost:7833","no_proxy":""},
                    "other":{"enabled":true,"url":"http://localhost:7844","no_proxy":""}
                },
                "codex_proxy_direct_hosts": ["example.invalid"], "unrelated":"not-a-preference"
            }),
        )
        .unwrap();
        save_json(
            &source.join(SSH_SERVERS),
            &json!({
                "version":"2", "selected_server_ids":["srv"],
                "servers":[{"id":"srv","name":"lab","host":"example.invalid","port":22,
                    "username":"me","codex_home":"~/.codex","auth":{"kind":"agent"},
                    "created_at":1,"updated_at":1,"sync_on_codex_switch":true}]
            }),
        )
        .unwrap();
        save_json(
            &source.join(CODEX_SSH_SERVERS),
            &json!({
                "selected_id":"legacy", "servers":[{"id":"legacy","name":"test",
                    "host":"old.example.invalid","port":22,"user":"me","remoteCodexDir":"~/.codex"}]
            }),
        )
        .unwrap();
        let db = rusqlite::Connection::open(source.join(RESET_DB)).unwrap();
        db.execute_batch("CREATE TABLE marker(n INTEGER); INSERT INTO marker VALUES (7)")
            .unwrap();
        drop(db);
        let snapshot = backup_selected(&source, &base, Some(&official), &options)
            .unwrap()
            .directory;
        assert!(!fs::read_to_string(snapshot.join(PROXY_SETTINGS))
            .unwrap()
            .contains("not-a-preference"));
        assert!(
            inspect_selected(&snapshot, &base.join("active"), Some(&official), &options).is_err()
        );
        options.external_session_dirs.clear();
        let plan =
            inspect_selected(&snapshot, &base.join("active"), Some(&official), &options).unwrap();
        assert_eq!(plan.preview.sessions, 1);
        assert_eq!(plan.preview.ssh_servers, 2);
        assert!(plan.preview.has_reset_history);
        assert_eq!(plan.preview.launch_arguments.len(), 1);
        let hash = plan.preview.fingerprint.clone();
        let restored = stage(plan, &hash).unwrap();
        let root = restored.path();
        let settings: UserConfig = read_json(&root.join("config.json")).unwrap();
        assert!(!settings.global_proxy_enabled);
        assert_eq!(settings.global_proxy_url, "http://localhost:7855");
        assert_eq!(settings.platform_proxies.len(), 1);
        assert!(!settings.platform_proxies["codex"].enabled);
        assert_eq!(settings.codex_proxy_direct_hosts, ["example.invalid"]);
        let ssh: SshServerStore = read_json(&root.join(SSH_SERVERS)).unwrap();
        assert!(ssh.selected_server_ids.is_empty());
        let hosts: Value = read_json(&root.join(CODEX_SSH_SERVERS)).unwrap();
        assert_eq!(hosts["servers"][0]["id"], "legacy");
        assert!(hosts.get("selected_id").is_none());
        let store = instance_registry::read(&root.join(REGISTRY), None)
            .unwrap()
            .0;
        assert!(store.instances[0].extra_args.is_empty());
        assert!(root.join(LAUNCH_ARGS).is_file());
        assert!(root
            .join("instances/codex/profile-1/sessions/rollout-one.jsonl")
            .is_file());
        assert!(!root.join("instances/codex/profile-1/auth.json").exists());
        let db = rusqlite::Connection::open(root.join(RESET_DB)).unwrap();
        assert_eq!(
            db.query_row("SELECT n FROM marker", [], |r| r.get::<_, i32>(0))
                .unwrap(),
            7
        );
    }

    #[test]
    fn desk_snapshot_rekeys_recycled_accounts_and_rebases_trashed_sessions() {
        let dir = fixture();
        let base = dir.path().canonicalize().unwrap();
        let source = base.join("source");
        let official = base.join("official");
        fs::create_dir(&official).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let bin = source.join(ACCOUNT_BIN);
        fs::create_dir(&bin).unwrap();
        let encrypted = fs::read_to_string(source.join("codex_accounts/fixture.json")).unwrap();
        save_json(&bin.join(format!("{id}.json")), &json!({
            "summary":{"id":id,"account_id":"fixture","email":"test@example.invalid","deleted_at":1},
            "encrypted_account":encrypted
        })).unwrap();
        let entry = source.join(ORIGINAL_SESSION_BIN).join("day/item");
        let relative = "sessions/rollout-deleted.jsonl";
        fs::create_dir_all(entry.join("files/sessions")).unwrap();
        fs::write(
            entry.join("files").join(relative),
            r#"{"type":"session_meta","payload":{"id":"deleted"}}"#,
        )
        .unwrap();
        let mut manifest = json!({
            "sessionId":"deleted","title":"test","cwd":"/tmp","instanceId":"__default__",
            "instanceName":"default","instanceRoot":official,
            "originalRolloutPath":official.join("must-not-be-written"),"relativeRolloutPath":relative,
            "sessionIndexEntry":{"id":"deleted"}
        });
        save_json(&entry.join("manifest.json"), &manifest).unwrap();
        let options = DeskCopyOptions {
            recycle_bin: true,
            ..Default::default()
        };
        let snapshot = backup_selected(&source, &base, Some(&official), &options)
            .unwrap()
            .directory;
        let plan =
            inspect_selected(&snapshot, &base.join("active"), Some(&official), &options).unwrap();
        assert_eq!(plan.preview.recycled_accounts, 1);
        assert_eq!(plan.preview.trashed_sessions, 1);
        let hash = plan.preview.fingerprint.clone();
        let restored = stage(plan, &hash).unwrap();
        let root = restored.path();
        let (summary, data) = recycled_accounts(root).unwrap().pop().unwrap();
        assert_eq!(summary.id, id);
        assert_eq!(data["id"], "fixture");
        let new_entry = root.join(SESSION_BIN).join("day/item");
        let updated: TrashManifest = read_json(&new_entry.join("manifest.json")).unwrap();
        assert_eq!(updated.instance_root, root.join("codex-home"));
        assert_ne!(updated.instance_id, "__default__");
        assert_eq!(
            updated.original_rollout_path,
            root.join("codex-home").join(relative)
        );
        assert!(new_entry.join("files").join(relative).is_file());
        assert!(!official.join("must-not-be-written").exists());
        manifest["relativeRolloutPath"] = json!("sessions/../../outside");
        save_json(&entry.join("manifest.json"), &manifest).unwrap();
        assert!(
            inspect_selected(&source, &base.join("active"), Some(&official), &options).is_err()
        );
        let original = inspect(&source, &base.join("active"), None).unwrap();
        assert!(original.recycled.is_empty() && original.trash.is_empty());
    }

    #[test]
    fn desk_snapshot_merges_pending_budgets_and_only_codex_history() {
        use crate::models::codex_local_access::CodexApiKeyBudgetUsage;
        use crate::modules::wakeup_history_store::HistoryStore;
        let fixture = fixture();
        let base = fixture.path().canonicalize().unwrap();
        let source = base.join("source");
        let mut service: CodexLocalAccessCollection = read_json(&source.join(SERVICE)).unwrap();
        service.api_keys.push(
            serde_json::from_value(json!({
                "id":"key-a", "label":"test", "key":"fixture-secret"
            }))
            .unwrap(),
        );
        service.api_keys[0].budget_usage.unmetered_requests = 2;
        save_json(&source.join(SERVICE), &service).unwrap();
        let path = codex_local_access::key_budget_path_at(&source, "key-a");
        fs::create_dir(path.parent().unwrap()).unwrap();
        save_json(
            &path,
            &CodexApiKeyBudgetUsage {
                lifetime_microusd: 42,
                ..Default::default()
            },
        )
        .unwrap();
        let legacy = source.join(codex_wakeup::HISTORY_FILE);
        let entry = |id: &str| -> CodexWakeupHistoryItem {
            serde_json::from_value(
                json!({"id":id,"runId":id,"timestamp":100,"triggerType":"manual",
                "accountId":"fixture","accountEmail":"fixture@example.invalid","success":true}),
            )
            .unwrap()
        };
        HistoryStore::new(legacy.clone(), "codex", 10)
            .add(&[entry("one")])
            .unwrap();
        HistoryStore::new(legacy.clone(), "other", 10)
            .add(&[entry("excluded")])
            .unwrap();
        save_json(&legacy, &vec![entry("two")]).unwrap();
        let snapshot = backup_database(&source, &base, None).unwrap();
        assert!(!snapshot.join("wakeup_history.sqlite").exists());
        let restored = inspect(&snapshot, &base.join("active"), None).unwrap();
        let usage = restored.service.unwrap().api_keys.remove(0).budget_usage;
        assert_eq!((usage.lifetime_microusd, usage.unmetered_requests), (42, 2));
        let mut ids = restored
            .wakeup_history
            .into_iter()
            .map(|item| item.id)
            .collect::<Vec<_>>();
        ids.sort();
        assert_eq!(ids, ["one", "two"]);
    }

    #[test]
    fn desk_old_default_stays_separate_across_restarts() {
        let fixture = fixture();
        let root = fixture.path().canonicalize().unwrap().join("source");
        let private = root.join("codex-home");
        fs::create_dir(&private).unwrap();
        fs::write(private.join("auth.json"), "private login").unwrap();
        let registry = root.join(REGISTRY);
        let (mut store, _) = instance_registry::read(&registry, None).unwrap();
        store.default_settings.bind_account_id = Some("__api_service__".into());
        store.default_settings.follow_local_account = false;
        store.default_settings.extra_args = "--private".into();
        store.default_settings.last_pid = Some(999);
        instance_registry::save(&registry, &store, false).unwrap();
        separate_legacy_default(&root).unwrap();
        let (mut next, _) = instance_registry::read(&registry, None).unwrap();
        assert!(next.default_settings.official_profile);
        assert!(!next.default_settings.follow_local_account);
        assert!(next.default_settings.bind_account_id.is_none());
        assert!(next.default_settings.last_pid.is_none());
        assert!(next.default_settings.extra_args.is_empty());
        let old = next.instances.last().unwrap();
        assert_eq!(Path::new(&old.user_data_dir), private);
        assert_eq!(old.bind_account_id.as_deref(), Some("__api_service__"));
        assert_eq!(old.last_pid, Some(999));
        assert_eq!(old.extra_args, "--private");
        next.default_settings.bind_account_id = Some("new".into());
        instance_registry::save(&registry, &next, false).unwrap();
        separate_legacy_default(&root).unwrap();
        let (again, _) = instance_registry::read(&registry, None).unwrap();
        assert_eq!(again.default_settings.bind_account_id.as_deref(), Some("new"));
        assert_eq!(again.instances.len(), store.instances.len() + 1);
        assert_eq!(fs::read_to_string(private.join("auth.json")).unwrap(), "private login");
    }

    #[test]
    fn desk_old_default_preserves_followed_account_before_clearing_current() {
        let fixture = fixture();
        let root = fixture.path().canonicalize().unwrap().join("source");
        fs::create_dir(root.join("codex-home")).unwrap();
        let mut index = index_at(&root, false).unwrap();
        index.current_account_id = Some("fixture".into());
        CodexIndexStore::new(root.clone()).replace(&index).unwrap();
        separate_legacy_default(&root).unwrap();
        let registry = root.join(REGISTRY);
        let (mut store, _) = instance_registry::read(&registry, None).unwrap();
        assert!(index_at(&root, false).unwrap().current_account_id.is_none());
        assert_eq!(store.instances.last().unwrap().bind_account_id.as_deref(), Some("fixture"));
        // Replay after interruption between the two independent SQLite commits.
        store.default_settings.official_profile = false;
        instance_registry::save(&registry, &store, false).unwrap();
        let mut interrupted = index_at(&root, false).unwrap();
        interrupted.current_account_id = Some("fixture".into());
        CodexIndexStore::new(root.clone()).replace(&interrupted).unwrap();
        separate_legacy_default(&root).unwrap();
        let (again, _) = instance_registry::read(&registry, None).unwrap();
        assert_eq!(again.instances.len(), store.instances.len());
        assert!(again.default_settings.official_profile);
        assert!(index_at(&root, false).unwrap().current_account_id.is_none());
    }

    #[test]
    fn desk_speed_preview_rejects_changes_and_leaves_invalid_source_intact() {
        let dir = fixture();
        let base = dir.path().canonicalize().unwrap();
        let source = base.join("source");
        let current = base.join("active");
        let path = source.join(APP_SPEED_PREFERENCE_FILE);
        let absent = inspect(&source, &current, None).unwrap().preview;
        fs::write(&path, " \n\t").unwrap();
        let blank = inspect(&source, &current, None).unwrap();
        assert!(blank.service_speed.is_none());
        assert_eq!(blank.preview.fingerprint, absent.fingerprint);

        save_json(&path, &json!({"speed":"fast"})).unwrap();
        let preview = inspect(&source, &current, None).unwrap().preview;
        save_json(&path, &json!({"speed":"standard"})).unwrap();
        let changed = inspect(&source, &current, None).unwrap();
        assert!(matches!(stage(changed, &preview.fingerprint), Err(e) if e == CHANGED));

        let invalid = r#"{"speed":"unknown"}"#;
        fs::write(&path, invalid).unwrap();
        assert!(
            matches!(inspect(&source, &current, None), Err(e) if e.contains(APP_SPEED_PREFERENCE_FILE))
        );
        assert_eq!(fs::read_to_string(path).unwrap(), invalid);
    }

    #[test]
    fn desk_backup_database_moves_with_its_managed_sessions() {
        let fixture = fixture();
        let base = fixture.path().canonicalize().unwrap();
        let source = base.join("source");
        let destination = base.join("backups");
        fs::create_dir(&destination).unwrap();
        save_json(&source.join(ORIGIN), &base.join("old-library")).unwrap();
        save_json(
            &source.join("config.json"),
            &json!({"private": "unrelated"}),
        )
        .unwrap();
        let providers = json!([{"id":"test-provider"}]);
        save_json(&source.join(PROVIDERS), &providers).unwrap();
        let default = base.join(".codex");
        fs::create_dir_all(default.join("archived_sessions")).unwrap();
        fs::write(
            default.join("archived_sessions/rollout-default.jsonl"),
            r#"{"type":"session_meta","payload":{"id":"default"}}"#,
        )
        .unwrap();
        fs::write(default.join("session_index.jsonl"), "index").unwrap();
        fs::write(default.join("auth.json"), "exclude").unwrap();
        let first = backup_database(&source, &destination, None).unwrap();
        assert!(!first.join(APP_SPEED_PREFERENCE_FILE).exists());
        let speed = json!({"speed":"ultrafast"});
        save_json(&source.join(APP_SPEED_PREFERENCE_FILE), &speed).unwrap();
        let snapshot = backup_database(&source, &destination, Some(&default)).unwrap();
        assert_ne!(first, snapshot);
        assert!(first.join(SNAPSHOT).is_file());
        assert!(!first.join("codex-home/archived_sessions").exists());
        assert!(!first.join("instances/codex/profile-1/sessions").exists());
        assert!(!snapshot.join(ORIGIN).exists());
        assert!(!snapshot.join("config.json").exists());
        assert!(!snapshot.join("codex-home/auth.json").exists());
        assert!(!snapshot
            .join("instances/codex/profile-1/auth.json")
            .exists());
        assert_eq!(
            read_json::<Value>(&snapshot.join(PROVIDERS)).unwrap(),
            providers
        );
        assert!(
            read_json::<CodexLocalAccessCollection>(&snapshot.join(SERVICE))
                .unwrap()
                .enabled
        );
        assert!(
            read_json::<CodexWakeupState>(&snapshot.join(RULES))
                .unwrap()
                .tasks[0]
                .enabled
        );
        assert_eq!(
            read_json::<PathBuf>(&source.join(ORIGIN)).unwrap(),
            base.join("old-library")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&snapshot).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }

        let moved = base.join("moved");
        fs::rename(snapshot, &moved).unwrap();
        fs::remove_dir_all(&source).unwrap();
        let official = base.join("official");
        fs::create_dir(&official).unwrap();
        fs::write(official.join("sessions"), "must not read").unwrap();
        let registry = moved.join(REGISTRY);
        let mut store = instance_registry::read(&registry, None).unwrap().0;
        let decoy = moved.join("instances/codex/untrusted");
        fs::create_dir(&decoy).unwrap();
        fs::write(decoy.join("sessions"), "must not read").unwrap();
        store.instances[0].user_data_dir = decoy.to_string_lossy().into_owned();
        instance_registry::save(&registry, &store, false).unwrap();

        let current = base.join("active");
        assert_eq!(inspect(&moved, &current, None).unwrap().preview.sessions, 0);
        let plan = inspect(&moved, &current, Some(&official)).unwrap();
        let preview = &plan.preview;
        assert_eq!(
            (
                preview.accounts,
                preview.instances,
                preview.groups,
                preview.sessions,
                preview.service_members,
                preview.wakeup_tasks
            ),
            (1, 1, 1, 2, 2, 1)
        );
        let fingerprint = preview.fingerprint.clone();
        let restored = stage(plan, &fingerprint).unwrap();
        let root = restored.path();
        assert!(root
            .join("codex-home/archived_sessions/rollout-default.jsonl")
            .is_file());
        assert!(root.join("codex-home/session_index.jsonl").is_file());
        let (profiles, _) = instance_registry::read(&root.join(REGISTRY), None).unwrap();
        let profile = &profiles.instances[0];
        assert_eq!(profile.bind_account_id.as_deref(), Some("fixture"));
        assert!(Path::new(&profile.user_data_dir)
            .join("sessions/rollout-one.jsonl")
            .is_file());
        assert_eq!(
            read_json::<Value>(&root.join(PROVIDERS)).unwrap(),
            providers
        );
        assert_eq!(
            read_json::<Value>(&root.join(APP_SPEED_PREFERENCE_FILE)).unwrap(),
            speed
        );
        assert!(
            !read_json::<CodexLocalAccessCollection>(&root.join(SERVICE))
                .unwrap()
                .enabled
        );
        assert!(
            !read_json::<CodexWakeupState>(&root.join(RULES))
                .unwrap()
                .tasks[0]
                .enabled
        );
        assert_eq!(read_json::<PathBuf>(&root.join(ORIGIN)).unwrap(), current);
        assert!(!root.join(SNAPSHOT).exists());
        save_json(&moved.join(SNAPSHOT), &"unknown-version").unwrap();
        assert!(inspect(&moved, &current, Some(&official)).is_err());
    }

    #[test]
    fn desk_backup_database_rejects_unsafe_destinations_and_incomplete_copies() {
        let fixture = fixture();
        let base = fixture.path().canonicalize().unwrap();
        let source = base.join("source");
        let official = base.join(".codex");
        let destination = base.join("backups");
        fs::create_dir(&official).unwrap();
        fs::create_dir(&destination).unwrap();
        for invalid in [&source, &source.join("instances"), &official] {
            assert!(backup_database(&source, invalid, None).is_err());
        }
        #[cfg(unix)]
        {
            let alias = base.join("alias");
            std::os::unix::fs::symlink(&source, &alias).unwrap();
            assert!(backup_database(&source, &alias, None).is_err());
        }
        fs::write(
            source.join("instances/codex/one/sessions/rollout-one.jsonl"),
            "invalid",
        )
        .unwrap();
        assert!(backup_database(&source, &destination, Some(&official)).is_err());
        assert_eq!(fs::read_dir(&destination).unwrap().count(), 0);
        let snapshot = backup_database(&source, &destination, None).unwrap();
        assert!(backup_database(&source, &snapshot, None).is_err());
        #[cfg(unix)]
        {
            let profile = snapshot.join("instances/codex/profile-1");
            fs::remove_dir(&profile).unwrap();
            std::os::unix::fs::symlink(&official, &profile).unwrap();
            assert!(inspect(&snapshot, &source, Some(&official)).is_err());
        }
    }

    #[test]
    fn desk_copy_rekeys_secrets_and_pauses_background_actions() {
        let fixture = fixture();
        let root = fixture.path().canonicalize().unwrap();
        let source = root.join("source");
        let current = root.join("active");
        let original = fs::read(source.join("codex_accounts/fixture.json")).unwrap();
        let official = root.join("official");
        fs::create_dir_all(official.join("archived_sessions")).unwrap();
        fs::write(
            official.join("archived_sessions/rollout-old.jsonl"),
            r#"{"type":"session_meta","payload":{"id":"old"}}"#,
        )
        .unwrap();
        let mut service: CodexLocalAccessCollection = read_json(&source.join(SERVICE)).unwrap();
        service.paused_account_ids.push("missing".into());
        service.manual_paused_account_ids.push("missing".into());
        save_json(&source.join(SERVICE), &service).unwrap();
        let first = inspect(&source, &current, Some(&official)).unwrap().preview;
        assert_eq!(
            (
                first.accounts,
                first.instances,
                first.groups,
                first.sessions,
                first.wakeup_tasks
            ),
            (1, 1, 1, 2, 1)
        );
        let staged = stage(
            inspect(&source, &current, Some(&official)).unwrap(),
            &first.fingerprint,
        )
        .unwrap();
        let dest = staged.path();
        assert!(!dest.join(APP_SPEED_PREFERENCE_FILE).exists());
        let copy = dest.join("codex_accounts/fixture.json");
        assert_ne!(
            fs::read(vault::local_vault_key_path(&source)).unwrap(),
            fs::read(vault::local_vault_key_path(dest)).unwrap()
        );
        assert!(!fs::read_to_string(&copy)
            .unwrap()
            .contains("local-test-key"));
        assert_eq!(
            vault::read_at::<CodexAccount>(dest, &copy).unwrap().id,
            "fixture"
        );
        assert_eq!(
            fs::read(source.join("codex_accounts/fixture.json")).unwrap(),
            original
        );
        let store = instance_registry::read(&dest.join(REGISTRY), None)
            .unwrap()
            .0;
        assert!(!store.default_settings.auto_sync_threads);
        let instance = &store.instances[0];
        assert_eq!(instance.last_pid, None);
        assert_eq!(instance.bind_account_id.as_deref(), Some("fixture"));
        assert!(instance.extra_args.is_empty());
        let home = Path::new(&instance.user_data_dir);
        assert!(home.starts_with(dest) && home.join("sessions/rollout-one.jsonl").is_file());
        assert!(!home.join("auth.json").exists());
        assert!(dest
            .join("codex-home/archived_sessions/rollout-old.jsonl")
            .is_file());
        let service: CodexLocalAccessCollection = read_json(&dest.join(SERVICE)).unwrap();
        assert!(
            !service.enabled && matches!(service.access_scope, CodexLocalAccessScope::Localhost)
        );
        assert_eq!(service.paused_account_ids, ["missing"]);
        assert!(service.manual_paused_account_ids.is_empty());
        let tasks: CodexWakeupState = read_json(&dest.join(RULES)).unwrap();
        assert!(!tasks.enabled && !tasks.tasks[0].enabled);
        let config: UserConfig = read_json(&dest.join("config.json")).unwrap();
        assert_eq!(config.codex_auto_refresh_minutes, -1);
        assert!(!config.token_keeper_enabled && !config.codex_auto_switch_enabled);
        let group = GroupStore::new(dest.to_owned(), groups::filename("codex"))
            .snapshot()
            .unwrap();
        assert_eq!(
            groups::parse_groups(&group.data).unwrap()[0]["quotaAutoRefreshMinutes"],
            -1
        );
        assert_eq!(read_json::<PathBuf>(&dest.join(ORIGIN)).unwrap(), current);
    }

    #[test]
    fn desk_copy_rejects_source_changes_and_cleans_failed_staging() {
        let dir = fixture();
        let base = dir.path().canonicalize().unwrap();
        let source = base.join("source");
        let current = base.join("active");
        let preview = inspect(&source, &current, None).unwrap().preview;
        assert_eq!(preview.sessions, 0);
        fs::remove_file(source.join(RULES)).unwrap();
        assert!(
            matches!(stage(inspect(&source,&current,None).unwrap(),&preview.fingerprint),Err(e) if e==CHANGED)
        );
        fs::write(
            source.join("instances/codex/one/sessions/rollout-one.jsonl"),
            "invalid",
        )
        .unwrap();
        let plan = inspect(&source, &current, Some(&base.join("absent"))).unwrap();
        let expected = plan.preview.fingerprint.clone();
        assert!(matches!(stage(plan,&expected),Err(e) if e.contains("session_meta")));
        assert_eq!(
            fs::read_to_string(current.join("keep")).unwrap(),
            "unchanged"
        );
        assert_eq!(fs::read_dir(base).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn desk_copy_refuses_links_and_overlapping_libraries() {
        let dir = fixture();
        let root = dir.path();
        let source = root.join("source");
        assert!(inspect(&source, &source, None).is_err());
        let link = source.join("codex_accounts/fixture.json");
        fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(root.join("active/keep"), link).unwrap();
        assert!(inspect(&source, &root.join("active"), None).is_err());
    }

    #[test]
    fn desk_switch_restarts_and_restores_the_previous_library() {
        use crate::modules::codex_instance::{self, CreateInstanceParams};
        const PHASE: &str = "DESK_TEST_IMPORT_PHASE";
        if let Ok(phase) = std::env::var(PHASE) {
            let home = PathBuf::from(std::env::var_os("HOME").unwrap());
            assert!(home.join("source/codex_accounts/fixture.json").is_file());
            assert_eq!(dirs::home_dir().as_ref(), Some(&home));
            let default = home.join(data_paths::DATA_DIR);
            let status = desk_data_status().unwrap();
            match phase.as_str() {
                "import" => {
                    assert_eq!(status.current_root, default);
                    let source = home.join("source");
                    let preview = tauri::async_runtime::block_on(desk_migration_preview(
                        Some(source.clone()),
                        true,
                        DeskCopyOptions::default(),
                    ))
                    .unwrap();
                    let path = tauri::async_runtime::block_on(desk_migrate(
                        source,
                        true,
                        preview.fingerprint,
                        DeskCopyOptions::default(),
                    ))
                    .unwrap();
                    assert_ne!(path, default);
                    assert_eq!(desk_data_status().unwrap().current_root, default);
                    assert!(check_switch().is_err());
                }
                "reopen" => {
                    assert_eq!(status.previous_root.as_ref(), Some(&default));
                    assert_eq!(
                        get_api_service_app_speed_config().unwrap().speed,
                        CodexAppSpeed::Fast
                    );
                    let store = codex_instance::load_instance_store().unwrap();
                    assert_eq!(store.instances.len(), 1);
                    let second = status.current_root.join("instances/codex/second profile");
                    codex_instance::create_instance(CreateInstanceParams {
                        name: "Second".into(),
                        user_data_dir: second.to_string_lossy().into_owned(),
                        working_dir: None,
                        extra_args: String::new(),
                        bind_account_id: None,
                        model_routing: None,
                        copy_source_instance_id: None,
                        init_mode: Some("empty".into()),
                        launch_mode: None,
                        app_speed: None,
                    })
                    .unwrap();
                    assert_eq!(
                        codex_instance::load_instance_store()
                            .unwrap()
                            .instances
                            .len(),
                        2
                    );
                    let records =
                        codex_session_manager::list_sessions_across_instances(None, None).unwrap();
                    assert_eq!(records.len(), 1);
                    assert_eq!(records[0].session_id, "one");
                    let archive = home.join("export.zip").to_string_lossy().into_owned();
                    codex_session_manager::export_sessions(
                        vec!["one".into()],
                        archive.clone(),
                        None,
                        None,
                    )
                    .unwrap();
                    let preview =
                        codex_session_manager::preview_session_import(archive, None).unwrap();
                    assert_eq!(preview.total_session_count, 1);
                    assert_eq!(desk_restore_previous().unwrap(), default);
                    assert_eq!(
                        desk_data_status().unwrap().current_root,
                        status.current_root
                    );
                }
                "restore" => {
                    assert_eq!(status.current_root, default);
                    assert_eq!(
                        get_api_service_app_speed_config().unwrap().speed,
                        CodexAppSpeed::Standard
                    );
                    assert!(codex_instance::load_instance_store()
                        .unwrap()
                        .instances
                        .is_empty());
                }
                _ => panic!("unknown phase"),
            }
            return;
        }
        let dir = fixture();
        let home = dir.path().canonicalize().unwrap();
        save_json(
            &home.join("source").join(APP_SPEED_PREFERENCE_FILE),
            &json!({"speed":"fast"}),
        )
        .unwrap();
        for phase in ["import", "reopen", "restore"] {
            let result = std::process::Command::new(std::env::current_exe().unwrap())
              .arg("--exact").arg("modules::desk_migration::tests::desk_switch_restarts_and_restores_the_previous_library")
              .arg("--nocapture")
              .env(PHASE,phase).env("HOME",&home)
              .env_remove("CODEX_DESK_DATA_DIR").env_remove("CODEX_DESK_PROFILE")
              .env_remove("COCKPIT_TOOLS_TEST_DATA_DIR").env_remove("COCKPIT_TEST_DATA_DIR")
              .env_remove("COCKPIT_TOOLS_DATA_DIR").output().unwrap();
            assert!(
                result.status.success()
                    && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
                "{phase}: {} {}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
        }
    }
}
