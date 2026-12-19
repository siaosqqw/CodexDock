// A denial belongs to the exact credential sent upstream. Keep only its digest
// apart from model backoff, quota and the overload pool.
fn native_route_token(route: &native_contract::Route) -> Option<&str> {
    route
        .headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .or_else(|| {
            route
                .headers
                .get("x-api-key")
                .and_then(|value| value.to_str().ok())
        })
}

fn native_local_credential(account: &CodexAccount) -> Option<&str> {
    if native_is_chatgpt_plan_account(account)
        || account.is_agent_identity_auth()
        || account.is_web_session_auth()
        || codex_account::is_grok_upstream_provider(account)
        || codex_account::is_zcode_upstream_provider(account)
    {
        return None;
    }
    if account.is_api_key_auth() {
        account.openai_api_key.as_deref()
    } else {
        Some(&account.tokens.access_token)
    }
}

type NativeRejectedCredentials = HashMap<String, HashMap<String, Instant>>;

fn native_credential_rejected(
    rejected: &NativeRejectedCredentials,
    account: &CodexAccount,
) -> bool {
    rejected.get(&account.id).is_some_and(|entries| {
        native_local_credential(account).is_some_and(|token| {
            entries.contains_key(&crate::modules::chatgpt_plan::token_fingerprint(token))
        })
    })
}

impl NativeHostBridge {
    fn reject_credential(&self, account_id: &str, token: &str) {
        let digest = crate::modules::chatgpt_plan::token_fingerprint(token);
        let changed = self
            .rejected_credentials
            .lock()
            .expect("rejected credentials")
            .entry(account_id.to_owned())
            .or_default()
            .insert(digest, Instant::now())
            .is_none();
        if changed {
            self.publish_native_health();
            emit_local_access_state_updated();
        }
    }

    fn has_rejected_credentials(&self, account_id: &str) -> bool {
        self.rejected_credentials
            .lock()
            .expect("rejected credentials")
            .contains_key(account_id)
    }

    fn credential_rejected(&self, account: &CodexAccount) -> bool {
        let rejected = self
            .rejected_credentials
            .lock()
            .expect("rejected credentials");
        native_credential_rejected(&rejected, account)
    }

    // Mark only the request's in-memory copy. Removing a source here would
    // also remove its alias declaration before model authorization is checked.
    fn project_rejected_credentials(&self, accounts: &mut [CodexAccount]) {
        let rejected = self
            .rejected_credentials
            .lock()
            .expect("rejected credentials");
        if rejected.is_empty() {
            return;
        }
        for account in accounts {
            if native_credential_rejected(&rejected, account) {
                account.requires_reauth = true;
                account.reauth_reason = Some("reauthorization_required".into());
            }
        }
    }

    // Reuse the normal account read. A snapshot that began before a concurrent
    // rejection must never revoke the newer decision, even across token rotation.
    fn reconcile_rejected_credentials(&self, accounts: &[CodexAccount], started: Instant) {
        let mut rejected = self
            .rejected_credentials
            .lock()
            .expect("rejected credentials");
        let mut changed = false;
        for account in accounts {
            if rejected.is_empty() {
                break;
            }
            let Some(entries) = rejected.get_mut(&account.id) else {
                continue;
            };
            let Some(token) = native_local_credential(account) else {
                continue;
            };
            let digest = crate::modules::chatgpt_plan::token_fingerprint(token);
            let before = entries.len();
            entries.retain(|key, at| key == &digest || *at >= started);
            changed |= entries.len() != before;
            if entries.is_empty() {
                rejected.remove(&account.id);
            }
        }
        drop(rejected);
        if self.reconcile_static_quota(accounts, started) || changed {
            self.publish_native_health();
        }
    }

    async fn refresh_rejected_credentials(&self, selected: &HashSet<String>) -> Result<(), String> {
        let mut ids: HashSet<_> = {
            let rejected = self
                .rejected_credentials
                .lock()
                .expect("rejected credentials");
            selected
                .iter()
                .filter(|id| rejected.contains_key(*id))
                .cloned()
                .collect()
        };
        {
            let states = self.cooldowns.lock().expect("scheduler cooldowns");
            ids.extend(
                states
                    .iter()
                    .filter(|(key, state)| {
                        state.static_credential.is_some() && selected.contains(&key.account)
                    })
                    .map(|(key, _)| key.account.clone()),
            );
        }
        if !ids.is_empty() {
            self.load_accounts(ids.into_iter().collect())
                .await
                .map_err(|error| error.message)?;
        }
        Ok(())
    }
}
