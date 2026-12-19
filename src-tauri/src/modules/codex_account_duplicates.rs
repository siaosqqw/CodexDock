// Only stable provider identities can be merged. An email collision is informational.
use super::*;
use crate::modules::{
    account_groups_store, atomic_write, codex_account_proxy, codex_instance, codex_local_access,
    codex_wakeup, secure_account_storage::LocalVaultCipher,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DuplicateReport {
    groups: Vec<DuplicateGroup>,
    backup: Option<MergeSummary>,
    recovery_required: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DuplicateGroup {
    kind: &'static str,
    account_ids: Vec<String>,
    recommended_id: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MergeSummary {
    id: String,
    created_at: i64,
    account_count: usize,
}

fn oauth_candidate(a: &CodexAccount) -> bool {
    is_oauth_identity_candidate(a)
        && !is_pending_oauth_account(a)
        && !a.is_web_session_auth()
        && a.api_provider_mode == CodexApiProviderMode::OpenaiBuiltin
        && a.api_provider_id.is_none()
        && a.api_credential_ref.is_none()
        && a.openai_api_key
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
}

fn nonempty(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|s| !s.is_empty())
}

pub(crate) fn confirmed_duplicate_key(a: &CodexAccount) -> Option<String> {
    // Service projections and external adapters can carry shared placeholder keys.
    if is_chatgpt_plan_account(a)
        || a.official_registration_id.is_some()
        || a.api_credential_ref.is_some()
        || a.api_credential_kind.is_some()
        || a.upstream_grok_account_id.is_some()
        || a.is_agent_identity_auth()
        || a.is_web_session_auth()
    {
        return None;
    }
    let mut hash = Sha256::new();
    let mut field = |value: &str| {
        hash.update((value.len() as u64).to_be_bytes());
        hash.update(value.as_bytes());
    };
    if a.is_api_key_auth() {
        field("api");
        field(nonempty(a.openai_api_key.as_deref())?);
        field(
            a.api_base_url
                .as_deref()
                .unwrap_or("https://api.openai.com/v1")
                .trim()
                .trim_end_matches('/'),
        );
        field(a.api_provider_id.as_deref().unwrap_or_default());
    } else if oauth_candidate(a) {
        let user = nonempty(a.user_id.as_deref())?;
        let workspace = nonempty(a.account_id.as_deref())?;
        let organization = nonempty(a.organization_id.as_deref());
        let (verified_user, verified_workspace, verified_org) = verified_oauth_identity_fields(a);
        let access = decode_jwt_payload_value(&a.tokens.access_token);
        let access_user = access
            .as_ref()
            .and_then(|p| p.get("https://api.openai.com/auth"))
            .and_then(|auth| first_json_string(auth, &[&["chatgpt_user_id"], &["user_id"]]));
        let access_org = extract_chatgpt_organization_id_from_access_token(&a.tokens.access_token);
        if access_user.as_deref().is_some_and(|id| id != user)
            || access_org
                .as_deref()
                .zip(organization)
                .is_some_and(|(x, y)| x != y)
            || verified_user.as_deref().is_some_and(|id| id != user)
            || verified_workspace
                .as_deref()
                .is_some_and(|id| id != workspace)
            || verified_org
                .as_deref()
                .zip(organization)
                .is_some_and(|(x, y)| x != y)
            || extract_chatgpt_account_id_from_access_token(&a.tokens.access_token)
                .is_some_and(|id| id != workspace)
        {
            return None;
        }
        field("oauth");
        field(user);
        field(workspace);
        field(
            organization
                .or(verified_org.as_deref())
                .or(access_org.as_deref())
                .unwrap_or_default(),
        );
    } else {
        return None;
    }
    Some(URL_SAFE_NO_PAD.encode(hash.finalize()))
}

fn credential_rank(a: &CodexAccount) -> (bool, bool, Option<i64>, bool, Option<i64>) {
    (
        api_account_auth_allows_routing(a) && !account_has_known_access_token_revocation(a),
        a.is_api_key_auth() || !codex_oauth::is_token_expired(&a.tokens.access_token),
        import_credential_issued_at(&a.tokens),
        account_has_refresh_token(a),
        a.token_updated_at,
    )
}

fn duplicate_groups(accounts: &[CodexAccount], current: Option<&str>) -> Vec<DuplicateGroup> {
    let mut identities = HashMap::<String, Vec<&CodexAccount>>::new();
    let mut emails = HashMap::<String, Vec<&CodexAccount>>::new();
    for a in accounts {
        if let Some(key) = confirmed_duplicate_key(a) {
            identities.entry(key).or_default().push(a);
        }
        if oauth_candidate(a) && !a.email.trim().is_empty() {
            emails
                .entry(a.email.trim().to_ascii_lowercase())
                .or_default()
                .push(a);
        }
    }
    let mut groups = Vec::new();
    for rows in identities.values().filter(|rows| rows.len() > 1) {
        let recommended = rows.iter().max_by_key(|a| {
            (
                credential_rank(a),
                Some(a.id.as_str()) == current,
                a.last_used,
                &a.id,
            )
        });
        groups.push(DuplicateGroup {
            kind: "confirmed",
            account_ids: rows.iter().map(|a| a.id.clone()).collect(),
            recommended_id: recommended.map(|a| a.id.clone()),
        });
    }
    for rows in emails.values().filter(|rows| rows.len() > 1) {
        let mut seen = HashSet::new();
        let representatives: Vec<_> = rows
            .iter()
            .filter(|a| confirmed_duplicate_key(a).is_none_or(|key| seen.insert(key)))
            .collect();
        if representatives.len() < 2 {
            continue;
        }
        let mut scopes = HashSet::new();
        let distinct = representatives.iter().all(|a| {
            nonempty(a.account_id.as_deref())
                .is_some_and(|id| scopes.insert((id, nonempty(a.organization_id.as_deref()))))
        }) && representatives.iter().all(|a| {
            nonempty(a.organization_id.as_deref()).is_some()
                || representatives
                    .iter()
                    .filter(|b| a.account_id == b.account_id)
                    .count()
                    == 1
        });
        groups.push(DuplicateGroup {
            kind: if distinct {
                "differentWorkspace"
            } else {
                "suspected"
            },
            account_ids: representatives.iter().map(|a| a.id.clone()).collect(),
            recommended_id: None,
        });
    }
    groups.sort_by(|a, b| (a.kind, &a.account_ids).cmp(&(b.kind, &b.account_ids)));
    groups
}

fn read_accounts(index: &CodexAccountIndex) -> Result<Vec<CodexAccount>, String> {
    index
        .accounts
        .iter()
        .map(|row| {
            validate_recycle_account_id(&row.id)?;
            load_account_with_unprojected_catalog(&row.id, Some(row))?
                .filter(|a| a.id == row.id)
                .ok_or_else(|| "部分账号详情缺失或与索引不一致，请先检查账号数据".to_string())
        })
        .collect()
}

pub(crate) fn scan_duplicates() -> Result<DuplicateReport, String> {
    let _guard = CODEX_ACCOUNT_MUTATION_LOCK
        .lock()
        .map_err(|_| "账号写入锁已损坏")?;
    report()
}

fn report() -> Result<DuplicateReport, String> {
    let backup = latest_backup()?.map(|(_, entry)| entry);
    if let Some(pending) = backup.as_ref().filter(|b| !b.committed) {
        // An interrupted merge can have published tombstones before updating the index.
        return Ok(DuplicateReport {
            groups: Vec::new(),
            backup: Some(pending.summary.clone()),
            recovery_required: true,
        });
    }
    let index = read_saved_account_index()?.unwrap_or_default();
    let accounts = read_accounts(&index)?;
    Ok(DuplicateReport {
        groups: duplicate_groups(&accounts, index.current_account_id.as_deref()),
        backup: backup.map(|entry| entry.summary),
        recovery_required: false,
    })
}

fn merged_card(keep: &CodexAccount, rows: &[&CodexAccount]) -> CodexAccount {
    let mut merged = keep.clone();
    let now = now_timestamp();
    let mut snapshots: Vec<_> = rows.iter()
        .filter_map(|row| row.quota.as_ref().map(|quota| (*row, quota)))
        .collect();
    snapshots.sort_by_key(|(row, _)| (std::cmp::Reverse(row.usage_updated_at), &row.id));
    if let Some(((source, quota), others)) = snapshots.split_first() {
        merged.usage_updated_at = source.usage_updated_at;
        merged.quota_error.clone_from(&source.quota_error);
        let mut combined = (*quota).clone();
        for (_, observation) in others.iter().take_while(|(row, _)| row.usage_updated_at == source.usage_updated_at) {
            combined.merge_simultaneous(observation, now);
        }
        merged.quota = Some(combined);
    }
    let mut tags = Vec::new();
    let mut notes = Vec::new();
    let mut best = keep;
    for &row in std::iter::once(&keep).chain(rows.iter()) {
        if credential_rank(row) > credential_rank(best) {
            best = row;
        }
        for tag in row.tags.iter().flatten() {
            if !tags.contains(tag) {
                tags.push(tag.clone());
            }
        }
        if let Some(note) = nonempty(row.account_note.as_deref()) {
            if !notes.contains(&note) {
                notes.push(note);
            }
        }
        if merged.account_name.is_none() {
            merged.account_name.clone_from(&row.account_name);
        }
        merged.last_used = merged.last_used.max(row.last_used);
        merged.last_switched_at = merged.last_switched_at.max(row.last_switched_at);
        if row.team_quota_history.as_ref().map(|h| h.observed_at)
            > merged.team_quota_history.as_ref().map(|h| h.observed_at)
        {
            merged
                .team_quota_history
                .clone_from(&row.team_quota_history);
        }
    }
    if !tags.is_empty() {
        merged.tags = Some(tags);
    }
    if !notes.is_empty() {
        merged.account_note = Some(notes.join("\n"));
    }
    if !keep.is_api_key_auth() && best.id != keep.id {
        // A login chain is indivisible. Do not mix access and refresh material across cards.
        merged.tokens.clone_from(&best.tokens);
        merged.token_updated_at = best.token_updated_at;
        merged.token_source_mode.clone_from(&best.token_source_mode);
        merged.requires_reauth = best.requires_reauth;
        merged.reauth_reason.clone_from(&best.reauth_reason);
        merged
            .authorization_status
            .clone_from(&best.authorization_status);
        merged
            .auth_file_plan_type
            .clone_from(&best.auth_file_plan_type);
        merged.plan_type.clone_from(&best.plan_type);
        merged
            .subscription_active_until
            .clone_from(&best.subscription_active_until);
    }
    if account_has_known_access_token_revocation(&merged)
        || account_has_remote_api_auth_rejection(&merged)
        || account_has_known_access_token_revocation(best)
        || account_has_remote_api_auth_rejection(best)
    {
        merged.quota_error.clone_from(&best.quota_error);
    }
    merged
}

// Store only affected fields. Unrelated settings and scheduler results may change
// while a backup exists. A conflicting edit to an affected field stops restoration.
#[derive(Clone, Serialize, Deserialize)]
enum SavedField {
    Absent,
    Present(Value),
}

impl SavedField {
    fn read(value: &Value, key: &str) -> Self {
        value.get(key).cloned().map_or(Self::Absent, Self::Present)
    }
    fn as_ref(&self) -> Option<&Value> {
        match self {
            Self::Absent => None,
            Self::Present(value) => Some(value),
        }
    }
}

#[derive(Serialize, Deserialize, Default)]
pub(crate) struct ReferencePatch {
    fields: std::collections::BTreeMap<String, (SavedField, SavedField)>,
}

impl ReferencePatch {
    pub(crate) fn between(before: &Value, after: &Value) -> Self {
        let mut patch = Self::default();
        for key in before
            .as_object()
            .unwrap()
            .keys()
            .chain(after.as_object().unwrap().keys())
        {
            if before.get(key) != after.get(key) {
                patch.fields.insert(
                    key.clone(),
                    (SavedField::read(before, key), SavedField::read(after, key)),
                );
            }
        }
        patch
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.fields.is_empty()
    }

    pub(crate) fn apply(&self, value: &mut Value, undo: bool, name: &str) -> Result<bool, String> {
        let mut changed = false;
        for (key, (before, after)) in &self.fields {
            let (from, to) = if undo {
                (after, before)
            } else {
                (before, after)
            };
            if value.get(key) == to.as_ref() {
                continue;
            }
            if value.get(key) != from.as_ref() {
                return Err(format!("{name}已发生变化，为避免覆盖请先核对最新设置"));
            }
            match to.as_ref() {
                Some(v) => value[key] = v.clone(),
                None => {
                    value.as_object_mut().unwrap().remove(key);
                }
            }
            changed = true;
        }
        Ok(changed)
    }
}

pub(crate) fn remap_ids(ids: &mut Vec<String>, removed: &[String], keep: &str) {
    let mut retained = false;
    ids.retain_mut(|id| {
        if removed.contains(id) {
            *id = keep.to_owned();
        }
        if id != keep {
            return true;
        }
        !std::mem::replace(&mut retained, true)
    });
}

fn group_members(groups: &[Value]) -> Result<Value, String> {
    let mut map = json!({});
    for group in groups {
        let id = group["id"].as_str().ok_or("分组缺少 ID")?;
        if let Some(ids) = group.get("accountIds") {
            map[id] = ids.clone();
        }
    }
    Ok(map)
}

fn map_members(
    mut members: Value,
    removed: &[String],
    keep: &str,
) -> Result<ReferencePatch, String> {
    let before = members.clone();
    for member in members.as_object_mut().unwrap().values_mut() {
        let mut ids: Vec<String> =
            serde_json::from_value(member.clone()).map_err(|_| "分组或任务成员格式无效")?;
        remap_ids(&mut ids, removed, keep);
        *member = json!(ids);
    }
    Ok(ReferencePatch::between(&before, &members))
}

fn group_patch(removed: &[String], keep: &str) -> Result<ReferencePatch, String> {
    let snapshot = account_groups_store::store(account_groups_store::CODEX)?.snapshot()?;
    map_members(
        group_members(&account_groups_store::parse_groups(&snapshot.data)?)?,
        removed,
        keep,
    )
}

fn update_groups(patch: &ReferencePatch, undo: bool, write: bool) -> Result<(), String> {
    if patch.is_empty() {
        return Ok(());
    }
    let store = account_groups_store::store(account_groups_store::CODEX)?;
    let snapshot = store.snapshot()?;
    let mut rows = account_groups_store::parse_groups(&snapshot.data)?;
    let mut members = group_members(&rows)?;
    if patch.apply(&mut members, undo, "账号分组")? && write {
        for group in &mut rows {
            let id = group["id"].as_str().ok_or("分组缺少 ID")?;
            if let Some(ids) = members.get(id) {
                group["accountIds"] = ids.clone();
            }
        }
        store.replace_json(&json!(rows).to_string(), Some(snapshot.revision))?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct MergeBackup {
    summary: MergeSummary,
    keep: String,
    current: Option<String>,
    original: Vec<(usize, Value)>,
    account_changes: std::collections::BTreeMap<String, ReferencePatch>,
    service: ReferencePatch,
    groups: ReferencePatch,
    instances: ReferencePatch,
    tasks: ReferencePatch,
    history: ReferencePatch,
    committed: bool,
}

const BACKUP_KIND: &str = "codex-account-merge";

fn backup_dir() -> Result<PathBuf, String> {
    Ok(account::get_data_dir()?.join("codex_merge_backups"))
}

fn latest_backup() -> Result<Option<(PathBuf, MergeBackup)>, String> {
    let files = match fs::read_dir(backup_dir()?) {
        Ok(files) => files,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取账号合并备份失败：{error}")),
    };
    let mut latest = None;
    for file in files {
        let path = file.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|e| e == "merge")
            && latest.as_ref().is_none_or(|p| &path > p)
        {
            latest = Some(path);
        }
    }
    let Some(path) = latest else {
        return Ok(None);
    };
    let cipher = LocalVaultCipher::open(&account::get_data_dir()?, false)?;
    let backup: MergeBackup = cipher.unseal(
        BACKUP_KIND,
        &fs::read_to_string(&path).map_err(|e| e.to_string())?,
    )?;
    if path.file_stem().and_then(|s| s.to_str()) != Some(&backup.summary.id) {
        return Err("合并备份标识不一致".into());
    }
    Ok(Some((path, backup)))
}

fn remap_account_links(a: &mut CodexAccount, removed: &[String], keep: &str) -> Result<(), String> {
    fn replace(id: &mut Option<String>, removed: &[String], keep: &str) {
        if id.as_ref().is_some_and(|value| removed.contains(value)) {
            *id = Some(keep.to_owned());
        }
    }
    fn images(
        ids: &mut Vec<String>,
        models: &mut HashMap<String, String>,
        removed: &[String],
        keep: &str,
    ) -> Result<(), String> {
        remap_ids(ids, removed, keep);
        for id in removed {
            if let Some(model) = models.remove(id) {
                if models.get(keep).is_some_and(|v| *v != model) {
                    return Err("账号绑定的生图模型不一致，请先统一后再合并".into());
                }
                models.insert(keep.to_owned(), model);
            }
        }
        Ok(())
    }
    replace(&mut a.bound_oauth_account_id, removed, keep);
    images(
        &mut a.api_image_generation_account_ids,
        &mut a.api_image_generation_account_models,
        removed,
        keep,
    )?;
    for settings in a.acp_launch_settings.values_mut() {
        replace(&mut settings.oauth_account_id, removed, keep);
        images(
            &mut settings.image_account_ids,
            &mut settings.image_account_models,
            removed,
            keep,
        )?;
    }
    Ok(())
}

fn plan_merge(
    keep_id: &str,
    account_ids: &[String],
    index: &CodexAccountIndex,
    accounts: &[CodexAccount],
) -> Result<MergeBackup, String> {
    let ids: HashSet<_> = account_ids.iter().collect();
    let keep = accounts
        .iter()
        .find(|a| a.id == keep_id)
        .ok_or("所选账号已不存在")?;
    let identity = confirmed_duplicate_key(keep).ok_or("账号身份不完整，无法合并")?;
    let rows: Vec<_> = accounts
        .iter()
        .filter(|a| confirmed_duplicate_key(a).as_ref() == Some(&identity))
        .collect();
    if rows.len() < 2
        || rows.len() != account_ids.len()
        || ids.len() != rows.len()
        || !rows.iter().all(|a| ids.contains(&a.id))
    {
        return Err("账号或工作区已发生变化，请重新检测".into());
    }
    let removed: Vec<_> = rows
        .iter()
        .filter(|a| a.id != keep_id)
        .map(|a| a.id.clone())
        .collect();
    crate::modules::codex_device_restrictions::check_merge_sources(&removed)?;
    let merged = merged_card(keep, &rows);
    let mut original = Vec::new();
    let mut account_changes = std::collections::BTreeMap::new();
    for (position, a) in accounts.iter().enumerate() {
        if ids.contains(&a.id) {
            original.push((position, codex_account_proxy::storage_value(a)?));
            if a.id != keep_id {
                continue;
            }
        }
        let mut next = if a.id == keep_id {
            merged.clone()
        } else {
            a.clone()
        };
        remap_account_links(&mut next, &removed, keep_id)?;
        let patch = ReferencePatch::between(
            &codex_account_proxy::storage_value(a)?,
            &codex_account_proxy::storage_value(&next)?,
        );
        if !patch.is_empty() {
            account_changes.insert(a.id.clone(), patch);
        }
    }
    let tasks = codex_wakeup::duplicate_task_members(&codex_wakeup::load_state_for_scheduler()?);
    let timestamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(|e| e.to_string())?;
    Ok(MergeBackup {
        summary: MergeSummary {
            id: format!("{:024}-{}", timestamp.as_nanos(), uuid::Uuid::new_v4()),
            created_at: now_timestamp(),
            account_count: rows.len(),
        },
        keep: keep_id.to_owned(),
        current: index.current_account_id.clone(),
        original,
        account_changes,
        service: codex_local_access::duplicate_service_patch(&removed, keep)?,
        groups: group_patch(&removed, keep_id)?,
        instances: codex_instance::duplicate_instance_patch(&removed, keep_id)?,
        tasks: map_members(tasks, &removed, keep_id)?,
        history: history_patch(keep, &rows)?,
        committed: false,
    })
}

impl MergeBackup {
    fn removed(&self) -> Vec<String> {
        self.original
            .iter()
            .map(|(_, v)| v["id"].as_str().unwrap())
            .filter(|id| *id != self.keep)
            .map(str::to_owned)
            .collect()
    }

    fn write(&self, path: &Path) -> Result<(), String> {
        let vault = LocalVaultCipher::open(&account::get_data_dir()?, true)?;
        atomic_write::write_secret_string_atomic(path, &vault.seal(BACKUP_KIND, self)?)
    }

    fn links(&self, undo: bool, write: bool) -> Result<(), String> {
        update_history(&self.history, undo, write)?;
        update_groups(&self.groups, undo, write)?;
        codex_instance::update_duplicate_instance_links(&self.instances, undo, write)?;
        codex_wakeup::update_duplicate_task_links(&self.tasks, undo, write)?;
        codex_local_access::update_duplicate_service_links(
            &self.service,
            &self.removed(),
            &self.keep,
            undo,
            write,
        )
    }

    fn changed_accounts(&self, undo: bool) -> Result<Vec<CodexAccount>, String> {
        let mut changes = Vec::new();
        for (id, patch) in &self.account_changes {
            let current = load_account_with_unprojected_catalog(id, None)?
                .ok_or("相关账号已删除，无法继续")?;
            let mut value = codex_account_proxy::storage_value(&current)?;
            // Never revert an intervening credential refresh or newer usage reading.
            let mut effective = ReferencePatch::default();
            let refreshed = patch
                .fields
                .get("tokens")
                .is_some_and(|(_, after)| value.get("tokens") != after.as_ref());
            let updated = patch
                .fields
                .get("usage_updated_at")
                .is_some_and(|(_, after)| value.get("usage_updated_at") != after.as_ref());
            for (field, pair) in &patch.fields {
                if undo
                    && id == &self.keep
                    && (matches!(field.as_str(), "last_used" | "last_switched_at")
                        || (updated || refreshed)
                            && matches!(
                                field.as_str(),
                                "usage_updated_at" | "quota" | "quota_error" | "team_quota_history"
                            ))
                {
                    continue;
                }
                if undo
                    && id == &self.keep
                    && refreshed
                    && matches!(
                        field.as_str(),
                        "tokens"
                            | "token_updated_at"
                            | "token_source_mode"
                            | "requires_reauth"
                            | "reauth_reason"
                            | "authorization_status"
                            | "auth_file_plan_type"
                            | "plan_type"
                            | "subscription_active_until"
                    )
                {
                    continue;
                }
                effective.fields.insert(field.clone(), pair.clone());
            }
            if effective.apply(&mut value, undo, "账号资料")? {
                changes.push(serde_json::from_value(value).map_err(|e| e.to_string())?);
            }
        }
        Ok(changes)
    }

    fn publish_changes(
        &self,
        accounts: Vec<CodexAccount>,
        index: &mut CodexAccountIndex,
    ) -> Result<(), String> {
        for mut a in accounts {
            let summary = index
                .accounts
                .iter_mut()
                .find(|s| s.id == a.id)
                .ok_or("关联账号已不在索引中")?;
            a.token_generation = a
                .token_generation
                .checked_add(1)
                .ok_or("账号版本已达上限")?;
            save_account_from_user_action_unlocked(&mut a)?;
            write_account_tombstone(
                &a.id,
                false,
                a.token_generation,
                account_credential_hash(&a),
            )?;
            *summary = account_summary_from_account(&a);
        }
        Ok(())
    }

    fn commit(&self, mut index: CodexAccountIndex) -> Result<(), String> {
        self.links(false, false)?;
        let changes = self.changed_accounts(false)?;
        self.publish_changes(changes, &mut index)?;
        self.links(false, true)?;
        let removed = self.removed();
        for id in &removed {
            let a = load_account_checked(id)?.ok_or("待合并账号已删除")?;
            write_account_tombstone(id, true, a.token_generation, String::new())?;
        }
        index.accounts.retain(|s| !removed.contains(&s.id));
        if index
            .current_account_id
            .as_ref()
            .is_some_and(|id| removed.contains(id))
        {
            index.current_account_id = Some(self.keep.clone());
        }
        save_account_index(&index)?;
        for id in removed {
            delete_account_file_unlocked(&id)?;
        }
        Ok(())
    }

    fn restore(&self) -> Result<(), String> {
        let mut index = read_saved_account_index()?.ok_or("账号索引不存在")?;
        let keep = load_account_checked(&self.keep)?.ok_or("保留的账号已不存在，备份已保留")?;
        let identity = confirmed_duplicate_key(&keep).ok_or("保留的账号身份已变化")?;
        let mut restore = Vec::new();
        for (pos, value) in &self.original {
            let mut a: CodexAccount =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            if confirmed_duplicate_key(&a).as_ref() != Some(&identity) {
                return Err("账号身份已变化，无法恢复原绑定".into());
            }
            if a.id == self.keep {
                continue;
            }
            if let Some(current) = load_account_checked(&a.id)? {
                if account_credential_hash(&current) != account_credential_hash(&a)
                    || confirmed_duplicate_key(&current).as_ref() != Some(&identity)
                {
                    return Err("原账号已重新导入，已停止恢复并保留备份".into());
                }
                a = current;
            } else {
                let marker = read_account_tombstone(&a.id)
                    .filter(|marker| marker.deleted && marker.generation == a.token_generation)
                    .ok_or("账号删除状态已变化，已保留备份")?;
                a.token_generation = marker.generation.checked_add(1).ok_or("账号版本已达上限")?;
                restore.push(a.clone());
            }
            if !index.accounts.iter().any(|s| s.id == a.id) {
                index.accounts.insert(
                    (*pos).min(index.accounts.len()),
                    account_summary_from_account(&a),
                );
            }
        }
        self.links(true, false)?;
        let changes = self.changed_accounts(true)?;
        for mut a in restore {
            save_account_from_user_action_unlocked(&mut a)?;
        }
        self.publish_changes(changes, &mut index)?;
        if index.current_account_id.as_deref() == Some(&self.keep)
            && self
                .current
                .as_ref()
                .is_some_and(|id| self.removed().contains(id))
        {
            index.current_account_id.clone_from(&self.current);
        }
        save_account_index(&index)?;
        self.links(true, true)?;
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MergePreview {
    revision: String,
    groups: Vec<String>,
    instances: Vec<String>,
    tasks: Vec<String>,
    service_changed: bool,
    key_scopes: usize,
    linked_accounts: usize,
    current_reassigned: bool,
}

impl MergeBackup {
    // Exclude the generated journal ID and timestamp. Recompute under the account
    // mutation lock before committing, including link changes with identical counts.
    fn revision(&self) -> Result<String, String> {
        let mut value = serde_json::to_value((
            &self.keep, &self.current, &self.original, &self.account_changes, &self.service,
            &self.groups, &self.instances, &self.tasks, &self.history,
        )).map_err(|error| error.to_string())?;
        value.sort_all_objects();
        let bytes = serde_json::to_vec(&value).map_err(|error| error.to_string())?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }

    fn preview(&self) -> Result<MergePreview, String> {
        self.links(false, false)?;
        let snapshot = account_groups_store::store(account_groups_store::CODEX)?.snapshot()?;
        let groups = account_groups_store::parse_groups(&snapshot.data)?
            .into_iter()
            .filter_map(|row| {
                let id = row["id"].as_str()?;
                self.groups.fields.contains_key(id).then(|| row["name"].as_str().unwrap_or(id).to_owned())
            })
            .collect();
        let mut instances = Vec::new();
        if self.instances.fields.contains_key("default") {
            instances.push("默认实例".to_owned());
        }
        for instance in codex_instance::load_instance_store()?.instances {
            if self.instances.fields.contains_key(&format!("instance:{}", instance.id)) {
                instances.push(instance.name);
            }
        }
        let tasks = codex_wakeup::load_state_for_scheduler()?.tasks.into_iter()
            .filter(|task| self.tasks.fields.contains_key(&task.id))
            .map(|task| task.name)
            .collect();
        Ok(MergePreview {
            revision: self.revision()?,
            groups, instances, tasks,
            service_changed: !self.service.is_empty(),
            key_scopes: self.service.fields.keys().filter(|name| name.starts_with("scope:")).count(),
            linked_accounts: self.account_changes.keys().filter(|id| *id != &self.keep).count(),
            current_reassigned: self.current.as_ref().is_some_and(|id| self.removed().contains(id)),
        })
    }
}

fn checked_merge_plan(
    keep_id: &str, account_ids: &[String],
) -> Result<(MergeBackup, CodexAccountIndex), String> {
    if latest_backup()?.is_some_and(|(_, b)| !b.committed) {
        return Err("上一次合并未完成，请先恢复最近备份".into());
    }
    let index = read_saved_account_index()?.ok_or("账号索引不存在")?;
    let plan = plan_merge(keep_id, account_ids, &index, &read_accounts(&index)?)?;
    Ok((plan, index))
}

pub(crate) fn preview_merge(keep_id: &str, account_ids: &[String]) -> Result<MergePreview, String> {
    codex_local_access::prepare_duplicate_service()?;
    let _guard = CODEX_ACCOUNT_MUTATION_LOCK.lock().map_err(|_| "账号写入锁已损坏")?;
    let (plan, _) = checked_merge_plan(keep_id, account_ids)?;
    plan.preview()
}

pub(crate) fn merge_duplicates(
    keep_id: &str,
    account_ids: &[String],
    preview_revision: &str,
) -> Result<DuplicateReport, String> {
    codex_local_access::prepare_duplicate_service()?;
    let _guard = CODEX_ACCOUNT_MUTATION_LOCK
        .lock()
        .map_err(|_| "账号写入锁已损坏")?;
    let (mut plan, index) = checked_merge_plan(keep_id, account_ids)?;
    if plan.revision()? != preview_revision {
        return Err("预览后账号或关联设置已变化，请重新核对合并影响".into());
    }
    let path = backup_dir()?.join(format!("{}.merge", plan.summary.id));
    plan.write(&path)?;
    let result = plan.commit(index).and_then(|()| {
        plan.committed = true;
        plan.write(&path)
    });
    if let Err(error) = result {
        if let Err(recovery) = plan.restore() {
            return Err(format!(
                "合并未完成，已保留备份。{error}。恢复失败，{recovery}"
            ));
        }
        atomic_write::remove_file_locked(&path)?;
        return Err(format!("合并未完成，已撤销更改。{error}"));
    }
    report()
}

pub(crate) fn restore_merge(id: &str) -> Result<DuplicateReport, String> {
    codex_local_access::prepare_duplicate_service()?;
    let _guard = CODEX_ACCOUNT_MUTATION_LOCK
        .lock()
        .map_err(|_| "账号写入锁已损坏")?;
    let (path, backup) = latest_backup()?
        .filter(|(_, b)| b.summary.id == id)
        .ok_or("备份已变化，请重新检测后再恢复")?;
    backup.restore()?;
    atomic_write::remove_file_locked(&path)?;
    report()
}

// A quota series is identified by both the local ID and the original identity
// (including creation time). Reusing an ID must never expose an older series.
const HISTORY_KIND: &str = "codex-merged-history";
fn history_links() -> Result<Value, String> {
    let content = match fs::read_to_string(backup_dir()?.join("quota-links")) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(e) => return Err(e.to_string()),
    };
    LocalVaultCipher::open(&account::get_data_dir()?, false)?.unseal(HISTORY_KIND, &content)
}

fn history_id(a: &CodexAccount) -> String {
    format!(
        "{}:{}",
        a.id,
        crate::modules::codex_quota_history::account_identity(a)
    )
}

pub(crate) fn merged_history_sources(a: &CodexAccount) -> Result<Vec<(String, String)>, String> {
    match history_links()?.get(history_id(a)) {
        Some(rows) => serde_json::from_value(rows.clone()).map_err(|e| e.to_string()),
        None => Ok(Vec::new()),
    }
}

fn history_patch(keep: &CodexAccount, rows: &[&CodexAccount]) -> Result<ReferencePatch, String> {
    let before = history_links()?;
    let mut after = before.clone();
    let mut sources = std::collections::BTreeSet::<(String, String)>::new();
    for row in rows {
        if let Some(links) = before.get(history_id(row)) {
            sources.extend(
                serde_json::from_value::<Vec<(String, String)>>(links.clone())
                    .map_err(|e| e.to_string())?,
            );
        }
        if row.id != keep.id {
            sources.insert((
                row.id.clone(),
                crate::modules::codex_quota_history::account_identity(row),
            ));
        }
    }
    after[history_id(keep)] = json!(sources);
    Ok(ReferencePatch::between(&before, &after))
}

fn update_history(patch: &ReferencePatch, undo: bool, write: bool) -> Result<(), String> {
    let mut links = history_links()?;
    if patch.apply(&mut links, undo, "额度历史关联")? && write {
        let cipher = LocalVaultCipher::open(&account::get_data_dir()?, false)?;
        atomic_write::write_secret_string_atomic(
            &backup_dir()?.join("quota-links"),
            &cipher.seal(HISTORY_KIND, &links)?,
        )?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "codex_account_duplicates_tests.rs"]
mod tests;
