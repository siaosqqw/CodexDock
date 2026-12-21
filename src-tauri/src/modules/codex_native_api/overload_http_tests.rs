//! One logical request keeps the same owner, body and finite retry budget.
use super::super::super::{overload as capacity, server::Handle};
use super::*;
use axum::response::IntoResponse;
use futures_util::StreamExt;

struct SingleHost {
    inner: FixtureHost,
    pool: Option<[Arc<capacity::TestAdmission>; 3]>,
    revoke_on_refresh: bool,
    first_refresh_error: Option<&'static str>,
    allow_alternates: bool,
    alternates_after_refresh: bool,
    chatgpt_plan: bool,
    chatgpt: bool,
    wire_api: WireApi,
    refreshes: AtomicUsize,
    rejected: tokio::sync::Notify,
    overload_attempts: Mutex<Vec<(String, u32)>>,
    overload_outcomes: Mutex<Vec<String>>,
    official_failures: Mutex<Vec<(String, u16)>>,
}
impl Host for SingleHost {
    fn authorize<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<Caller, ServiceError>> {
        self.inner.authorize(token)
    }
    fn models<'a>(&'a self, caller: &'a Caller) -> BoxFuture<'a, Result<Value, ServiceError>> {
        self.inner.models(caller)
    }
    fn route<'a>(
        &'a self,
        caller: &'a Caller,
        mut request: RouteRequest,
    ) -> BoxFuture<'a, Result<Route, ServiceError>> {
        Box::pin(async move {
            let alternatives_allowed = self.allow_alternates
                || self.alternates_after_refresh && self.refreshes.load(Ordering::SeqCst) > 0;
            if !alternatives_allowed && request.excluded_account_ids.iter().any(|id| id == "0") {
                if let Some(guards) = &self.pool {
                    if let Some((_, wait)) = guards[0].rejections.lock().unwrap().first() {
                        return Err(ServiceError::new(
                            503,
                            "overload_pool_full",
                            "All fixture accounts are full",
                        )
                        .with_retry_after(*wait));
                    }
                }
                return Err(ServiceError::new(
                    503,
                    "no_available_account",
                    "Only one permitted account",
                ));
            }
            if request.preferred_account_id.is_some() {
                let refresh = self.refreshes.fetch_add(1, Ordering::SeqCst);
                if self.chatgpt_plan && !self.official_failures.lock().unwrap().is_empty() {
                    return Err(ServiceError::new(
                        409,
                        "account_binding_unavailable",
                        "Official route was prematurely paused before overload recovery",
                    ));
                }
                if self.revoke_on_refresh {
                    return Err(ServiceError::new(
                        403,
                        "account_not_allowed",
                        "Access revoked",
                    ));
                }
                if let Some(code) = self.first_refresh_error.filter(|_| refresh == 0) {
                    let status = if code == "account_busy" { 429 } else { 503 };
                    return Err(ServiceError::new(status, code, "Temporarily unavailable"));
                }
            }
            if !alternatives_allowed {
                request.preferred_account_id = Some("0".into());
            }
            let mut route = self.inner.route(caller, request).await?;
            if self.chatgpt_plan {
                route.chatgpt_plan = true;
                route.chatgpt = false;
                route.official_registration_id = Some("official-reg".into());
                route.continuity_account_id = Some("chatgpt_plan_official-reg".into());
            } else if self.chatgpt {
                route.chatgpt = true;
            }
            if let Some(guards) = &self.pool {
                let guard = &guards[route.account_id.parse::<usize>().unwrap()];
                if guard.trial {
                    assert!(crate::modules::codex_native_api::execution::overload_trial_allowed());
                }
                route.overload = Some(guard.clone());
            }
            route.wire_api = self.wire_api;
            Ok(route)
        })
    }
    fn observe_official_failure<'a>(
        &'a self,
        route: &'a Route,
        _model: &'a str,
        failure: &'a OfficialFallbackFailure,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.official_failures
                .lock()
                .unwrap()
                .push((route.account_id.clone(), failure.status));
        })
    }
    fn execution_policy(&self) -> BoxFuture<'_, Result<ExecutionPolicy, ServiceError>> {
        self.inner.execution_policy()
    }
    fn route_failed<'a>(
        &'a self,
        id: &'a str,
        status: u16,
        retry: Option<Duration>,
    ) -> BoxFuture<'a, ()> {
        self.inner.route_failed(id, status, retry)
    }
    fn overload_pool_exhausted<'a>(
        &'a self,
        _caller: &'a Caller,
        _request: &'a RouteRequest,
    ) -> BoxFuture<'a, Option<ServiceError>> {
        Box::pin(async move {
            let guards = self.pool.as_ref()?;
            let scope = if self.allow_alternates { 3 } else { 1 };
            guards[..scope]
                .iter()
                .all(|guard| !guard.rejections.lock().unwrap().is_empty())
                .then(|| {
                    ServiceError::new(503, "overload_pool_full", "All fixture accounts are full")
                        .with_retry_after(Some(Duration::from_secs(300)))
                })
        })
    }
    fn overload_attempt(
        &self,
        _request_id: &str,
        attempt: &super::super::super::diagnostics::DiagnosticAttempt,
    ) {
        self.overload_attempts
            .lock()
            .unwrap()
            .push((attempt.account_id.clone(), attempt.sequence));
    }
    fn overload_outcome(&self, _request_id: &str, outcome: &str, _account_id: Option<&str>) {
        self.overload_outcomes
            .lock()
            .unwrap()
            .push(outcome.to_owned());
    }
    fn record(&self, report: RequestReport) -> BoxFuture<'_, ()> {
        self.inner.record(report)
    }
}

struct Scenario {
    pool: bool,
    credential_limit: u16,
    second_429: bool,
    trial: bool,
    error: Value,
    prefix: Vec<Value>,
    retry_prefix: Option<Vec<Value>>,
    failures: usize,
    delayed: bool,
    revoke: bool,
    first_refresh_error: Option<&'static str>,
    total_timeout: Duration,
    hang_retry: bool,
    stall_first: bool,
    http_status: u16,
    status_retries: u8,
    continuous: bool,
    allow_alternates: bool,
    alternates_after_refresh: bool,
    chatgpt_plan: bool,
    chatgpt: bool,
    wire_api: WireApi,
    retry_max_delay: Option<Duration>,
}
impl Default for Scenario {
    fn default() -> Self {
        Self {
            error: overload(),
            pool: false,
            credential_limit: 0,
            second_429: false,
            trial: false,
            prefix: vec![created()],
            retry_prefix: None,
            failures: 1,
            delayed: true,
            revoke: false,
            first_refresh_error: None,
            total_timeout: Duration::from_secs(5),
            hang_retry: false,
            stall_first: false,
            http_status: 200,
            status_retries: 0,
            continuous: false,
            allow_alternates: false,
            alternates_after_refresh: false,
            chatgpt_plan: false,
            chatgpt: false,
            wire_api: WireApi::Responses,
            retry_max_delay: None,
        }
    }
}
async fn fixture(
    case: Scenario,
) -> (
    Arc<SingleHost>,
    Handle,
    tokio::task::JoinHandle<()>,
    tempfile::TempDir,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = Arc::new(SingleHost {
        inner: FixtureHost {
            base: format!("http://{}", listener.local_addr().unwrap()),
            policy: ExecutionPolicy {
                status_retries: case.status_retries,
                continuous_overload_retry: case.continuous,
                credential_retries: case.credential_limit,
                total_timeout: case.total_timeout,
                open_timeout: if case.stall_first {
                    Duration::from_secs(1)
                } else {
                    ExecutionPolicy::default().open_timeout
                },
                idle_timeout: if case.stall_first {
                    Duration::from_secs(1)
                } else {
                    ExecutionPolicy::default().idle_timeout
                },
                retry_max_delay: case
                    .retry_max_delay
                    .unwrap_or_else(|| ExecutionPolicy::default().retry_max_delay),
                ..Default::default()
            },
            failing: 0,
            before_error: vec![],
            recover_on_same: false,
            delayed_opening: 0,
            release_error: tokio::sync::Notify::new(),
            calls: Default::default(),
            requests: Mutex::new(vec![]),
            failures: Mutex::new(vec![]),
            reports: Mutex::new(vec![]),
        },
        pool: case.pool.then(|| {
            std::array::from_fn(|index| {
                Arc::new(capacity::TestAdmission {
                    trial: case.trial && index == 0,
                    ..Default::default()
                })
            })
        }),
        revoke_on_refresh: case.revoke,
        first_refresh_error: case.first_refresh_error,
        allow_alternates: case.allow_alternates,
        alternates_after_refresh: case.alternates_after_refresh,
        chatgpt_plan: case.chatgpt_plan,
        chatgpt: case.chatgpt,
        wire_api: case.wire_api,
        refreshes: AtomicUsize::new(0),
        rejected: tokio::sync::Notify::new(),
        overload_attempts: Mutex::new(Vec::new()),
        overload_outcomes: Mutex::new(Vec::new()),
        official_failures: Mutex::new(Vec::new()),
    });
    let upstream_host = host.clone();
    let app = Router::new().fallback(
        move |uri: axum::extract::OriginalUri, headers: HeaderMap, axum::Json(body): axum::Json<Value>| {
            let h = upstream_host.clone();
            let failure = case.error.clone();
            let prefix = case
                .prefix
                .iter()
                .map(|event| format!("data: {event}\n\n"))
                .collect::<String>();
            let retry_prefix = case.retry_prefix.as_ref().map(|events| events.iter().map(|event| format!("data: {event}\n\n")).collect::<String>());
            async move {
                let index: usize = uri.0.path().split('/').nth(1).unwrap().parse().unwrap();
                let attempt = h.inner.calls[index].fetch_add(1, Ordering::SeqCst);
                let prefix = if attempt > 0 { retry_prefix.unwrap_or(prefix) } else { prefix };
                h.inner.requests.lock().unwrap().push((index, headers, body));
                if index == 0 && attempt == 0 && case.stall_first {
                    if case.http_status == 200 {
                        return std::future::pending().await;
                    }
                    return Response::builder().status(case.http_status).header("retry-after", "900")
                        .body(Body::from_stream(stream::pending::<Result<Bytes, std::io::Error>>())).unwrap();
                }
                if index == 1 && case.second_429 {
                    return Response::builder().status(429).header("content-type", "application/json")
                        .header("retry-after", "720")
                        .body(Body::from(json!({"error":{"code":"rate_limit_exceeded"}}).to_string())).unwrap();
                }
                if index == 0 && attempt < case.failures && case.http_status != 200 {
                    let (content_type, body) = match &failure {
                        Value::String(text) => ("text/html", text.clone()),
                        Value::Null => ("text/plain", String::new()),
                        _ => ("application/json", failure.to_string()),
                    };
                    return Response::builder().status(case.http_status).header("content-type", content_type)
                        .body(Body::from(body)).unwrap();
                }
                if case.wire_api != WireApi::Responses {
                    if case.pool && index == 0 && attempt < case.failures {
                        return axum::Json(failure).into_response();
                    }
                    let body = match case.wire_api {
                        WireApi::Chat => json!({"id":"chat_fixture","object":"chat.completion","model":"model",
                            "choices":[{"index":0,"message":{"role":"assistant","content":"recovered"},"finish_reason":"stop"}]}),
                        WireApi::Anthropic => json!({"id":"msg_fixture","type":"message","role":"assistant",
                            "model":"model","content":[{"type":"text","text":"recovered"}],"stop_reason":"end_turn",
                            "usage":{"input_tokens":1,"output_tokens":1}}),
                        WireApi::Responses => unreachable!(),
                    };
                    return axum::Json(body).into_response();
                }
                let (prefix, tail) = if index == 0 && attempt < case.failures {
                    (prefix, format!("data: {failure}\n\n"))
                } else {
                    let mut started = created();
                    if index > 0 { started["response"]["id"] = json!(format!("account-{index}-response")); }
                    (
                        format!("data: {started}\n\n"),
                        format!("data: {}\n\n", completed()),
                    )
                };
                let chunks =
                    stream::once(async move { Ok::<_, std::io::Error>(Bytes::from(prefix)) })
                        .chain(stream::once(async move {
                            if case.hang_retry && attempt > 0 {
                                std::future::pending::<()>().await;
                            }
                            if case.delayed {
                                tokio::time::sleep(Duration::from_millis(400)).await;
                            }
                            h.rejected.notify_one();
                            Ok::<_, std::io::Error>(Bytes::from(tail))
                        }));
                Response::builder()
                    .header("content-type", "text/event-stream")
                    .body(Body::from_stream(chunks))
                    .unwrap()
            }
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let temp = tempfile::tempdir().unwrap();
    let handle = start(
        "127.0.0.1:0".parse().unwrap(),
        host.clone(),
        temp.path().join("identity.sqlite"),
        Options::default(),
    )
    .await
    .unwrap();
    (host, handle, server, temp)
}
fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}
fn input(streaming: bool) -> Value {
    json!({"model":"model","stream":streaming,
        "instructions":"private sizing instructions", "tools":[],
        "input":[{"role":"user","content":"private sizing input 中文"}]})
}

#[tokio::test]
async fn single_account_capacity_recovers_before_and_after_metadata_visibility() {
    for streaming in [false, true] {
        for delayed in [false, true] {
            let (host, mut handle, task, _temp) = fixture(Scenario {
                delayed,
                ..Default::default()
            })
            .await;
            let body = input(streaming);
            let request = client()
                .post(format!("http://{}/v1/responses", handle.addr))
                .bearer_auth("fixture");
            let request = if delayed {
                use std::io::Write;
                let mut encoder =
                    flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                encoder
                    .write_all(&serde_json::to_vec(&body).unwrap())
                    .unwrap();
                request
                    .header("content-type", "application/json")
                    .header("content-encoding", "gzip")
                    .body(encoder.finish().unwrap())
            } else {
                request.json(&body)
            };
            let response = request.send().await.unwrap();
            assert_eq!(response.status().as_u16(), 200);
            let text = response.text().await.unwrap();
            assert!(text.contains("completed"), "{text}");
            assert!(!text.contains("server_is_overloaded"), "{text}");
            handle.shutdown(Duration::from_secs(2)).await.unwrap();
            task.abort();
            assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 2);
            assert_eq!(host.refreshes.load(Ordering::SeqCst), 1);
            let sent = host.inner.requests.lock().unwrap();
            assert_eq!(
                sent[0].2, sent[1].2,
                "same-owner request body must be retained verbatim"
            );
            assert!(sent
                .iter()
                .all(|attempt| !attempt.1.contains_key("session-id")));
            let reports = host.inner.reports.lock().unwrap();
            assert_eq!(reports.len(), 1);
            assert!(reports[0].success);
            let context = reports[0].diagnostics.as_ref().unwrap();
            assert_eq!(context.attempts.len(), 2);
            assert_eq!(
                context.attempts[0].upstream_request_bytes,
                Some(serde_json::to_vec(&sent[0].2).unwrap().len() as u64)
            );
            assert_eq!(
                context.attempts[0].upstream_request_bytes,
                context.attempts[1].upstream_request_bytes
            );
            assert!(context.payloads.is_empty());
            assert_eq!(
                context.attempts[0]
                    .request_size
                    .as_ref()
                    .unwrap()
                    .total_bytes,
                serde_json::to_vec(&body).unwrap().len() as u64
            );
            assert_eq!(
                context.attempts[1].overload_retry.as_ref().unwrap().retry,
                1
            );
            assert!(!serde_json::to_string(context)
                .unwrap()
                .contains("private sizing"));
        }
    }
}

#[tokio::test]
async fn capacity_exhaustion_keeps_error_and_never_restarts_budget_after_metadata() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        failures: usize::MAX,
        total_timeout: Duration::from_secs(12),
        ..Default::default()
    })
    .await;
    let text = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(true))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(text.contains("server_is_overloaded"), "{text}");
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    assert_eq!(
        host.inner.calls[0].load(Ordering::SeqCst),
        1 + usize::from(capacity::MAX_RETRIES)
    );
    assert_eq!(host.inner.reports.lock().unwrap().len(), 1);
    assert!(!host.inner.reports.lock().unwrap()[0].success);
}

#[tokio::test]
async fn capacity_does_not_replay_execution_input_faults_long_retry_after_or_revoked_access() {
    let mut cases = Vec::new();
    for kind in [
        "response.output_text.delta",
        "response.reasoning_text.delta",
        "response.function_call_arguments.delta",
    ] {
        cases.push(Scenario {
            prefix: vec![created(), json!({"type":kind,"delta":"executed"})],
            ..Default::default()
        });
    }
    cases.push(Scenario { error: json!({"type":"error","error":{"code":"context_length_exceeded","type":"service_unavailable_error"}}), ..Default::default() });
    cases.push(Scenario {
        error: json!({"type":"error","retry_after":30,"error":{"code":"queue_full"}}),
        ..Default::default()
    });
    cases.push(Scenario { error: json!({"type":"error","error":{"code":"quota_exceeded","type":"service_unavailable_error"}}), ..Default::default() });
    for continuous in [false, true] {
        cases.push(Scenario {
            revoke: true,
            continuous,
            ..Default::default()
        });
    }
    cases.push(Scenario {
        total_timeout: Duration::from_millis(600),
        ..Default::default()
    });
    for case in cases {
        let (host, mut handle, task, _temp) = fixture(case).await;
        let _ = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(true))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 1);
        assert_eq!(host.inner.reports.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn disconnect_during_capacity_backoff_stops_upstream_retries() {
    let (host, mut handle, task, _temp) = fixture(Scenario::default()).await;
    let mut response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(true))
        .send()
        .await
        .unwrap();
    let first = response.chunk().await.unwrap().unwrap();
    assert!(String::from_utf8_lossy(&first).contains("response.created"));
    tokio::time::timeout(Duration::from_secs(1), host.rejected.notified())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    drop(response);
    tokio::time::sleep(Duration::from_millis(700)).await;
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 1);
}

#[test]
fn capacity_aliases_are_explicit_and_input_faults_take_precedence() {
    for code in [
        "server_is_overloaded",
        "server_overloaded",
        "model_at_capacity",
        "model_is_at_capacity",
        "flex_unavailable",
        "queue_full",
        "service_unavailable_error",
        "server_error",
        "service_unavailable",
        "temporarily_unavailable",
        "bad_gateway",
        "gateway_timeout",
        "upstream_unavailable",
    ] {
        for wrapper in ["error", "response.failed", "response.error"] {
            let event = if wrapper == "response.failed" {
                json!({"type":wrapper,"response":{"error":{"code":code}}})
            } else {
                json!({"type":wrapper,"error":{"code":code}})
            };
            assert_eq!(
                rejection(&event).unwrap().0,
                if super::super::super::transient_rate_limit::applies(&event) {
                    429
                } else {
                    503
                },
                "{event}"
            );
        }
        let event = json!({"type":"error","error":{"code":code,"type":"invalid_request_error","message":"Context length exceeded"}});
        assert!(rejection(&event).is_none());
    }
    let mut budget = capacity::Budget::default();
    budget.retries = 2;
    budget.started = Some(tokio::time::Instant::now());
    assert!(budget
        .deadline(super::super::super::deadline::Deadline::NONE)
        .instant()
        .is_some());
}

#[tokio::test]
async fn capacity_recovery_window_bounds_a_stalled_retry_with_no_total_request_limit() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        total_timeout: Duration::ZERO,
        hang_retry: true,
        ..Default::default()
    })
    .await;
    let started = tokio::time::Instant::now();
    let response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(true))
        .send()
        .await
        .unwrap();
    let text = tokio::time::timeout(
        capacity::RECOVERY_WINDOW + Duration::from_secs(3),
        response.text(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(text.contains("upstream_total_timeout"), "{text}");
    assert!(started.elapsed() < capacity::RECOVERY_WINDOW + Duration::from_secs(3));
    assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 2);
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
}

#[tokio::test]
async fn shutdown_interrupts_capacity_backoff_without_another_send() {
    let (host, mut handle, task, _temp) = fixture(Scenario::default()).await;
    let response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(true))
        .send()
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), host.rejected.notified())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    handle.shutdown(Duration::from_secs(1)).await.unwrap();
    drop(response);
    task.abort();
    assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 1);
}

#[path = "overload_safety_tests.rs"]
mod safety_tests;

#[tokio::test]
async fn continuous_capacity_hides_rejections_and_counts_every_upstream_attempt() {
    for (status, error) in [
        (200, overload()),
        (503, overload()),
        (
            429,
            json!({"error":{"code":"model_at_capacity","type":"rate_limit_error",
            "message":"Selected model is at capacity. Please try a different model."}}),
        ),
    ] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            continuous: true,
            failures: 4,
            http_status: status,
            error,
            delayed: false,
            retry_max_delay: Some(Duration::from_millis(30)),
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(true))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let text = response.text().await.unwrap();
        assert!(text.contains("completed"), "{text}");
        assert!(
            !text.contains("server_is_overloaded") && !text.contains("model_at_capacity"),
            "{text}"
        );
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 5);
        assert_eq!(
            *host.overload_attempts.lock().unwrap(),
            (1..=4)
                .map(|number| ("0".to_owned(), number))
                .collect::<Vec<_>>()
        );
        assert_eq!(*host.overload_outcomes.lock().unwrap(), ["recovered"]);
    }
}

#[tokio::test]
async fn continuous_capacity_cancels_backoff_when_client_disconnects() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        continuous: true,
        failures: usize::MAX,
        ..Default::default()
    })
    .await;
    let mut response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(true))
        .send()
        .await
        .unwrap();
    assert!(response.chunk().await.unwrap().is_some());
    tokio::time::timeout(Duration::from_secs(1), host.rejected.notified())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    drop(response);
    tokio::time::sleep(Duration::from_millis(700)).await;
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 1);
    assert_eq!(*host.overload_outcomes.lock().unwrap(), ["cancelled"]);
}

#[tokio::test]
async fn continuous_capacity_reselects_the_same_owner_after_temporary_contention() {
    for code in ["account_busy", "account_cooling"] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            continuous: true,
            first_refresh_error: Some(code),
            http_status: 503,
            delayed: false,
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(true))
            .send()
            .await
            .unwrap();
        let text = response.text().await.unwrap();
        assert!(text.contains("completed") && !text.contains(code), "{text}");
        assert_eq!(host.refreshes.load(Ordering::SeqCst), 2);
        let sent = host.inner.requests.lock().unwrap().clone();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0].0, sent[1].0);
        assert_eq!(sent[0].2, sent[1].2);
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
    }
}

#[tokio::test]
async fn continuous_capacity_recovers_large_echoed_handshake_and_compact_requests() {
    let echoed_instructions = "I".repeat(40 * 1024);
    let mut large_created = created();
    large_created["response"]["instructions"] = json!(echoed_instructions);
    let mut large_in_progress = json!({"type":"response.in_progress","response":{"id":"r1","status":"in_progress","output":[],"usage":{"output_tokens":0}}});
    large_in_progress["response"]["instructions"] = json!(echoed_instructions);
    let mut large_failure = overload();
    large_failure["response"]["instructions"] = json!(echoed_instructions);
    for delayed in [false, true] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            continuous: true,
            delayed,
            prefix: vec![large_created.clone(), large_in_progress.clone()],
            error: large_failure.clone(),
            ..Default::default()
        })
        .await;
        let mut body = input(true);
        body["input"] = json!([{"role":"user","content":"H".repeat(96 * 1024)}]);
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let text = response.text().await.unwrap();
        assert!(
            text.contains("completed") && !text.contains("server_is_overloaded"),
            "{text}"
        );
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 2);
    }
    let (host, mut handle, task, _temp) = fixture(Scenario {
        continuous: true,
        http_status: 503,
        delayed: false,
        ..Default::default()
    })
    .await;
    let compact_response = client()
        .post(format!("http://{}/v1/responses/compact", handle.addr))
        .bearer_auth("fixture")
        .json(&json!({"model":"model","input":[{"role":"user","content":"H".repeat(96 * 1024)}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(compact_response.status(), 200);
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn continuous_capacity_recovers_chatgpt_plan_http_and_sse_overloads() {
    for (http_status, delayed, streaming) in [
        (503, false, false),
        (503, false, true),
        (200, false, true),
        (200, true, true),
    ] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            continuous: true,
            chatgpt_plan: true,
            http_status,
            delayed,
            failures: 2,
            prefix: vec![
                json!({"type":"responsesapi.timing","timing":{"ms":1}}),
                created(),
            ],
            total_timeout: Duration::from_secs(10),
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(streaming))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let text = response.text().await.unwrap();
        assert!(
            text.contains("completed") && !text.contains("server_is_overloaded"),
            "status={http_status} delayed={delayed} streaming={streaming}: {text}"
        );
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 3);
        assert!(host.official_failures.lock().unwrap().is_empty());
        assert_eq!(*host.overload_outcomes.lock().unwrap(), ["recovered"]);
    }
}

#[tokio::test]
async fn bounded_gateway_errors_recover_across_protocols_and_compact() {
    for (http_status, error, wire_api, chatgpt_plan, endpoint) in [
        (
            502,
            json!("<html>Bad Gateway</html>"),
            WireApi::Chat,
            false,
            "responses",
        ),
        (503, Value::Null, WireApi::Anthropic, false, "responses"),
        (
            504,
            json!({"error":{"type":"server_error"}}),
            WireApi::Responses,
            false,
            "responses/compact",
        ),
        (503, Value::Null, WireApi::Responses, true, "responses"),
        (200, overload(), WireApi::Responses, true, "responses"),
    ] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            http_status,
            error,
            wire_api,
            chatgpt_plan,
            delayed: http_status == 200,
            failures: 2,
            retry_max_delay: Some(Duration::from_millis(20)),
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/{endpoint}", handle.addr))
            .bearer_auth("fixture")
            .json(&input(false))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, 200, "{http_status} {wire_api:?} {endpoint}: {body}");
        assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 3, "{body}");
        assert!(host.official_failures.lock().unwrap().is_empty());
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
    }
}

#[tokio::test]
async fn continuous_capacity_recovers_after_responsesapi_and_subscription_usage_metadata() {
    for streaming in [false, true] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            continuous: true,
            chatgpt: true,
            delayed: true,
            failures: 2,
            prefix: vec![
                json!({"type":"responsesapi.timing","private_marker":"timing"}),
                json!({"type":"response.subscription_usage","private_marker":"billing"}),
                created(),
                json!({"type":"response.in_progress","response":{"id":"temporary","status":"in_progress"}}),
            ],
            total_timeout: Duration::from_secs(10),
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(streaming))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let text = response.text().await.unwrap();
        assert!(
            text.contains("completed")
                && !text.contains("server_is_overloaded")
                && !text.contains("private_marker"),
            "streaming={streaming}: {text}"
        );
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        assert_eq!(host.inner.calls[0].load(Ordering::SeqCst), 3);
        assert_eq!(*host.overload_outcomes.lock().unwrap(), ["recovered"]);
    }
}

#[tokio::test]
async fn overload_pool_rotates_twice_without_status_backoff_or_duplicate_output() {
    for (http_status, delayed) in [(503, false), (200, false), (200, true)] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            pool: true,
            second_429: true,
            http_status,
            delayed,
            allow_alternates: true,
            status_retries: 3,
            continuous: true,
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(true))
            .send()
            .await
            .unwrap();
        let text = response.text().await.unwrap();
        assert_eq!(
            text.matches(r#""type":"response.completed""#).count(),
            1,
            "{text}"
        );
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        let guards = host.pool.as_ref().unwrap();
        let order: Vec<_> = host
            .inner
            .requests
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.0)
            .collect();
        assert_eq!(order, [0, 1, 2]);
        assert_eq!(*guards[0].rejections.lock().unwrap(), [("overload", None)]);
        assert_eq!(
            *guards[1].rejections.lock().unwrap(),
            [("rateLimit", Some(Duration::from_secs(720)))]
        );
        assert_eq!(*guards[2].outcomes.lock().unwrap(), [(200, true)]);
        assert!(host.inner.failures.lock().unwrap().is_empty());
        let reports = host.inner.reports.lock().unwrap();
        let attempts = &reports[0].diagnostics.as_ref().unwrap().attempts;
        assert_eq!(attempts.len(), 3);
        assert!(attempts[1..]
            .iter()
            .all(|a| a.overload_retry.as_ref().is_some_and(|r| r.wait_ms == 0)));
        assert!(attempts[0].overload_detected && attempts[1].overload_detected);
        assert!(!attempts[2].overload_detected);
        assert!(attempts.iter().all(|a| a.switch_blocked_reason.is_none()));
    }
}

#[tokio::test]
async fn overload_pool_replays_verified_inline_history_without_owner_tokens() {
    for (http_status, delayed) in [(503, false), (200, true)] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            pool: true,
            trial: true,
            allow_alternates: true,
            second_429: true,
            http_status,
            delayed,
            status_retries: 3,
            ..Default::default()
        })
        .await;
        let mut body = input(true);
        body["input"] = json!([
            {"role":"user","content":"read"},
            {"type":"reasoning","id":"rs_1","encrypted_content":"opaque","summary":[]},
            {"type":"function_call","name":"read","call_id":"c1","arguments":"{}",
                "encrypted_function_args":["arg"]},
            {"type":"function_call_output","call_id":"c1","output":[
                {"type":"encrypted_content","encrypted_content":"result"}]},
            {"role":"user","content":"continue"}
        ]);
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .header("x-codex-turn-state", "old-route")
            .json(&body)
            .send()
            .await
            .unwrap();
        let text = response.text().await.unwrap();
        assert_eq!(
            text.matches(r#""type":"response.completed""#).count(),
            1,
            "{text}"
        );
        assert!(
            !text.contains("overloaded") && !text.contains("rate_limit_exceeded"),
            "{text}"
        );
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        let sent = host.inner.requests.lock().unwrap();
        assert_eq!(
            sent.iter().map(|request| request.0).collect::<Vec<_>>(),
            [0, 1, 2]
        );
        for (_, headers, retry) in &sent[1..] {
            assert!(!headers.contains_key("x-codex-turn-state"));
            assert_eq!(retry["input"], sent[0].2["input"]);
            assert_eq!(retry["input"][1]["encrypted_content"], "opaque");
            assert_eq!(
                retry["input"][3]["output"][0]["encrypted_content"],
                "result"
            );
        }
    }
}

#[tokio::test]
async fn overload_pool_fails_fast_when_only_one_account_is_allowed() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        pool: true,
        http_status: 503,
        delayed: false,
        status_retries: 3,
        error: json!({"error":{"code":"queue_full"},"retry_after":800}),
        ..Default::default()
    })
    .await;
    let response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(false))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    assert_eq!(response.headers()["retry-after"], "800");
    let text = response.text().await.unwrap();
    assert!(text.contains("overload_pool_full"), "{text}");
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    assert_eq!(host.inner.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn overload_pool_trial_failure_does_not_wait_or_reuse_the_same_account() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        pool: true,
        trial: true,
        http_status: 502,
        delayed: false,
        allow_alternates: true,
        error: json!({"error":{"code":"bad_gateway"},"retry_after":900}),
        status_retries: 3,
        ..Default::default()
    })
    .await;
    let response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(false))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response.text().await.unwrap().contains("completed"));
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    let guards = host.pool.as_ref().unwrap();
    assert_eq!(*guards[0].outcomes.lock().unwrap(), [(502, false)]);
    assert_eq!(
        *guards[0].rejections.lock().unwrap(),
        [("trialFailed", Some(Duration::from_secs(900)))]
    );
    assert_eq!(*guards[1].outcomes.lock().unwrap(), [(200, true)]);
}

#[tokio::test]
async fn overload_pool_trial_open_timeout_switches_to_healthy_text_source() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        pool: true,
        trial: true,
        stall_first: true,
        delayed: false,
        allow_alternates: true,
        ..Default::default()
    })
    .await;
    let response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(false))
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body = response.text().await.unwrap();
    assert_eq!(status, 200, "{body}");
    assert!(body.contains("completed"));
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    let guards = host.pool.as_ref().unwrap();
    assert_eq!(
        *guards[0].rejections.lock().unwrap(),
        [("trialTimeout", None)]
    );
    assert_eq!(*guards[1].outcomes.lock().unwrap(), [(200, true)]);
    assert_eq!(host.inner.requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn overload_pool_trial_obeys_retry_after_when_error_body_stalls() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        pool: true,
        trial: true,
        http_status: 429,
        stall_first: true,
        ..Default::default()
    })
    .await;
    let response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(false))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    let _ = response.bytes().await.unwrap();
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    let guards = host.pool.as_ref().unwrap();
    assert_eq!(
        *guards[0].rejections.lock().unwrap(),
        [("trialFailed", Some(Duration::from_secs(900)))]
    );
}

#[tokio::test]
async fn overload_pool_upstream_504_is_not_a_local_trial_timeout() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        pool: true,
        trial: true,
        http_status: 504,
        delayed: false,
        allow_alternates: true,
        error: json!({"error":{"code":"upstream_connect_timeout"}}),
        ..Default::default()
    })
    .await;
    let response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(false))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response.text().await.unwrap().contains("completed"));
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    let guards = host.pool.as_ref().unwrap();
    assert_eq!(*guards[0].outcomes.lock().unwrap(), [(504, false)]);
    assert!(guards[0].rejections.lock().unwrap().is_empty());
    assert_eq!(*guards[1].outcomes.lock().unwrap(), [(200, true)]);
}

#[tokio::test]
async fn overload_pool_isolates_after_execution_without_replaying_tools_or_text() {
    for kind in [
        "response.output_text.delta",
        "response.function_call_arguments.delta",
    ] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            pool: true,
            prefix: vec![created(), json!({"type":kind,"delta":"already-executed"})],
            delayed: false,
            allow_alternates: true,
            status_retries: 3,
            ..Default::default()
        })
        .await;
        let _ = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(true))
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        assert_eq!(host.inner.requests.lock().unwrap().len(), 1);
        assert_eq!(
            host.pool.as_ref().unwrap()[0]
                .rejections
                .lock()
                .unwrap()
                .len(),
            1
        );
    }
}

#[tokio::test]
async fn overload_pool_trial_waits_for_the_terminal_frame_and_does_not_recover_on_cancel() {
    let (host, mut handle, task, _temp) = fixture(Scenario {
        pool: true,
        trial: true,
        failures: 0,
        delayed: true,
        ..Default::default()
    })
    .await;
    let mut response = client()
        .post(format!("http://{}/v1/responses", handle.addr))
        .bearer_auth("fixture")
        .json(&input(true))
        .send()
        .await
        .unwrap();
    let first = response.chunk().await.unwrap().unwrap();
    assert!(String::from_utf8_lossy(&first).contains("response.created"));
    let guard = &host.pool.as_ref().unwrap()[0];
    assert!(guard.outcomes.lock().unwrap().is_empty());
    drop(response);
    tokio::time::timeout(Duration::from_secs(2), async {
        while guard.outcomes.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    handle.shutdown(Duration::from_secs(2)).await.unwrap();
    task.abort();
    assert_eq!(*guard.outcomes.lock().unwrap(), [(499, false)]);
}

#[tokio::test]
async fn overload_pool_rejects_unsafe_replay_without_hiding_the_original_failure() {
    for fragment in [
        json!({"input":[{"type":"function_call_output","call_id":"orphan","output":"ok"}]}),
        json!({"input":[{"role":"user","content":"hello","signature":"owner-bound"}]}),
        json!({"input":[{"role":"user","content":"hello","encrypted_function_args":["opaque"]}]}),
        json!({"input":[{"role":"user","content":"hello","encrypted_content":"unknown"}]}),
        json!({"input":[{"type":"reasoning","encrypted_content":"opaque","summary":[],"signature":"owner"}]}),
        json!({"input":[{"type":"reasoning","encrypted_content":"opaque","summary":[],"extra":{"encrypted_content":"unknown"}}]}),
        json!({"input":[{"type":"reasoning","encrypted_content":"opaque","summary":[]},
            {"type":"function_call_output","call_id":"orphan","output":"ok"}]}),
        json!({"conversation_id":"owner-bound"}),
    ] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            pool: true,
            http_status: 503,
            delayed: false,
            allow_alternates: true,
            status_retries: 3,
            ..Default::default()
        })
        .await;
        let mut body = input(false);
        body.as_object_mut()
            .unwrap()
            .extend(fragment.as_object().unwrap().clone());
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&body)
            .send()
            .await
            .unwrap();
        let status = response.status();
        let text = response.text().await.unwrap();
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        let sent = host.inner.requests.lock().unwrap();
        if sent.is_empty() {
            assert!(status.is_client_error(), "{fragment} {status} {text}");
        } else {
            assert_eq!(sent.len(), 1, "{fragment} {status} {text}");
            assert_eq!(status, 503, "{fragment} {text}");
            assert!(text.contains("server_is_overloaded"), "{fragment} {text}");
            assert_eq!(
                host.pool.as_ref().unwrap()[0]
                    .rejections
                    .lock()
                    .unwrap()
                    .len(),
                1
            );
        }
    }
}

#[tokio::test]
async fn overload_pool_credential_limit_distinguishes_full_from_budget_exhaustion() {
    for (allow_alternates, limit) in [(false, 1), (true, 1), (true, 2)] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            pool: true,
            credential_limit: limit,
            second_429: true,
            http_status: 503,
            delayed: false,
            allow_alternates,
            status_retries: 3,
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(false))
            .send()
            .await
            .unwrap();
        let text = response.text().await.unwrap();
        assert_eq!(
            text.contains("overload_pool_full"),
            !allow_alternates,
            "{text}"
        );
        if allow_alternates {
            let code = if limit == 1 {
                "server_is_overloaded"
            } else {
                "rate_limit_exceeded"
            };
            assert!(text.contains(code), "{text}");
        }
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        assert_eq!(
            host.inner.requests.lock().unwrap().len(),
            usize::from(limit)
        );
        let reports = host.inner.reports.lock().unwrap();
        let last = reports[0]
            .diagnostics
            .as_ref()
            .unwrap()
            .attempts
            .last()
            .unwrap();
        assert_eq!(
            last.switch_blocked_reason.as_deref(),
            Some(if allow_alternates {
                "retry_limit"
            } else {
                "pool_full"
            })
        );
    }
}

#[tokio::test]
async fn overload_pool_handles_plaintext_and_converted_json_before_output() {
    for (wire_api, http_status, error) in [
        (
            WireApi::Responses,
            503,
            json!("The server is overloaded. Please retry later."),
        ),
        (WireApi::Chat, 200, json!({"error":{"code":"queue_full"}})),
        (
            WireApi::Anthropic,
            200,
            json!({"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}),
        ),
    ] {
        let (host, mut handle, task, _temp) = fixture(Scenario {
            pool: true,
            wire_api,
            http_status,
            error,
            delayed: false,
            allow_alternates: true,
            status_retries: 3,
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(false))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let text = response.text().await.unwrap();
        assert_eq!(status, 200, "{wire_api:?} {text}");
        assert!(text.contains("completed"), "{wire_api:?} {text}");
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        let order: Vec<_> = host
            .inner
            .requests
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.0)
            .collect();
        assert_eq!(order, [0, 1], "{wire_api:?}");
        assert_eq!(
            *host.pool.as_ref().unwrap()[0].rejections.lock().unwrap(),
            [("overload", None)]
        );
    }
}

#[tokio::test]
async fn overload_pool_does_not_replay_converted_output_or_match_assistant_text() {
    for (wire_api, pool, http_status, value) in [
        (
            WireApi::Chat,
            true,
            200,
            json!({"choices":[{"message":{"role":"assistant","content":"The server is overloaded"},"finish_reason":"stop"}]}),
        ),
        (
            WireApi::Chat,
            true,
            200,
            json!({"choices":[{"message":{"role":"assistant","tool_calls":[{"id":"executed"}]}}],"error":{"code":"queue_full"}}),
        ),
        (
            WireApi::Chat,
            false,
            503,
            json!({"choices":[{"message":{"role":"assistant","tool_calls":[{"id":"executed"}]}}],"error":{"code":"queue_full"}}),
        ),
        (
            WireApi::Anthropic,
            true,
            200,
            json!({"type":"message","content":[{"type":"tool_use","id":"executed"}],"error":{"type":"overloaded_error"}}),
        ),
    ] {
        let success = value.get("error").is_none();
        let (host, mut handle, task, _temp) = fixture(Scenario {
            pool,
            http_status,
            wire_api,
            error: value,
            delayed: false,
            allow_alternates: true,
            status_retries: 3,
            ..Default::default()
        })
        .await;
        let response = client()
            .post(format!("http://{}/v1/responses", handle.addr))
            .bearer_auth("fixture")
            .json(&input(false))
            .send()
            .await
            .unwrap();
        let status = response.status();
        let text = response.text().await.unwrap();
        handle.shutdown(Duration::from_secs(2)).await.unwrap();
        task.abort();
        assert_eq!(
            host.inner.requests.lock().unwrap().len(),
            1,
            "{wire_api:?} {text}"
        );
        if success {
            assert_eq!(status, 200, "{text}");
            assert!(text.contains("The server is overloaded"), "{text}");
            assert!(host.pool.as_ref().unwrap()[0]
                .rejections
                .lock()
                .unwrap()
                .is_empty());
        }
    }
}
