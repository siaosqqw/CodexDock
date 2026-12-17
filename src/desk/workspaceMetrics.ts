import type { QuotaHistoryPoint } from '../components/codex/codexQuotaHistoryChart';
import { getCodexEffectiveQuotaPercentages, getCodexQuotaWindows, type CodexQuotaWindow } from '../types/codex';
import type { CodexLocalAccessUsageStats } from '../types/codexLocalAccess';
import type { summarizeAccounts } from './overview';

export type AccountSummary = ReturnType<typeof summarizeAccounts>;
export const minute = 60_000;
export const hour = 60 * minute;
export const day = 24 * hour;

export function recoveryPlan(summary: AccountSummary, now: number) {
  const groups = Array.from({ length: 6 }, (_, index) => ({
    from: now + index * 4 * hour,
    resets: [] as AccountSummary['resets'],
  }));
  const targets = new Map<string, number>();
  const shortStarts = new Map<number, number>();
  for (const item of summary.resets) {
    const at = item.time * 1000;
    if (at <= now || at > now + day) continue;
    const slot = Math.min(23, Math.floor((at - now) / hour));
    groups[Math.floor(slot / 4)].resets.push(item);
    if (!targets.has(item.account.id)) {
      const windows = getCodexQuotaWindows(item.account.quota);
      if (windows.some(w => w.resetTime && w.resetTime * 1000 <= now)) continue;
      // getCodexQuotaWindows masks short remaining while the weekly limit is
      // exhausted. An untouched short window does not delay recovery.
      const exhausted = windows.filter(w => w.id === 'primary'
        ? item.account.quota?.hourly_percentage === 0 : item.account.quota?.weekly_percentage === 0);
      const resetTimes = exhausted.flatMap(w => w.resetTime ? [w.resetTime * 1000] : []);
      if (exhausted.length && resetTimes.length === exhausted.length) {
        // A weekly block can outlast today's short reset. Never count the two windows as two accounts.
        targets.set(item.account.id, Math.max(...resetTimes));
      }
    }
    if (item.id === 'primary' && item.account.quota?.hourly_window_minutes === 300) {
      const { weeklyBlocksHourly } = getCodexEffectiveQuotaPercentages(item.account.quota);
      const weeklyReset = item.account.quota.weekly_reset_time;
      if (weeklyBlocksHourly && (!weeklyReset || weeklyReset > item.time)) continue;
      shortStarts.set(slot, (shortStarts.get(slot) ?? 0) + 1);
    }
  }
  const recoveryTimes = [...targets.values()].filter(at => at <= now + day).sort((a, b) => a - b);
  const peak = [...shortStarts].sort((a, b) => b[1] - a[1])[0];
  return { groups, recoveryTimes, hasShortResets: shortStarts.size > 0,
    cluster: peak && peak[1] >= 2 ? { from: now + peak[0] * hour, count: peak[1] } : null };
}

type Projection =
  | { state: 'exhausted' | 'insufficient' | 'stale' | 'flat' }
  | { state: 'beforeReset' | 'afterReset' | 'overdue'; minutes: number; observedMinutes: number; consumed: number };

// The history command returns one observation per time bucket. A reset, a gap
// or a missing value starts a new series. Never bridge different quota cycles.
export function forecastWindow(window: CodexQuotaWindow, history: QuotaHistoryPoint[], now: number): Projection {
  const reset = window.resetTime && window.resetTime * 1000;
  if (reset && reset <= now) return { state: 'stale' };
  if (window.percentage === 0) return { state: 'exhausted' };
  if (!reset) return { state: 'insufficient' };
  const cycleStart = window.windowMinutes ? reset - window.windowMinutes * minute : now - 2 * hour;
  const weekly = window.windowMinutes != null ? window.windowMinutes >= 7 * 24 * 60 : window.id === 'secondary';
  let oldest: { at: number; value: number } | undefined;
  let last: { at: number; value: number } | undefined;
  let observations = 0;
  for (const point of history) {
    if (point.observedAt < Math.max(cycleStart, now - 2 * hour) || point.observedAt > now) continue;
    const value = weekly ? point.weeklyRemaining : point.shortRemaining;
    if (value == null || (last && (value > last.value || point.observedAt - last.at > 30 * minute))) {
      oldest = last = undefined;
      observations = 0;
    }
    if (value == null) continue;
    last = { at: point.observedAt, value };
    oldest ??= last;
    observations++;
  }
  if (!oldest || !last || observations < 3 || last.at - oldest.at < 10 * minute) return { state: 'insufficient' };
  if (now - last.at > 30 * minute || last.value !== window.percentage) return { state: 'stale' };
  const consumed = oldest.value - last.value;
  if (!consumed) return { state: 'flat' };
  const span = last.at - oldest.at;
  const end = last.at + last.value * span / consumed;
  return {
    state: end >= reset ? 'afterReset' : end <= now ? 'overdue' : 'beforeReset',
    minutes: Math.ceil((end - now) / minute),
    observedMinutes: Math.round(span / minute),
    consumed,
  };
}

type DailyTotals = Pick<CodexLocalAccessUsageStats, 'requestCount' | 'successCount' | 'failureCount' | 'clientCanceledCount' | 'totalTokens'>;

export function dailyReport(now: number, totals: DailyTotals, overloads: number, summary: AccountSummary | null) {
  const date = new Date(now).toLocaleString('zh-CN', { hour12: false });
  const lines = [
    'CodexDock 本机日报 · ' + date,
    '今日请求 ' + totals.requestCount + ' 次，成功 ' + totals.successCount + ' 次，失败 '
      + (totals.failureCount - totals.clientCanceledCount) + ' 次，客户端中断 ' + totals.clientCanceledCount + ' 次。',
    '今日 Token ' + totals.totalTokens.toLocaleString('zh-CN') + '，满载及临时故障 ' + overloads + ' 次。',
  ];
  if (summary) {
    lines.push('当前 ' + summary.cards + ' 张卡片，独立账号 ' + summary.total + ' 个，额度可用 ' + summary.available + ' 个，用尽 ' + summary.limited
      + ' 个，需要关注 ' + summary.attention + ' 个。');
    const plan = recoveryPlan(summary, now);
    if (summary.limited) lines.push('未来 24 小时内预计恢复 ' + plan.recoveryTimes.length + ' 个已用尽账号。');
  }
  return lines.join('\n');
}
