use crate::models::codex_local_access::{
    CodexOverloadEntry, CodexOverloadPoolState, CodexOverloadReason,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DeskOverloadStatus {
    Normal,
    Cooling { retry_at: i64 },
    Ready { retry_at: i64 },
    Testing,
}

const DESK_POOL_HISTORY_WINDOW_MS: i64 = 7 * 86_400_000;
const DESK_POOL_HISTORY_LIMIT: usize = 1_000;
const DESK_TRIAL_TIMEOUT_MAX_MINUTES: u16 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum DeskPoolEventKind {
    Manual,
    Overload,
    TrialOverload,
    TrialSucceeded,
    TrialFailed,
    TrialCancelled,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskPoolEvent {
    account_id: String,
    model: Option<String>,
    at: i64,
    kind: DeskPoolEventKind,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskOverloadData {
    #[serde(default)]
    speed_dispatch: bool,
    auto_enabled: bool,
    cooldown_minutes: u16,
    entries: HashMap<String, CodexOverloadEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    history: Vec<DeskPoolEvent>,
}

impl Default for DeskOverloadData {
    fn default() -> Self {
        Self {
            speed_dispatch: false,
            auto_enabled: true,
            cooldown_minutes: 5,
            entries: HashMap::new(),
            history: Vec::new(),
        }
    }
}

#[derive(Default)]
struct DeskOverloadState {
    data: DeskOverloadData,
    // Explicit service projections stay in the authorization domain. Confirmed
    // duplicates share health only, never a grant or a credential.
    duplicates: DeskDuplicateMembers,
    official_bindings: HashSet<String>,
    reserve_owner: Option<String>,
    duplicate_revision: u64,
    duplicates_pending: bool,
    merging: Vec<Arc<[String]>>,
    members: Option<HashMap<String, String>>,
    revision: u64,
    versions: HashMap<String, u64>,
    persistence_error: Option<String>,
}

impl DeskOverloadState {
    // Keep only state transitions. Ordinary requests never append or write.
    fn record_pool_event(&mut self, source: &str, model: Option<&str>, at: i64, kind: DeskPoolEventKind) {
        let history = &mut self.data.history;
        history.retain(|event| event.at >= at - DESK_POOL_HISTORY_WINDOW_MS);
        history.push(DeskPoolEvent {
            account_id: source.to_owned(),
            model: model.map(str::to_owned),
            at,
            kind,
        });
        history.drain(..history.len().saturating_sub(DESK_POOL_HISTORY_LIMIT));
    }

    fn recent_pool_events(&self, now: i64) -> Vec<DeskPoolEvent> {
        self.data.history.iter()
            .filter(|event| event.at >= now - DESK_POOL_HISTORY_WINDOW_MS)
            .cloned()
            .collect()
    }

    fn source<'a>(&'a self, id: &'a str) -> &'a str {
        let source = self.members
            .as_ref()
            .and_then(|map| map.get(id))
            .map_or(id, String::as_str);
        self.duplicates.groups.get(source).map_or(source, |group| group[0].as_str())
    }

    fn status(&self, source: &str, now: i64) -> DeskOverloadStatus {
        match self.data.entries.get(source) {
            None => DeskOverloadStatus::Normal,
            Some(e) if e.testing => DeskOverloadStatus::Testing,
            Some(e) if e.retry_at > now => DeskOverloadStatus::Cooling {
                retry_at: e.retry_at,
            },
            Some(e) => DeskOverloadStatus::Ready {
                retry_at: e.retry_at,
            },
        }
    }

    fn advance(&mut self, source: &str) {
        self.revision += 1;
        self.versions.insert(source.to_owned(), self.revision);
    }

    fn deadline(now: i64, delay: Duration) -> i64 {
        now.saturating_add(i64::try_from(delay.as_millis()).unwrap_or(i64::MAX))
    }

    fn isolate(
        &mut self,
        source: &str,
        reason: CodexOverloadReason,
        model: Option<String>,
        now: i64,
        delay: Option<Duration>,
        trial_timed_out: bool,
    ) -> i64 {
        let retry_after_until = delay.map(|d| Self::deadline(now, d)).max(
            self.data
                .entries
                .get(source)
                .and_then(|e| e.retry_after_until)
                .filter(|t| *t > now),
        );
        // A transport timeout did not confirm overload. Only shorten the local
        // cooldown, keeping any server deadline binding even for early trials.
        let minutes = if trial_timed_out {
            self.data.cooldown_minutes.min(DESK_TRIAL_TIMEOUT_MAX_MINUTES)
        } else {
            self.data.cooldown_minutes
        };
        let retry_at = (now + i64::from(minutes) * 60_000).max(retry_after_until.unwrap_or(now));
        // Sibling dispatches from this generation may only extend a server deadline.
        // Manual moves and new trials fence out all older results.
        if reason == CodexOverloadReason::Manual {
            self.advance(source);
        }
        let kind = match reason {
            CodexOverloadReason::Manual => DeskPoolEventKind::Manual,
            CodexOverloadReason::TrialFailed => DeskPoolEventKind::TrialFailed,
            _ if self.data.entries.get(source).is_some_and(|e| e.testing) => DeskPoolEventKind::TrialOverload,
            _ => DeskPoolEventKind::Overload,
        };
        self.record_pool_event(source, model.as_deref(), now, kind);
        self.data.entries.insert(
            source.to_owned(),
            CodexOverloadEntry {
                account_id: source.to_owned(),
                reason,
                model,
                entered_at: now,
                retry_at,
                retry_after_until,
                trial_timed_out,
                testing: false,
            },
        );
        retry_at
    }
}

#[derive(Default)]
struct DeskOverloadInner {
    path: Option<PathBuf>,
    state: Mutex<DeskOverloadState>,
    writer: Mutex<()>,
    duplicate_reader: TokioMutex<()>,
    health_writer: Mutex<std::sync::Weak<NativeHostBridge>>,
}

#[derive(Clone, Default)]
struct DeskOverloadPool(Arc<DeskOverloadInner>);

fn desk_service_member_ids(
    collection: &CodexLocalAccessCollection,
) -> impl Iterator<Item = String> + '_ {
    effective_sidecar_account_ids(collection)
        .into_iter()
        .chain(collection.account_pools.iter().flat_map(|p| p.account_ids.iter().cloned()))
}

fn validate_overload_minutes(minutes: u16) -> Result<(), String> {
    if !(1..=1440).contains(&minutes) {
        return Err("满载冷却时间需为 1–1440 分钟".into());
    }
    Ok(())
}

impl DeskOverloadPool {
    fn load(path: PathBuf) -> Result<Self, String> {
        let data: DeskOverloadData = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| format!("满载池记录损坏，未覆盖原文件：{e}"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => DeskOverloadData::default(),
            Err(e) => return Err(format!("无法读取满载池：{e}")),
        };
        validate_overload_minutes(data.cooldown_minutes)?;
        Ok(Self(Arc::new(DeskOverloadInner {
            path: Some(path),
            state: Mutex::new(DeskOverloadState {
                data,
                ..Default::default()
            }),
            ..Default::default()
        })))
    }

    fn state(&self) -> std::sync::MutexGuard<'_, DeskOverloadState> {
        self.0.state.lock().expect("overload pool state")
    }

    // Take the latest snapshot *after* acquiring the writer. Never hold the routing
    // mutex across a file operation, and never allow an older write to win.
    fn publish(&self) -> Result<(), String> {
        let Some(path) = self.0.path.as_ref() else {
            return Ok(());
        };
        let result = {
            let _writer = self.0.writer.lock().expect("overload pool writer");
            let encoded = serde_json::to_string(&self.state().data);
            let result = encoded
                .map_err(|e| e.to_string())
                .and_then(|s| write_secret_string_atomic(path, &s))
                .map_err(|e| format!("满载池变更已在内存生效，但保存失败：{e}"));
            self.state().persistence_error = result.as_ref().err().cloned();
            result
        };
        emit_local_access_state_updated();
        result
    }

    fn publish_routing_change(&self) {
        if let Err(e) = self.publish() {
            logger::log_codex_api_warn(&e);
        }
    }

    fn sync_members(&self, collection: &CodexLocalAccessCollection) {
        let members: HashMap<_, _> = desk_service_member_ids(collection)
            .map(|id| {
                let source = collection
                    .official_account_source_ids
                    .get(&id)
                    .cloned()
                    .unwrap_or_else(|| id.clone());
                (id, source)
            })
            .collect();
        let mut state = self.state();
        let bindings: HashSet<_> = collection.official_account_bindings.keys().cloned().collect();
        let reserve_owner = collection.bound_oauth_quota_reserve.as_ref()
            .and(collection.bound_oauth_account_id.as_ref())
            .filter(|id| !bindings.contains(*id));
        if state.members.as_ref() == Some(&members) && state.official_bindings == bindings
            && state.reserve_owner.as_ref() == reserve_owner {
            return;
        }
        state.official_bindings = bindings;
        let sources: HashSet<_> = members.values().collect();
        // Keep a surviving alias isolated even when its old representative
        // is removed before the next account snapshot has been loaded.
        let mut moved = false;
        // The service CAS has committed. A merge or undo can replace every
        // former member of the group, even when no duplicate index existed.
        for group in state.merging.clone() {
            moved |= state.inherit_merged_overload(&group, &sources);
        }
        for source in &sources {
            let previous = state.source(source).to_owned();
            if !sources.contains(&previous) {
                moved |= state.move_overload(&previous, source);
            }
        }
        state.duplicate_revision += 1;
        state.reserve_owner = reserve_owner.cloned();
        state.duplicates_pending = members.len() > 1
            || (members.len() == 1 && reserve_owner.is_some_and(|id| !members.contains_key(id)));
        state.duplicates = DeskDuplicateMembers::default();
        let before = state.data.entries.len() + state.data.history.len();
        state.data.history.retain(|event| sources.contains(&event.account_id));
        state
            .data
            .entries
            .retain(|source, _| sources.contains(source));
        state.versions.retain(|source, _| sources.contains(source));
        for source in sources {
            if !state.versions.contains_key(source) {
                state.advance(source);
            }
        }
        let removed = state.members.as_ref().is_some_and(|old| old.keys().any(|id| !members.contains_key(id)));
        state.members = Some(members);
        let pruned = moved || before != state.data.entries.len() + state.data.history.len();
        drop(state);
        if removed {
            self.prune_native_health();
        }
        if pruned {
            self.publish_routing_change();
        }
    }

    fn snapshot(&self) -> CodexOverloadPoolState {
        let state = self.state();
        let mut entries: Vec<_> = match &state.members {
            Some(members) => members
                .iter()
                .filter_map(|(id, _)| {
                    let mut entry = state.data.entries.get(state.source(id))?.clone();
                    entry.account_id = id.clone();
                    Some(entry)
                })
                .collect(),
            None => state.data.entries.values().cloned().collect(),
        };
        entries.sort_by(|a, b| a.account_id.cmp(&b.account_id));
        CodexOverloadPoolState {
            identity_ids: state.duplicates.groups.iter()
                .map(|(id, group)| (id.clone(), group[0].clone())).collect(),
            speed_dispatch: state.data.speed_dispatch,
            auto_enabled: state.data.auto_enabled,
            cooldown_minutes: state.data.cooldown_minutes,
            entries,
            persistence_error: state.persistence_error.clone(),
        }
    }

    fn configure(&self, auto_enabled: bool, minutes: u16) -> Result<(), String> {
        validate_overload_minutes(minutes)?;
        let mut state = self.state();
        state.data.auto_enabled = auto_enabled;
        state.data.cooldown_minutes = minutes;
        drop(state);
        self.publish()
    }

    fn move_members(&self, ids: &[String]) -> Result<(), String> {
        self.edit_members(ids, DeskOverloadAction::Move)
    }

    fn try_early(&self, ids: &[String]) -> Result<(), String> {
        self.edit_members(ids, DeskOverloadAction::TryEarly)
    }

    fn edit_members(&self, ids: &[String], action: DeskOverloadAction) -> Result<(), String> {
        if ids.is_empty() {
            return Err("请先选择账号".into());
        }
        let mut state = self.state();
        let now = now_ms();
        let mut sources = HashSet::new();
        for id in ids {
            if state.members.as_ref().is_some_and(|m| !m.contains_key(id)) {
                return Err("账号池成员已变更，请刷新后重试".into());
            }
            let source = state.source(id);
            if matches!(action, DeskOverloadAction::TryEarly) {
                let e = state.data.entries.get(source).ok_or("账号已不在满载池")?;
                if e.testing {
                    return Err("账号正在验证中".into());
                }
                if e.retry_after_until.is_some_and(|until| until > now) {
                    return Err("上游指定的等待时间尚未结束".into());
                }
            }
            sources.insert(source.to_owned());
        }
        for source in sources {
            match action {
                DeskOverloadAction::Move => {
                    state.isolate(&source, CodexOverloadReason::Manual, None, now, None, false);
                }
                DeskOverloadAction::TryEarly => {
                    state.advance(&source);
                    state.data.entries.get_mut(&source).unwrap().retry_at = now;
                }
            }
        }
        drop(state);
        self.publish()
    }

    fn status(&self, id: &str) -> DeskOverloadStatus {
        let state = self.state();
        state.status(state.source(id), now_ms())
    }

    // Recheck after account concurrency admission. The lease covers the complete
    // upstream exchange, not merely selection or receipt of HTTP headers.
    fn admit(
        &self,
        id: &str,
        can_try: bool,
    ) -> Result<Option<Arc<DeskOverloadTrial>>, DeskOverloadStatus> {
        let mut state = self.state();
        if state.members.as_ref().is_some_and(|m| !m.contains_key(id)) {
            return Ok(None);
        }
        let source = state.source(id).to_owned();
        let trial = match state.status(&source, now_ms()) {
            DeskOverloadStatus::Normal => false,
            DeskOverloadStatus::Ready { .. } if can_try => {
                if state.is_merging(&source) {
                    return Err(DeskOverloadStatus::Testing);
                }
                state.advance(&source);
                state.data.entries.get_mut(&source).unwrap().testing = true;
                true
            }
            other => return Err(other),
        };
        let version = state.versions.get(&source).copied();
        drop(state);
        if trial && self.0.path.is_some() {
            emit_local_access_state_updated();
        }
        Ok(Some(Arc::new(DeskOverloadTrial {
            pool: self.clone(),
            source,
            version,
            trial,
            model: OnceLock::new(),
            done: AtomicBool::new(false),
        })))
    }
}

struct DeskOverloadTrial {
    pool: DeskOverloadPool,
    source: String,
    version: Option<u64>,
    model: OnceLock<String>,
    trial: bool,
    done: AtomicBool,
}

impl DeskOverloadTrial {
    fn is_current(&self, state: &DeskOverloadState) -> bool {
        state.versions.get(&self.source).copied() == self.version
    }

    fn complete(&self, status: u16, success: bool) {
        if !self.trial || self.done.swap(true, Ordering::AcqRel) {
            return;
        }
        let mut state = self.pool.state();
        if !self.is_current(&state) {
            return;
        }
        if status == 499 {
            state.data.entries.get_mut(&self.source).unwrap().testing = false;
            // A guard dropped during credential preparation never reached a route.
            let routed = self.model.get();
            if routed.is_some() {
                state.record_pool_event(&self.source, routed.map(String::as_str), now_ms(), DeskPoolEventKind::TrialCancelled);
            }
            drop(state);
            if routed.is_some() {
                self.pool.publish_routing_change();
            } else if self.pool.0.path.is_some() {
                emit_local_access_state_updated();
            }
            return;
        }
        if success {
            state.record_pool_event(&self.source, self.model.get().map(String::as_str), now_ms(), DeskPoolEventKind::TrialSucceeded);
            state.advance(&self.source);
            state.data.entries.remove(&self.source);
        } else {
            state.isolate(
                &self.source,
                CodexOverloadReason::TrialFailed,
                self.model.get().cloned(),
                now_ms(),
                None,
                false,
            );
        }
        drop(state);
        self.pool.publish_routing_change();
    }
}

impl native_contract::OverloadGuard for DeskOverloadTrial {
    fn is_trial(&self) -> bool {
        self.trial
    }

    fn reject(&self, reason: &'static str, retry_after: Option<Duration>) -> Option<Duration> {
        let trial_timed_out = reason == "trialTimeout";
        let reason = match reason {
            "trialTimeout" | "trialFailed" if self.trial => CodexOverloadReason::TrialFailed,
            "rateLimit" => CodexOverloadReason::RateLimit,
            "modelCapacity" => CodexOverloadReason::ModelCapacity,
            "overload" => CodexOverloadReason::Overload,
            _ => return None,
        };
        let mut state = self.pool.state();
        if !self.trial && !state.data.auto_enabled {
            return None;
        }
        let now = now_ms();
        if !self.is_current(&state) || self.done.swap(true, Ordering::AcqRel) {
            return state
                .data
                .entries
                .get(&self.source)
                .map(|e| Duration::from_millis((e.retry_at - now).max(0) as u64));
        }
        if !self.trial {
            if let Some(entry) = state.data.entries.get_mut(&self.source) {
                let until = retry_after.map(|d| DeskOverloadState::deadline(now, d));
                let extended = until > entry.retry_after_until;
                if let Some(deadline) = until.filter(|_| extended) {
                    entry.retry_after_until = until;
                    entry.retry_at = entry.retry_at.max(deadline);
                }
                let remaining = Duration::from_millis((entry.retry_at - now).max(0) as u64);
                drop(state);
                if extended {
                    self.pool.publish_routing_change();
                }
                return Some(remaining);
            }
        }
        let retry_at = state.isolate(
            &self.source,
            reason,
            self.model.get().cloned(),
            now,
            retry_after,
            trial_timed_out,
        );
        drop(state);
        self.pool.publish_routing_change();
        Some(Duration::from_millis((retry_at - now) as u64))
    }

    fn finish(&self, status: u16, success: bool) {
        self.complete(status, success);
    }
}

impl Drop for DeskOverloadTrial {
    fn drop(&mut self) {
        self.complete(499, false);
    }
}

fn attach_overload_trial(
    route: &mut native_contract::Route,
    trial: Option<Arc<DeskOverloadTrial>>,
) {
    if let Some(guard) = trial {
        guard.model.get_or_init(|| route.model.clone());
        route.overload = Some(guard);
    }
}

impl NativeHostBridge {
    fn overload_pool(&self, caller: &native_contract::Caller) -> Option<&DeskOverloadPool> {
        if caller.id == NATIVE_INTERNAL_CALLER {
            None
        } else {
            self.desk_pool.as_ref()
        }
    }
}

fn overload_pool_exhausted_error(retry_at: Option<i64>) -> native_contract::ServiceError {
    let wait =
        retry_at.map(|at| Duration::from_secs(((at - now_ms()).max(1) as u64).div_ceil(1000)));
    let message = match (
        retry_at.and_then(|t| Local.timestamp_millis_opt(t).single()),
        wait,
    ) {
        (Some(time), Some(delay)) => format!(
            "当前 Key 可用账号全部满载，最早可于 {} 重试（{} 秒后）",
            time.format("%Y-%m-%d %H:%M:%S %:z"),
            delay.as_secs()
        ),
        _ => "当前 Key 可用账号全部满载，等待可切换请求或正在进行的验证结束后重试".into(),
    };
    native_contract::ServiceError::new(503, "overload_pool_full", message).with_retry_after(wait)
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum DeskOverloadAction {
    Move,
    TryEarly,
}

async fn update_desk_overload(
    change: impl FnOnce(&DeskOverloadPool) -> Result<(), String> + Send + 'static,
) -> Result<CodexLocalAccessState, String> {
    ensure_runtime_loaded_without_start().await?;
    let pool = gateway_runtime().lock().await.desk_pool.clone();
    pool.ensure_duplicate_index(None).await.map_err(|e| e.message)?;
    tauri::async_runtime::spawn_blocking(move || change(&pool))
        .await
        .map_err(|e| e.to_string())??;
    snapshot_state_without_gateway_reload().await
}

#[tauri::command]
pub(crate) async fn desk_overload_history() -> Result<Vec<DeskPoolEvent>, String> {
    ensure_runtime_loaded_without_start().await?;
    let pool = gateway_runtime().lock().await.desk_pool.clone();
    pool.ensure_duplicate_index(None).await.map_err(|e| e.message)?;
    let events = pool.state().recent_pool_events(now_ms());
    Ok(events)
}

#[tauri::command]
pub async fn desk_overload_settings(
    auto_enabled: bool,
    cooldown_minutes: u16,
) -> Result<CodexLocalAccessState, String> {
    update_desk_overload(move |pool| pool.configure(auto_enabled, cooldown_minutes)).await
}

#[tauri::command]
pub async fn desk_overload_members(
    account_ids: Vec<String>,
    action: DeskOverloadAction,
) -> Result<CodexLocalAccessState, String> {
    update_desk_overload(move |pool| match action {
        DeskOverloadAction::Move => pool.move_members(&account_ids),
        DeskOverloadAction::TryEarly => pool.try_early(&account_ids),
    })
    .await
}

#[cfg(test)]
#[path = "codex_local_access_desk_overload_tests.rs"]
mod desk_overload_tests;
