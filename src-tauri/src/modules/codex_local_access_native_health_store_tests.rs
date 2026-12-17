use super::native_owner_quota_tests::{caller, fixture};
use super::*;
use native_contract::Host;

fn install_pool(host: &mut NativeHostBridge, path: &Path) -> DeskOverloadPool {
    let pool = DeskOverloadPool::load(path.join("overload.json")).unwrap();
    pool.sync_members(host.collection_override.as_ref().unwrap());
    host.desk_pool = Some(pool.clone());
    pool
}

fn reopen(host: &NativeHostBridge, pool: DeskOverloadPool) -> NativeHostBridge {
    let mut next = NativeHostBridge::for_collection(host.collection_override.clone().unwrap());
    next.account_overrides = host.account_overrides.clone();
    next.profile_dir = host.profile_dir.clone();
    next.desk_pool = Some(pool);
    next
}

#[tokio::test]
async fn desk_health_store_restarts_without_secrets_or_extending_waits() {
    let (root, mut host, mut request) = fixture(None);
    host.account_overrides.get_mut("pool-a").unwrap().quota = None;
    let pool = install_pool(&mut host, root.path());
    let path = pool.native_health_path().unwrap();
    let host = Arc::new(host);
    host.restore_native_health().await.unwrap();
    let oauth = host.route(&caller(), request.clone()).await.unwrap();
    let before = now_ms();
    host.route_auth_rejected(&oauth);
    host.route_quota_exhausted(&oauth, 429, Some(Duration::from_secs(720)))
        .await;
    request.preferred_account_id = Some("pool-b".into());
    let provider = host.route(&caller(), request.clone()).await.unwrap();
    host.route_quota_exhausted(&provider, 429, None).await;
    let recorded = now_ms();
    let content = fs::read_to_string(&path).unwrap();
    for secret in [
        "pool-a",
        "pool-b",
        "fixture@example.invalid",
        "fixture-unused-api-key",
        &host.account_overrides["pool-a"].tokens.access_token,
    ] {
        assert!(!content.contains(secret));
    }
    let file = NativeHealthFile::read(&path).unwrap();
    assert_eq!(file.quotas.len(), 2);
    assert_eq!(file.rejected.len(), 1);
    let mut next = reopen(&host, pool);
    install_pool(&mut next, root.path());
    let next = Arc::new(next);
    next.restore_native_health().await.unwrap();
    assert!(next.credential_rejected(&next.account_overrides["pool-a"]));
    let restored = NativeHealthFile::read(&path).unwrap();
    let local = restored
        .quotas
        .iter()
        .find(|q| q.provider_reset_ms.is_none())
        .unwrap();
    assert!((before + 299_990..=recorded + 300_010).contains(&local.until_ms));
    let explicit = restored
        .quotas
        .iter()
        .find_map(|q| q.provider_reset_ms)
        .unwrap();
    assert!((before + 719_990..=recorded + 720_010).contains(&explicit));
    request.preferred_account_id = None;
    let error = next.route(&caller(), request).await.err().unwrap();
    assert_eq!(error.code, "account_pool_blocked");
    let counts = error.availability.unwrap();
    assert_eq!(
        (counts.eligible, counts.quota, counts.unauthorized),
        (2, 1, 1)
    );
    assert!((counts.retry_at_ms.unwrap() - local.until_ms).abs() < 10);
}

#[tokio::test]
async fn desk_health_store_rotation_expiry_and_replaced_listener_cannot_restore_stale_state() {
    let (root, mut host, mut request) = fixture(None);
    host.account_overrides.get_mut("pool-a").unwrap().quota = None;
    let pool = install_pool(&mut host, root.path());
    let path = pool.native_health_path().unwrap();
    let host = Arc::new(host);
    host.restore_native_health().await.unwrap();
    let route = host.route(&caller(), request.clone()).await.unwrap();
    host.route_quota_exhausted(&route, 429, None).await;
    request.preferred_account_id = Some("pool-b".into());
    let provider = host.route(&caller(), request.clone()).await.unwrap();
    host.route_quota_exhausted(&provider, 429, Some(Duration::from_secs(900)))
        .await;
    host.route_auth_rejected(&provider);
    let mut file = NativeHealthFile::read(&path).unwrap();
    file.quotas
        .iter_mut()
        .find(|q| q.provider_reset_ms.is_none())
        .unwrap()
        .until_ms = now_ms() - 1;
    file.write(&path).unwrap();
    let mut next = reopen(&host, pool.clone());
    next.account_overrides
        .get_mut("pool-b")
        .unwrap()
        .openai_api_key = Some("rotated".into());
    let next = Arc::new(next);
    next.restore_native_health().await.unwrap();
    assert!(!next.has_rejected_credentials("pool-b"));
    assert!(next.cooldowns.lock().unwrap().is_empty());
    assert_eq!(
        next.route(&caller(), request).await.unwrap().account_id,
        "pool-b"
    );
    host.route_auth_rejected(&route);
    host.route_quota_exhausted(&route, 429, None).await;
    let file = NativeHealthFile::read(&path).unwrap();
    assert!(file.rejected.is_empty() && file.quotas.is_empty());
    next.reject_credential("pool-b", "rotated");
    let mut collection = next.collection_override.clone().unwrap();
    collection.account_ids.retain(|id| id != "pool-b");
    pool.sync_members(&collection);
    assert!(!next.has_rejected_credentials("pool-b"));
    assert!(NativeHealthFile::read(&path).unwrap().rejected.is_empty());
}

#[tokio::test]
async fn desk_health_store_separates_folders_and_does_not_restore_soft_cooling() {
    let (root, mut host, request) = fixture(None);
    host.account_overrides.get_mut("pool-a").unwrap().quota = None;
    let pool = install_pool(&mut host, root.path());
    let host = Arc::new(host);
    host.restore_native_health().await.unwrap();
    let route = host.route(&caller(), request).await.unwrap();
    host.route_auth_rejected(&route);
    native_upsert_cooldown(
        &mut host.cooldowns.lock().unwrap(),
        "pool-b",
        "m",
        503,
        None,
        false,
        Instant::now(),
    );
    host.publish_native_health();
    let (other, mut second, _) = fixture(None);
    second.account_overrides = host.account_overrides.clone();
    install_pool(&mut second, other.path());
    let second = Arc::new(second);
    second.restore_native_health().await.unwrap();
    assert!(!second.has_rejected_credentials("pool-a"));
    let same = Arc::new(reopen(&host, pool));
    same.restore_native_health().await.unwrap();
    assert!(same.has_rejected_credentials("pool-a"));
    assert!(same.cooldowns.lock().unwrap().is_empty());
}

#[tokio::test]
async fn desk_health_store_recovery_respects_concurrent_quota_and_member_removal_while_stopped() {
    let (root, mut host, request) = fixture(None);
    host.account_overrides.get_mut("pool-a").unwrap().quota = None;
    let pool = install_pool(&mut host, root.path());
    let path = pool.native_health_path().unwrap();
    let host = Arc::new(host);
    host.restore_native_health().await.unwrap();
    let route = host.route(&caller(), request).await.unwrap();
    let stale = Instant::now();
    host.route_quota_exhausted(&route, 429, None).await;
    host.route_auth_rejected(&route);
    assert!(!native_clear_quota_cooldowns(
        &mut host.cooldowns.lock().unwrap(),
        "pool-a",
        stale,
        true,
        true
    ));
    assert_eq!(NativeHealthFile::read(&path).unwrap().quotas.len(), 1);
    assert!(native_clear_quota_cooldowns(
        &mut host.cooldowns.lock().unwrap(),
        "pool-a",
        Instant::now(),
        true,
        true
    ));
    host.publish_native_health();
    assert!(NativeHealthFile::read(&path).unwrap().quotas.is_empty());
    let mut collection = host.collection_override.clone().unwrap();
    drop(host);
    collection.account_ids.retain(|id| id != "pool-a");
    pool.sync_members(&collection);
    assert!(NativeHealthFile::read(&path).unwrap().rejected.is_empty());
}

#[tokio::test]
async fn desk_health_store_stopped_refresh_and_late_static_denial_keep_newer_decisions() {
    let (root, mut host, mut request) = fixture(None);
    host.account_overrides.get_mut("pool-a").unwrap().quota = None;
    let pool = install_pool(&mut host, root.path());
    let path = pool.native_health_path().unwrap();
    let host = Arc::new(host);
    host.restore_native_health().await.unwrap();
    let owner = host.route(&caller(), request.clone()).await.unwrap();
    let before = Instant::now() - Duration::from_secs(60);
    host.route_quota_exhausted(&owner, 429, None).await;
    request.preferred_account_id = Some("pool-b".into());
    let old = host.route(&caller(), request.clone()).await.unwrap();
    let mut next = reopen(&host, pool.clone());
    next.account_overrides
        .get_mut("pool-b")
        .unwrap()
        .openai_api_key = Some("second-generation".into());
    drop(host);
    pool.refresh_stopped_quota("pool-a", before, true, true)
        .unwrap();
    assert_eq!(NativeHealthFile::read(&path).unwrap().quotas.len(), 1);
    std::thread::sleep(Duration::from_millis(5));
    pool.refresh_stopped_quota("pool-a", Instant::now(), true, true)
        .unwrap();
    assert!(NativeHealthFile::read(&path).unwrap().quotas.is_empty());
    let next = Arc::new(next);
    next.restore_native_health().await.unwrap();
    let current = next.route(&caller(), request).await.unwrap();
    next.route_quota_exhausted(&current, 429, Some(Duration::from_secs(900)))
        .await;
    next.route_quota_exhausted(&old, 429, Some(Duration::from_secs(3600)))
        .await;
    let file = NativeHealthFile::read(&path).unwrap();
    assert_eq!(file.quotas.len(), 1);
    let entry = &file.quotas[0];
    assert!((now_ms() + 890_000..=now_ms() + 900_010).contains(&entry.until_ms));
    assert!(
        matches!(&entry.scope, NativeStoredScope::ApiKey(digest) if digest == &native_health_digest("second-generation"))
    );
}
