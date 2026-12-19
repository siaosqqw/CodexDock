import test from 'node:test';
import assert from 'node:assert/strict';
import type { CodexAccount, CodexQuotaWindow } from '../types/codex';
import { summarizeAccounts } from './overview';
import { dailyReport, day, forecastWindow, hour, minute, recoveryPlan } from './workspaceMetrics';

const now = new Date(2026, 11, 15, 16).getTime();
const points = (levels: Array<number | null>, interval = 10) => levels.map((value, index) => {
  const at = now - (levels.length - index - 1) * interval * minute;
  return { observedAt: at, bucketStart: at, shortRemaining: value, weeklyRemaining: 82 };
});
const window: CodexQuotaWindow = {
  id: 'primary', label: '5h', percentage: 25, windowMinutes: 300, resetTime: (now + 3 * hour) / 1000,
};

test('short and weekly forecasts use only their own samples and stop at the reset', () => {
  const history = points([70, 24, 45, 35, 25]);
  assert.deepEqual(forecastWindow(window, history, now), {
    state: 'beforeReset', minutes: 25, observedMinutes: 20, consumed: 20,
  });
  assert.equal(forecastWindow({ ...window, resetTime: (now + 10 * minute) / 1000 }, history, now).state, 'afterReset');
  assert.equal(forecastWindow({ ...window, windowMinutes: 10080, percentage: 82 }, history, now).state, 'flat');
  assert.equal(forecastWindow({ ...window, percentage: 0 }, history, now).state, 'exhausted');
  assert.equal(forecastWindow(window, history, now + 26 * minute).state, 'overdue');
});

test('do not extrapolate sparse, reset, old, inconsistent or discontinuous quota history', () => {
  for (const history of [[], points([45, 25]), points([45, 25, 25], 31), points([45, 15, 25]), points([45, null, 25])]) {
    assert.equal(forecastWindow(window, history, now).state, 'insufficient');
  }
  assert.equal(forecastWindow(window, points([45, 25, 20]), now).state, 'stale');
  assert.equal(forecastWindow(window, points([45, 29, 25]), now + 31 * minute).state, 'stale');
  assert.equal(forecastWindow({ ...window, windowMinutes: 181 }, points([45, 29, 25]), now).state, 'insufficient');
});

function account(id: string, hourly: number, weekly: number, short: number, long: number): CodexAccount {
  return {
    id, email: id + '@fixture.test', created_at: 1, last_used: 1, tokens: { access_token: 'private', id_token: 'private' },
    quota: {
      hourly_percentage: hourly, weekly_percentage: weekly, hourly_window_minutes: 300, weekly_window_minutes: 10080,
      hourly_reset_time: (now + short) / 1000, weekly_reset_time: (now + long) / 1000,
    },
  };
}

test('24-hour recovery uses the last depleted raw window, excludes stale accounts and never doubles a source', () => {
  const summary = summarizeAccounts([
    account('a', 0, 0, hour, 8 * hour), account('b', 0, 0, 1.5 * hour, 2 * day),
    account('c', 0, 62, 4 * hour, 2 * day), account('d', 75, 0, 5 * hour, hour),
    account('e', 90, 0, -minute, 3 * hour), account('f', 0, 0, hour, day),
  ], now / 1000);
  const plan = recoveryPlan(summary, now);
  assert.deepEqual(plan.recoveryTimes, [hour, 4 * hour, 8 * hour, day].map(ms => now + ms));
  assert.equal(plan.groups.length, 6);
  assert.equal(plan.groups[1].resets.some(item => item.account.id === 'c'), true);
  assert.equal(plan.groups[5].resets.length, 1);
  assert.equal(plan.cluster, null);
  const report = dailyReport(now, { requestCount: 10, successCount: 7, failureCount: 3, clientCanceledCount: 1, totalTokens: 300 }, 6, summary);
  assert.match(report, /失败 2 次，客户端中断 1 次/);
  assert.match(report, /满载及临时故障 6 次/);
  assert.doesNotMatch(report, /private|@fixture/);
});

test('stagger suggestions exclude short resets still blocked by the weekly quota', () => {
  const blocked = [
    account('a', 0, 0, 30 * minute, 2 * day), account('b', 60, 0, 45 * minute, 2 * day),
  ];
  const plan = recoveryPlan(summarizeAccounts(blocked, now / 1000), now);
  assert.equal(plan.groups[0].resets.length, 2);
  assert.equal(plan.hasShortResets, false);
  assert.equal(plan.cluster, null);
  const eligible = [...blocked, account('c', 0, 0, 30 * minute, 15 * minute), account('d', 0, 45, 40 * minute, 3 * day)];
  assert.deepEqual(recoveryPlan(summarizeAccounts(eligible, now / 1000), now).cluster, { from: now, count: 2 });
});

test('duplicates count once in the daily report and the recovery forecast', () => {
  const older = { ...account('a', 0, 0, hour, hour), desk_identity_id: 'a', usage_updated_at: 80 };
  const latest = { ...account('b', 0, 0, hour, 2 * hour), desk_identity_id: 'a', usage_updated_at: 90 };
  const summary = summarizeAccounts([older, latest], now / 1000);
  const plan = recoveryPlan(summary, now);
  assert.deepEqual(plan.recoveryTimes, [now + 2 * hour]);
  assert.equal(plan.groups[0].resets.length, 2);
  assert.equal(plan.cluster, null);
  const report = dailyReport(now, { requestCount: 4, successCount: 4, failureCount: 0, clientCanceledCount: 0, totalTokens: 51 }, 0, summary);
  assert.match(report, /2 张卡片，独立账号 1 个，额度可用 0 个，用尽 1 个/);
  assert.match(report, /未来 24 小时内预计恢复 1 个/);
  assert.doesNotMatch(report, /@fixture|private/);
});
