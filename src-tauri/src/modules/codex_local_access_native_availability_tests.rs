use super::native_owner_quota_tests::{caller, fixture};
use super::*;
use native_contract::Host;

#[tokio::test]
async fn desk_availability_mixed_quota_and_overload_use_earliest_authorized_retry() {
    let (_root, mut host, mut request) = fixture(Some(chrono::Utc::now().timestamp() + 3600));
    request.preferred_account_id = None;
    let pool = DeskOverloadPool::default();
    host.desk_pool = Some(pool.clone());
    pool.move_members(&["pool-b".into()]).unwrap();
    let DeskOverloadStatus::Cooling { retry_at } = pool.status("pool-b") else {
        panic!()
    };
    host.collection_override
        .as_mut()
        .unwrap()
        .max_retry_interval_ms = 600_000;
    let error = tokio::time::timeout(
        Duration::from_secs(2),
        host.route(&caller(), request.clone()),
    )
    .await
    .unwrap()
    .err()
    .unwrap();
    assert_eq!((error.status, error.code), (503, "account_pool_blocked"));
    assert_eq!(
        error.availability.as_deref(),
        Some(&native_contract::RouteAvailability {
            eligible: 2,
            quota: 1,
            overloaded: 1,
            retry_at_ms: Some(retry_at),
            ..Default::default()
        })
    );
    assert!((295..=300).contains(&error.retry_after.unwrap().as_secs()));
    let preflight = native_overload_pool_exhausted(&host, &caller(), &request)
        .await
        .unwrap();
    assert_eq!(preflight.availability, error.availability);
    request.excluded_account_ids = vec!["pool-b".into()];
    let switched = host.route(&caller(), request).await.err().unwrap();
    assert_eq!(switched.availability, error.availability);
}

#[tokio::test]
async fn desk_availability_counts_only_model_grants_once_and_never_uses_foreign_deadline() {
    let (_root, mut host, mut request) = fixture(None);
    request.preferred_account_id = None;
    let pool = DeskOverloadPool::default();
    host.desk_pool = Some(pool.clone());
    let sample = host.account_overrides["pool-b"].clone();
    for id in ["paused", "foreign", "other-model", "attempted"] {
        let mut member = sample.clone();
        member.id = id.into();
        if id == "other-model" {
            member.api_model_catalog = vec!["different-catalog-id".into()];
        }
        host.account_overrides.insert(id.into(), member);
    }
    let mut key = build_local_access_api_key(Some("mixed"));
    key.id = "limited".into();
    key.inherit_account_pool = Some(false);
    key.account_ids = [
        "pool-a",
        "pool-b",
        "paused",
        "pool-b",
        "other-model",
        "attempted",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    let collection = host.collection_override.as_mut().unwrap();
    collection.account_ids.push("foreign".into());
    collection.paused_account_ids = vec!["paused".into()];
    collection.api_keys = vec![key];
    pool.move_members(&["foreign".into(), "other-model".into()])
        .unwrap();
    host.reject_credential("pool-b", sample.openai_api_key.as_deref().unwrap());
    let caller = native_contract::Caller {
        id: "limited".into(),
        label: "limited".into(),
    };
    request.excluded_account_ids = vec!["attempted".into()];
    let error = host.route(&caller, request).await.err().unwrap();
    assert_eq!(error.code, "account_pool_blocked");
    assert_eq!(
        error.availability.as_deref(),
        Some(&native_contract::RouteAvailability {
            eligible: 4,
            quota: 1,
            unauthorized: 1,
            paused: 1,
            attempted: 1,
            ..Default::default()
        })
    );
    assert!(error.retry_after.is_none());
    for label in ["pool-a", "pool-b", "foreign", "fixture-unused-api-key"] {
        assert!(!error.message.contains(label));
    }
}

#[tokio::test]
async fn desk_availability_preserves_owner_protocol_and_distinguishes_attempted_quota() {
    let (_root, mut host, mut request) = fixture(None);
    host.desk_pool = Some(DeskOverloadPool::default());
    let error = host.route(&caller(), request.clone()).await.err().unwrap();
    assert_eq!(error.code, "usage_limit_reached");
    assert!(error.owner_quota.unwrap().backup_available);
    request.preferred_account_id = None;
    let route = host.route(&caller(), request.clone()).await.unwrap();
    host.route_quota_exhausted(&route, 429, None).await;
    request.excluded_account_ids = vec!["pool-b".into()];
    let error = host.route(&caller(), request).await.err().unwrap();
    assert_eq!(error.code, "usage_limit_reached");
    let counts = error.availability.unwrap();
    assert_eq!((counts.eligible, counts.quota, counts.attempted), (2, 2, 0));
    assert!(counts.retry_at_ms.unwrap() > now_ms() + 290_000);
    assert!(error.retry_after.is_none());
    assert!(error.response_error.unwrap().get("resets_at").is_none());
}

#[tokio::test]
async fn desk_availability_quota_backup_obeys_key_and_never_consumes_an_overload_trial() {
    let (_root, mut host, mut request) = fixture(None);
    let pool = DeskOverloadPool::default();
    host.desk_pool = Some(pool.clone());
    request.preferred_account_id = None;
    request.excluded_account_ids = vec!["pool-a".into()];
    request.auxiliary = Some("responses.websocket".into());
    let mut shared = build_local_access_api_key(Some("shared"));
    shared.id = NATIVE_PRIMARY_CALLER.into();
    let mut fixed = build_local_access_api_key(Some("fixed"));
    fixed.id = "fixed".into();
    fixed.account_ids = vec!["pool-a".into()];
    fixed.inherit_account_pool = Some(false);
    host.collection_override.as_mut().unwrap().api_keys = vec![shared, fixed];
    let fixed = native_contract::Caller {
        id: "fixed".into(),
        label: "only-a".into(),
    };
    let primary = caller();
    assert!(host.quota_backup_available(&primary, &request).await);
    assert!(!host.quota_backup_available(&fixed, &request).await);
    request.excluded_account_ids = vec!["foreign".into()];
    assert!(!host.quota_backup_available(&primary, &request).await);
    request.excluded_account_ids = vec!["pool-a".into()];
    request.target_account_id = Some("pool-a".into());
    assert!(!host.quota_backup_available(&primary, &request).await);
    request.target_account_id = None;
    pool.move_members(&["pool-b".into()]).unwrap();
    assert!(!host.quota_backup_available(&primary, &request).await);
    pool.try_early(&["pool-b".into()]).unwrap();
    assert!(
        native_api::execution::with_overload_trial(
            true,
            host.quota_backup_available(&primary, &request)
        )
        .await
    );
    assert!(matches!(
        pool.status("pool-b"),
        DeskOverloadStatus::Ready { .. }
    ));
    assert!(!host.quota_backup_available(&fixed, &request).await);
    assert!(host.pending_trial_available(&primary, &request).await);
    assert!(!host.pending_trial_available(&fixed, &request).await);
    host.collection_override.as_mut().unwrap().disable_cooling = false;
    native_upsert_cooldown(
        &mut host.cooldowns.lock().unwrap(), "pool-b", &request.model, 503,
        Some(Duration::from_secs(60)), false, Instant::now(),
    );
    assert!(host.pending_trial_available(&primary, &request).await);
    assert!(!host.quota_backup_available(&primary, &request).await);
    let _trial = pool.admit("pool-b", true).unwrap().unwrap();
    assert!(!host.pending_trial_available(&primary, &request).await);
    assert!(!host.quota_backup_available(&primary, &request).await);
    assert!(host.routing_cursors.lock().unwrap().is_empty());
    assert!(host.gates.lock().unwrap().is_empty());
}
