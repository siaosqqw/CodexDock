// Counts are gathered only after the caller, model and operation ACLs. Keep
// the active records and denied counts together so preview and dispatch agree.
struct NativeRouteCandidates {
    accounts: Vec<CodexAccount>,
    availability: native_contract::RouteAvailability,
}

fn native_note_retry(availability: &mut native_contract::RouteAvailability, at: Option<i64>) {
    if let Some(at) = at {
        availability.retry_at_ms = Some(
            availability
                .retry_at_ms
                .map_or(at, |current| current.min(at)),
        );
    }
}

// A previously attempted account can also have entered quarantine or exhausted
// quota. A durable blocker takes precedence over this request's exclusion.
// Return only a confirmed provider reset, independent of the scheduler delay.
fn native_note_filtered_account(
    availability: &mut native_contract::RouteAvailability,
    host: &NativeHostBridge,
    collection: &CodexLocalAccessCollection,
    account: &CodexAccount,
    model: &str,
    overloaded: Option<DeskOverloadStatus>,
) -> Option<Instant> {
    let quota = native_model_quota_retry_wait(collection, account, model);
    let wall = now_ms();
    let now = Instant::now();
    let states = host.cooldowns.lock().expect("scheduler cooldowns");
    let confirmed = native_confirmed_quota(&states, &account.id, model, now);
    let reset = confirmed.and_then(|state| state.quota_retry_at);
    let confirmed = confirmed.is_some();
    let (hard, _) =
        native_route_cooldown_waits(&states, account, model, collection.disable_cooling, now);
    drop(states);
    let allowed_at =
        quota.map(|delay| DeskOverloadState::deadline(wall, delay.max(hard.unwrap_or_default())));
    if let Some(status) = overloaded {
        availability.overloaded += 1;
        if let DeskOverloadStatus::Cooling { retry_at } = status {
            native_note_retry(availability, allowed_at.map(|at| at.max(retry_at)));
        }
    } else if confirmed || quota.is_none_or(|delay| !delay.is_zero()) {
        availability.quota += 1;
        native_note_retry(availability, allowed_at);
        return reset;
    } else if hard.is_some() {
        availability.cooling += 1;
        native_note_retry(availability, allowed_at);
    } else {
        availability.attempted += 1;
    }
    None
}

fn native_availability_groups(
    availability: &native_contract::RouteAvailability,
) -> [(u32, &'static str); 6] {
    [
        (availability.quota, "额度受限"),
        (availability.overloaded, "满载"),
        (availability.unauthorized, "需重新授权"),
        (availability.paused, "已暂停"),
        (availability.cooling, "冷却中"),
        (availability.attempted, "本次已尝试"),
    ]
}

fn native_availability_summary(availability: &native_contract::RouteAvailability) -> String {
    native_availability_groups(availability)
        .into_iter()
        .filter(|(count, _)| *count > 0)
        .map(|(count, label)| format!("{label} {count}"))
        .collect::<Vec<_>>()
        .join("，")
}

fn native_availability_error(
    original: native_contract::ServiceError,
    mut availability: native_contract::RouteAvailability,
    pinned: bool,
) -> native_contract::ServiceError {
    // Owner failures drive the history-rebuild protocol. Do not turn them
    // into pool-wide denials or expose other accounts as eligible backups.
    if pinned {
        return original;
    }
    let groups = native_availability_groups(&availability);
    availability.eligible =
        groups.iter().map(|(count, _)| *count).sum::<u32>() + availability.available;
    // Request exclusions alone are not scheduler failures. In particular a
    // failed local credential preparation must retain its original error when
    // the only alternative is paused.
    let mixed = [
        availability.quota,
        availability.overloaded,
        availability.unauthorized,
        availability.paused,
        availability.cooling,
    ]
    .into_iter()
    .filter(|count| *count > 0)
    .count()
        > 1;
    let error = if mixed && availability.available == 0 {
        let reasons = native_availability_summary(&availability);
        let mut message = format!("当前 Key 在此模型下暂无可用账号（{reasons}）");
        if let Some(time) = availability
            .retry_at_ms
            .and_then(|at| Local.timestamp_millis_opt(at).single())
        {
            message.push_str(&format!(
                "，最早可于 {} 重试",
                time.format("%Y-%m-%d %H:%M:%S %:z")
            ));
        }
        let wait = availability
            .retry_at_ms
            .map(|at| Duration::from_millis(at.saturating_sub(now_ms()).max(1) as u64));
        native_contract::ServiceError::new(503, "account_pool_blocked", message)
            .with_retry_after(wait)
    } else if availability.overloaded > 0 && original.code == "overload_pool_full" {
        overload_pool_exhausted_error(availability.retry_at_ms)
    } else {
        original
    };
    error.with_availability(availability)
}

#[cfg(test)]
#[path = "codex_local_access_native_availability_tests.rs"]
mod native_availability_tests;
