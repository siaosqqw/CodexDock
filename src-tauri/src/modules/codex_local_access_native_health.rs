// Project the active scheduler into both API-service state views. Never keep
// another cooldown clock: expiry, reset and disabled cooling use the same table
// as routing. The gateway runtime lock is held by callers, so this must not wait
// for the scheduler or do disk/network work.
fn apply_native_health_snapshot(
    runtime: &GatewayRuntime,
    snapshot: &mut [CodexLocalAccessAccountHealth],
    now_ms: i64,
) {
    if !runtime.running
        || !runtime.collection.as_ref().is_some_and(|collection| {
            collection_gateway_mode(collection) == CodexLocalAccessGatewayMode::Native
        })
    {
        return;
    }
    let Some(host) = runtime
        .native_health_source
        .as_ref()
        .and_then(|host| host.upgrade())
    else {
        return;
    };
    let states = host.cooldowns.try_lock();
    let now = Instant::now();
    let readable = states.is_ok();
    let mut current: HashMap<String, Vec<CodexLocalAccessAccountCooldown>> = HashMap::new();
    if let Ok(states) = &states {
        let scope: HashSet<_> = snapshot
            .iter()
            .map(|item| item.account_id.as_str())
            .collect();
        let cooling_disabled = host.cooling_disabled.load(Ordering::Acquire);
        for (key, state) in states.iter().filter(|(key, state)| {
            scope.contains(key.account.as_str()) && state.active(now, cooling_disabled)
        }) {
            let retry_at = if state.reason == NATIVE_CONFIRMED_QUOTA {
                state.quota_retry_at.filter(|until| *until > now)
            } else {
                Some(state.until)
            };
            let remaining_ms = retry_at.map_or(0, |until| {
                until.saturating_duration_since(now).as_millis().min(i64::MAX as u128) as i64
            });
            current.entry(key.account.clone()).or_default().push(
                CodexLocalAccessAccountCooldown {
                    model_id: match &key.scope {
                        NativeCooldownScope::Model(model) => model.clone(),
                        NativeCooldownScope::ReserveQuota => CODEX_GPT_RESERVE_MODEL_ID.into(),
                        NativeCooldownScope::Credential | NativeCooldownScope::IncludedQuota | NativeCooldownScope::UpstreamFailure => "*".into(),
                    },
                    next_retry_at: retry_at.map_or(0, |_| now_ms.saturating_add(remaining_ms)),
                    remaining_ms,
                    reason: state.reason.into(),
                },
            );
        }
    }
    drop(states);
    let rejected = host.rejected_credentials.try_lock();
    let readable = readable && rejected.is_ok();
    for health in snapshot {
        // Old Go scheduler state must not describe the currently running Rust engine.
        health
            .cooldowns
            .retain(|cooldown| cooldown.reason == "quota_exhausted");
        health.scheduler_available = None;
        health.scheduler_reason = None;
        health.scheduler_next_retry_at = None;
        if !readable {
            // A concurrent mutation is transient, not proof of availability.
            health.available = false;
            health.scheduler_reason = Some("state_refreshing".into());
            continue;
        }
        for cooldown in current.remove(&health.account_id).unwrap_or_default() {
            if cooldown.reason == NATIVE_CONFIRMED_QUOTA {
                if let Some(existing) = health.cooldowns.iter_mut().find(|item| {
                    item.model_id == cooldown.model_id && item.reason == NATIVE_CONFIRMED_QUOTA
                }) {
                    if existing.next_retry_at > 0 && cooldown.next_retry_at > existing.next_retry_at {
                        *existing = cooldown;
                    }
                    continue;
                }
            }
            health.cooldowns.push(cooldown);
        }
        health.cooldowns.sort_by(|a, b| a.model_id.cmp(&b.model_id));
        health.available = health.cooldowns.is_empty()
            && !account_health_blocks_routing(runtime.account_health.get(&health.account_id));
        let auth_rejected = rejected.as_ref().is_ok_and(|entries| {
            entries.contains_key(&health.account_id)
                && !runtime.collection.as_ref().is_some_and(|collection| {
                    collection.official_account_bindings.contains_key(&health.account_id)
                })
        });
        if auth_rejected {
            health.available = false;
            health.scheduler_available = Some(false);
            health.scheduler_reason = Some("reauthorization_required".into());
        } else if let Some(cooldown) = health
            .cooldowns
            .iter()
            .max_by_key(|item| item.next_retry_at)
        {
            health.scheduler_available = Some(false);
            health.scheduler_reason = Some(cooldown.reason.clone());
            health.scheduler_next_retry_at = (cooldown.next_retry_at > 0).then_some(cooldown.next_retry_at);
        }
    }
}
