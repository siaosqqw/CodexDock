use super::native_owner_quota_tests::{caller, fixture};
use super::*;
use native_contract::Host;

fn duplicate_fixture() -> (
    tempfile::TempDir,
    NativeHostBridge,
    native_contract::RouteRequest,
) {
    let (root, mut host, mut request) = fixture(None);
    request.preferred_account_id = None;
    request.session_id = None;
    request.thread_id = None;
    let mut duplicate = host.account_overrides["pool-b"].clone();
    duplicate.quota = None;
    duplicate.openai_api_key = Some("duplicate-fixture-key".into());
    duplicate.api_model_catalog.push("gpt-image-2".into());
    for id in ["pool-a", "pool-z"] {
        duplicate.id = id.to_owned();
        host.account_overrides
            .insert(id.to_owned(), duplicate.clone());
    }
    let collection = host.collection_override.as_mut().unwrap();
    collection.account_ids.push("pool-z".into());
    collection.image_generation_account_ids = collection.account_ids.clone();
    collection.image_generation_mode = CodexLocalAccessImageGenerationMode::Enabled;
    collection.image_generation_model = "gpt-image-2".into();
    collection.max_account_concurrency = 0;
    let mut key = build_local_access_api_key(Some("Shared"));
    key.id = NATIVE_PRIMARY_CALLER.into();
    key.priority_account_ids = vec!["pool-z".into()];
    let mut only = build_local_access_api_key(Some("Only A"));
    only.id = "only-a".into();
    only.inherit_account_pool = Some(false);
    only.account_ids = vec!["pool-a".into()];
    collection.api_keys = vec![key, only];
    let pool = DeskOverloadPool::load(root.path().join("overload.json")).unwrap();
    pool.sync_members(collection);
    host.desk_pool = Some(pool);
    (root, host, request)
}

fn fixed() -> native_contract::Caller {
    native_contract::Caller {
        id: "only-a".into(),
        label: "Only A".into(),
    }
}

#[tokio::test]
async fn duplicate_routing_respects_key_and_owner_and_excludes_siblings_on_retry() {
    let (_root, host, mut request) = duplicate_fixture();
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone())
        .await
        .unwrap();
    assert_eq!(preview.candidates.len(), 2);
    assert_eq!(preview.candidates[0].account_id, "pool-z");
    let scoped = host.route(&fixed(), request.clone()).await.unwrap();
    assert_eq!(scoped.account_id, "pool-a");
    request.preferred_account_id = Some("pool-a".into());
    assert_eq!(
        host.route(&caller(), request.clone())
            .await
            .unwrap()
            .account_id,
        "pool-a"
    );
    request.preferred_account_id = None;
    request.excluded_account_ids = vec!["pool-z".into()];
    assert_eq!(
        host.route(&caller(), request.clone())
            .await
            .unwrap()
            .account_id,
        "pool-b"
    );
    assert!(host.route(&fixed(), request.clone()).await.is_err());
    assert_eq!(
        native_retry_cooldown_wait(&host, &fixed(), request.clone(), Duration::from_secs(1))
            .await
            .unwrap(),
        None
    );
    request.excluded_account_ids.clear();
    scoped
        .overload
        .as_ref()
        .unwrap()
        .reject("rateLimit", None)
        .unwrap();
    let pool = host.desk_pool.as_ref().unwrap();
    assert_eq!(pool.status("pool-a"), pool.status("pool-z"));
    assert_eq!(
        host.route(&caller(), request.clone())
            .await
            .unwrap()
            .account_id,
        "pool-b"
    );
    assert_eq!(
        host.route(&fixed(), request.clone())
            .await
            .err()
            .unwrap()
            .code,
        "overload_pool_full"
    );
    pool.try_early(&["pool-z".into()]).unwrap();
    let trial =
        native_api::execution::with_overload_trial(true, host.route(&fixed(), request.clone()))
            .await
            .unwrap();
    assert!(trial.overload.as_ref().unwrap().is_trial());
    assert_eq!(pool.status("pool-z"), DeskOverloadStatus::Testing);
    let other = native_api::execution::with_overload_trial(true, host.route(&caller(), request))
        .await
        .unwrap();
    assert_eq!(other.account_id, "pool-b");
    trial.overload.as_ref().unwrap().finish(200, true);
    assert_eq!(pool.status("pool-z"), DeskOverloadStatus::Normal);
}

#[tokio::test]
async fn duplicate_quota_stays_scoped_and_survives_merge_and_restart() {
    let (root, host, request) = duplicate_fixture();
    let host = Arc::new(host);
    host.restore_native_health().await.unwrap();
    let route = host.route(&caller(), request.clone()).await.unwrap();
    assert_eq!(route.account_id, "pool-z");
    host.route_quota_exhausted(&route, 429, Some(Duration::from_secs(900)))
        .await;
    assert!(host.route(&fixed(), request.clone()).await.is_err());
    assert_eq!(
        host.route(&caller(), request.clone())
            .await
            .unwrap()
            .account_id,
        "pool-b"
    );
    let pool = host.desk_pool.as_ref().unwrap();
    pool.move_members(&["pool-a".into()]).unwrap();
    let mut runtime = GatewayRuntime {
        desk_pool: pool.clone(),
        ..Default::default()
    };
    let _health_guard = merge_duplicate_health(&mut runtime, &["pool-a".into()], "pool-z").unwrap();
    let mut next = NativeHostBridge::for_collection(host.collection_override.clone().unwrap());
    next.profile_dir = host.profile_dir.clone();
    next.account_overrides = host.account_overrides.clone();
    next.account_overrides.remove("pool-a");
    let collection = next.collection_override.as_mut().unwrap();
    collection.account_ids.retain(|id| id != "pool-a");
    collection.image_generation_account_ids = collection.account_ids.clone();
    collection.api_keys[1].account_ids = vec!["pool-z".into()];
    pool.sync_members(collection);
    let reopened = DeskOverloadPool::load(root.path().join("overload.json")).unwrap();
    reopened.sync_members(collection);
    assert!(matches!(
        reopened.status("pool-z"),
        DeskOverloadStatus::Cooling { .. }
    ));
    next.desk_pool = Some(reopened);
    let next = Arc::new(next);
    next.restore_native_health().await.unwrap();
    let states = next.cooldowns.lock().unwrap();
    let preserved =
        native_confirmed_quota(&states, "pool-z", &request.model, Instant::now()).unwrap();
    assert!(preserved.quota_retry_at.unwrap() > Instant::now() + Duration::from_secs(890));
    assert!(native_confirmed_quota(&states, "pool-b", &request.model, Instant::now()).is_none());
}

#[tokio::test]
async fn duplicate_oauth_shares_newest_quota_but_never_merges_workspaces_or_domains() {
    let (_root, mut host, request) = fixture(Some(chrono::Utc::now().timestamp() + 3600));
    let owner = host.account_overrides.get_mut("pool-a").unwrap();
    owner.user_id = Some("user".into());
    owner.account_id = Some("workspace-a".into());
    let mut alias = owner.clone();
    alias.id = "pool-z".into();
    alias.quota = None;
    alias.usage_updated_at = None;
    let mut other = alias.clone();
    other.id = "workspace-b-member".into();
    other.account_id = Some("workspace-b".into());
    host.account_overrides.insert(alias.id.clone(), alias);
    host.account_overrides.insert(other.id.clone(), other);
    let collection = host.collection_override.as_mut().unwrap();
    collection
        .account_ids
        .extend(["pool-z".into(), "workspace-b-member".into()]);
    let pool = DeskOverloadPool::default();
    pool.sync_members(collection);
    host.desk_pool = Some(pool.clone());
    let scope = vec!["pool-z".into(), "workspace-b-member".into()];
    let projected = host.load_routing_accounts(scope, false).await.unwrap();
    assert!(!native_model_quota_allows(
        host.collection_override.as_ref().unwrap(),
        &projected[0],
        &request.model
    ));
    assert!(projected[1].quota.is_none());
    pool.move_members(&["pool-z".into()]).unwrap();
    assert!(matches!(
        pool.status("pool-a"),
        DeskOverloadStatus::Cooling { .. }
    ));
    assert_eq!(
        pool.status("workspace-b-member"),
        DeskOverloadStatus::Normal
    );
    assert_eq!(pool.status("pool-b"), DeskOverloadStatus::Normal);
}

#[tokio::test]
async fn duplicate_index_refreshes_after_same_id_provider_edit() {
    let (_root, mut host, request) = duplicate_fixture();
    let pool = host.desk_pool.clone().unwrap();
    host.load_routing_accounts(vec!["pool-a".into()], false)
        .await
        .unwrap();
    pool.move_members(&["pool-z".into()]).unwrap();
    let account = host.account_overrides.get_mut("pool-a").unwrap();
    let before = account.api_base_url.replace("http://127.0.0.1:2/v1".into());
    let route = host.route(&fixed(), request.clone()).await.unwrap();
    assert_eq!(route.account_id, "pool-a");
    assert_eq!(pool.status("pool-a"), DeskOverloadStatus::Normal);
    assert!(matches!(
        pool.status("pool-z"),
        DeskOverloadStatus::Cooling { .. }
    ));
    host.account_overrides
        .get_mut("pool-a")
        .unwrap()
        .api_base_url = before;
    assert_eq!(
        host.route(&fixed(), request).await.err().unwrap().code,
        "overload_pool_full"
    );
}

#[tokio::test]
async fn duplicate_health_merge_and_undo_preserve_singleton_members_when_stopped() {
    let (root, mut host, _) = duplicate_fixture();
    let collection = host.collection_override.as_mut().unwrap();
    collection.account_ids = vec!["pool-a".into()];
    collection.api_keys.clear();
    collection.image_generation_account_ids.clear();
    let pool = host.desk_pool.unwrap();
    pool.sync_members(collection);
    pool.move_members(&["pool-a".into()]).unwrap();
    let deadline = pool.status("pool-a");
    let health = pool.native_health_path().unwrap();
    let until_ms = now_ms() + 420_000;
    NativeHealthFile {
        rejected: Default::default(),
        quotas: vec![NativeStoredQuota {
            member: native_health_digest("pool-a"),
            scope: NativeStoredScope::Included,
            until_ms,
            recorded_at_ms: now_ms(),
            provider_reset_ms: Some(until_ms),
        }],
    }
    .write(&health)
    .unwrap();
    let mut runtime = GatewayRuntime {
        desk_pool: pool.clone(),
        ..Default::default()
    };
    for target in ["pool-z", "pool-a"] {
        let _health_guard =
            merge_duplicate_health(&mut runtime, &["pool-a".into()], "pool-z").unwrap();
        collection.account_ids = vec![target.to_owned()];
        pool.sync_members(collection);
        let reopened = DeskOverloadPool::load(root.path().join("overload.json")).unwrap();
        reopened.sync_members(collection);
        assert_eq!(reopened.status(target), deadline);
        let history = reopened.state().recent_pool_events(now_ms());
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].account_id, target);
        assert_eq!(history[0].kind, DeskPoolEventKind::Manual);
        let file = NativeHealthFile::read(&health).unwrap();
        assert_eq!(file.quotas.len(), 1);
        assert_eq!(file.quotas[0].member, native_health_digest(target));
        assert_eq!(file.quotas[0].until_ms, until_ms);
    }
}

#[tokio::test]
async fn duplicate_history_follows_singleton_merge_and_undo_without_cooling_or_double_counts() {
    let (root, mut host, _) = duplicate_fixture();
    let collection = host.collection_override.as_mut().unwrap();
    collection.account_ids = vec!["pool-a".into()];
    collection.api_keys.clear();
    collection.image_generation_account_ids.clear();
    let pool = host.desk_pool.as_ref().unwrap();
    pool.sync_members(collection);
    let removed = vec!["pool-a".into()];
    pool.move_members(&removed).unwrap();
    pool.try_early(&removed).unwrap();
    let trial = pool.admit("pool-a", true).unwrap().unwrap();
    trial.model.set("test".into()).unwrap();
    trial.complete(200, true);
    let mut runtime = GatewayRuntime { desk_pool: pool.clone(), ..Default::default() };
    for ids in [vec!["pool-z"], vec!["pool-a"], vec!["pool-z"], vec!["pool-z", "pool-a"]] {
        let _guard = merge_duplicate_health(&mut runtime, &removed, "pool-z").unwrap();
        collection.account_ids = ids.iter().map(|id| id.to_string()).collect();
        pool.sync_members(collection);
        let reopened = DeskOverloadPool::load(root.path().join("overload.json")).unwrap();
        reopened.sync_members(collection);
        assert!(reopened.snapshot().entries.is_empty());
        let events = reopened.state().recent_pool_events(now_ms());
        assert_eq!(events.len(), 2);
        let target = ids.into_iter().min().unwrap();
        assert!(events.iter().all(|event| event.account_id == target));
        assert_eq!(events[0].kind, DeskPoolEventKind::Manual);
        assert_eq!(events[1].kind, DeskPoolEventKind::TrialSucceeded);
        assert_eq!(events[1].model.as_deref(), Some("test"));
    }
}

#[tokio::test]
async fn duplicate_aborted_merge_leaves_overload_history_and_entries_untouched() {
    let (root, mut host, _) = duplicate_fixture();
    let collection = host.collection_override.as_mut().unwrap();
    collection.account_ids = vec!["pool-a".into()];
    collection.api_keys.clear();
    collection.image_generation_account_ids.clear();
    let pool = host.desk_pool.unwrap();
    pool.sync_members(collection);
    let removed = vec!["pool-a".into()];
    pool.move_members(&removed).unwrap();
    let path = root.path().join("overload.json");
    let before = fs::read(&path).unwrap();
    let mut runtime = GatewayRuntime { desk_pool: pool.clone(), ..Default::default() };
    // A rejected service CAS drops the reservation without publishing members.
    drop(merge_duplicate_health(&mut runtime, &removed, "pool-z").unwrap());
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(pool.state().data.entries.len(), 1);
    assert_eq!(pool.state().data.history[0].account_id, "pool-a");
    assert!(pool.state().merging.is_empty());
    collection.account_ids = vec!["pool-z".into()];
    pool.sync_members(collection);
    assert!(pool.snapshot().entries.is_empty());
    assert!(pool.state().data.history.is_empty());
}

#[tokio::test]
async fn duplicate_merge_never_reopens_an_inflight_trial_or_claims_one_during_commit() {
    let (_root, host, _) = duplicate_fixture();
    let pool = host.desk_pool.clone().unwrap();
    pool.ensure_duplicate_index(Some(&host)).await.unwrap();
    let mut runtime = GatewayRuntime {
        desk_pool: pool.clone(),
        ..Default::default()
    };
    let removed = vec!["pool-a".into()];
    pool.move_members(&removed).unwrap();
    pool.try_early(&removed).unwrap();
    let first = pool.admit("pool-a", true).unwrap().unwrap();
    assert!(first.trial);
    assert!(check_duplicate_trial(&runtime, &removed, "pool-z").is_err());
    assert!(merge_duplicate_health(&mut runtime, &removed, "pool-z").is_err());
    assert!(matches!(
        pool.admit("pool-z", true),
        Err(DeskOverloadStatus::Testing)
    ));
    drop(first);
    let guard = merge_duplicate_health(&mut runtime, &removed, "pool-z").unwrap();
    assert!(matches!(
        pool.admit("pool-z", true),
        Err(DeskOverloadStatus::Testing)
    ));
    let mut collection = host.collection_override.clone().unwrap();
    collection.account_ids = vec!["pool-z".into()];
    collection.image_generation_account_ids.clear();
    collection.api_keys.clear();
    pool.sync_members(&collection);
    assert!(matches!(
        pool.admit("pool-z", true),
        Err(DeskOverloadStatus::Testing)
    ));
    drop(guard);
    assert!(pool.admit("pool-z", true).unwrap().unwrap().trial);
}
