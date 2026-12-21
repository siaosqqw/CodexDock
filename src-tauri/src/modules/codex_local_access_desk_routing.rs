// Speed evidence belongs to a running gateway and a concrete upstream model.
// Bound the cache even when a provider accepts arbitrary model names.
const DESK_SPEED_WINDOW: Duration = Duration::from_secs(15 * 60);
const DESK_DEMOTION_WINDOW: Duration = Duration::from_secs(5 * 60);
const DESK_SLOW_TEXT_MS: u64 = 8_000;
const DESK_SPEED_HISTORY: usize = 12;
const DESK_SPEED_ROUTES: usize = 2048;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DeskGeneration {
    tokens: u64,
    ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DeskSpeedSample {
    Text(u64, Option<DeskGeneration>),
    Completed,
    Overloaded,
    Failed,
}

#[derive(Default)]
struct DeskSpeedSamples {
    routes: HashMap<(String, String), std::collections::VecDeque<(Instant, DeskSpeedSample)>>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskSpeedSummary {
    samples: usize,
    median_ms: Option<u64>,
    generation_samples: usize,
    tokens_per_second: Option<f64>,
    recent_failures: usize,
    recent_slow: usize,
    score: Option<u8>,
    success_rate: Option<u8>,
    overloads: usize,
    #[serde(skip)]
    observations: usize,
    #[serde(skip)]
    slow: usize,
    #[serde(skip)]
    slow_until: Option<Instant>,
}

impl DeskSpeedSummary {
    fn demoted(&self) -> bool {
        self.recent_failures + self.recent_slow >= 2
    }
}

impl DeskSpeedSamples {
    fn record(&mut self, account: &str, model: &str, sample: DeskSpeedSample, at: Instant) {
        let key = (account.to_owned(), model.to_owned());
        if self.routes.len() >= DESK_SPEED_ROUTES && !self.routes.contains_key(&key) {
            if let Some(oldest) = self
                .routes
                .iter()
                .min_by_key(|(_, samples)| samples.front().map(|(when, _)| *when))
                .map(|(key, _)| key.clone())
            {
                self.routes.remove(&oldest);
            }
        }
        let samples = self.routes.entry(key).or_default();
        samples.push_front((at, sample));
        samples.truncate(DESK_SPEED_HISTORY);
    }

    fn summary(&self, account: &str, model: &str, now: Instant) -> DeskSpeedSummary {
        let samples = self.routes.get(&(account.to_owned(), model.to_owned()));
        desk_speed_summary(samples.into_iter().flatten().copied(), now)
    }

    fn account_summary(&self, account: &CodexAccount, model: &str, now: Instant) -> DeskSpeedSummary {
        let Some(ids) = &account.desk_quota_members else {
            return self.summary(&account.id, model, now);
        };
        // Two keys may have access to different cards of the same account.
        // Limit their combined evidence to the same history as a single card.
        let mut samples: Vec<_> = ids.iter()
            .filter_map(|id| self.routes.get(&(id.clone(), model.to_owned())))
            .flatten()
            .copied()
            .collect();
        samples.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
        desk_speed_summary(samples.into_iter().take(DESK_SPEED_HISTORY), now)
    }
}

fn desk_speed_summary(
    samples: impl Iterator<Item = (Instant, DeskSpeedSample)>,
    now: Instant,
) -> DeskSpeedSummary {
    let mut summary = DeskSpeedSummary::default();
    let mut times = Vec::new();
    let mut successes = 0;
    let mut output_tokens = 0_u128;
    let mut generation_ms = 0_u128;
    let mut latest_text = None;
    for (at, sample) in samples {
        let age = now.saturating_duration_since(at);
        if age >= DESK_SPEED_WINDOW {
            continue;
        }
        summary.observations += 1;
        match sample {
            DeskSpeedSample::Text(ms, generation) => {
                if let Some(generation) = generation {
                    summary.generation_samples += 1;
                    output_tokens += u128::from(generation.tokens);
                    generation_ms += u128::from(generation.ms);
                }
                successes += 1;
                times.push(ms);
                let newest = *latest_text.get_or_insert(at);
                if ms >= DESK_SLOW_TEXT_MS {
                    summary.slow += 1;
                    summary.recent_slow += usize::from(age < DESK_DEMOTION_WINDOW);
                    // Only comparable first-text samples can establish or
                    // break a streak. Large and high-effort turns are untimed.
                    if times.len() == 3 && summary.slow == 3
                        && newest.saturating_duration_since(at) < DESK_DEMOTION_WINDOW
                        && now.saturating_duration_since(newest) < DESK_DEMOTION_WINDOW
                    {
                        summary.slow_until = Some(newest + DESK_DEMOTION_WINDOW);
                    }
                }
            }
            DeskSpeedSample::Completed => successes += 1,
            DeskSpeedSample::Failed | DeskSpeedSample::Overloaded => {
                summary.overloads += usize::from(sample == DeskSpeedSample::Overloaded);
                summary.recent_failures += usize::from(age < DESK_DEMOTION_WINDOW);
            }
        }
    }
    if summary.observations == 0 {
        return summary;
    }
    times.sort_unstable();
    summary.samples = times.len();
    if !times.is_empty() {
        let mid = times.len() / 2;
        summary.median_ms = Some(times[(times.len() - 1) / 2].midpoint(times[mid]));
    }
    if summary.generation_samples >= 3 {
        summary.tokens_per_second = Some(output_tokens as f64 * 1000.0 / generation_ms as f64);
    }
    let count = summary.observations as f64;
    let success_rate = successes as f64 * 100.0 / count;
    summary.success_rate = Some(success_rate.round() as u8);
    if summary.observations >= 3 {
        // No clock is preferable to charging a retry winner for another
        // account's latency. Only observed first text contributes this penalty.
        let slow = summary.median_ms.map_or(0.0, |ms| {
            ms.saturating_sub(500).min(7500) as f64 / 7500.0
        });
        let penalty = 0.2 * (slow + summary.overloads as f64 / count);
        summary.score = Some((success_rate * (1.0 - penalty)).round() as u8);
    }
    summary
}

fn desk_record_health(
    host: &NativeHostBridge,
    report: &native_contract::RequestReport,
    usage: Option<&UsageCapture>,
) {
    let Some(context) = report.diagnostics.as_ref() else { return };
    if context.attempts_truncated || context.upstream_request_scoped {
        return;
    }
    let now = Instant::now();
    let mut samples = host.speed_samples.lock().expect("speed samples");
    for attempt in &context.attempts {
        if attempt.success || attempt.account_id.is_empty() || attempt.model_id.is_empty()
            || matches!(attempt.transport.as_str(), "" | "preflight")
        {
            continue;
        }
        if attempt.overload_detected {
            samples.record(&attempt.account_id, &attempt.model_id, DeskSpeedSample::Overloaded, now);
        } else if context.attempts.len() > 1 && matches!(attempt.status, Some(500 | 502 | 503 | 504))
            && attempt.failure_phase.as_deref() == Some("upstream") && attempt.transport_error.is_none()
            && matches!(attempt.error_category.as_deref(), Some("upstream_http_error" | "upstream_websocket_error" | "upstream_error" | "server_error"))
        {
            samples.record(&attempt.account_id, &attempt.model_id, DeskSpeedSample::Failed, now);
        }
    }
    let Some(last) = context.attempts.last() else { return };
    if last.overload_detected || last.account_id != report.account_id || last.model_id != report.upstream_model
        || last.account_id.is_empty() || last.model_id.is_empty() || matches!(last.transport.as_str(), "" | "preflight")
    {
        return;
    }
    if let Some(sample) = desk_speed_sample(report, usage) {
        samples.record(&last.account_id, &last.model_id, sample, now);
    } else if last.success && report.success {
        samples.record(&last.account_id, &last.model_id, DeskSpeedSample::Completed, now);
    }
}

fn desk_apply_performance(runtime: &GatewayRuntime, snapshot: &mut [CodexLocalAccessAccountHealth]) {
    if !runtime.running || !runtime.collection.as_ref().is_some_and(|collection| {
        collection_gateway_mode(collection) == CodexLocalAccessGatewayMode::Native
    }) {
        return;
    }
    let Some(host) = runtime.native_health_source.as_ref().and_then(|host| host.upgrade()) else { return };
    let Ok(samples) = host.speed_samples.try_lock() else { return };
    let mut by_account: HashMap<String, Vec<_>> = HashMap::new();
    for ((account, _), route) in &samples.routes {
        by_account.entry(account.clone()).or_default().extend(route.iter().copied());
    }
    drop(samples);
    let now = Instant::now();
    for item in snapshot {
        let Some(route) = by_account.remove(&item.account_id) else { continue };
        let summary = desk_speed_summary(route.into_iter(), now);
        if summary.observations > 0 {
            item.performance = Some(crate::models::codex_local_access::CodexAccountPerformance {
                score: summary.score,
                samples: summary.observations,
                median_ms: summary.median_ms,
                success_rate: summary.success_rate,
                overloads: summary.overloads,
                slow: summary.slow,
            });
        }
    }
}

fn desk_speed_sample(
    report: &native_contract::RequestReport,
    usage: Option<&UsageCapture>,
) -> Option<DeskSpeedSample> {
    let context = report.diagnostics.as_ref()?;
    if report.account_id.is_empty()
        || report.upstream_model.is_empty()
        || context.attempts_truncated
        || context.upstream_request_scoped
    {
        return None;
    }
    let attempt = context.attempts.last()?;
    if attempt.account_id != report.account_id
        || attempt.model_id != report.upstream_model
        || matches!(attempt.transport.as_str(), "" | "preflight")
        || attempt.success != report.success
    {
        return None;
    }
    if report.success {
        // The whole-turn clock includes local work, earlier accounts and backoff.
        // Use the final dispatch's own clock only for comparable requests.
        return match attempt.workload() {
            Some(native_api::diagnostics::AttemptWorkload::Normal) => {
                // Generation starts at the first response of the whole turn.
                // Do not attribute a retry's earlier attempts to its winner.
                let generation = usage.zip(context.output_generation_ms)
                    .filter(|(usage, ms)| context.attempts.len() == 1
                        && report.error.is_none() && usage.output_tokens >= 100 && *ms >= 100
                        && !usage.token_breakdown.as_ref().is_some_and(|value| value.quality == "inconsistent"))
                    .map(|(usage, ms)| DeskGeneration { tokens: usage.output_tokens, ms });
                attempt.first_text_ms.map(|ms| DeskSpeedSample::Text(ms, generation))
            }
            _ => None,
        };
    }
    // Multi-attempt failures are already classified in desk_record_health.
    if context.attempts.len() != 1 || context.connection_recovery.is_some() {
        return None;
    }
    // Never penalize an account for cancellation, local proxy failure, a client
    // write timeout, an authorization error, or a global deadline.
    if native_report_credential_scope(report) || report.transient_rate_limit {
        return None;
    }
    let timeout = matches!(
        report.error.as_deref(),
        Some("upstream_idle_timeout" | "websocket_initial_timeout" | "upstream_timeout")
    );
    let response = matches!(report.status, 500 | 502 | 503 | 504)
        && attempt.status == Some(report.status)
        && attempt.transport_error.is_none()
        && context.failure_phase.as_deref() == Some("upstream")
        && matches!(
            report.error.as_deref(),
            Some(
                "upstream_http_error"
                    | "upstream_websocket_error"
                    | "upstream_error"
                    | "server_error"
            )
        );
    (timeout || response).then_some(DeskSpeedSample::Failed)
}

fn desk_speed_enabled(host: &NativeHostBridge, collection: &CodexLocalAccessCollection) -> bool {
    collection.routing_strategy == CodexLocalAccessRoutingStrategy::Auto
        && host
            .desk_pool
            .as_ref()
            .is_some_and(|pool| pool.state().data.speed_dispatch)
}

// The preview reads the exact same ordering keys as the scheduler. The
// stable sort preserves the configured strategy and cursor for equal ranks.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct DeskSpeedRank {
    tier: std::cmp::Reverse<AccountUsagePriority>,
    pinned: usize,
    slow: bool,
    demoted: bool,
    load: u128,
    health: Option<std::cmp::Reverse<u8>>,
    latency: Option<u64>,
    generation: Option<std::cmp::Reverse<u64>>,
    quota: std::cmp::Reverse<Option<i32>>,
}

impl DeskSpeedRank {
    fn preference_over(&self, next: &Self) -> Option<&'static str> {
        // Another rule (e.g. transport preference) can reorder the list later.
        if self >= next { return None; }
        Some(if self.tier != next.tier { "priority" }
            else if self.pinned != next.pinned { "keyPriority" }
            else if self.slow != next.slow { "slow" }
            else if self.demoted != next.demoted { "demoted" }
            else if self.load != next.load { "load" }
            else if self.health != next.health { "health" }
            else if self.latency != next.latency { "latency" }
            else if self.generation != next.generation { "generation" }
            else { "quota" })
    }
}

fn desk_rank_by_speed(
    host: &NativeHostBridge,
    collection: &CodexLocalAccessCollection,
    key: Option<&CodexLocalAccessApiKey>,
    accounts: &mut [CodexAccount],
    quotas: &NativeCandidateQuotas,
) -> HashMap<String, DeskSpeedRank> {
    if accounts.len() < 2 { return HashMap::new(); }
    let now = Instant::now();
    let load = native_account_load(host, collection, accounts);
    // Unlimited members still share traffic by active count. In a mixed pool,
    // use the largest configured limit as the reference, never as a hard cap.
    let reference = load.iter().map(|(_, limit)| *limit).max().unwrap().max(1);
    let samples = host.speed_samples.lock().expect("speed samples");
    let metrics: Vec<_> = accounts.iter().map(|account| {
        samples.account_summary(account, &quotas[&account.id].0, now)
    }).collect();
    drop(samples);
    // A public alias may fan out to unrelated upstream models. Compare token
    // rates only when all candidates use the same concrete tokenizer/model.
    let same_model = accounts.iter().all(|account| quotas[&account.id].0 == quotas[&accounts[0].id].0);
    let mut rates: Vec<_> = metrics.iter().filter_map(|sample| sample.tokens_per_second).collect();
    rates.sort_unstable_by(f64::total_cmp);
    let neutral_rate = rates.get(rates.len() / 2).copied().filter(|_| same_model);
    let mut measured: Vec<_> = metrics.iter().filter(|sample| sample.samples >= 3)
        .filter_map(|sample| sample.median_ms).collect();
    measured.sort_unstable();
    let neutral = measured.get(measured.len() / 2).copied();
    let mut scores: Vec<_> = metrics.iter().filter_map(|sample| sample.score).collect();
    scores.sort_unstable();
    let neutral_score = scores.get(scores.len() / 2).copied();
    let wall_time = chrono::Utc::now().timestamp();
    let ranks: HashMap<_, _> = accounts.iter().zip(metrics).zip(load)
        .map(|((account, summary), (active, limit))| {
            let (tier, pinned, _) = native_account_rank(account, collection, key, wall_time);
            let typical = if summary.samples >= 3 { summary.median_ms } else { neutral };
            let capacity = if limit == 0 { reference } else { limit };
            // Quantize nearby measurements to leave round robin effective.
            let rank = DeskSpeedRank {
                tier, pinned,
                slow: summary.slow_until.is_some(),
                demoted: summary.demoted(),
                load: (active as u128) * u128::from(u16::MAX) / u128::from(capacity),
                health: summary.score.or(neutral_score).map(|score| std::cmp::Reverse(score / 5)),
                latency: typical.map(|ms| ms / 500),
                generation: neutral_rate.map(|neutral| {
                    std::cmp::Reverse((summary.tokens_per_second.unwrap_or(neutral) / 5.0) as u64)
                }),
                quota: std::cmp::Reverse(resolve_remaining_quota(account).map(|percent| percent / 10)),
            };
            (account.id.clone(), rank)
        }).collect();
    accounts.sort_by_cached_key(|account| &ranks[&account.id]);
    ranks
}

#[tauri::command]
pub async fn desk_speed_dispatch(enabled: bool) -> Result<CodexLocalAccessState, String> {
    update_desk_overload(move |pool| {
        pool.state().data.speed_dispatch = enabled;
        pool.publish()
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeskRoutePreview {
    candidates: Vec<DeskRouteCandidate>,
    excluded_pricing: Vec<DeskPricingExclusion>,
    excluded_summary: Option<String>,
    preference: Option<&'static str>,
    speed_dispatch: bool,
    soft_fallback: bool,
    random_selection: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskPricingExclusion {
    account_id: String,
    model: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeskRouteCandidate {
    account_id: String,
    model: String,
    trial: bool,
    busy: bool,
    active_requests: usize,
    concurrency_limit: u16,
    slow_until_ms: Option<i64>,
    speed: DeskSpeedSummary,
}

async fn desk_preview_candidates(
    host: &NativeHostBridge,
    key_id: String,
    model: String,
) -> Result<DeskRoutePreview, native_contract::ServiceError> {
    // Read the restore marker before cloning the collection. If another request
    // just restored this key, the clone must already include the merged usage.
    let needs_snapshot = key_budget_needs_restore(host, &key_id);
    let mut collection = host.collection().await?;
    // A preview accepts only public key IDs, never the internal service identity
    // or an account target. Native authorization enforces enablement and budgets.
    let label = if key_id == NATIVE_PRIMARY_CALLER && collection.api_keys.is_empty() {
        "Default".to_owned()
    } else {
        let key = collection
            .api_keys
            .iter_mut()
            .find(|key| key.id == key_id && key.enabled && key_id != NATIVE_INTERNAL_CALLER)
            .ok_or_else(|| native_error(401, "invalid_api_key", "Unknown API key"))?;
        if needs_snapshot {
            if let Some(usage) = read_key_budget_snapshot(&key.id).await? {
                merge_key_budget_usage(&mut key.budget_usage, &usage);
            }
        }
        key.label.clone()
    };
    let caller = native_contract::Caller { id: key_id, label };
    let key = native_caller_key(&collection, &caller)?;
    if model.trim().is_empty() || model.len() > 512 {
        return Err(native_error(400, "invalid_model", "Invalid model name"));
    }
    let request = native_contract::RouteRequest {
        model: model.trim().to_owned(),
        session_id: None,
        thread_id: None,
        parent_thread_id: None,
        preferred_account_id: None,
        soft_preferred_account_id: None,
        target_account_id: None,
        force_refresh: false,
        image_generation_requested: false,
        image_input: false,
        excluded_account_ids: Vec::new(),
        requires_permit: false,
        auxiliary: Some("responses.websocket".into()),
        required_capabilities: Vec::new(),
        capability_fallback_from: None,
    };
    let public_model = native_model_for_key(&collection, key, &request.model)?;
    let plan = native_model_route_plan(&collection, key, &public_model)?;
    let (accounts, _) = native_route_candidates(
        host,
        &caller,
        &collection,
        key,
        &plan,
        &request,
        plan.account_ids.clone(),
    )
    .await?;
    let mut overload = NativeOverloadSelection::new(host, &caller, false);
    // Model a new, replayable turn, but do not call admit(), queue a permit,
    // alter a binding/cursor, prepare credentials, or open a transport.
    overload.can_try = true;
    let mut ranked = native_rank_candidates(
        host,
        &caller,
        &collection,
        key,
        &plan,
        &request,
        accounts,
        &mut overload,
        false,
    )?;
    overload.prioritize(&mut ranked.accounts, false);
    let now = Instant::now();
    let wall = now_ms();
    let speed_dispatch = desk_speed_enabled(host, &collection) && !ranked.soft_fallback;
    let load = native_account_load(host, &collection, &ranked.accounts);
    let mut candidates = Vec::with_capacity(ranked.accounts.len());
    for (account, (active_requests, concurrency_limit)) in ranked.accounts.into_iter().zip(load) {
        let upstream = &ranked.quota_candidates[&account.id].0;
        let speed = host
            .speed_samples
            .lock()
            .expect("speed samples")
            .account_summary(&account, upstream, now);
        candidates.push(DeskRouteCandidate {
            trial: overload.ready.contains_key(&account.id),
            busy: concurrency_limit > 0 && active_requests >= usize::from(concurrency_limit),
            active_requests,
            concurrency_limit,
            slow_until_ms: speed.slow_until.filter(|_| speed_dispatch)
                .map(|until| DeskOverloadState::deadline(wall, until.saturating_duration_since(now))),
            speed,
            account_id: account.id,
            model: upstream.clone(),
        });
    }
    candidates.sort_by_key(|candidate| candidate.busy);
    let preference = match candidates.as_slice() {
        [first, ..] if first.busy => Some("busy"),
        [first, ..] if first.trial => Some("trial"),
        [_] => Some("only"),
        [_, next, ..] if next.busy => Some("available"),
        [first, next, ..] => ranked.speed_ranks.get(&first.account_id)
            .zip(ranked.speed_ranks.get(&next.account_id))
            .and_then(|(first, next)| first.preference_over(next)),
        [] => None,
    };
    // Only grant-checked members have been counted. Soft candidates are
    // excluded unless the scheduler already promoted them as a last resort.
    let mut excluded = overload.availability;
    excluded.cooling += ranked.soft_candidates.len() as u32;
    let summary = native_availability_summary(&excluded);
    Ok(DeskRoutePreview {
        excluded_summary: (!summary.is_empty()).then_some(summary),
        preference,
        candidates,
        excluded_pricing: ranked.excluded_pricing,
        speed_dispatch,
        soft_fallback: ranked.soft_fallback,
        random_selection: matches!(
            collection.routing_strategy,
            CodexLocalAccessRoutingStrategy::Random | CodexLocalAccessRoutingStrategy::Custom
        ),
    })
}

#[tauri::command]
pub(crate) async fn desk_route_preview(
    key_id: String,
    model: String,
) -> Result<DeskRoutePreview, String> {
    let host = {
        let runtime = gateway_runtime().lock().await;
        runtime
            .native_health_source
            .as_ref()
            .and_then(|host| host.upgrade())
            .filter(|_| {
                runtime.running
                    && runtime
                        .native_handle
                        .as_ref()
                        .is_some_and(|handle| !handle.is_finished())
            })
            .ok_or_else(|| "请先启动本机原生 API 服务".to_owned())?
    };
    desk_preview_candidates(&host, key_id, model)
        .await
        .map_err(|error| {
            let reason = match error.code {
                "invalid_api_key" => "此 Key 已停用或不存在",
                "model_not_allowed"
                | "model_route_not_found"
                | "model_not_found"
                | "invalid_model" => "请检查模型名称、Key 前缀、允许范围及模型映射",
                "token_limit_reached" | "budget_limit_reached" => "此 Key 的用量或预算已达上限",
                "budget_pricing_unavailable" => "此 Key 启用了金额预算，所有可选上游模型均缺少定价",
                "budget_storage_unavailable" => "无法读取此 Key 的预算记录，请稍后重试",
                "account_pool_blocked" | "overload_pool_full" => return error.message,
                "quota_reserved" | "usage_limit_reached" => "当前范围内的账号额度不足或已预留",
                "no_available_account" => "没有符合该 Key、模型及当前额度限制的可用账号",
                _ => "当前配置无法进行此项预演",
            };
            if let Some(counts) = error.availability.as_deref() {
                let excluded = native_availability_summary(counts);
                if !excluded.is_empty() {
                    return format!("{reason}（{excluded}）");
                }
            }
            format!("{reason}（{}）", error.code)
        })
}
