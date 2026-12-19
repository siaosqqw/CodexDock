export interface PoolEvent {
  accountId: string;
  model: string | null;
  at: number;
  kind: 'manual' | 'overload' | 'trialOverload' | 'trialSucceeded' | 'trialFailed' | 'trialCancelled';
}

function counters() {
  return { overloads: 0, peak: 0, manual: 0, repeated: 0, succeeded: 0, failed: 0, cancelled: 0 };
}

type Counts = ReturnType<typeof counters>;

export function poolTrialRate(stats: Counts) {
  const completed = stats.succeeded + stats.failed;
  return completed ? Math.round(100 * stats.succeeded / completed) + '%' : '—';
}

function count(stats: Counts, event: PoolEvent, streak: number) {
  switch (event.kind) {
    case 'manual': stats.manual++; break;
    case 'overload': stats.overloads++; break;
    case 'trialOverload': stats.overloads++; stats.repeated++; stats.failed++; break;
    case 'trialSucceeded': stats.succeeded++; break;
    case 'trialFailed': stats.failed++; break;
    case 'trialCancelled': stats.cancelled++; break;
  }
  stats.peak = Math.max(stats.peak, streak);
}

export function summarizePoolHistory(events: PoolEvent[], byModel: boolean) {
  const total = counters();
  const groups = new Map<string, Counts & { key: string; accountId: string; model: string | null; at: number }>();
  const streaks = new Map<string, { model: string | null; length: number }>();
  // A trial can use a different model. Only consecutive explicit capacity
  // rejections count, and an interrupted attempt has no verdict.
  for (const event of events) {
    const { accountId, at } = event;
    const model = byModel ? event.model : null;
    const key = JSON.stringify([accountId, model]);
    const row = groups.get(key) ?? { key, accountId, model, at, ...counters() };
    row.at = at;
    let length = 0;
    if (event.kind === 'overload' || event.kind === 'trialOverload') {
      const previous = streaks.get(accountId);
      length = event.kind === 'trialOverload' && previous?.model === model ? previous.length + 1 : 1;
      streaks.set(accountId, { model, length });
    } else if (event.kind !== 'trialCancelled') {
      streaks.delete(accountId);
    }
    count(total, event, length);
    count(row, event, length);
    groups.set(key, row);
  }
  return { total, rows: Array.from(groups.values()).sort((a, b) =>
    b.peak - a.peak || b.overloads - a.overloads || b.failed - a.failed || b.at - a.at) };
}
