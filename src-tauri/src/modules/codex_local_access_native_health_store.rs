// Only the shared API service has a durable scheduler. Instance profiles and
// test bridges without an explicit pool path never open a global data file.
#[derive(Deserialize, Serialize, Default)]
struct NativeHealthFile {
    rejected: HashMap<String, HashSet<String>>,
    quotas: Vec<NativeStoredQuota>,
}

#[derive(Deserialize, Serialize, Clone)]
struct NativeStoredQuota {
    member: String,
    scope: NativeStoredScope,
    until_ms: i64,
    recorded_at_ms: i64,
    provider_reset_ms: Option<i64>,
}

#[derive(Deserialize, Serialize, Clone, Eq, PartialEq)]
enum NativeStoredScope {
    ApiKey(String),
    Included,
    Reserve,
}

fn native_health_digest(value: &str) -> String {
    crate::modules::chatgpt_plan::token_fingerprint(value)
}

impl NativeHealthFile {
    fn read(path: &Path) -> Result<Self, String> {
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| "API 调度记录损坏，已保留原文件".to_owned()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(format!("读取 API 调度记录失败：{error}")),
        }
    }

    fn write(&self, path: &Path) -> Result<(), String> {
        let content = serde_json::to_string(self).map_err(|error| error.to_string())?;
        write_secret_string_atomic(path, &content)
    }

    fn snapshot(host: &NativeHostBridge, members: &HashSet<String>) -> Self {
        let mut file = Self::default();
        let rejected = host
            .rejected_credentials
            .lock()
            .expect("rejected credentials");
        for (id, digests) in rejected.iter().filter(|(id, _)| members.contains(*id)) {
            file.rejected
                .insert(native_health_digest(id), digests.keys().cloned().collect());
        }
        drop(rejected);
        let states = host.cooldowns.lock().expect("scheduler cooldowns");
        let now = Instant::now();
        let wall = now_ms();
        let deadline =
            |at: Instant| DeskOverloadState::deadline(wall, at.saturating_duration_since(now));
        for (key, state) in states.iter() {
            if state.reason != NATIVE_CONFIRMED_QUOTA
                || state.until <= now
                || !members.contains(&key.account)
            {
                continue;
            }
            let scope = match &key.scope {
                NativeCooldownScope::Credential => {
                    let Some(digest) = &state.static_credential else {
                        continue;
                    };
                    NativeStoredScope::ApiKey(digest.clone())
                }
                NativeCooldownScope::IncludedQuota => NativeStoredScope::Included,
                NativeCooldownScope::ReserveQuota => NativeStoredScope::Reserve,
                _ => continue,
            };
            file.quotas.push(NativeStoredQuota {
                member: native_health_digest(&key.account),
                scope,
                until_ms: deadline(state.until),
                recorded_at_ms: wall.saturating_sub(duration_to_millis(
                    now.saturating_duration_since(state.recorded_at),
                ) as i64),
                provider_reset_ms: state.quota_retry_at.map(deadline),
            });
        }
        file
    }
}

impl DeskOverloadPool {
    fn native_health_path(&self) -> Option<PathBuf> {
        self.0
            .path
            .as_ref()
            .map(|path| path.with_file_name("codex_local_access_native_health.json"))
    }

    fn native_health_members(&self) -> HashSet<String> {
        self.state()
            .members
            .iter()
            .flat_map(|members| members.keys().cloned())
            .collect()
    }

    // A quota query can finish after service shutdown. Its start time fences
    // out newer failures, just as the live scheduler does.
    fn refresh_stopped_quota(
        &self,
        account_id: &str,
        started: Instant,
        included_usable: bool,
        reserve_usable: bool,
    ) -> Result<(), String> {
        let Some(path) = self.native_health_path() else {
            return Ok(());
        };
        let writer = self.0.health_writer.lock().expect("native health writer");
        let ids = self.quota_members(account_id);
        if let Some(host) = writer.upgrade() {
            let mut states = host.cooldowns.lock().expect("scheduler cooldowns");
            let mut cleared = false;
            for id in ids.iter() {
                cleared |= native_clear_quota_cooldowns(&mut states, id, started, included_usable, reserve_usable);
            }
            drop(states);
            if cleared {
                NativeHealthFile::snapshot(&host, &self.native_health_members()).write(&path)?;
            }
            return Ok(());
        }
        let mut file = NativeHealthFile::read(&path)?;
        let digests: HashSet<_> = ids.iter().map(|id| native_health_digest(id)).collect();
        let query_ms = now_ms().saturating_sub(duration_to_millis(started.elapsed()) as i64);
        let before = file.quotas.len();
        file.quotas.retain(|entry| {
            let usable = match entry.scope {
                NativeStoredScope::Included => included_usable,
                NativeStoredScope::Reserve => reserve_usable,
                NativeStoredScope::ApiKey(_) => false,
            };
            !digests.contains(&entry.member)
                || !usable
                || entry.recorded_at_ms >= query_ms
                || entry
                    .provider_reset_ms
                    .is_some_and(|reset| reset > query_ms)
        });
        if file.quotas.len() != before {
            file.write(&path)?;
        }
        Ok(())
    }

    // A member removed while the listener is stopped must not reappear with
    // an old rejection if the user later adds it to another group.
    fn prune_native_health(&self) {
        let Some(path) = self.native_health_path() else {
            return;
        };
        let writer = self.0.health_writer.lock().expect("native health writer");
        let members = self.native_health_members();
        let result = if let Some(host) = writer.upgrade() {
            host.rejected_credentials
                .lock()
                .expect("rejected credentials")
                .retain(|id, _| members.contains(id));
            host.cooldowns
                .lock()
                .expect("scheduler cooldowns")
                .retain(|key, state| {
                    state.reason != NATIVE_CONFIRMED_QUOTA || members.contains(&key.account)
                });
            NativeHealthFile::snapshot(&host, &members).write(&path)
        } else {
            NativeHealthFile::read(&path).and_then(|mut file| {
                let ids: HashSet<_> = members.iter().map(|id| native_health_digest(id)).collect();
                file.rejected.retain(|id, _| ids.contains(id));
                file.quotas
                    .retain(|entry| ids.contains(&entry.member) && entry.until_ms > now_ms());
                file.write(&path)
            })
        };
        if let Err(error) = result {
            logger::log_codex_api_warn(&format!("[NativeAPI] 清理调度记录失败：{error}"));
        }
    }
}

impl NativeHostBridge {
    // Serialize writers with listener replacement. In-flight work associated
    // with a retired listener cannot overwrite the new listener's decisions.
    fn publish_native_health(&self) {
        let Some(pool) = &self.desk_pool else { return };
        let Some(path) = pool.native_health_path() else {
            return;
        };
        let writer = pool.0.health_writer.lock().expect("native health writer");
        if !std::ptr::eq(writer.as_ptr(), self) {
            return;
        }
        let file = NativeHealthFile::snapshot(self, &pool.native_health_members());
        if let Err(error) = file.write(&path) {
            logger::log_codex_api_warn(&format!(
                "[NativeAPI] 调度记录已在内存生效，保存失败：{error}"
            ));
        }
    }

    fn reconcile_static_quota(&self, accounts: &[CodexAccount], started: Instant) -> bool {
        if !self.confirmed_quota_present.load(Ordering::Acquire) {
            return false;
        }
        let mut states = self.cooldowns.lock().expect("scheduler cooldowns");
        let before = states.len();
        let mut has_confirmed = false;
        states.retain(|_, state| {
            if state.reason != NATIVE_CONFIRMED_QUOTA {
                return true;
            }
            has_confirmed |= state.until > started;
            state.until > started
        });
        self.confirmed_quota_present
            .store(has_confirmed, Ordering::Release);
        if !has_confirmed {
            return before != states.len();
        }
        let mut changed = before != states.len();
        for account in accounts.iter().filter(|account| account.is_api_key_auth()) {
            let key = native_cooldown_key(&account.id, "", true);
            if states.get(&key).is_some_and(|state| {
                state.recorded_at < started
                    && state.static_credential.as_ref().is_some_and(|digest| {
                        native_local_credential(account)
                            .is_some_and(|token| &native_health_digest(token) != digest)
                    })
            }) {
                states.remove(&key);
                changed = true;
            }
        }
        changed
    }

    async fn restore_native_health(self: &Arc<Self>) -> Result<(), String> {
        let Some(pool) = &self.desk_pool else {
            return Ok(());
        };
        let Some(path) = pool.native_health_path() else {
            return Ok(());
        };
        pool.ensure_duplicate_index(Some(self)).await.map_err(|e| e.message)?;
        let file = {
            let mut writer = pool.0.health_writer.lock().expect("native health writer");
            let file = NativeHealthFile::read(&path)?;
            if file.rejected.is_empty() && file.quotas.is_empty() {
                *writer = Arc::downgrade(self);
                return Ok(());
            }
            // Fence the retired listener immediately. Until installation
            // completes, refreshes and removals update the file directly.
            *writer = std::sync::Weak::new();
            file
        };
        let affected: HashSet<_> = file
            .rejected
            .keys()
            .chain(file.quotas.iter().map(|entry| &entry.member))
            .collect();
        // Load only impacted accounts and recheck the actual credential. A
        // rotated key or token cannot inherit its predecessor's 401 on startup.
        let ids = pool
            .native_health_members()
            .into_iter()
            .filter(|id| affected.contains(&native_health_digest(id)))
            .collect();
        let accounts = self
            .load_accounts(ids)
            .await
            .map_err(|error| error.message)?;
        // A refresh or membership change may have completed while account
        // metadata was being read. Only the latest snapshot may be restored.
        let mut writer = pool.0.health_writer.lock().expect("native health writer");
        let file = NativeHealthFile::read(&path)?;
        let members = pool.native_health_members();
        let current: HashMap<_, _> = accounts
            .iter()
            .filter(|account| members.contains(&account.id))
            .filter_map(|account| {
                let token = native_local_credential(account)?;
                Some((
                    native_health_digest(&account.id),
                    (account, native_health_digest(token)),
                ))
            })
            .collect();
        let now = Instant::now();
        let wall = now_ms();
        let restore = |millis: i64| {
            now.checked_add(Duration::from_millis(
                millis.saturating_sub(wall).max(0) as u64
            ))
        };
        let mut rejected = self
            .rejected_credentials
            .lock()
            .expect("rejected credentials");
        for (id, entries) in file.rejected {
            if let Some((account, digest)) = current.get(&id) {
                if entries.contains(digest) {
                    rejected
                        .entry(account.id.clone())
                        .or_default()
                        .insert(digest.clone(), now);
                }
            }
        }
        drop(rejected);
        let mut states = self.cooldowns.lock().expect("scheduler cooldowns");
        for entry in file.quotas {
            let Some((account, digest)) = current.get(&entry.member) else {
                continue;
            };
            if entry.until_ms <= wall {
                continue;
            }
            let Some(until) = restore(entry.until_ms) else {
                continue;
            };
            let scope = match entry.scope {
                NativeStoredScope::ApiKey(token)
                    if account.is_api_key_auth() && token == *digest =>
                {
                    NativeCooldownScope::Credential
                }
                NativeStoredScope::Included if !account.is_api_key_auth() => {
                    NativeCooldownScope::IncludedQuota
                }
                NativeStoredScope::Reserve if !account.is_api_key_auth() => {
                    NativeCooldownScope::ReserveQuota
                }
                _ => continue,
            };
            states.insert(
                NativeCooldownKey {
                    account: account.id.clone(),
                    scope,
                },
                NativeCooldown {
                    until,
                    quota_retry_at: entry.provider_reset_ms.and_then(restore),
                    static_credential: account.is_api_key_auth().then(|| digest.clone()),
                    recorded_at: now
                        .checked_sub(Duration::from_millis(
                            wall.saturating_sub(entry.recorded_at_ms).max(0) as u64,
                        ))
                        .unwrap_or(now),
                    quota: true,
                    backoff_level: 0,
                    non_quota_failures: 0,
                    reason: NATIVE_CONFIRMED_QUOTA,
                },
            );
        }
        pool.share_duplicate_quotas(&mut states);
        self.confirmed_quota_present
            .store(!states.is_empty(), Ordering::Release);
        drop(states);
        *writer = Arc::downgrade(self);
        NativeHealthFile::snapshot(self, &members).write(&path)
    }
}

#[cfg(test)]
#[path = "codex_local_access_native_health_store_tests.rs"]
mod native_health_store_tests;
