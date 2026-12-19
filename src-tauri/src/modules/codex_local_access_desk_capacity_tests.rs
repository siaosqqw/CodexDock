use super::native_owner_quota_tests::{caller, fixture};
use super::*;
use native_contract::Host;

#[tokio::test]
async fn desk_capacity_thresholds_follow_the_newest_quota_across_scoped_keys() {
    let now = chrono::Utc::now().timestamp();
    let (_home, mut host, mut request) = fixture(Some(now + 1800));
    request.preferred_account_id = None;
    request.session_id = None;
    request.thread_id = None;
    let a = host.account_overrides.get_mut("pool-a").unwrap();
    a.account_id = Some("team-sandbox".into());
    a.user_id = Some("member".into());
    let quota = a.quota.as_mut().unwrap();
    quota.hourly_percentage = 20;
    quota.weekly_percentage = 30;
    quota.weekly_reset_time = Some(now + 7200);
    let mut alias = a.clone();
    alias.id = "pool-z".into();
    alias.usage_updated_at = Some(now - 3600);
    alias.quota.as_mut().unwrap().hourly_percentage = 93;
    alias.quota.as_mut().unwrap().weekly_percentage = 95;
    let mut other = alias.clone();
    other.id = "other-workspace".into();
    other.account_id = Some("other".into());
    let mut cards = vec![alias.clone(), other, a.clone()];
    codex_account::mark_display_duplicates(&mut cards);
    assert_eq!(cards[0].desk_identity_id.as_deref(), Some("pool-a"));
    assert_eq!(cards[1].desk_identity_id, None);
    assert_eq!(cards[2].desk_identity_id.as_deref(), Some("pool-a"));
    let roundtrip: CodexAccount =
        serde_json::from_value(serde_json::to_value(&cards[0]).unwrap()).unwrap();
    assert_eq!(roundtrip.desk_identity_id, None);

    host.account_overrides.insert(alias.id.clone(), alias);
    let original = host.collection_override.as_mut().unwrap();
    original.account_ids.push("pool-z".into());
    let mut narrow = build_local_access_api_key(Some("Z only"));
    narrow.id = NATIVE_PRIMARY_CALLER.into();
    narrow.inherit_account_pool = Some(false);
    narrow.account_ids = vec!["pool-z".into()];
    original.api_keys = vec![narrow];
    let floor = |hourly, weekly| CodexLocalAccessQuotaFloors {
        hourly_percent: Some(hourly),
        weekly_percent: Some(weekly),
    };
    original
        .account_quota_floors
        .insert("pool-a".into(), floor(20, 5));
    original
        .account_quota_floors
        .insert("pool-z".into(), floor(10, 30));
    let pool = DeskOverloadPool::default();
    pool.sync_members(original);
    host.desk_pool = Some(pool.clone());
    let read = host
        .load_routing_accounts(vec!["pool-z".into()], false)
        .await
        .unwrap();
    let projected = &read[0];
    assert_eq!(projected.quota.as_ref().unwrap().hourly_percentage, 20);
    assert_eq!(pool.snapshot().identity_ids["pool-z"], "pool-a");
    assert!(serde_json::to_value(projected)
        .unwrap()
        .get("desk_quota_members")
        .is_none());
    let collection = host.collection_override.as_ref().unwrap();
    assert_eq!(
        configured_pool_quota_floors(collection, projected),
        Some(floor(20, 30))
    );
    let mut runtime = GatewayRuntime {
        collection: Some(collection.clone()),
        desk_pool: pool.clone(),
        ..Default::default()
    };
    let snapshot = build_account_health_snapshot(&runtime);
    for id in ["pool-a", "pool-z"] {
        let health = snapshot.iter().find(|h| h.account_id == id).unwrap();
        assert!(!health.available);
        assert_eq!(health.cooldowns[0].next_retry_at, (now + 7200) * 1000);
    }
    assert!(host.route(&caller(), request.clone()).await.is_err());
    assert!(
        desk_preview_candidates(&host, caller().id, request.model.clone())
            .await
            .is_err()
    );
    // One card clears its own setting. The sibling's short-window floor still applies.
    host.collection_override
        .as_mut()
        .unwrap()
        .account_quota_floors
        .remove("pool-z");
    runtime.collection.clone_from(&host.collection_override);
    let snapshot = build_account_health_snapshot(&runtime);
    for id in ["pool-a", "pool-z"] {
        let health = snapshot.iter().find(|h| h.account_id == id).unwrap();
        assert!(!health.available);
        assert_eq!(health.cooldowns[0].next_retry_at, (now + 1800) * 1000);
    }
    assert!(host.route(&caller(), request.clone()).await.is_err());
    let mut refreshed = host.account_overrides["pool-a"].clone();
    refreshed.usage_updated_at = Some(now + 1);
    refreshed.quota.as_mut().unwrap().hourly_percentage = 75;
    sync_runtime_quota_cooldowns(&mut runtime, &[refreshed], now_ms());
    let snapshot = build_account_health_snapshot(&runtime);
    assert!(snapshot
        .iter()
        .filter(|h| h.account_id != "pool-b")
        .all(|h| h.available));
    let route = host.route(&caller(), request).await.unwrap();
    assert_eq!(route.account_id, "pool-z");
    assert_eq!(
        host.collection_override
            .as_ref()
            .unwrap()
            .account_quota_floors
            .len(),
        1
    );
}

#[test]
fn desk_capacity_merge_preserves_inherited_and_explicit_limits() {
    let (_home, host, _) = fixture(None);
    let keep = &host.account_overrides["pool-a"];
    for (a, b, expected) in [
        (Some(0), None, None),
        (None, Some(0), None),
        (Some(7), Some(2), Some(2)),
        (Some(0), Some(0), Some(0)),
        (None, Some(4), None),
    ] {
        let mut collection = host.collection_override.clone().unwrap();
        for (id, value) in [("pool-a", a), ("pool-b", b)] {
            if let Some(limit) = value {
                collection
                    .account_concurrency_limits
                    .insert(id.into(), limit);
            }
        }
        let before = duplicate_service_links(&collection).unwrap();
        remap_service_duplicates(&mut collection, &["pool-b".into()], keep).unwrap();
        assert_eq!(
            collection.account_concurrency_limits.get("pool-a").copied(),
            expected
        );
        assert!(!collection.account_concurrency_limits.contains_key("pool-b"));
        let patch = codex_account::ReferencePatch::between(
            &before,
            &duplicate_service_links(&collection).unwrap(),
        );
        let restored = patched_service_collection(&collection, &patch, true)
            .unwrap()
            .unwrap();
        assert_eq!(
            restored.account_concurrency_limits.get("pool-a").copied(),
            a
        );
        assert_eq!(
            restored.account_concurrency_limits.get("pool-b").copied(),
            b
        );
    }
}

#[test]
fn desk_capacity_merge_keeps_stricter_scoped_limit_in_either_direction() {
    let (_home, host, _) = fixture(None);
    for (keep_id, removed_id) in [("pool-a", "pool-b"), ("pool-b", "pool-a")] {
        let mut collection = host.collection_override.clone().unwrap();
        collection.account_ids = vec!["pool-a".into()];
        let mut key = build_local_access_api_key(Some("Scoped only"));
        key.inherit_account_pool = Some(false);
        key.account_ids = vec!["pool-b".into()];
        collection.api_keys = vec![key];
        collection
            .account_concurrency_limits
            .insert("pool-a".into(), 0);
        let before = duplicate_service_links(&collection).unwrap();
        remap_service_duplicates(
            &mut collection,
            &[removed_id.into()],
            &host.account_overrides[keep_id],
        )
        .unwrap();
        assert_eq!(collection.account_ids, [keep_id]);
        assert_eq!(collection.api_keys[0].account_ids, [keep_id]);
        assert_eq!(effective_account_concurrency_limit(&collection, keep_id), 1);
        assert!(collection.account_concurrency_limits.is_empty());
        let patch = codex_account::ReferencePatch::between(
            &before,
            &duplicate_service_links(&collection).unwrap(),
        );
        let restored = patched_service_collection(&collection, &patch, true)
            .unwrap()
            .unwrap();
        assert_eq!(restored.account_ids, ["pool-a"]);
        assert_eq!(restored.api_keys[0].account_ids, ["pool-b"]);
        assert_eq!(restored.account_concurrency_limits["pool-a"], 0);
    }
}

#[test]
fn desk_capacity_merge_into_nonmember_combines_image_and_named_pool_limits() {
    let (_home, host, _) = fixture(None);
    for (named, image) in [(2, 0), (0, 2)] {
        let mut collection = host.collection_override.clone().unwrap();
        collection.account_ids.clear();
        collection.account_pools.push(CodexLocalAccessAccountPool {
            id: "named".into(),
            label: "Named".into(),
            account_ids: vec!["only-named".into()],
        });
        collection.image_generation_account_ids = vec!["only-image".into()];
        collection.account_concurrency_limits =
            HashMap::from([("only-named".into(), named), ("only-image".into(), image)]);
        remap_service_duplicates(
            &mut collection,
            &["only-named".into(), "only-image".into()],
            &host.account_overrides["pool-a"],
        )
        .unwrap();
        assert!(collection.account_ids.is_empty());
        assert_eq!(collection.account_pools[0].account_ids, ["pool-a"]);
        assert_eq!(collection.image_generation_account_ids, ["pool-a"]);
        assert!(!prune_account_concurrency_limits(&mut collection));
        assert_eq!(
            collection.account_concurrency_limits,
            HashMap::from([("pool-a".into(), 2)])
        );
    }
}

#[test]
fn desk_capacity_simultaneous_team_spend_cap_blocks_overage_in_either_order() {
    let (_root, host, _) = fixture(None);
    let mut open = host.account_overrides["pool-a"].quota.clone().unwrap();
    open.hourly_percentage = 80;
    open.raw_data = Some(json!({"plan_type":"team", "credits":{"has_credits":true}}));
    assert!(quota_has_usable_credits(&open));
    for raw in [
        json!({"plan_type":"team","spend_control":{"reached":true},"credits":{"has_credits":true}}),
        json!({"plan_type":"business","credits":{"has_credits":true,"overage_limit_reached":true}}),
    ] {
        let mut capped = open.clone();
        capped.raw_data = Some(raw);
        capped.hourly_percentage = 0;
        for (a, b) in [(&open, &capped), (&capped, &open)] {
            let mut merged = a.clone();
            merged.merge_simultaneous(b, chrono::Utc::now().timestamp());
            assert_eq!(merged.hourly_percentage, 0);
            assert!(!quota_has_usable_credits(&merged));
            assert_eq!(merged.raw_data, capped.raw_data);
        }
    }
}
