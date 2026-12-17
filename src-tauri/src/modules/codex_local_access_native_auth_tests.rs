use super::native_owner_quota_tests::{caller, fixture};
use super::*;
use native_contract::Host;

#[test]
fn desk_auth_quota_backoff_is_not_a_provider_reset_time() {
    let (_root, host, _) = fixture(None);
    let host = Arc::new(host);
    let runtime = GatewayRuntime {
        running: true,
        collection: host.collection_override.clone(),
        native_health_source: Some(Arc::downgrade(&host)),
        ..Default::default()
    };
    for wait in [None, Some(Duration::from_secs(600))] {
        native_mark_quota_exhausted(
            &mut host.cooldowns.lock().unwrap(),
            "pool-b",
            wait,
            Instant::now(),
        );
        let snapshot = build_account_health_snapshot(&runtime);
        let health = snapshot
            .iter()
            .find(|row| row.account_id == "pool-b")
            .unwrap();
        assert!(!health.available);
        assert_eq!(
            health.scheduler_reason.as_deref(),
            Some(NATIVE_CONFIRMED_QUOTA)
        );
        let quota = &health.cooldowns[0];
        if wait.is_some() {
            assert!(quota.remaining_ms > 590_000);
            assert_eq!(health.scheduler_next_retry_at, Some(quota.next_retry_at));
        } else {
            assert_eq!((quota.next_retry_at, quota.remaining_ms), (0, 0));
            assert_eq!(health.scheduler_next_retry_at, None);
        }
    }
}

#[tokio::test]
async fn desk_auth_refresh_outage_keeps_account_but_revocation_isolates_it() {
    let (_root, mut host, _) = fixture(None);
    host.desk_pool = Some(DeskOverloadPool::default());
    let mut account = host.account_overrides["pool-a"].clone();
    account.id = "isolated-refresh-fixture".into();
    for (generation, reason, expected) in
        [(1, "connection timed out", 503), (2, "invalid_grant", 401)]
    {
        account.token_generation = generation;
        let (release, wait) = std::sync::mpsc::channel();
        let _active = native_join_renewal((account.id.clone(), generation, true), move || {
            wait.recv_timeout(Duration::from_secs(5)).unwrap();
            Err(reason.into())
        });
        let preparation = native_prepare_account(&host, account.clone(), true);
        futures_util::pin_mut!(preparation);
        assert!(futures_util::poll!(preparation.as_mut()).is_pending());
        release.send(()).unwrap();
        assert_eq!(preparation.await.unwrap_err().status, expected);
        assert_eq!(host.credential_rejected(&account), expected == 401);
    }
}

#[tokio::test]
async fn desk_auth_rejecting_only_oauth_alias_owner_never_routes_raw_alias_to_backup() {
    let (_root, mut host, mut request) = fixture(None);
    host.desk_pool = Some(DeskOverloadPool::default());
    let mut key = build_local_access_api_key(Some("OAuth aliases"));
    key.id = NATIVE_PRIMARY_CALLER.into();
    key.model_routing = Some(
        crate::models::codex_local_access::CodexLocalAccessModelRouting {
            default_route: "oauth".into(),
            failure_policy: "strict".into(),
            routes: Vec::new(),
        },
    );
    host.collection_override.as_mut().unwrap().api_keys = vec![key];
    let mut backup = host.account_overrides["pool-a"].clone();
    backup.id = "pool-b".into();
    backup.quota = None;
    host.account_overrides.insert(backup.id.clone(), backup);
    let owner = host.account_overrides.get_mut("pool-a").unwrap();
    owner.quota = None;
    let upstream = request.model.clone();
    request.model = "private-fixture-alias".into();
    request.preferred_account_id = None;
    owner
        .api_model_mappings
        .push(crate::models::codex::CodexApiModelMapping {
            client_model: request.model.clone(),
            upstream_model: upstream.clone(),
        });
    let route = host.route(&caller(), request.clone()).await.unwrap();
    assert_eq!(route.account_id, "pool-a");
    assert_eq!(route.model, upstream);
    host.route_auth_rejected(&route);
    drop(route);
    assert!(host.route(&caller(), request.clone()).await.is_err());
    assert_eq!(
        host.retry_cooldown_wait(&caller(), request.clone(), Duration::from_secs(60))
            .await
            .unwrap(),
        None
    );
    assert!(!host.account_overrides["pool-a"].requires_reauth);
    request.model = upstream;
    assert_eq!(
        host.route(&caller(), request).await.unwrap().account_id,
        "pool-b"
    );
}

#[tokio::test]
async fn desk_auth_rejected_key_is_isolated_across_callers_until_replaced() {
    let (_root, mut host, mut request) = fixture(None);
    host.desk_pool = Some(DeskOverloadPool::default());
    let mut first = host.account_overrides["pool-b"].clone();
    first.id = "pool-a".into();
    first.openai_api_key = Some("fixture-key-a".into());
    first.api_model_catalog.push("gpt-image-2".into());
    host.account_overrides.insert(first.id.clone(), first);
    let collection = host.collection_override.as_mut().unwrap();
    collection.gateway_mode = CodexLocalAccessGatewayMode::Native;
    collection.disable_cooling = true;
    collection.image_generation_mode = CodexLocalAccessImageGenerationMode::Enabled;
    collection.image_generation_account_ids = vec!["pool-a".into()];
    collection.image_generation_model = "gpt-image-2".into();
    let mut main = build_local_access_api_key(Some("shared"));
    main.id = NATIVE_PRIMARY_CALLER.into();
    let mut fixed = build_local_access_api_key(Some("only-a"));
    fixed.id = "fixed".into();
    fixed.inherit_account_pool = Some(false);
    fixed.account_ids = vec!["pool-a".into()];
    collection.api_keys = vec![main, fixed];
    let fixed = native_contract::Caller {
        id: "fixed".into(),
        label: "only-a".into(),
    };
    assert_eq!(
        host.authorize("wrong-inbound-key")
            .await
            .unwrap_err()
            .status,
        401
    );
    let mut route = host.route(&fixed, request.clone()).await.unwrap();
    assert!(!route.authorization_rejected(false, None));
    assert!(route.authorization_rejected(false, Some("invalid_api_key")));
    host.route_failed_attempt(&route, &route.model, 403, None, true, None)
        .await;
    assert!(!host.has_rejected_credentials("pool-a"));
    host.route_auth_rejected(&route);
    route.permit.take();
    request.preferred_account_id = None;
    assert_eq!(
        host.route(&caller(), request.clone())
            .await
            .unwrap()
            .account_id,
        "pool-b"
    );
    assert!(host.route(&fixed, request.clone()).await.is_err());
    assert_eq!(
        host.retry_cooldown_wait(&fixed, request.clone(), Duration::from_secs(120))
            .await
            .unwrap(),
        None
    );
    let image = native_contract::ImageRouteRequest {
        model: Some("gpt-image-2".into()),
        responses_model: None,
        edit: false,
        target_account_id: None,
        force_refresh: false,
        preferred_account_id: None,
        excluded_account_ids: vec![],
    };
    assert!(native_image_route(&host, &fixed, image.clone())
        .await
        .is_err());
    let selected = HashSet::from(["pool-a".into()]);
    reset_native_scheduler_accounts(&host, &selected)
        .await
        .unwrap();
    assert!(host.has_rejected_credentials("pool-a"));
    host.account_overrides
        .get_mut("pool-a")
        .unwrap()
        .openai_api_key = Some("fixture-replacement".into());
    host.refresh_rejected_credentials(&selected).await.unwrap();
    assert!(!host.has_rejected_credentials("pool-a"));
    // Late failure for the retired credential cannot block the replacement.
    host.route_auth_rejected(&route);
    assert_eq!(
        host.route(&fixed, request).await.unwrap().account_id,
        "pool-a"
    );
    assert_eq!(
        native_image_route(&host, &fixed, image)
            .await
            .unwrap()
            .route
            .account_id,
        "pool-a"
    );
    assert!(!host.has_rejected_credentials("pool-a"));
}

#[tokio::test]
async fn desk_auth_confirmed_oauth_rejection_and_quota_have_independent_recovery() {
    let (_root, mut host, request) = fixture(None);
    host.desk_pool = Some(DeskOverloadPool::default());
    host.collection_override.as_mut().unwrap().gateway_mode = CodexLocalAccessGatewayMode::Native;
    host.account_overrides
        .get_mut("pool-a")
        .unwrap()
        .quota
        .as_mut()
        .unwrap()
        .hourly_percentage = 80;
    let host = Arc::new(host);
    let route = host.route(&caller(), request.clone()).await.unwrap();
    assert!(!route.authorization_rejected(false, Some("invalid_token")));
    assert!(route.authorization_rejected(true, None));
    let before_denial = Instant::now();
    host.route_auth_rejected(&route);
    host.route_quota_exhausted(&route, 429, None).await;
    drop(route);
    let mut previous = host.account_overrides["pool-a"].clone();
    previous.tokens.access_token = "retired".into();
    host.reconcile_rejected_credentials(&[previous], before_denial);
    reset_native_scheduler_accounts(&host, &HashSet::from(["pool-a".into()]))
        .await
        .unwrap();
    let runtime = GatewayRuntime {
        running: true,
        collection: host.collection_override.clone(),
        native_health_source: Some(Arc::downgrade(&host)),
        ..Default::default()
    };
    let snapshot = build_account_health_snapshot(&runtime);
    let health = snapshot
        .iter()
        .find(|row| row.account_id == "pool-a")
        .unwrap();
    assert!(!health.available);
    assert_eq!(
        health.scheduler_reason.as_deref(),
        Some("reauthorization_required")
    );
    assert_eq!(health.scheduler_available, Some(false));
    assert_eq!(health.scheduler_next_retry_at, None);
    assert!(health
        .cooldowns
        .iter()
        .any(|entry| entry.reason == NATIVE_CONFIRMED_QUOTA));
    assert!(!native_clear_quota_cooldowns(
        &mut host.cooldowns.lock().unwrap(),
        "pool-a",
        before_denial,
        true,
        true
    ));
    assert!(native_clear_quota_cooldowns(
        &mut host.cooldowns.lock().unwrap(),
        "pool-a",
        Instant::now(),
        true,
        false
    ));
    assert!(host.credential_rejected(&host.account_overrides["pool-a"]));
    assert!(host.route(&caller(), request).await.is_err());
}

#[tokio::test]
async fn desk_auth_unknown_quota_waits_locally_and_only_static_undated_can_recover_early() {
    let (_root, mut host, mut request) = fixture(None);
    host.collection_override.as_mut().unwrap().account_ids = vec!["pool-b".into()];
    request.preferred_account_id = None;
    let route = host.route(&caller(), request.clone()).await.unwrap();
    assert_eq!(route.account_id, "pool-b");
    host.route_quota_exhausted(&route, 429, None).await;
    drop(route);
    let error = host.route(&caller(), request.clone()).await.err().unwrap();
    assert_eq!(error.code, "usage_limit_reached");
    assert_eq!(error.retry_after, None);
    assert!(error.response_error.unwrap().get("resets_at").is_none());
    {
        let mut states = host.cooldowns.lock().unwrap();
        let key = native_cooldown_key("pool-b", "", true);
        let recorded = states[&key].recorded_at;
        assert!(states[&key].active(recorded + Duration::from_secs(299), true));
        assert!(!states[&key].active(recorded + Duration::from_secs(300), true));
        native_recover_undated_api_quota(&mut states, "pool-b", recorded);
        assert!(
            states.contains_key(&key),
            "a new rejection wins over an older recovery"
        );
        native_recover_undated_api_quota(&mut states, "pool-b", recorded + Duration::from_secs(1));
        assert!(!states.contains_key(&key));
    }
    let route = host.route(&caller(), request.clone()).await.unwrap();
    host.route_quota_exhausted(&route, 429, Some(Duration::from_secs(600)))
        .await;
    drop(route);
    {
        let mut states = host.cooldowns.lock().unwrap();
        let oauth = native_oauth_quota_key("pool-a", &request.model);
        native_mark_quota_exhausted_at_key(&mut states, oauth.clone(), None, Instant::now());
        for id in ["pool-a", "pool-b"] {
            native_recover_undated_api_quota(
                &mut states,
                id,
                Instant::now() + Duration::from_secs(1),
            );
        }
        assert!(states.contains_key(&oauth));
    }
    let error = host.route(&caller(), request).await.err().unwrap();
    assert_eq!(error.code, "usage_limit_reached");
    assert!(error.retry_after.unwrap() > Duration::from_secs(590));
}

#[tokio::test]
async fn desk_auth_explicit_oauth_quota_wait_survives_reset_success_and_usable_refresh() {
    let (_root, mut host, mut request) = fixture(None);
    host.account_overrides.get_mut("pool-a").unwrap().quota = None;
    let route = host.route(&caller(), request.clone()).await.unwrap();
    host.route_quota_exhausted(&route, 429, Some(Duration::from_secs(600)))
        .await;
    drop(route);
    reset_native_scheduler_accounts(&host, &HashSet::from(["pool-a".into()]))
        .await
        .unwrap();
    host.record_failure_cooldown(&native_contract::RequestReport {
        peer_ip: None,
        transient_rate_limit: false,
        official_access_fingerprint: None,
        official_authorization_revision: None,
        official_registration_id: None,
        official_fallback_registration_id: None,
        official_fallback_authorization_revision: None,
        official_authorization_error: None,
        operation: "responses",
        diagnostics: None,
        caller: caller(),
        account_id: "pool-a".into(),
        requested_model: request.model.clone(),
        upstream_model: request.model.clone(),
        status: 200,
        success: true,
        elapsed: Duration::from_secs(1),
        usage: None,
        input_text_characters: None,
        error: None,
        error_message: None,
        credential_scope: false,
        retry_after: None,
        requested_service_tier: None,
        response_service_tier: None,
        reasoning_effort: None,
    });
    {
        let mut states = host.cooldowns.lock().unwrap();
        let key = native_oauth_quota_key("pool-a", &request.model);
        let recorded = states[&key].recorded_at;
        let refresh = recorded + Duration::from_secs(23);
        assert!(!native_clear_quota_cooldowns(
            &mut states,
            "pool-a",
            refresh,
            true,
            true
        ));
        assert!(native_confirmed_quota(&states, "pool-a", "another-text-model", refresh).is_some());
        assert!(native_confirmed_quota(&states, "pool-a", "gpt-reserve", refresh).is_none());
        assert!(native_confirmed_quota(
            &states,
            "pool-a",
            &request.model,
            recorded + Duration::from_secs(600)
        )
        .is_none());
    }
    let error = host.route(&caller(), request.clone()).await.err().unwrap();
    assert_eq!(error.code, "usage_limit_reached");
    request.preferred_account_id = None;
    assert_eq!(
        host.route(&caller(), request).await.unwrap().account_id,
        "pool-b"
    );
}
