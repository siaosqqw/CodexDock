//! Per-listener, in-memory view of authenticated Responses turns. WebSocket
//! handshakes, prewarming and idle connections are not user turns.
use super::{contract::Caller, lifecycle::Activity};
use axum::http::HeaderMap;
use serde::Serialize;
use std::{
    collections::VecDeque,
    net::IpAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex, Weak,
    },
    time::Instant,
};

static LISTENERS: LazyLock<Mutex<Vec<(u16, Weak<Activity>)>>> = LazyLock::new(Mutex::default);
static PAUSED: AtomicBool = AtomicBool::new(false);

pub(super) fn register(port: u16, activity: &Arc<Activity>) {
    let mut listeners = LISTENERS.lock().unwrap();
    listeners.retain(|(_, activity)| activity.strong_count() > 0);
    listeners.push((port, Arc::downgrade(activity)));
}

pub(super) fn accepting(activity: &Activity) -> bool {
    activity.accepting.load(Ordering::SeqCst) && !PAUSED.load(Ordering::SeqCst)
}

pub(super) fn busy(activity: &Activity) -> bool {
    // Read in handoff order: a guard is registered before count drops to zero.
    activity.count.load(Ordering::SeqCst) != 0
        || activity.downstream_pending.load(Ordering::SeqCst) != 0
}

pub(crate) fn has_active_requests() -> bool {
    LISTENERS
        .lock()
        .unwrap()
        .iter()
        .any(|(_, listener)| listener.upgrade().is_some_and(|a| busy(&a)))
}

// begin and start_turn both check this fence before and after counting the
// request. The listener's own maintenance gate stays independent.
pub(crate) fn try_pause_when_idle() -> bool {
    try_pause(&PAUSED, has_active_requests)
}

pub(super) fn try_pause(paused: &AtomicBool, busy: impl Fn() -> bool) -> bool {
    if busy() || paused.swap(true, Ordering::SeqCst) {
        return false;
    }
    if busy() {
        paused.store(false, Ordering::SeqCst);
        return false;
    }
    true
}

pub(crate) fn resume_accepting() {
    PAUSED.store(false, Ordering::SeqCst);
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Stage {
    Preparing,
    Waiting,
    Retrying,
    Events,
    Output,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum Source {
    Desktop,
    Codex,
    Unknown,
}

fn source(peer: Option<IpAddr>, headers: &HeaderMap) -> Source {
    if !peer.is_some_and(|ip| ip.is_loopback()) {
        return Source::Unknown;
    }
    // Self-reported product name, never proof of a specific window or account.
    if ["originator", "user-agent"].iter().any(|name| {
        headers
            .get(*name)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|text| {
                text.trim()
                    .split('/')
                    .next()
                    .is_some_and(|product| product.eq_ignore_ascii_case("Codex Desktop"))
            })
    }) {
        Source::Desktop
    } else if super::output_error::is_codex_client(headers) {
        Source::Codex
    } else {
        Source::Unknown
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    received_at: i64,
    model: String,
    transport: &'static str,
    source: Source,
    #[serde(skip)]
    key_id: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    id: u64,
    #[serde(flatten)]
    receipt: Receipt,
    stage: Stage,
    attempts: usize,
    #[serde(skip)]
    started: Instant,
    elapsed_ms: u64,
    #[serde(skip)]
    account_id: Option<String>,
    #[serde(skip)]
    meter: Option<Arc<Mutex<TextMeter>>>,
    text_idle_ms: Option<u64>,
    chars_per_second: Option<u64>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    active_count: usize,
    requests: Vec<Request>,
    recent: Option<Receipt>,
}

#[derive(Default)]
pub(super) struct Turns {
    sequence: u64,
    active_count: usize,
    requests: Vec<Request>,
    recent: VecDeque<Receipt>,
}

const MAX_VISIBLE: usize = 32;

// Four seconds of successfully delivered Unicode characters, in quarter-second
// buckets. No response content or per-delta history is retained.
#[derive(Default)]
pub(super) struct TextMeter {
    first: Option<Instant>,
    last: Option<Instant>,
    buckets: VecDeque<(u64, u64)>,
}

impl TextMeter {
    fn record(&mut self, now: Instant, chars: usize) -> bool {
        let first = self.first.get_or_insert(now);
        let bucket = (now.duration_since(*first).as_millis() / 250) as u64;
        if self.buckets.back().is_none_or(|(at, _)| *at != bucket) {
            self.buckets.push_back((bucket, 0));
            while self
                .buckets
                .front()
                .is_some_and(|(at, _)| bucket - at >= 16)
            {
                self.buckets.pop_front();
            }
        }
        self.buckets.back_mut().unwrap().1 += chars as u64;
        self.last.replace(now).is_none()
    }

    fn sample(&self, now: Instant) -> (Option<u64>, Option<u64>) {
        let (Some(first), Some(last)) = (self.first, self.last) else {
            return (None, None);
        };
        let elapsed_ms = now.saturating_duration_since(first).as_millis() as u64;
        let idle = now.saturating_duration_since(last).as_millis() as u64;
        let speed = (elapsed_ms >= 1000).then(|| {
            let bucket = elapsed_ms / 250;
            let chars: u64 = self
                .buckets
                .iter()
                .filter(|(at, _)| bucket.saturating_sub(*at) < 16)
                .map(|(_, count)| count)
                .sum();
            let window_ms = elapsed_ms - bucket.saturating_sub(15) * 250;
            (chars * 1000 + window_ms / 2) / window_ms
        });
        (Some(idle), speed)
    }
}

pub(crate) struct ActiveTurns {
    pub count: usize,
    pub account_id: Option<String>,
    pub chars_per_second: Option<u64>,
}

impl Turns {
    fn begin(&mut self, receipt: Receipt) -> u64 {
        self.sequence += 1;
        self.active_count += 1;
        if self.requests.len() < MAX_VISIBLE {
            self.requests.push(Request {
                id: self.sequence,
                receipt: receipt.clone(),
                stage: Stage::Preparing,
                attempts: 0,
                started: Instant::now(),
                elapsed_ms: 0,
                account_id: None,
                meter: None,
                text_idle_ms: None,
                chars_per_second: None,
            });
        }
        // Preserve the most recent desktop evidence if a CLI shares its key.
        self.recent
            .retain(|row| row.key_id != receipt.key_id || row.source != receipt.source);
        self.recent.push_front(receipt);
        self.recent.truncate(MAX_VISIBLE);
        self.sequence
    }

    fn update(&mut self, id: u64, stage: Stage, attempts: usize) {
        if let Some(row) = self.requests.iter_mut().find(|row| row.id == id) {
            if stage == Stage::Retrying {
                row.account_id = None;
                row.meter = None;
            }
            row.stage = stage;
            row.attempts = attempts;
        }
    }

    fn pulse(&self) -> ActiveTurns {
        // Show one request's account and its own speed together, never the
        // aggregate speed of other concurrent turns.
        let current = self
            .requests
            .iter()
            .rev()
            .find(|row| row.account_id.is_some());
        ActiveTurns {
            count: self.active_count,
            account_id: current.and_then(|row| row.account_id.clone()),
            chars_per_second: current
                .and_then(|row| row.meter.as_ref())
                .and_then(|m| m.lock().unwrap().sample(Instant::now()).1),
        }
    }

    fn end(&mut self, id: u64) {
        self.active_count -= 1;
        self.requests.retain(|row| row.id != id);
    }

    fn snapshot(&self, key_id: Option<&str>, since_ms: Option<i64>) -> Snapshot {
        let mut requests = self.requests.clone();
        for row in &mut requests {
            row.elapsed_ms = row.started.elapsed().as_millis() as u64;
            if let Some(meter) = &row.meter {
                (row.text_idle_ms, row.chars_per_second) =
                    meter.lock().unwrap().sample(Instant::now());
            }
        }
        let recent = match key_id {
            None => self.recent.front(),
            Some(key) => {
                let mut matching = self.recent.iter().filter(|row| {
                    row.key_id == key && since_ms.is_none_or(|since| row.received_at > since)
                });
                matching
                    .clone()
                    .find(|row| row.source == Source::Desktop)
                    .or_else(|| matching.next())
            }
        };
        Snapshot {
            active_count: self.active_count,
            requests,
            recent: recent.cloned(),
        }
    }
}

impl super::lifecycle::RequestTracker {
    pub(super) fn observe_turn(
        &mut self,
        caller: &Caller,
        headers: &HeaderMap,
        body: &serde_json::Value,
        transport: &'static str,
    ) {
        self.resend = None;
        if body.get("generate").and_then(|value| value.as_bool()) == Some(false) {
            return;
        }
        let Some(model) = body
            .get("model")
            .and_then(|v| v.as_str())
            .filter(|m| !m.is_empty())
        else {
            return;
        };
        self.resend = super::ResendEvidence::observe(&caller.id, headers, body).map(Box::new);
        let receipt = Receipt {
            received_at: chrono::Utc::now().timestamp_millis(),
            source: source(self.peer_ip(), headers),
            model: model.chars().take(96).collect(),
            transport,
            key_id: caller.id.clone(),
        };
        self.live_id = Some(self.activity.live.lock().unwrap().begin(receipt));
    }

    pub(super) fn live_dispatch(&mut self, account_id: Option<String>) {
        let Some(id) = self.live_id else { return };
        let attempts = self.upstream_attempt_count();
        let mut live = self.activity.live.lock().unwrap();
        if let Some(row) = live.requests.iter_mut().find(|row| row.id == id) {
            row.stage = Stage::Waiting;
            row.attempts = attempts;
            row.account_id = account_id;
            row.meter = Some(Arc::default());
            self.live_meter = row.meter.clone();
        }
    }

    pub(super) fn live_text_forwarded(&self, chars: usize) {
        let Some(meter) = &self.live_meter else {
            return;
        };
        let first = meter.lock().unwrap().record(Instant::now(), chars);
        if first {
            self.live_stage(Stage::Output);
        }
    }

    pub(super) fn live_stage(&self, stage: Stage) {
        if let Some(id) = self.live_id {
            self.activity
                .live
                .lock()
                .unwrap()
                .update(id, stage, self.upstream_attempt_count());
        }
    }

    pub(super) fn end_turn_observation(&mut self) {
        self.live_meter = None;
        if let Some(id) = self.live_id.take() {
            self.activity.live.lock().unwrap().end(id);
        }
    }
}

fn activity_for_port(port: u16) -> Option<Arc<Activity>> {
    LISTENERS
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find_map(|(bound, weak)| if *bound == port { weak.upgrade() } else { None })
}

pub(crate) fn active_turn_count(port: u16) -> Option<usize> {
    let listener = activity_for_port(port)?;
    let count = listener.live.lock().unwrap().active_count;
    Some(count)
}

pub(crate) fn active_turns(port: u16) -> Option<ActiveTurns> {
    let listener = activity_for_port(port)?;
    let pulse = listener.live.lock().unwrap().pulse();
    Some(pulse)
}

#[tauri::command]
pub(crate) async fn desk_live_requests(key_id: Option<String>, since_ms: Option<i64>) -> Snapshot {
    let Some(port) = crate::modules::codex_local_access::running_gateway_port().await else {
        return Snapshot::default();
    };
    activity_for_port(port)
        .map(|a| a.live.lock().unwrap().snapshot(key_id.as_deref(), since_ms))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn receipt(id: &str, source: Source, received_at: i64) -> Receipt {
        Receipt {
            received_at,
            model: "model-a".into(),
            transport: "websocket",
            source,
            key_id: id.into(),
        }
    }

    #[test]
    fn desk_live_observations_require_local_desktop_marker_and_current_key() {
        let mut headers = HeaderMap::new();
        let peer = Some(IpAddr::from([127, 0, 0, 1]));
        headers.insert("originator", "Codex Desktop".parse().unwrap());
        assert_eq!(source(peer, &headers), Source::Desktop);
        assert_eq!(source(None, &headers), Source::Unknown);
        assert_eq!(
            source(Some(IpAddr::from([192, 0, 2, 1])), &headers),
            Source::Unknown
        );
        headers.insert("originator", "Codex Desktop helper".parse().unwrap());
        assert_eq!(source(peer, &headers), Source::Unknown);
        headers.insert("user-agent", "codex_cli_rs/1.0".parse().unwrap());
        assert_eq!(source(peer, &headers), Source::Codex);
        let mut turns = Turns::default();
        turns.begin(receipt("fixture-primary", Source::Desktop, 1));
        turns.begin(receipt("fixture-primary", Source::Codex, 2));
        turns.begin(receipt("fixture-secondary", Source::Desktop, 3));
        let s = turns.snapshot(Some("fixture-primary"), None);
        assert_eq!(s.recent.as_ref().unwrap().received_at, 1);
        let fresh = turns.snapshot(Some("fixture-primary"), Some(1));
        assert_eq!(fresh.recent.unwrap().source, Source::Codex);
        assert!(turns
            .snapshot(Some("fixture-primary"), Some(2))
            .recent
            .is_none());
        assert!(turns.snapshot(Some("new"), None).recent.is_none());
        assert_eq!(turns.snapshot(None, None).recent.unwrap().received_at, 3);
        assert!(!serde_json::to_string(&s).unwrap().contains("fixture-"));
    }

    #[test]
    fn desk_live_menu_count_tracks_all_turns_and_restarted_listener() {
        let old = Arc::new(Activity::default());
        // Port zero is never an actual bound gateway port.
        register(0, &old);
        for _ in 0..MAX_VISIBLE + 3 {
            old.live.lock().unwrap().begin(receipt("fixture", Source::Unknown, 1));
        }
        assert_eq!(active_turn_count(0), Some(MAX_VISIBLE + 3));
        let new = Arc::new(Activity::default());
        register(0, &new);
        assert_eq!(active_turn_count(0), Some(0));
        let id = new.live.lock().unwrap().begin(receipt("new", Source::Unknown, 2));
        assert_eq!(active_turn_count(0), Some(1));
        new.live.lock().unwrap().end(id);
        assert_eq!(active_turn_count(0), Some(0));
        drop(old);
        drop(new);
        assert_eq!(active_turn_count(0), None);
    }

    #[test]
    fn desk_live_char_rate_is_bounded_and_goes_idle() {
        let mut meter = TextMeter::default();
        let start = Instant::now();
        let at = |ms| start + std::time::Duration::from_millis(ms);
        assert_eq!(meter.sample(start), (None, None));
        assert!(meter.record(start, 3));
        assert!(!meter.record(at(100), 7));
        assert_eq!(meter.sample(at(500)), (Some(400), None));
        assert_eq!(meter.sample(at(1000)), (Some(900), Some(10)));
        for i in 1..=100 {
            meter.record(at(i * 250), 1);
        }
        assert_eq!(meter.buckets.len(), 16);
        assert_eq!(meter.sample(at(25_000)), (Some(0), Some(4)));
        assert_eq!(meter.sample(at(29_001)), (Some(4001), Some(0)));
    }

    #[test]
    fn desk_live_current_attempt_is_private_and_cleared_on_retry() {
        let mut turns = Turns::default();
        let id = turns.begin(receipt("fixture-key", Source::Unknown, 1));
        turns.requests[0].account_id = Some("fixture-account".into());
        turns.requests[0].meter = Some(Arc::default());
        turns.requests[0]
            .meter
            .as_ref()
            .unwrap()
            .lock()
            .unwrap()
            .record(Instant::now(), 3);
        let snapshot = turns.snapshot(None, None);
        assert!(!serde_json::to_string(&snapshot)
            .unwrap()
            .contains("fixture"));
        assert!(snapshot.requests[0].text_idle_ms.is_some());
        assert_eq!(turns.pulse().account_id.as_deref(), Some("fixture-account"));
        turns.update(id, Stage::Retrying, 1);
        assert!(turns.pulse().account_id.is_none());
        assert!(turns.snapshot(None, None).requests[0]
            .text_idle_ms
            .is_none());
    }

    #[test]
    fn desk_live_tracks_stages_and_removal_without_unbounded_storage() {
        let mut turns = Turns::default();
        let id = turns.begin(receipt("k", Source::Unknown, 1));
        for (stage, attempts) in [
            (Stage::Preparing, 0),
            (Stage::Waiting, 1),
            (Stage::Retrying, 1),
            (Stage::Waiting, 2),
            (Stage::Events, 2),
            (Stage::Output, 2),
        ] {
            turns.update(id, stage, attempts);
            let view = turns.snapshot(None, None);
            assert_eq!(view.active_count, 1);
            assert_eq!(view.requests[0].stage, stage);
            assert_eq!(view.requests[0].attempts, attempts);
        }
        turns.end(id);
        assert!(turns.snapshot(None, None).requests.is_empty());
        assert_eq!(turns.snapshot(None, None).recent.unwrap().received_at, 1);
        let ids: Vec<_> = (0..MAX_VISIBLE + 1)
            .map(|i| turns.begin(receipt(&i.to_string(), Source::Unknown, i as i64)))
            .collect();
        assert_eq!(turns.active_count, ids.len());
        assert_eq!(turns.requests.len(), MAX_VISIBLE);
        assert_eq!(turns.recent.len(), MAX_VISIBLE);
        for id in ids {
            turns.end(id);
        }
        assert_eq!(turns.active_count, 0);
        assert!(turns.requests.is_empty());
    }
}
