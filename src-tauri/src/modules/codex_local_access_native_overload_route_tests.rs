use super::*;
use super::native_owner_quota_tests::{caller, fixture};

pub(super) fn overload_fixture() -> (
    tempfile::TempDir,
    NativeHostBridge,
    native_contract::RouteRequest,
) {
    let (root, mut host, mut request) = fixture(None);
    request.preferred_account_id = None;
    request.thread_id = None;
    request.session_id = None;
    let mut member = host.account_overrides["pool-b"].clone();
    member.quota = None;
    member.api_model_catalog.push("gpt-image-2".into());
    host.account_overrides.insert(member.id.clone(), member.clone());
    member.id = "pool-a".into();
    member.openai_api_key = Some("fixture-local-a".into());
    host.account_overrides.insert(member.id.clone(), member);
    let collection = host.collection_override.as_mut().unwrap();
    collection.disable_cooling = true;
    collection.max_account_concurrency = 0;
    collection.image_generation_mode = CodexLocalAccessImageGenerationMode::Enabled;
    collection.image_generation_model = "gpt-image-2".into();
    collection.image_generation_account_ids = collection.account_ids.clone();
    let mut primary = build_local_access_api_key(Some("Shared"));
    primary.id = NATIVE_PRIMARY_CALLER.into();
    // Verify ready trials can precede the key's normal first choice.
    primary.priority_account_ids = vec!["pool-b".into()];
    let mut fixed = build_local_access_api_key(Some("A only"));
    fixed.id = "fixed-a".into();
    fixed.inherit_account_pool = Some(false);
    fixed.account_ids = vec!["pool-a".into()];
    collection.api_keys = vec![primary, fixed];
    host.desk_pool = Some(DeskOverloadPool::default());
    (root, host, request)
}

#[tokio::test]
async fn overload_routes_one_real_trial_across_twenty_concurrent_selections() {
    let (_root, host, request) = overload_fixture();
    let pool = host.desk_pool.as_ref().unwrap();
    let caller = caller();
    pool.move_members(&["pool-a".into()]).unwrap();
    pool.try_early(&["pool-a".into()]).unwrap();

    let mut pinned = request.clone();
    pinned.preferred_account_id = Some("pool-a".into());
    let error = native_contract::Host::route(&host, &caller, pinned).await.err().unwrap();
    assert_eq!(error.code, "overload_pool_full");
    let routes = futures_util::future::join_all((0..20).map(|_| {
        native_api::execution::with_overload_trial(
            true,
            native_contract::Host::route(&host, &caller, request.clone()),
        )
    })).await.into_iter().collect::<Result<Vec<_>, _>>().unwrap();
    let mut trials = routes.iter().filter(|r| r.account_id == "pool-a");
    let trial = trials.next().unwrap().overload.as_ref().unwrap();
    assert!(trial.is_trial());
    assert!(trials.next().is_none());
    assert_eq!(routes.iter().filter(|r| r.account_id == "pool-b").count(), 19);
    assert_eq!(pool.status("pool-a"), DeskOverloadStatus::Testing);
    trial.finish(200, true);
    assert_eq!(pool.status("pool-a"), DeskOverloadStatus::Normal);
}

#[tokio::test]
async fn overload_reselection_prefers_healthy_then_uses_an_untried_due_account() {
    let (_root, host, mut request) = overload_fixture();
    let pool = host.desk_pool.as_ref().unwrap();
    let caller = caller();
    pool.move_members(&["pool-a".into()]).unwrap();
    pool.try_early(&["pool-a".into()]).unwrap();
    request.excluded_account_ids.push("failed-before".into());
    let route = native_api::execution::with_overload_trial(
        true, native_select_route(&host, &caller, request.clone()),
    ).await.unwrap();
    assert_eq!(route.account_id, "pool-b");
    assert!(matches!(pool.status("pool-a"), DeskOverloadStatus::Ready { .. }));
    request.excluded_account_ids.push(route.account_id.clone());
    let trial = native_api::execution::with_overload_trial(
        true, native_select_route(&host, &caller, request),
    ).await.unwrap();
    assert_eq!(trial.account_id, "pool-a");
    assert!(trial.overload.as_ref().unwrap().is_trial());
}

#[tokio::test]
async fn overload_rebuild_uses_due_responses_card_even_when_its_chat_alias_is_preferred() {
    let (_root, mut host, request) = overload_fixture();
    let mut chat = host.account_overrides["pool-a"].clone();
    chat.id = "pool-b".into();
    chat.api_wire_api = Some("chat_completions".into());
    host.account_overrides.insert(chat.id.clone(), chat);
    let pool = host.desk_pool.as_ref().unwrap();
    pool.sync_members(host.collection_override.as_ref().unwrap());
    let caller = caller();
    let preferred = native_select_route(&host, &caller, request.clone()).await.unwrap();
    assert_eq!(preferred.account_id, "pool-b");
    drop(preferred);
    pool.move_members(&["pool-b".into()]).unwrap();
    pool.try_early(&["pool-b".into()]).unwrap();
    assert!(matches!(pool.status("pool-a"), DeskOverloadStatus::Ready { .. }));
    let trial = native_api::execution::with_responses_rebuild(
        native_api::execution::with_overload_trial(true, native_select_route(&host, &caller, request)),
    ).await.unwrap();
    assert_eq!(trial.account_id, "pool-a");
    assert!(trial.overload.as_ref().unwrap().is_trial());
    assert_eq!(pool.status("pool-b"), DeskOverloadStatus::Testing);
}

#[tokio::test]
async fn overload_rebuild_preserves_responses_cooldown_when_only_chat_is_due() {
    let (_root, mut host, request) = overload_fixture();
    host.account_overrides.get_mut("pool-b").unwrap().api_wire_api = Some("chat_completions".into());
    let pool = host.desk_pool.as_ref().unwrap();
    pool.move_members(&["pool-a".into(), "pool-b".into()]).unwrap();
    pool.try_early(&["pool-b".into()]).unwrap();
    let error = native_api::execution::with_responses_rebuild(
        native_api::execution::with_overload_trial(true, native_select_route(&host, &caller(), request)),
    ).await.err().unwrap();
    assert_eq!(error.code, "overload_pool_full");
    assert!((290..=300).contains(&error.retry_after.unwrap().as_secs()));
    assert!(matches!(pool.status("pool-b"), DeskOverloadStatus::Ready { .. }));
}

#[tokio::test]
async fn overload_all_due_trials_are_exclusive_across_twenty_selections() {
    let (_root, host, request) = overload_fixture();
    let pool = host.desk_pool.as_ref().unwrap();
    let caller = caller();
    let ids = ["pool-a".into(), "pool-b".into()];
    pool.move_members(&ids).unwrap();
    pool.try_early(&ids).unwrap();
    let results = futures_util::future::join_all((0..20).map(|_| {
        native_api::execution::with_overload_trial(
            true, native_select_route(&host, &caller, request.clone()),
        )
    })).await;
    for id in ids {
        assert_eq!(results.iter().flatten().filter(|route| route.account_id == id).count(), 1);
        assert_eq!(pool.status(&id), DeskOverloadStatus::Testing);
    }
    assert_eq!(results.iter().filter_map(|result| result.as_ref().err())
        .filter(|error| error.code == "overload_pool_full").count(), 18);
}

#[tokio::test]
async fn overload_routes_keep_key_scope_and_retry_time_after_last_exclusion() {
    let (_root, host, mut request) = overload_fixture();
    let pool = host.desk_pool.as_ref().unwrap();
    let fixed = native_contract::Caller { id: "fixed-a".into(), label: "A only".into() };
    let caller = caller();
    pool.move_members(&["pool-a".into()]).unwrap();
    let error = native_select_route(&host, &fixed, request.clone()).await.err().unwrap();
    assert_eq!(error.code, "overload_pool_full");
    let selected = native_select_route(&host, &caller, request.clone()).await.unwrap();
    assert_eq!(selected.account_id, "pool-b");
    selected.overload.as_ref().unwrap().reject("rateLimit", Some(Duration::from_secs(720))).unwrap();
    request.excluded_account_ids = vec!["pool-a".into(), "pool-b".into()];
    let error = native_select_route(&host, &caller, request.clone()).await.err().unwrap();
    assert_eq!((error.status, error.code), (503, "overload_pool_full"));
    assert!((290..=300).contains(&error.retry_after.unwrap().as_secs()));
    request.excluded_account_ids.clear();
    let retry = native_retry_cooldown_wait(&host, &caller, request, Duration::from_secs(900)).await.unwrap();
    assert_eq!(retry, None);
}

#[tokio::test]
async fn overload_routes_images_obey_fixed_key_and_share_trial_with_text() {
    let (_root, host, text) = overload_fixture();
    let pool = host.desk_pool.as_ref().unwrap();
    let fixed = native_contract::Caller { id: "fixed-a".into(), label: "A only".into() };
    let caller = caller();
    let image = native_contract::ImageRouteRequest {
        model: Some("gpt-image-2".into()),
        responses_model: None,
        edit: false,
        target_account_id: None,
        force_refresh: false,
        preferred_account_id: None,
        excluded_account_ids: vec![],
    };
    pool.move_members(&["pool-a".into()]).unwrap();
    let error = native_image_route(&host, &fixed, image.clone()).await.err().unwrap();
    assert_eq!(error.code, "overload_pool_full");
    let selected = native_image_route(&host, &caller, image.clone()).await.unwrap();
    assert_eq!(selected.route.account_id, "pool-b");
    drop(selected);
    pool.try_early(&["pool-a".into()]).unwrap();
    // Only this key has no healthy image source. It must not borrow pool-b.
    let trial = native_api::execution::with_overload_trial(
        true, native_image_route(&host, &fixed, image),
    ).await.unwrap();
    assert_eq!(trial.route.account_id, "pool-a");
    assert!(trial.route.overload.as_ref().unwrap().is_trial());
    let other = native_api::execution::with_overload_trial(
        true, native_select_route(&host, &caller, text),
    ).await.unwrap();
    assert_eq!(other.account_id, "pool-b");
    drop(trial);
    assert!(matches!(pool.status("pool-a"), DeskOverloadStatus::Ready { .. }));
}

#[tokio::test]
async fn overload_routes_images_prefer_healthy_slots_before_ready_trials() {
    for (image_limit, account_limit) in [(0, 2), (2, 0)] {
        let (_root, mut host, _) = overload_fixture();
        let collection = host.collection_override.as_mut().unwrap();
        collection.max_concurrent_image_requests = image_limit;
        collection.max_account_concurrency = account_limit;
        let pool = host.desk_pool.as_ref().unwrap();
        // Even the key's preferred account is a last resort while awaiting a trial.
        pool.move_members(&["pool-b".into()]).unwrap();
        pool.try_early(&["pool-b".into()]).unwrap();
        let caller = caller();
        let mut image = native_contract::ImageRouteRequest {
            model: Some("gpt-image-2".into()),
            responses_model: None,
            edit: false,
            target_account_id: None,
            force_refresh: false,
            preferred_account_id: None,
            excluded_account_ids: vec![],
        };
        let generation = image.select_initial_source(&host, &caller, true).await.unwrap();
        assert_eq!(generation.route.account_id, "pool-a");
        image.edit = true;
        let edit = image.select_initial_source(&host, &caller, true).await.unwrap();
        assert_eq!(edit.route.account_id, "pool-a");
        assert!(matches!(pool.status("pool-b"), DeskOverloadStatus::Ready { .. }));
        // Both healthy slots are occupied. The next safe edit may take the trial.
        let backup = image.select_initial_source(&host, &caller, true).await.unwrap();
        assert_eq!(backup.route.account_id, "pool-b");
        assert!(backup.route.overload.as_ref().unwrap().is_trial());
        assert_eq!(pool.status("pool-b"), DeskOverloadStatus::Testing);
        drop((generation, edit, backup));
    }
}

#[tokio::test]
async fn overload_routes_exhaustion_is_read_only_and_distinguishes_retry_budget() {
    let (_root, host, mut request) = overload_fixture();
    let pool = host.desk_pool.as_ref().unwrap();
    let caller = caller();
    let fixed = native_contract::Caller { id: "fixed-a".into(), label: "A only".into() };
    pool.move_members(&["pool-a".into()]).unwrap();
    request.excluded_account_ids = vec!["pool-a".into(), "pool-b".into()];
    // Exclusions can also mean a spent retry budget or non-capacity failures.
    assert!(native_overload_pool_exhausted(&host, &caller, &request).await.is_none());
    let full = native_overload_pool_exhausted(&host, &fixed, &request).await.unwrap();
    assert_eq!(full.code, "overload_pool_full");
    assert!((290..=300).contains(&full.retry_after.unwrap().as_secs()));

    request.preferred_account_id = Some("pool-a".into());
    assert!(native_overload_pool_exhausted(&host, &caller, &request).await.is_some());
    request.preferred_account_id = None;
    pool.move_members(&["pool-b".into()]).unwrap();
    pool.try_early(&["pool-b".into()]).unwrap();
    assert!(native_overload_pool_exhausted(&host, &caller, &request).await.is_none());
    assert!(matches!(pool.status("pool-b"), DeskOverloadStatus::Ready { .. }));
    request.auxiliary = Some("images.overload_check".into());
    request.model = "gpt-image-2".into();
    assert!(native_overload_pool_exhausted(&host, &caller, &request).await.is_none());
    assert!(native_overload_pool_exhausted(&host, &fixed, &request).await.is_some());

    pool.try_early(&["pool-a".into()]).unwrap();
    assert!(native_api::execution::with_overload_trial(
        true, native_overload_pool_exhausted(&host, &fixed, &request),
    ).await.is_none());
    request.preferred_account_id = Some("pool-a".into());
    assert!(native_overload_pool_exhausted(&host, &fixed, &request).await.is_some());
    assert!(matches!(pool.status("pool-a"), DeskOverloadStatus::Ready { .. }));
    assert!(host.routing_cursors.lock().unwrap().is_empty());
    assert!(host.gates.lock().unwrap().is_empty());
}

#[test]
fn desk_speed_is_model_scoped_and_transient() {
    let mut samples = DeskSpeedSamples::default();
    let now = Instant::now();
    for ms in [100, 200, 320, 9000] {
        samples.record("a", "m", DeskSpeedSample::Text(ms, None), now);
    }
    samples.record("a", "m", DeskSpeedSample::Failed, now);
    let summary = samples.summary("a", "m", now);
    assert_eq!(summary.median_ms, Some(260));
    assert_eq!(summary.samples, 4);
    assert!(summary.demoted());
    assert!(!samples.summary("a", "other", now).demoted());
    assert!(!samples.summary("b", "m", now).demoted());
    assert!(!samples.summary("a", "m", now + DESK_DEMOTION_WINDOW).demoted());
    assert_eq!(samples.summary("a", "m", now + DESK_SPEED_WINDOW).samples, 0);
}

#[tokio::test]
async fn desk_speed_preview_matches_live_route_without_claiming_a_trial() {
    let (_root, mut host, request) = overload_fixture();
    let pool = host.desk_pool.as_ref().unwrap();
    let model = request.model.clone();
    let now = Instant::now();
    for _ in 0..3 {
        let mut samples = host.speed_samples.lock().unwrap();
        samples.record("pool-a", &model, DeskSpeedSample::Text(200, None), now);
        samples.record("pool-b", &model, DeskSpeedSample::Text(9500, None), now);
    }
    let preview = desk_preview_candidates(&host, caller().id, model.clone()).await.unwrap();
    assert!(!preview.speed_dispatch);
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    pool.state().data.speed_dispatch = true;
    let preview = desk_preview_candidates(&host, caller().id, model.clone()).await.unwrap();
    assert!(preview.speed_dispatch);
    // Explicit key priority stays above speed.
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    host.collection_override.as_mut().unwrap().api_keys[0].priority_account_ids.clear();
    let preview = desk_preview_candidates(&host, caller().id, model.clone()).await.unwrap();
    assert_eq!(preview.candidates[0].account_id, "pool-a");
    assert_eq!(preview.candidates[0].speed.median_ms, Some(200));
    assert!(preview.candidates[1].speed.demoted());
    pool.move_members(&["pool-a".into()]).unwrap();
    let preview = desk_preview_candidates(&host, caller().id, model.clone()).await.unwrap();
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    let error = desk_preview_candidates(&host, "fixed-a".into(), model.clone()).await.err().unwrap();
    assert_eq!(error.code, "overload_pool_full");
    pool.try_early(&["pool-a".into()]).unwrap();
    let preview = desk_preview_candidates(&host, "fixed-a".into(), model).await.unwrap();
    assert_eq!(preview.candidates.len(), 1);
    assert!(preview.candidates[0].trial);
    assert!(matches!(pool.status("pool-a"), DeskOverloadStatus::Ready { .. }));
    assert!(host.routing_cursors.lock().unwrap().is_empty());
    assert!(host.gates.lock().unwrap().is_empty());
    let selected = native_api::execution::with_overload_trial(
        true,
        native_contract::Host::route(&host, &caller(), request.clone()),
    ).await.unwrap();
    assert_eq!(selected.account_id, "pool-a");
    assert_eq!(pool.status("pool-a"), DeskOverloadStatus::Testing);
    selected.overload.as_ref().unwrap().finish(200, true);
    let selected = native_select_route(&host, &caller(), request).await.unwrap();
    assert_eq!(selected.account_id, "pool-a");
}

#[tokio::test]
async fn desk_speed_preview_respects_public_key_and_model_restrictions() {
    let (_root, mut host, request) = overload_fixture();
    let keys = &mut host.collection_override.as_mut().unwrap().api_keys;
    keys[0].excluded_models.push(request.model.clone());
    keys[1].enabled = false;
    for (id, expected) in [
        (NATIVE_INTERNAL_CALLER, "invalid_api_key"),
        ("fixed-a", "invalid_api_key"),
        (NATIVE_PRIMARY_CALLER, "model_not_allowed"),
    ] {
        let error = desk_preview_candidates(&host, id.into(), request.model.clone()).await.err().unwrap();
        assert_eq!(error.code, expected);
    }
}

#[test]
fn desk_speed_uses_dispatch_timing_and_ignores_local_failures() {
    use native_api::diagnostics::{DiagnosticAttempt, DiagnosticContext, ReasoningSnapshot, RecordedEffort, RequestSize, ResponseTiming};
    let mut size = RequestSize::default();
    size.input_bytes = 2048;
    let attempt = DiagnosticAttempt {
        request_size: Some(size),
        client_reasoning: Some(ReasoningSnapshot {
            mode: RecordedEffort::Medium,
            source: None,
            configuration_effort: None,
        }),
        first_text_ms: Some(37),
        account_id: "pool-a".into(),
        model_id: "upstream".into(),
        status: Some(200),
        success: true,
        transport: "http".into(),
        ..Default::default()
    };
    let mut report = native_contract::RequestReport {
        peer_ip: None,
        transient_rate_limit: false,
        official_access_fingerprint: None,
        official_authorization_revision: None,
        official_registration_id: None,
        official_fallback_registration_id: None,
        official_fallback_authorization_revision: None,
        official_authorization_error: None,
        operation: "responses",
        diagnostics: Some(DiagnosticContext {
            attempts: vec![attempt.clone()],
            response_timing: ResponseTiming { first_text_ms: Some(2037), ..Default::default() },
            ..Default::default()
        }),
        caller: caller(),
        account_id: "pool-a".into(),
        requested_model: "public".into(),
        upstream_model: "upstream".into(),
        status: 200,
        success: true,
        elapsed: Duration::from_secs(2),
        usage: None,
        input_text_characters: None,
        error: None,
        error_message: None,
        credential_scope: false,
        retry_after: None,
        requested_service_tier: None,
        response_service_tier: None,
        reasoning_effort: None,
    };
    assert_eq!(desk_speed_sample(&report, None), Some(DeskSpeedSample::Text(37, None)));
    let usage = native_usage_capture(&json!({"output_tokens": 100}));
    report.diagnostics.as_mut().unwrap().output_generation_ms = Some(99);
    assert_eq!(desk_speed_sample(&report, Some(&usage)), Some(DeskSpeedSample::Text(37, None)));
    report.diagnostics.as_mut().unwrap().output_generation_ms = Some(100);
    let short = native_usage_capture(&json!({"output_tokens": 99}));
    let invalid = native_usage_capture(&json!({"output_tokens": 100, "total_tokens": 2}));
    for rejected in [&short, &invalid] {
        assert_eq!(desk_speed_sample(&report, Some(rejected)), Some(DeskSpeedSample::Text(37, None)));
    }
    assert_eq!(desk_speed_sample(&report, Some(&usage)),
        Some(DeskSpeedSample::Text(37, Some(DeskGeneration { tokens: 100, ms: 100 }))));
    report.diagnostics.as_mut().unwrap().attempts.push(attempt);
    assert_eq!(desk_speed_sample(&report, Some(&usage)), Some(DeskSpeedSample::Text(37, None)));
    let (_root, host, _) = overload_fixture();
    let first = &mut report.diagnostics.as_mut().unwrap().attempts[0];
    first.first_text_ms = None;
    first.account_id = "pool-b".into();
    first.success = false;
    first.overload_detected = true;
    first.status = Some(429);
    desk_record_health(&host, &report, None);
    let samples = host.speed_samples.lock().unwrap();
    let winner = samples.summary("pool-a", "upstream", Instant::now());
    assert_eq!((winner.observations, winner.success_rate, winner.median_ms), (1, Some(100), Some(37)));
    let rejected = samples.summary("pool-b", "upstream", Instant::now());
    assert_eq!((rejected.observations, rejected.overloads, rejected.success_rate), (1, 1, Some(0)));
    drop(samples);
    let first = &mut report.diagnostics.as_mut().unwrap().attempts[0];
    first.overload_detected = false;
    first.status = Some(500);
    first.failure_phase = Some("upstream".into());
    first.error_category = Some("upstream_http_error".into());
    report.diagnostics.as_mut().unwrap().attempts[1].first_text_ms = None;
    assert_eq!(desk_speed_sample(&report, None), None);
    desk_record_health(&host, &report, None);
    let samples = host.speed_samples.lock().unwrap();
    let failed = samples.summary("pool-b", "upstream", Instant::now());
    assert_eq!((failed.observations, failed.overloads, failed.recent_failures), (2, 1, 2));
    let winner = samples.summary("pool-a", "upstream", Instant::now());
    assert_eq!((winner.observations, winner.success_rate, winner.median_ms), (2, Some(100), Some(37)));
    drop(samples);
    // Long history reconstruction and deliberate reasoning must not mark a
    // healthy account as slow even when their real dispatch times are high.
    for (size, effort) in [
        (1024 * 1024, RecordedEffort::Medium),
        (128, RecordedEffort::High),
        (1024 * 1024, RecordedEffort::Xhigh),
    ] {
        let last = &mut report.diagnostics.as_mut().unwrap().attempts[1];
        last.first_text_ms = Some(12_000);
        last.upstream_request_bytes = Some(size);
        last.upstream_reasoning = Some(ReasoningSnapshot {
            mode: effort, source: None, configuration_effort: None,
        });
        assert_eq!(desk_speed_sample(&report, None), None);
        desk_record_health(&host, &report, None);
    }
    let winner = host.speed_samples.lock().unwrap().summary("pool-a", "upstream", Instant::now());
    assert_eq!((winner.observations, winner.success_rate, winner.median_ms), (5, Some(100), Some(37)));
    assert!(!winner.demoted());
    assert!(winner.slow_until.is_none());
    let first = &mut report.diagnostics.as_mut().unwrap().attempts[0];
    first.account_id = "pool-a".into();
    let context = report.diagnostics.as_mut().unwrap();
    context.attempts.pop();
    context.attempts[0].status = Some(503);
    context.attempts[0].success = false;
    context.failure_phase = Some("upstream".into());
    report.status = 503;
    report.success = false;
    for code in ["proxy_unavailable", "client_cancelled", "client_websocket_send_timeout",
        "upstream_total_timeout", "upstream_unavailable", "service_stopping", "invalid_grant"] {
        report.error = Some(code.into());
        assert_eq!(desk_speed_sample(&report, None), None, "{code}");
    }
    report.error = Some("upstream_http_error".into());
    assert_eq!(desk_speed_sample(&report, None), Some(DeskSpeedSample::Failed));
    report.diagnostics.as_mut().unwrap().upstream_request_scoped = true;
    assert_eq!(desk_speed_sample(&report, None), None);
}

#[test]
fn desk_speed_attempt_workload_and_clock_survive_diagnostic_storage() {
    use native_api::diagnostics::{AttemptWorkload, DiagnosticAttempt, DiagnosticContext, ReasoningSnapshot, RecordedEffort, RequestSize};
    let mut attempt = DiagnosticAttempt {
        account_id: "a".into(),
        model_id: "model".into(),
        sequence: 1,
        transport: "websocket".into(),
        started_at_ms: 1,
        first_text_ms: Some(0),
        ..Default::default()
    };
    assert_eq!(attempt.workload(), None);
    let mut size = RequestSize::default();
    size.input_bytes = 1024 * 1024 - 1;
    attempt.request_size = Some(size);
    attempt.client_reasoning = Some(ReasoningSnapshot {
        mode: RecordedEffort::High, source: None, configuration_effort: None,
    });
    assert_eq!(attempt.workload(), Some(AttemptWorkload::Reasoning));
    attempt.upstream_reasoning = Some(ReasoningSnapshot {
        mode: RecordedEffort::Low, source: None, configuration_effort: None,
    });
    assert_eq!(attempt.workload(), Some(AttemptWorkload::Normal));
    attempt.request_size.as_mut().unwrap().input_bytes += 1;
    assert_eq!(attempt.workload(), Some(AttemptWorkload::Long));
    attempt.upstream_reasoning.as_mut().unwrap().configuration_effort = Some(RecordedEffort::Max);
    let detail = native_diagnostic_detail(DiagnosticContext {
        request_id: "timed-attempt".into(),
        attempts: vec![attempt],
        ..Default::default()
    }, false);
    let raw = serde_json::to_value(&detail.attempts[0]).unwrap();
    assert_eq!(raw["workload"], "long_reasoning");
    assert_eq!(raw["firstTextMs"], 0);
    let mut newer = detail.clone();
    newer.attempts[0].first_text_ms = None;
    newer.attempts[0].workload = None;
    let merged = merge_request_diagnostics(detail.clone(), newer.clone());
    assert_eq!(merged.attempts[0].first_text_ms, Some(0));
    assert_eq!(merged.attempts[0].workload, Some(AttemptWorkload::LongReasoning));
    newer.attempts[0].account_id = "b".into();
    let changed = merge_request_diagnostics(detail, newer);
    assert_eq!(changed.attempts[0].first_text_ms, None);
    assert_eq!(changed.attempts[0].workload, None);
}

#[tokio::test]
async fn desk_speed_preview_does_not_consume_concurrency_or_override_other_strategies() {
    let (_root, mut host, request) = overload_fixture();
    let collection = host.collection_override.as_mut().unwrap();
    collection.max_account_concurrency = 1;
    collection.routing_strategy = CodexLocalAccessRoutingStrategy::QuotaHighFirst;
    host.desk_pool.as_ref().unwrap().state().data.speed_dispatch = true;
    let first = native_select_route(&host, &caller(), request.clone()).await.unwrap();
    assert_eq!(first.account_id, "pool-b");
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone()).await.unwrap();
    assert!(!preview.speed_dispatch);
    assert_eq!(preview.candidates[0].account_id, "pool-a");
    assert!(preview.candidates[1].busy);
    assert_eq!(host.account_load.lock().unwrap().len(), 1);
    drop(first);
    let preview = desk_preview_candidates(&host, caller().id, request.model).await.unwrap();
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    assert_eq!(preview.candidates[0].active_requests, 0);
}

#[test]
fn desk_speed_health_requires_evidence_and_combines_success_speed_and_capacity() {
    let now = Instant::now();
    let mut samples = DeskSpeedSamples::default();
    for ms in [100, 200] {
        samples.record("a", "m", DeskSpeedSample::Text(ms, None), now);
    }
    assert_eq!(samples.summary("a", "m", now).score, None);
    samples.record("a", "m", DeskSpeedSample::Overloaded, now);
    let summary = samples.summary("a", "m", now);
    assert_eq!((summary.score, summary.success_rate, summary.overloads), (Some(62), Some(67), 1));
    assert_eq!(samples.summary("a", "other", now).score, None);
    assert_eq!(samples.summary("a", "m", now + DESK_SPEED_WINDOW).success_rate, None);
    for _ in 0..3 {
        samples.record("b", "m", DeskSpeedSample::Text(8000, None), now);
        samples.record("c", "m", DeskSpeedSample::Failed, now);
    }
    assert_eq!(samples.summary("b", "m", now).score, Some(80));
    assert_eq!(samples.summary("c", "m", now).score, Some(0));
}

#[tokio::test]
async fn desk_speed_health_prefers_reliable_account_at_equal_priority() {
    let (_root, mut host, request) = overload_fixture();
    host.collection_override.as_mut().unwrap().api_keys[0].priority_account_ids.clear();
    host.desk_pool.as_ref().unwrap().state().data.speed_dispatch = true;
    let now = Instant::now();
    {
        let mut samples = host.speed_samples.lock().unwrap();
        for _ in 0..3 {
            samples.record("pool-a", &request.model, DeskSpeedSample::Text(950, None), now);
            samples.record("pool-b", &request.model, DeskSpeedSample::Text(120, None), now);
        }
        samples.record("pool-b", &request.model, DeskSpeedSample::Overloaded, now);
    }
    let preview = desk_preview_candidates(&host, caller().id, request.model).await.unwrap();
    assert_eq!(preview.candidates[0].account_id, "pool-a");
    assert_eq!(preview.candidates[1].speed.overloads, 1);
}

#[test]
fn desk_speed_snapshot_combines_models_without_polluting_route_scores() {
    let (_root, mut host, request) = overload_fixture();
    host.collection_override.as_mut().unwrap().gateway_mode = CodexLocalAccessGatewayMode::Native;
    let host = Arc::new(host);
    let now = Instant::now();
    {
        let mut samples = host.speed_samples.lock().unwrap();
        samples.record("pool-a", &request.model, DeskSpeedSample::Text(300, None), now);
        samples.record("pool-a", &request.model, DeskSpeedSample::Completed, now);
        samples.record("pool-a", "other", DeskSpeedSample::Overloaded, now);
        samples.record("pool-a", "other", DeskSpeedSample::Text(8000, None), now - DESK_SPEED_WINDOW);
        assert_eq!(samples.summary("pool-a", &request.model, now).score, None);
    }
    let mut runtime = GatewayRuntime {
        running: true,
        collection: host.collection_override.clone(),
        native_health_source: Some(Arc::downgrade(&host)),
        ..Default::default()
    };
    let snapshot = build_account_health_snapshot(&runtime);
    let a = snapshot.iter().find(|row| row.account_id == "pool-a").unwrap();
    let metrics = a.performance.as_ref().unwrap();
    assert_eq!((metrics.score, metrics.samples, metrics.overloads, metrics.slow), (Some(62), 3, 1, 0));
    assert_eq!(metrics.median_ms, Some(300));
    assert!(snapshot.iter().find(|row| row.account_id == "pool-b").unwrap().performance.is_none());
    runtime.running = false;
    assert!(build_account_health_snapshot(&runtime).iter().all(|row| row.performance.is_none()));
}

#[tokio::test]
async fn duplicate_concurrency_is_shared_across_keys_and_preview_without_sharing_authorization() {
    let (_root, mut host, request) = overload_fixture();
    let mut duplicate = host.account_overrides["pool-a"].clone();
    duplicate.id = "pool-b".into();
    host.account_overrides.insert(duplicate.id.clone(), duplicate);
    let collection = host.collection_override.as_mut().unwrap();
    collection.max_account_concurrency = 1;
    collection.account_concurrency_limits.insert("pool-b".into(), 0);
    collection.api_keys[0].inherit_account_pool = Some(false);
    collection.api_keys[0].account_ids = vec!["pool-b".into()];
    host.desk_pool.as_ref().unwrap().sync_members(collection);
    let fixed = native_contract::Caller { id: "fixed-a".into(), label: "A only".into() };
    let first = native_select_route(&host, &fixed, request.clone()).await.unwrap();
    assert_eq!(first.account_id, "pool-a");
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone()).await.unwrap();
    assert_eq!(preview.candidates.len(), 1);
    let other = &preview.candidates[0];
    assert_eq!(other.account_id, "pool-b");
    assert_eq!((other.busy, other.active_requests, other.concurrency_limit), (true, 1, 1));
    let blocked = native_select_route(&host, &caller(), request.clone()).await.err().unwrap();
    assert_eq!((blocked.status, blocked.code), (429, "account_busy"));
    let image_a = native_image_slot_gate(&host, &host.account_overrides["pool-a"], 1).unwrap().unwrap();
    let image_b = native_image_slot_gate(&host, &host.account_overrides["pool-b"], 1).unwrap().unwrap();
    assert!(Arc::ptr_eq(&image_a, &image_b));
    drop(first);
    let next = native_select_route(&host, &caller(), request).await.unwrap();
    assert_eq!(next.account_id, "pool-b");
}

#[tokio::test]
async fn duplicate_availability_counts_one_blocker_per_authorized_identity() {
    let (_root, mut host, mut request) = overload_fixture();
    let mut duplicate = host.account_overrides["pool-a"].clone();
    duplicate.id = "pool-b".into();
    host.account_overrides.insert(duplicate.id.clone(), duplicate);
    let collection = host.collection_override.as_mut().unwrap();
    collection.paused_account_ids = vec!["pool-a".into()];
    let pool = host.desk_pool.as_ref().unwrap();
    pool.sync_members(collection);
    pool.ensure_duplicate_index(Some(&host)).await.unwrap();
    pool.move_members(&["pool-b".into()]).unwrap();
    let text = native_select_route(&host, &caller(), request.clone()).await.err().unwrap();
    let image = native_image_route(&host, &caller(), native_contract::ImageRouteRequest {
        model: Some("gpt-image-2".into()),
        responses_model: None,
        edit: false,
        target_account_id: None,
        force_refresh: false,
        preferred_account_id: None,
        excluded_account_ids: vec![],
    }).await.err().unwrap();
    for error in [text, image] {
        assert_eq!(error.code, "overload_pool_full");
        let counts = error.availability.unwrap();
        assert_eq!((counts.eligible, counts.overloaded, counts.paused), (1, 1, 0));
    }
    request.preferred_account_id = Some("pool-a".into());
    let owner = native_select_route(&host, &caller(), request).await.err().unwrap();
    assert_eq!(owner.code, "service_member_paused");
}

#[tokio::test]
async fn duplicate_queued_quota_refresh_blocks_narrow_key_and_reselects_with_soft_affinity() {
    for with_backup in [false, true] {
        let now = chrono::Utc::now().timestamp();
        let (_root, mut host, mut request) = fixture(Some(now + 3600));
        request.preferred_account_id = None;
        let original = host.account_overrides.get_mut("pool-a").unwrap();
        original.user_id = Some("same-user".into());
        original.account_id = Some("workspace".into());
        original.quota.as_mut().unwrap().hourly_percentage = 80;
        let mut alias = original.clone();
        alias.id = "alias".into();
        host.account_overrides.insert(alias.id.clone(), alias);
        let collection = host.collection_override.as_mut().unwrap();
        collection.account_concurrency_wait_ms = 3000;
        collection.session_affinity = with_backup;
        collection.account_ids.push("alias".into());
        let mut key = build_local_access_api_key(Some("Alias"));
        key.id = NATIVE_PRIMARY_CALLER.into();
        key.inherit_account_pool = Some(false);
        key.account_ids = vec!["alias".into()];
        key.priority_account_ids = key.account_ids.clone();
        if with_backup {
            key.account_ids.push("pool-b".into());
        }
        collection.api_keys = vec![key];
        let pool = DeskOverloadPool::default();
        pool.sync_members(collection);
        host.desk_pool = Some(pool.clone());
        let client = caller();
        let first = native_select_route(&host, &client, request.clone()).await.unwrap();
        assert_eq!(first.account_id, "alias");
        let backup = if with_backup {
            let collection = host.collection_override.as_ref().unwrap();
            let accounts = host.load_routing_accounts(vec!["pool-b".into()], false).await.unwrap();
            Some(native_acquire_account_permit(&host, collection, &accounts, true).await.unwrap().1.unwrap())
        } else {
            None
        };
        let mut queued = Box::pin(native_select_route(&host, &client, request));
        tokio::select! {
            _ = &mut queued => panic!("expected a queued turn"),
            result = tokio::time::timeout(Duration::from_secs(2), async {
                while host.account_waiters.load(Ordering::Acquire) == 0 { tokio::task::yield_now().await; }
            }) => result.expect("did not enter the account queue"),
        }
        // A normal quota refresh of the other card, with no upstream 429.
        let mut refreshed = host.account_overrides["pool-a"].clone();
        refreshed.usage_updated_at = Some(now + 1);
        refreshed.quota.as_mut().unwrap().hourly_percentage = 0;
        pool.state().duplicates.observe(&[refreshed]);
        assert!(host.cooldowns.lock().unwrap().is_empty());
        drop(first);
        if let Some(backup) = backup {
            // The newly released alias must be discarded before the backup
            // is available. Waiting here exercises the real soft binding path.
            assert!(tokio::time::timeout(Duration::from_millis(60), &mut queued).await.is_err());
            drop(backup);
            assert_eq!(queued.await.unwrap().account_id, "pool-b");
        } else {
            let error = queued.await.err().expect("exhausted alias cannot leave the gateway");
            assert_eq!((error.status, error.code), (429, "usage_limit_reached"));
            let counts = error.availability.unwrap();
            assert_eq!((counts.eligible, counts.quota), (1, 1));
        }
        assert_eq!(host.account_waiters.load(Ordering::Acquire), 0);
    }
}

#[tokio::test]
async fn duplicate_concurrency_survives_membership_and_limit_changes_in_flight() {
    let (_root, mut host, request) = overload_fixture();
    let mut duplicate = host.account_overrides["pool-a"].clone();
    duplicate.id = "pool-b".into();
    host.account_overrides.insert(duplicate.id.clone(), duplicate);
    let collection = host.collection_override.as_mut().unwrap();
    collection.max_account_concurrency = 2;
    collection.account_concurrency_limits.insert("pool-a".into(), 1);
    host.desk_pool.as_ref().unwrap().sync_members(collection);
    let fixed = native_contract::Caller { id: "fixed-a".into(), label: "A only".into() };
    let first = native_select_route(&host, &fixed, request.clone()).await.unwrap();
    let collection = host.collection_override.as_mut().unwrap();
    collection.account_concurrency_limits.clear();
    collection.api_keys.truncate(1);
    collection.account_ids = vec!["pool-b".into()];
    collection.image_generation_account_ids = collection.account_ids.clone();
    host.desk_pool.as_ref().unwrap().sync_members(collection);
    let second = native_select_route(&host, &caller(), request.clone()).await.unwrap();
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone()).await.unwrap();
    let only = &preview.candidates[0];
    assert_eq!((only.busy, only.active_requests, only.concurrency_limit), (true, 2, 2));
    let blocked = native_select_route(&host, &caller(), request.clone()).await.err().unwrap();
    assert_eq!(blocked.code, "account_busy");
    host.collection_override.as_mut().unwrap().max_account_concurrency = 1;
    drop(second);
    let blocked = native_select_route(&host, &caller(), request.clone()).await.err().unwrap();
    assert_eq!(blocked.code, "account_busy");
    drop(first);
    assert_eq!(native_select_route(&host, &caller(), request).await.unwrap().account_id, "pool-b");
}

#[tokio::test]
async fn desk_speed_balances_unlimited_live_turns_then_returns_to_faster_account() {
    let (_root, mut host, request) = overload_fixture();
    host.collection_override.as_mut().unwrap().api_keys[0].priority_account_ids.clear();
    host.desk_pool.as_ref().unwrap().state().data.speed_dispatch = true;
    {
        let mut samples = host.speed_samples.lock().unwrap();
        for _ in 0..3 {
            samples.record("pool-a", &request.model, DeskSpeedSample::Text(80, None), Instant::now());
            samples.record("pool-b", &request.model, DeskSpeedSample::Text(720, None), Instant::now());
        }
    }
    let first = native_select_route(&host, &caller(), request.clone()).await.unwrap();
    assert_eq!(first.account_id, "pool-a");
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone()).await.unwrap();
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    let active = &preview.candidates[1];
    assert_eq!((active.busy, active.active_requests, active.concurrency_limit), (false, 1, 0));
    let second = native_select_route(&host, &caller(), request.clone()).await.unwrap();
    assert_eq!(second.account_id, "pool-b");
    drop((first, second));
    assert_eq!(native_select_route(&host, &caller(), request).await.unwrap().account_id, "pool-a");
}

#[tokio::test]
async fn desk_speed_avoids_a_slow_streak_but_allows_fixed_scope_and_recovers() {
    let (_root, mut host, request) = overload_fixture();
    host.collection_override.as_mut().unwrap().api_keys[0].priority_account_ids.clear();
    host.desk_pool.as_ref().unwrap().state().data.speed_dispatch = true;
    let now = Instant::now();
    {
        let mut samples = host.speed_samples.lock().unwrap();
        for _ in 0..3 {
            samples.record("pool-a", &request.model, DeskSpeedSample::Text(8000, None), now);
        }
        assert!(samples.summary("pool-a", &request.model, now + DESK_DEMOTION_WINDOW).slow_until.is_none());
        assert!(samples.summary("pool-a", "other-model", now).slow_until.is_none());
    }
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone()).await.unwrap();
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    assert!(preview.candidates[1].slow_until_ms.unwrap() > now_ms());
    assert_eq!(native_select_route(&host, &caller(), request.clone()).await.unwrap().account_id, "pool-b");
    let fixed = native_contract::Caller { id: "fixed-a".into(), label: "A only".into() };
    assert_eq!(native_select_route(&host, &fixed, request.clone()).await.unwrap().account_id, "pool-a");
    host.speed_samples.lock().unwrap().record("pool-a", &request.model, DeskSpeedSample::Text(90, None), Instant::now());
    let preview = desk_preview_candidates(&host, fixed.id, request.model).await.unwrap();
    assert!(preview.candidates[0].slow_until_ms.is_none());
}

#[test]
fn desk_speed_prefers_more_headroom_for_equal_health_and_load() {
    let (_root, host, request) = fixture(None);
    let mut low = host.account_overrides["pool-a"].clone();
    low.quota.as_mut().unwrap().hourly_percentage = 10;
    let mut high = low.clone();
    high.id = "pool-c".into();
    high.quota.as_mut().unwrap().hourly_percentage = 90;
    let mut accounts = vec![low, high];
    let quotas = accounts.iter().map(|account| {
        (account.id.clone(), (request.model.clone(), Some(Duration::ZERO), false))
    }).collect();
    desk_rank_by_speed(&host, host.collection_override.as_ref().unwrap(), None, &mut accounts, &quotas);
    assert_eq!(accounts[0].id, "pool-c");
}

#[tokio::test]
async fn desk_speed_generation_requires_three_samples_and_weights_the_actual_window() {
    let (_root, mut host, request) = overload_fixture();
    host.collection_override.as_mut().unwrap().api_keys[0].priority_account_ids.clear();
    host.desk_pool.as_ref().unwrap().state().data.speed_dispatch = true;
    let now = Instant::now();
    {
        let mut samples = host.speed_samples.lock().unwrap();
        for id in ["pool-a", "pool-b"] {
            for _ in 0..2 {
                samples.record(id, &request.model, DeskSpeedSample::Text(100,
                    Some(DeskGeneration { tokens: 200, ms: 1000 })), now);
            }
            assert_eq!(samples.summary(id, &request.model, now).tokens_per_second, None);
            let ms = if id == "pool-a" { 4000 } else { 1000 };
            samples.record(id, &request.model, DeskSpeedSample::Text(100,
                Some(DeskGeneration { tokens: 200, ms })), now);
        }
        assert_eq!(samples.summary("pool-a", &request.model, now).tokens_per_second, Some(100.0));
        assert_eq!(samples.summary("pool-b", &request.model, now).tokens_per_second, Some(200.0));
        assert_eq!(samples.summary("pool-b", "other", now).tokens_per_second, None);
    }
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone()).await.unwrap();
    assert_eq!(preview.preference, Some("generation"));
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    assert_eq!(native_select_route(&host, &caller(), request).await.unwrap().account_id, "pool-b");
}

#[tokio::test]
async fn desk_speed_compares_relative_load_without_overriding_key_priority() {
    let (_root, mut host, request) = overload_fixture();
    let collection = host.collection_override.as_mut().unwrap();
    collection.account_concurrency_limits.insert("pool-a".into(), 2);
    collection.account_concurrency_limits.insert("pool-b".into(), 8);
    host.desk_pool.as_ref().unwrap().state().data.speed_dispatch = true;
    let fixed = native_contract::Caller { id: "fixed-a".into(), label: "A only".into() };
    let a = native_select_route(&host, &fixed, request.clone()).await.unwrap();
    let b = native_select_route(&host, &caller(), request.clone()).await.unwrap();
    let second_b = native_select_route(&host, &caller(), request.clone()).await.unwrap();
    assert_eq!((&*a.account_id, &*b.account_id, &*second_b.account_id), ("pool-a", "pool-b", "pool-b"));
    host.collection_override.as_mut().unwrap().api_keys[0].priority_account_ids.clear();
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone()).await.unwrap();
    assert_eq!(preview.preference, Some("load"));
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    assert_eq!((preview.candidates[0].active_requests, preview.candidates[0].concurrency_limit), (2, 8));
    assert_eq!((preview.candidates[1].active_requests, preview.candidates[1].concurrency_limit), (1, 2));
    assert_eq!(native_select_route(&host, &caller(), request).await.unwrap().account_id, "pool-b");
    drop((a, b, second_b));
}

#[tokio::test]
async fn desk_speed_budget_filters_each_mapping_before_previews_permits_and_trials() {
    let (_root, mut host, request) = overload_fixture();
    let model = request.model.clone();
    for (id, upstream) in [("pool-a", "priced-fixture"), ("pool-b", "unpriced-fixture")] {
        host.account_overrides.get_mut(id).unwrap().api_model_mappings.push(
            crate::models::codex::CodexApiModelMapping {
                client_model: model.clone(), upstream_model: upstream.into(),
            }
        );
    }
    let collection = host.collection_override.as_mut().unwrap();
    collection.model_pricings.push(model_pricing(
        "priced-fixture", None, codex_price(1.0, 0.5, 2.0), None, None, None,
    ));
    // Unbudgeted keys can still select the prioritized member.
    let unrestricted = native_select_route(&host, &caller(), request.clone()).await.unwrap();
    assert_eq!((unrestricted.account_id.as_str(), unrestricted.model.as_str()), ("pool-b", "unpriced-fixture"));
    drop(unrestricted);
    let collection = host.collection_override.as_mut().unwrap();
    collection.disable_cooling = false;
    collection.api_keys[0].budget.daily_limit_microusd = Some(1000);
    native_upsert_cooldown(&mut host.cooldowns.lock().unwrap(), "pool-a", "priced-fixture",
        429, Some(Duration::from_secs(20)), false, Instant::now());
    let wait = native_retry_cooldown_wait(&host, &caller(), request.clone(), Duration::from_secs(30))
        .await.unwrap().unwrap();
    assert!(wait > Duration::from_secs(15));
    host.cooldowns.lock().unwrap().clear();
    let pool = host.desk_pool.as_ref().unwrap();
    pool.move_members(&["pool-b".into()]).unwrap();
    pool.try_early(&["pool-b".into()]).unwrap();
    let preview = desk_preview_candidates(&host, caller().id, model.clone()).await.unwrap();
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].account_id, "pool-a");
    assert_eq!(preview.excluded_pricing.len(), 1);
    let denied = &preview.excluded_pricing[0];
    assert_eq!((denied.account_id.as_str(), denied.model.as_str()), ("pool-b", "unpriced-fixture"));
    let selected = native_api::execution::with_overload_trial(
        true, native_select_route(&host, &caller(), request.clone()),
    ).await.unwrap();
    assert_eq!((selected.account_id.as_str(), selected.model.as_str()), ("pool-a", "priced-fixture"));
    assert!(matches!(pool.status("pool-b"), DeskOverloadStatus::Ready { .. }));
    drop(selected);
    let mut pinned = request.clone();
    pinned.preferred_account_id = Some("pool-b".into());
    let error = native_select_route(&host, &caller(), pinned).await.err().unwrap();
    assert_eq!((error.status, error.code), (403, "budget_pricing_unavailable"));
    host.collection_override.as_mut().unwrap().model_pricings.clear();
    let error = desk_preview_candidates(&host, caller().id, model).await.err().unwrap();
    assert_eq!((error.status, error.code), (403, "budget_pricing_unavailable"));
    let error = native_select_route(&host, &caller(), request).await.err().unwrap();
    assert_eq!((error.status, error.code), (403, "budget_pricing_unavailable"));
    assert!(matches!(pool.status("pool-b"), DeskOverloadStatus::Ready { .. }));
}

#[tokio::test]
async fn desk_speed_image_budget_preserves_trial_and_ignores_unpriced_retry_sources() {
    let (_root, mut host, mut retry) = overload_fixture();
    let collection = host.collection_override.as_mut().unwrap();
    collection.disable_cooling = false;
    let priced = "gpt-image-2-priced-fixture";
    let unpriced = "gpt-image-2-unpriced-fixture";
    for (id, upstream) in [("pool-a", priced), ("pool-b", unpriced)] {
        host.account_overrides.get_mut(id).unwrap().api_model_catalog.push(upstream.into());
        collection.image_generation_account_models.insert(id.into(), upstream.into());
    }
    collection.api_keys[0].budget.limit_microusd = Some(1000);
    collection.model_pricings.push(model_pricing(
        priced, None, codex_price(1.0, 0.5, 2.0), None, None, None,
    ));
    retry.model = collection.image_generation_model.clone();
    let image = native_contract::ImageRouteRequest {
        model: Some(retry.model.clone()),
        responses_model: None,
        edit: false,
        target_account_id: None,
        force_refresh: false,
        preferred_account_id: None,
        excluded_account_ids: vec![],
    };
    native_upsert_cooldown(&mut host.cooldowns.lock().unwrap(), "pool-a", priced,
        429, Some(Duration::from_secs(20)), false, Instant::now());
    for operation in ["images.generations", "images.edits"] {
        retry.auxiliary = Some(operation.into());
        let wait = native_retry_cooldown_wait(&host, &caller(), retry.clone(), Duration::from_secs(30))
            .await.unwrap().unwrap();
        assert!(wait > Duration::from_secs(15));
    }
    host.cooldowns.lock().unwrap().clear();
    let pool = host.desk_pool.as_ref().unwrap();
    pool.move_members(&["pool-b".into()]).unwrap();
    pool.try_early(&["pool-b".into()]).unwrap();
    let selected = native_api::execution::with_overload_trial(
        true, native_image_route(&host, &caller(), image.clone()),
    ).await.unwrap();
    assert_eq!((selected.route.account_id.as_str(), selected.image_model.as_str()), ("pool-a", priced));
    drop(selected);
    let mut pinned = image.clone();
    pinned.preferred_account_id = Some("pool-b".into());
    let error = native_image_route(&host, &caller(), pinned).await.err().unwrap();
    assert_eq!((error.status, error.code), (403, "budget_pricing_unavailable"));
    host.collection_override.as_mut().unwrap().model_pricings.clear();
    let error = native_image_route(&host, &caller(), image).await.err().unwrap();
    assert_eq!((error.status, error.code), (403, "budget_pricing_unavailable"));
    let error = native_retry_cooldown_wait(&host, &caller(), retry, Duration::from_secs(30))
        .await.err().unwrap();
    assert_eq!((error.status, error.code), (403, "budget_pricing_unavailable"));
    assert!(matches!(pool.status("pool-b"), DeskOverloadStatus::Ready { .. }));
}

#[tokio::test]
async fn desk_speed_preview_exclusions_are_grant_scoped_and_do_not_consume_trials() {
    let (_root, mut host, request) = overload_fixture();
    let ids = ["paused", "revoked", "busy", "cooling", "outside", "other-model"];
    for id in ids {
        let mut member = host.account_overrides["pool-b"].clone();
        member.id = id.into();
        member.openai_api_key = Some(format!("fixture-{id}"));
        if id == "other-model" { member.api_model_catalog = vec!["unrelated-model".into()]; }
        host.account_overrides.insert(id.into(), member);
    }
    let collection = host.collection_override.as_mut().unwrap();
    collection.disable_cooling = false;
    collection.account_ids.extend(ids.into_iter().map(str::to_owned));
    collection.paused_account_ids.push("paused".into());
    let key = &mut collection.api_keys[0];
    key.inherit_account_pool = Some(false);
    key.account_ids = collection.account_ids.iter().filter(|id| *id != "outside").cloned().collect();
    host.reject_credential("revoked", "fixture-revoked");
    let pool = host.desk_pool.as_ref().unwrap();
    pool.move_members(&["busy".into(), "outside".into(), "other-model".into()]).unwrap();
    let now = Instant::now();
    {
        let mut states = host.cooldowns.lock().unwrap();
        native_mark_quota_exhausted(&mut states, "pool-a", Some(Duration::from_secs(90)), now);
        native_upsert_transient_rate_limit(&mut states, "cooling", &request.model,
            Some(Duration::from_secs(30)), now);
    }
    let preview = desk_preview_candidates(&host, caller().id, request.model.clone()).await.unwrap();
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].account_id, "pool-b");
    assert_eq!(preview.excluded_summary.as_deref(), Some("额度受限 1，满载 1，需重新授权 1，已暂停 1，冷却中 1"));
    let json = serde_json::to_string(&preview).unwrap();
    for excluded in ["outside", "other-model", "fixture-revoked", "pool-a"] {
        assert!(!json.contains(excluded));
    }
    pool.try_early(&["busy".into()]).unwrap();
    let preview = desk_preview_candidates(&host, caller().id, request.model).await.unwrap();
    assert!(preview.candidates[0].trial);
    assert_eq!(preview.preference, Some("trial"));
    assert!(!preview.excluded_summary.unwrap().contains("满载"));
    assert!(matches!(pool.status("busy"), DeskOverloadStatus::Ready { .. }));
}
