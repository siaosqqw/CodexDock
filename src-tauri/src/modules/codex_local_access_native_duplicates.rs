// The service keeps the original member IDs for grants, ownership and audit.
// Only a confirmed local identity can share a scheduling decision.
#[derive(Default)]
struct DeskDuplicateMembers {
    // This mapping never contributes to membership, priority or credentials.
    reserve_owners: HashMap<String, String>,
    identities: HashMap<String, (u64, Option<String>)>,
    groups: HashMap<String, Arc<[String]>>,
    snapshots: HashMap<String, (Option<i64>, CodexQuota, String)>,
}

// Revision hint only. The account module verifies the full identity when a
// relevant local field changes; hashes are never grants or persistent IDs.
fn duplicate_member_stamp(account: &CodexAccount) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut stamp = DefaultHasher::new();
    (
        &account.user_id,
        &account.account_id,
        &account.organization_id,
        &account.api_base_url,
        &account.api_provider_id,
        &account.openai_api_key,
        &account.api_credential_ref,
        &account.api_credential_kind,
        &account.upstream_grok_account_id,
        &account.authorization_status,
        &account.token_source_mode,
        account.is_api_key_auth(),
    )
        .hash(&mut stamp);
    (
        account.token_generation,
        account.token_updated_at,
        account.api_provider_mode == CodexApiProviderMode::OpenaiBuiltin,
        account.is_agent_identity_auth(),
    )
        .hash(&mut stamp);
    stamp.finish()
}

impl DeskDuplicateMembers {
    fn build(members: &HashMap<String, String>, accounts: &[CodexAccount], reserve_owner: Option<&str>) -> Self {
        let mut by_identity: HashMap<String, Vec<String>> = HashMap::new();
        let mut duplicates = Self::default();
        for account in accounts {
            if members.get(&account.id) != Some(&account.id) {
                continue;
            }
            let key = codex_account::confirmed_duplicate_key(account);
            duplicates.identities.insert(
                account.id.clone(),
                (duplicate_member_stamp(account), key.clone()),
            );
            if let Some(key) = key {
                by_identity.entry(key).or_default().push(account.id.clone());
            }
        }
        if let Some(owner) = reserve_owner {
            let key = match duplicates.identities.get(owner) {
                Some((_, key)) => key.clone(),
                None => accounts.iter().find(|a| a.id == owner).and_then(codex_account::confirmed_duplicate_key),
            };
            if let Some(aliases) = key.and_then(|key| by_identity.get(&key)) {
                for alias in aliases.iter().filter(|id| *id != owner) {
                    duplicates.reserve_owners.insert(alias.clone(), owner.to_owned());
                }
            }
        }
        for mut ids in by_identity.into_values().filter(|ids| ids.len() > 1) {
            ids.sort_unstable();
            let group: Arc<[String]> = ids.into();
            for id in group.iter() {
                duplicates.groups.insert(id.clone(), group.clone());
            }
        }
        duplicates.observe(accounts);
        duplicates
    }

    fn observe(&mut self, accounts: &[CodexAccount]) {
        if self.groups.is_empty() {
            return;
        }
        let now = chrono::Utc::now().timestamp();
        for account in accounts {
            let Some(group) = self.groups.get(&account.id) else {
                continue;
            };
            let Some(quota) = &account.quota else {
                continue;
            };
            if account.is_api_key_auth() {
                continue;
            }
            if let Some((at, previous, source)) = self.snapshots.get_mut(&group[0]) {
                if account.usage_updated_at < *at {
                    continue;
                }
                if account.usage_updated_at == *at {
                    if account.id < *source {
                        let mut base = quota.clone();
                        base.merge_simultaneous(previous, now);
                        *previous = base;
                        source.clone_from(&account.id);
                    } else {
                        previous.merge_simultaneous(quota, now);
                    }
                    continue;
                }
            }
            self.snapshots.insert(group[0].clone(), (account.usage_updated_at, quota.clone(), account.id.clone()));
        }
    }

    // Only project usage onto request-local copies. Never copy authorization
    // data, proxy settings, model grants or workspace identity between cards.
    fn project(&mut self, accounts: &mut [CodexAccount]) {
        if self.groups.is_empty() && self.reserve_owners.is_empty() {
            return;
        }
        self.observe(accounts);
        for account in accounts {
            account.desk_reserve_owner = self.reserve_owners.get(&account.id).cloned();
            let Some(group) = self.groups.get(&account.id) else {
                continue;
            };
            account.desk_quota_members = Some(group.clone());
            if let Some((at, quota, _)) = self.snapshots.get(&group[0]) {
                account.usage_updated_at = *at;
                account.quota = Some(quota.clone());
            }
        }
    }
}

impl DeskOverloadState {
    // Preserve the longest provider wait when folding pre-existing overload
    // entries. Fence old in-flight guards before changing the canonical ID.
    fn move_overload(&mut self, old: &str, keep: &str) -> bool {
        if old == keep {
            return false;
        }
        let mut moved_history = false;
        for event in &mut self.data.history {
            if event.account_id == old {
                event.account_id = keep.to_owned();
                moved_history = true;
            }
        }
        let Some(mut entry) = self.data.entries.remove(old) else {
            return moved_history;
        };
        if let Some(current) = self.data.entries.remove(keep) {
            let until = entry.retry_after_until.max(current.retry_after_until);
            if current.retry_at >= entry.retry_at {
                entry = current;
            }
            entry.retry_after_until = until;
        }
        self.advance(old);
        self.advance(keep);
        entry.account_id = keep.to_owned();
        entry.testing = false;
        self.data.entries.insert(keep.to_owned(), entry);
        true
    }
}

impl DeskOverloadPool {
    // A provider edit or reauthorization can change the identity under the
    // same local ID. Recheck the already loaded snapshot, without a disk read
    // on the normal path.
    fn invalidate_changed_identities(&self, host: &NativeHostBridge, accounts: &[CodexAccount]) {
        let mut state = self.state();
        if state.duplicates_pending
            || (state.reserve_owner.is_none() && state.members.as_ref().is_none_or(|map| map.len() < 2)) {
            return;
        }
        let mut changed = Vec::new();
        for account in accounts {
            if state.members.as_ref().and_then(|map| map.get(&account.id)) != Some(&account.id)
                || state.official_bindings.contains(&account.id)
            {
                continue;
            }
            let stamp = duplicate_member_stamp(account);
            if let Some((previous, key)) = state.duplicates.identities.get_mut(&account.id) {
                if *previous == stamp {
                    continue;
                }
                if *key == codex_account::confirmed_duplicate_key(account) {
                    *previous = stamp;
                    continue;
                }
            }
            changed.push(account.id.clone());
        }
        if changed.is_empty() {
            return;
        }
        state.duplicate_revision += 1;
        state.duplicates_pending = true;
        let mut moved = false;
        for id in &changed {
            if let Some(group) = state.duplicates.groups.get(id).cloned() {
                if group[0] == *id {
                    if let Some(other) = group.iter().find(|member| !changed.contains(member)) {
                        moved |= state.move_overload(id, other);
                    }
                }
            }
        }
        changed.retain(|id| state.duplicates.groups.contains_key(id));
        drop(state);
        if changed.is_empty() {
            return;
        }
        let mut states = host.cooldowns.lock().expect("scheduler cooldowns");
        let before = states.len();
        states.retain(|key, entry| {
            entry.reason != NATIVE_CONFIRMED_QUOTA || !changed.contains(&key.account)
        });
        let cleared = states.len() != before;
        drop(states);
        if cleared {
            host.publish_native_health();
        }
        if moved {
            self.publish_routing_change();
        }
    }

    fn duplicate_ids(&self, id: &str) -> Option<Arc<[String]>> {
        self.state().duplicates.groups.get(id).cloned()
    }

    fn duplicate_excluded(&self, id: &str, excluded: &[String]) -> bool {
        !excluded.is_empty()
            && self
                .duplicate_ids(id)
                .is_some_and(|group| group.iter().any(|member| excluded.contains(member)))
    }

    // Keep the best *eligible* local card. An owner remains pinned to its
    // exact ID, even if a different card has a higher configured priority.
    fn deduplicate_candidates(
        &self,
        accounts: &mut Vec<CodexAccount>,
        collection: &CodexLocalAccessCollection,
        key: Option<&CodexLocalAccessApiKey>,
        owner: Option<&str>,
    ) {
        if accounts.len() < 2 {
            return;
        }
        let state = self.state();
        let groups = &state.duplicates.groups;
        if groups.is_empty() {
            return;
        }
        let now = chrono::Utc::now().timestamp();
        let mut best = HashMap::new();
        for account in accounts.iter() {
            let Some(group) = groups.get(&account.id) else {
                continue;
            };
            let rank = (
                owner != Some(account.id.as_str()),
                !account.is_api_key_auth()
                    && codex_oauth::is_token_expired(&account.tokens.access_token),
                native_account_rank(account, collection, key, now),
                &account.id,
            );
            let choice = best.entry(&group[0]).or_insert(rank);
            *choice = (*choice).min(rank);
        }
        let keep: HashSet<_> = best.into_values().map(|(_, _, _, id)| id.clone()).collect();
        accounts.retain(|account| !groups.contains_key(&account.id) || keep.contains(&account.id));
    }
}

// A new member may join a cooling identity, or an old release may have
// persisted a confirmed quota for just one of its IDs.
fn share_confirmed_quotas(states: &mut HashMap<NativeCooldownKey, NativeCooldown>, ids: &[String]) {
    for scope in [
        NativeCooldownScope::Credential,
        NativeCooldownScope::IncludedQuota,
        NativeCooldownScope::ReserveQuota,
    ] {
        let mut latest: Option<NativeCooldown> = None;
        for id in ids {
            let key = NativeCooldownKey {
                account: id.clone(),
                scope: scope.clone(),
            };
            let Some(state) = states
                .get(&key)
                .filter(|s| s.reason == NATIVE_CONFIRMED_QUOTA && s.until > Instant::now())
            else {
                continue;
            };
            if let Some(current) = &mut latest {
                current.until = current.until.max(state.until);
                current.quota_retry_at = current.quota_retry_at.max(state.quota_retry_at);
                current.recorded_at = current.recorded_at.max(state.recorded_at);
            } else {
                latest = Some(state.clone());
            }
        }
        if let Some(latest) = latest {
            for id in ids {
                states.insert(
                    NativeCooldownKey {
                        account: id.clone(),
                        scope: scope.clone(),
                    },
                    latest.clone(),
                );
            }
        }
    }
}

impl DeskOverloadPool {
    fn share_duplicate_quotas(&self, states: &mut HashMap<NativeCooldownKey, NativeCooldown>) {
        if states.is_empty() {
            return;
        }
        let state = self.state();
        for (id, group) in &state.duplicates.groups {
            if id == &group[0] {
                share_confirmed_quotas(states, group);
            }
        }
    }
}

#[cfg(test)]
#[path = "codex_local_access_native_duplicates_tests.rs"]
mod native_duplicates_tests;

impl DeskOverloadPool {
    // Resolve the service membership once per change, outside gateway and
    // routing locks. Narrow keys must see a sibling's cooldown even when
    // neither key has ever had access to both records.
    async fn ensure_duplicate_index(
        &self,
        host: Option<&NativeHostBridge>,
    ) -> Result<(), native_contract::ServiceError> {
        if !self.state().duplicates_pending {
            return Ok(());
        }
        let _reader = self.0.duplicate_reader.lock().await;
        loop {
            let (revision, members, reserve_owner) = {
                let state = self.state();
                if !state.duplicates_pending {
                    return Ok(());
                }
                (
                    state.duplicate_revision,
                    state
                        .members
                        .as_ref()
                        .expect("pending member index")
                        .iter()
                        .filter(|(id, _)| !state.official_bindings.contains(*id))
                        .map(|(id, source)| (id.clone(), source.clone()))
                        .collect::<HashMap<_, _>>(),
                    state.reserve_owner.clone(),
                )
            };
            let mut ids = members
                .iter()
                .filter(|(id, source)| id == source)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            // An out-of-pool binding is an identity reference only.
            if let Some(owner) = reserve_owner.as_ref().filter(|id| !members.contains_key(*id)) {
                ids.push(owner.clone());
            }
            let accounts = match host {
                Some(host) if !host.account_overrides.is_empty() => {
                    host.read_account_snapshot(ids).await?
                }
                _ => tokio::task::spawn_blocking(move || {
                    codex_account::load_accounts_for_routing(&ids).collect::<Vec<_>>()
                })
                .await
                .map_err(|_| {
                    native_error(503, "account_read_failed", "Unable to index API accounts")
                })?,
            };
            let duplicates = DeskDuplicateMembers::build(&members, &accounts, reserve_owner.as_deref());
            let has_duplicates = !duplicates.groups.is_empty();
            let mut changed = false;
            {
                let mut state = self.state();
                if revision != state.duplicate_revision {
                    continue;
                }
                for (id, group) in &duplicates.groups {
                    changed |= state.move_overload(id, &group[0]);
                }
                state.duplicates = duplicates;
            }
            if has_duplicates {
                let writer = self.0.health_writer.lock().expect("native health writer");
                if let Some(bridge) = writer.upgrade() {
                    let mut states = bridge.cooldowns.lock().expect("scheduler cooldowns");
                    self.share_duplicate_quotas(&mut states);
                    drop(states);
                    if let Some(path) = self.native_health_path() {
                        NativeHealthFile::snapshot(&bridge, &self.native_health_members())
                            .write(&path)
                            .map_err(|e| native_error(503, "health_write_failed", &e))?;
                    }
                }
            }
            if changed {
                self.publish_routing_change();
            }
            let mut state = self.state();
            if revision != state.duplicate_revision {
                continue;
            }
            state.duplicates_pending = false;
            return Ok(());
        }
    }

    fn quota_members(&self, id: &str) -> Arc<[String]> {
        self.duplicate_ids(id)
            .unwrap_or_else(|| Arc::from([id.to_owned()]))
    }
}

// Never detach a live trial from its generation. Hold this per-group
// reservation across the collection CAS, and release it on every error path.
struct DuplicateHealthGuard {
    pool: DeskOverloadPool,
    ids: Arc<[String]>,
}

impl Drop for DuplicateHealthGuard {
    fn drop(&mut self) {
        let mut state = self.pool.state();
        state.merging.retain(|group| !Arc::ptr_eq(group, &self.ids));
    }
}

impl DeskOverloadState {
    fn is_merging(&self, source: &str) -> bool {
        self.merging.iter().any(|group| group.iter().any(|id| id == source))
    }

    fn inherit_merged_overload(&mut self, ids: &[String], sources: &HashSet<&String>) -> bool {
        let mut survivors = ids.iter().filter(|id| sources.contains(*id)).collect::<Vec<_>>();
        survivors.sort_unstable();
        let Some(&representative) = survivors.first() else {
            return false;
        };
        // Use the duplicate index's canonical order. Remap each event once,
        // even when undo restores several cards for one identity.
        let mut changed = false;
        for id in ids {
            changed |= self.move_overload(id, representative);
        }
        // A restored sibling must remain isolated before the next index load.
        if let Some(mut entry) = self.data.entries.get(representative).cloned() {
            for id in survivors.into_iter().skip(1) {
                entry.account_id.clone_from(id);
                self.advance(id);
                self.data.entries.insert(id.clone(), entry.clone());
                changed = true;
            }
        }
        changed
    }

    fn check_duplicate_trial(&self, removed_ids: &[String], keep_id: &str) -> Result<(), String> {
        if removed_ids
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(keep_id))
            .any(|id| {
                let source = self.source(id);
                self.is_merging(source)
                    || self.data.entries.get(source).is_some_and(|e| e.testing)
            })
        {
            return Err("该组账号正在验证或合并，请完成后重试".into());
        }
        Ok(())
    }
}

fn check_duplicate_trial(
    runtime: &GatewayRuntime,
    removed_ids: &[String],
    keep_id: &str,
) -> Result<(), String> {
    runtime
        .desk_pool
        .state()
        .check_duplicate_trial(removed_ids, keep_id)
}

fn merge_duplicate_health(
    runtime: &mut GatewayRuntime,
    removed_ids: &[String],
    keep_id: &str,
) -> Result<Option<DuplicateHealthGuard>, String> {
    let pool = &runtime.desk_pool;
    let mut ids = removed_ids.to_vec();
    ids.push(keep_id.to_owned());
    let mut members = pool.native_health_members();
    if !ids.iter().any(|id| members.contains(id)) {
        return Ok(None);
    }
    let guard = {
        let mut state = pool.state();
        state.check_duplicate_trial(removed_ids, keep_id)?;
        let reserved: Arc<[String]> = ids.clone().into();
        state.merging.push(reserved.clone());
        DuplicateHealthGuard {
            pool: pool.clone(),
            ids: reserved,
        }
    };
    members.extend(ids.iter().cloned());
    let writer = pool.0.health_writer.lock().expect("native health writer");
    if let Some(host) = writer.upgrade() {
        share_confirmed_quotas(
            &mut host.cooldowns.lock().expect("scheduler cooldowns"),
            &ids,
        );
        if let Some(path) = pool.native_health_path() {
            NativeHealthFile::snapshot(&host, &members).write(&path)?;
        }
    } else if let Some(path) = pool.native_health_path() {
        let mut file = NativeHealthFile::read(&path)?;
        let targets: HashSet<_> = ids.iter().map(|id| native_health_digest(id)).collect();
        let mut updated = false;
        let copies = file
            .quotas
            .iter()
            .filter(|q| targets.contains(&q.member) && q.until_ms > now_ms())
            .cloned()
            .collect::<Vec<_>>();
        for entry in copies {
            for target in &targets {
                if let Some(kept) = file
                    .quotas
                    .iter_mut()
                    .find(|q| q.member == *target && q.scope == entry.scope)
                {
                    kept.until_ms = kept.until_ms.max(entry.until_ms);
                    kept.recorded_at_ms = kept.recorded_at_ms.max(entry.recorded_at_ms);
                    kept.provider_reset_ms = kept.provider_reset_ms.max(entry.provider_reset_ms);
                } else {
                    file.quotas.push(NativeStoredQuota {
                        member: target.clone(),
                        ..entry.clone()
                    });
                }
                updated = true;
            }
        }
        if updated {
            file.write(&path)?;
        }
    }
    drop(writer);
    let now = now_ms();
    if let Some(latest) = ids
        .iter()
        .filter_map(|id| runtime.account_quota_cooldowns.get(id))
        .max_by_key(|q| {
            (
                q.updated_at_ms,
                q.active(now),
                q.reset_at_ms.unwrap_or(i64::MAX),
            )
        })
        .cloned()
    {
        for id in ids {
            runtime.account_quota_cooldowns.insert(id, latest.clone());
        }
    }
    Ok(Some(guard))
}
