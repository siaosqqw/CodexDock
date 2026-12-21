use super::*;
use native_contract::OverloadGuard;

fn fixture() -> CodexLocalAccessCollection {
    serde_json::from_value(json!({
        "enabled": true, "port": 1455, "apiKey": "fixture",
        "accountIds": ["a", "official-a", "b"], "createdAt": 1, "updatedAt": 1,
        "officialAccountSourceIds": {"official-a":"a"},
        "apiKeys": [{"id":"test","key":"test-key","label":"test","accountIds":["c"]}],
    }))
    .unwrap()
}

fn permit(pool: &DeskOverloadPool, id: &str) -> Arc<DeskOverloadTrial> {
    pool.admit(id, true).unwrap().unwrap()
}

#[test]
fn policy_and_remaining_wait_survive_restart_without_implicit_probes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pool.json");
    let pool = DeskOverloadPool::load(path.clone()).unwrap();
    pool.sync_members(&fixture());
    assert!(pool.snapshot().auto_enabled);
    assert!(!pool.snapshot().speed_dispatch);
    pool.state().data.speed_dispatch = true;
    assert_eq!(pool.snapshot().cooldown_minutes, 5);
    assert!(!path.exists());
    let guard = permit(&pool, "official-a");
    guard.model.set("fixture-model".into()).unwrap();
    assert_eq!(
        guard.reject("rateLimit", Some(Duration::from_secs(830))),
        Some(Duration::from_secs(830))
    );
    guard.finish(200, true);
    let snapshot = pool.snapshot();
    assert_eq!(snapshot.entries.len(), 2);
    let entry = &snapshot.entries[0];
    assert_eq!(entry.retry_at - entry.entered_at, 830_000);
    assert_eq!(entry.retry_after_until, Some(entry.retry_at));
    assert_eq!(entry.reason, CodexOverloadReason::RateLimit);
    assert_eq!(entry.model.as_deref(), Some("fixture-model"));
    assert!(pool.try_early(&["a".into()]).is_err());
    pool.move_members(&["b".into(), "c".into()]).unwrap();
    assert!(pool.try_early(&["b".into(), "official-a".into()]).is_err());
    assert!(matches!(
        pool.status("b"),
        DeskOverloadStatus::Cooling { .. }
    ));
    pool.try_early(&["c".into()]).unwrap();
    let testing = permit(&pool, "c");
    assert!(testing.is_trial());
    pool.configure(false, 1440).unwrap();
    for n in [0, 1441] {
        assert!(pool.configure(true, n).is_err());
    }
    let loaded = DeskOverloadPool::load(path).unwrap();
    loaded.sync_members(&fixture());
    let restored = loaded.snapshot();
    assert!(!restored.auto_enabled);
    assert!(restored.speed_dispatch);
    assert_eq!(restored.cooldown_minutes, 1440);
    assert_eq!(restored.entries.len(), 4);
    assert_eq!(restored.entries[0].retry_at, entry.retry_at);
    assert!(matches!(
        loaded.status("c"),
        DeskOverloadStatus::Ready { .. }
    ));
    assert!(loaded.admit("c", false).is_err());
    permit(&loaded, "c").finish(200, true);
    assert_eq!(loaded.status("c"), DeskOverloadStatus::Normal);
    assert!(permit(&loaded, "c").reject("overload", None).is_none());
    assert_eq!(loaded.status("c"), DeskOverloadStatus::Normal);
}

#[test]
fn twenty_concurrent_calls_have_exactly_one_trial_and_no_background_work() {
    let pool = DeskOverloadPool::default();
    pool.move_members(&["a".into()]).unwrap();
    let entry = pool.snapshot().entries.remove(0);
    assert_eq!(entry.retry_at - entry.entered_at, 300_000);
    assert_eq!(
        pool.state().status("a", entry.retry_at),
        DeskOverloadStatus::Ready {
            retry_at: entry.retry_at
        }
    );
    pool.try_early(&["a".into()]).unwrap();
    let barrier = std::sync::Barrier::new(20);
    let permits = std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..20)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    match pool.admit("a", true) {
                        Ok(Some(guard)) => guard,
                        Err(DeskOverloadStatus::Testing) => permit(&pool, "b"),
                        _ => panic!("unexpected admission"),
                    }
                })
            })
            .collect();
        jobs.into_iter()
            .map(|j| j.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(permits.iter().filter(|p| p.is_trial()).count(), 1);
    assert_eq!(permits.iter().filter(|p| p.source == "b").count(), 19);
    assert_eq!(pool.status("a"), DeskOverloadStatus::Testing);
    drop(permits);
    assert!(matches!(pool.status("a"), DeskOverloadStatus::Ready { .. }));
    let cancelled = permit(&pool, "a");
    cancelled.finish(499, false);
    cancelled.finish(200, true);
    assert!(matches!(pool.status("a"), DeskOverloadStatus::Ready { .. }));
    permit(&pool, "a").finish(502, false);
    let failed = &pool.snapshot().entries[0];
    assert_eq!(failed.reason, CodexOverloadReason::TrialFailed);
    assert_eq!(failed.retry_at - failed.entered_at, 300_000);
    pool.try_early(&["a".into()]).unwrap();
    permit(&pool, "a").finish(200, true);
    assert!(pool.snapshot().entries.is_empty());
}

#[test]
fn manual_moves_and_newer_generations_win_over_late_dispatches() {
    let pool = DeskOverloadPool::default();
    let mut members = fixture();
    pool.sync_members(&members);
    let old = permit(&pool, "a");
    assert!(pool.move_members(&["b".into(), "outside".into()]).is_err());
    assert_eq!(pool.status("b"), DeskOverloadStatus::Normal);
    pool.move_members(&["a".into()]).unwrap();
    pool.try_early(&["official-a".into()]).unwrap();
    let trial = permit(&pool, "official-a");
    pool.move_members(&["a".into()]).unwrap();
    trial.finish(200, true);
    old.reject("modelCapacity", None);
    assert!(pool
        .snapshot()
        .entries
        .iter()
        .all(|e| e.reason == CodexOverloadReason::Manual));
    pool.try_early(&["a".into()]).unwrap();
    let stale = permit(&pool, "a");
    members.account_ids.clear();
    pool.sync_members(&members);
    pool.sync_members(&fixture());
    stale.finish(503, false);
    assert_eq!(pool.status("a"), DeskOverloadStatus::Normal);
    assert!(pool.snapshot().entries.is_empty());
}

#[test]
fn all_full_uses_the_absolute_deadline_and_no_fictitious_trial_time() {
    let err = overload_pool_exhausted_error(Some(now_ms() + 65_000));
    assert_eq!(err.status, 503);
    assert_eq!(err.code, "overload_pool_full");
    assert!(err.message.contains("全部满载"));
    assert_eq!(err.retry_after, Some(Duration::from_secs(65)));
    assert!(overload_pool_exhausted_error(None).retry_after.is_none());
}

#[test]
fn history_shows_each_hop_and_does_not_infer_a_switch_from_missing_data() {
    let hops = json!([
        {"sequence":1,"transport":"http","accountId":"a","startedAtMs":100,"latencyMs":12},
        {"sequence":2,"transport":"http","accountId":"b","startedAtMs":115,"latencyMs":7},
        {"sequence":3,"transport":"http","accountId":"c","startedAtMs":130},
        {"sequence":4,"transport":"preflight","accountId":"a","startedAtMs":140}
    ])
    .to_string();
    assert_eq!(
        desk_overload_switch(&hops, 1).unwrap(),
        Some(("b".into(), Some(3)))
    );
    assert_eq!(
        desk_overload_switch(&hops, 2).unwrap(),
        Some(("c".into(), Some(8)))
    );
    assert_eq!(desk_overload_switch(&hops, 3).unwrap(), None);
    assert_eq!(desk_overload_switch(&hops, 4).unwrap(), None);
}

#[test]
fn corrupt_pool_is_not_silently_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pool.json");
    fs::write(&path, "{").unwrap();
    assert!(DeskOverloadPool::load(path.clone()).is_err());
    assert_eq!(fs::read_to_string(path).unwrap(), "{");
}

#[test]
fn concurrent_rejections_can_only_extend_the_same_generations_upstream_deadline() {
    let pool = DeskOverloadPool::default();
    let first = permit(&pool, "a");
    let second = permit(&pool, "a");
    let stale = permit(&pool, "a");
    first.reject("overload", None);
    let before = pool.snapshot().entries.remove(0);
    let wait = second.reject("rateLimit", Some(Duration::from_secs(900)));
    assert_eq!(wait, Some(Duration::from_secs(900)));
    let current = pool.snapshot().entries.remove(0);
    assert_eq!(current.reason, before.reason);
    assert_eq!(current.entered_at, before.entered_at);
    assert_eq!(current.retry_after_until, Some(current.retry_at));
    assert!(pool.try_early(&["a".into()]).is_err());
    pool.move_members(&["a".into()]).unwrap();
    stale.reject("overload", Some(Duration::from_secs(1800)));
    let latest = pool.snapshot().entries.remove(0);
    assert_eq!(latest.retry_after_until, current.retry_after_until);
    assert_eq!(latest.reason, CodexOverloadReason::Manual);
}

#[test]
fn failed_trial_obeys_the_longer_upstream_wait_even_with_automatic_moves_off() {
    let pool = DeskOverloadPool::default();
    pool.configure(false, 1).unwrap();
    pool.move_members(&["a".into()]).unwrap();
    pool.try_early(&["a".into()]).unwrap();
    let trial = permit(&pool, "a");
    let wait = Some(Duration::from_secs(900));
    assert_eq!(trial.reject("trialFailed", wait), wait);
    trial.finish(502, false);
    let entry = pool.snapshot().entries.remove(0);
    assert_eq!(entry.reason, CodexOverloadReason::TrialFailed);
    assert_eq!(entry.retry_at - entry.entered_at, 900_000);
    assert!(pool.try_early(&["a".into()]).is_err());
    assert!(permit(&pool, "b").reject("trialFailed", wait).is_none());
}

#[test]
fn trial_timeouts_shorten_only_local_wait_and_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pool.json");
    let pool = DeskOverloadPool::load(path.clone()).unwrap();
    pool.configure(true, 60).unwrap();
    assert!(permit(&pool, "a").reject("trialTimeout", None).is_none());
    pool.move_members(&["a".into()]).unwrap();
    pool.try_early(&["a".into()]).unwrap();
    let trial = permit(&pool, "a");
    assert_eq!(trial.reject("trialTimeout", None), Some(Duration::from_secs(120)));
    trial.finish(504, false);
    let loaded = DeskOverloadPool::load(path).unwrap();
    let entry = loaded.snapshot().entries.remove(0);
    assert_eq!(entry.reason, CodexOverloadReason::TrialFailed);
    assert!(entry.trial_timed_out);
    assert_eq!(entry.retry_at - entry.entered_at, 120_000);
    assert_eq!(entry.retry_after_until, None);
    assert!(matches!(loaded.state().status("a", entry.retry_at), DeskOverloadStatus::Ready { .. }));
    loaded.try_early(&["a".into()]).unwrap();
    let next = permit(&loaded, "a");
    assert_eq!(next.reject("overload", None), Some(Duration::from_secs(3600)));
    assert!(!loaded.snapshot().entries[0].trial_timed_out);
    loaded.configure(true, 1).unwrap();
    loaded.try_early(&["a".into()]).unwrap();
    assert_eq!(permit(&loaded, "a").reject("trialTimeout", None), Some(Duration::from_secs(60)));
    loaded.try_early(&["a".into()]).unwrap();
    let forced = Some(Duration::from_secs(900));
    assert_eq!(permit(&loaded, "a").reject("trialTimeout", forced), forced);
    assert!(loaded.try_early(&["a".into()]).is_err());
}

#[test]
fn prior_trial_failures_keep_their_saved_deadlines() {
    let old: CodexOverloadEntry = serde_json::from_value(json!({
        "accountId": "a", "reason": "trialFailed", "enteredAt": 1, "retryAt": 3_600_001
    })).unwrap();
    assert!(!old.trial_timed_out);
    assert_eq!(old.retry_at - old.entered_at, 3_600_000);
}

#[test]
fn desk_speed_dispatch_is_opt_in_on_existing_pools() {
    let data: DeskOverloadData = serde_json::from_value(json!({
        "autoEnabled": false, "cooldownMinutes": 30, "entries": {}
    }))
    .unwrap();
    assert!(!data.speed_dispatch);
    assert_eq!(data.cooldown_minutes, 30);
    assert!(data.history.is_empty());
}

#[test]
fn pool_history_tracks_real_trial_outcomes_once_and_survives_restart() {
    use DeskPoolEventKind::*;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pool.json");
    let pool = DeskOverloadPool::load(path.clone()).unwrap();
    pool.sync_members(&fixture());
    permit(&pool, "a").finish(200, true);
    assert!(!path.exists());
    let first = permit(&pool, "official-a");
    let sibling = permit(&pool, "a");
    first.model.set("model-1".to_string()).unwrap();
    first.reject("modelCapacity", None);
    sibling.reject("overload", None);
    pool.try_early(&["a".into()]).unwrap();
    drop(permit(&pool, "a")); // dropped before route preparation
    let cancel = permit(&pool, "a");
    cancel.model.set("model-2".to_string()).unwrap();
    cancel.finish(499, false);
    cancel.finish(200, true);
    let retry = permit(&pool, "a");
    retry.model.set("model-1".to_string()).unwrap();
    retry.reject("rateLimit", None);
    retry.finish(429, false);
    pool.try_early(&["a".into()]).unwrap();
    let failure = permit(&pool, "a");
    failure.model.set("model-2".to_string()).unwrap();
    failure.finish(502, false);
    pool.try_early(&["a".into()]).unwrap();
    let success = permit(&pool, "official-a");
    success.model.set("model-2".to_string()).unwrap();
    success.finish(200, true);
    let loaded = DeskOverloadPool::load(path).unwrap();
    loaded.sync_members(&fixture());
    assert!(loaded.snapshot().entries.is_empty());
    let events = loaded.state().recent_pool_events(now_ms());
    assert!(events.iter().all(|row| row.account_id == "a"));
    assert_eq!(
        events.iter().map(|row| (row.kind, row.model.as_deref())).collect::<Vec<_>>(),
        [
            (Overload, Some("model-1")),
            (TrialCancelled, Some("model-2")),
            (TrialOverload, Some("model-1")),
            (TrialFailed, Some("model-2")),
            (TrialSucceeded, Some("model-2")),
        ]
    );
    let mut members = fixture();
    members.account_ids = vec!["b".into()];
    loaded.sync_members(&members);
    assert!(loaded.state().recent_pool_events(now_ms()).is_empty());
}

#[test]
fn pool_history_rolls_with_duplicate_identity_after_recovery_and_bounds_retention() {
    use DeskPoolEventKind::*;
    let pool = DeskOverloadPool::default();
    pool.move_members(&["a".into()]).unwrap();
    pool.try_early(&["a".into()]).unwrap();
    let stale = permit(&pool, "a");
    pool.move_members(&["a".into()]).unwrap();
    stale.finish(200, true);
    pool.try_early(&["a".into()]).unwrap();
    permit(&pool, "a").finish(200, true);
    let mut state = pool.state();
    assert!(state.move_overload("a", "b"));
    assert!(state.data.entries.is_empty());
    assert!(state.data.history.iter().all(|event| event.account_id == "b"));
    assert_eq!(state.data.history.iter().map(|event| event.kind).collect::<Vec<_>>(),
        [Manual, Manual, TrialSucceeded]);
    let later = now_ms() + DESK_POOL_HISTORY_WINDOW_MS + 1;
    assert!(state.recent_pool_events(later).is_empty());
    for offset in 0..=DESK_POOL_HISTORY_LIMIT {
        state.record_pool_event("b", Some("test"), later + offset as i64, TrialCancelled);
    }
    assert_eq!(state.data.history.len(), DESK_POOL_HISTORY_LIMIT);
    assert_eq!(state.data.history[0].at, later + 1);
}
