import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexAccount } from '../types/codex';
import { summarizeAccounts } from './overview';

function fixture(id: string, options: Partial<CodexAccount> = {}): CodexAccount {
  return {
    id, email: id + '@example.test', created_at: 1, last_used: 1,
    tokens: { id_token: 'fixture', access_token: 'fixture' },
    ...options,
  };
}

test('weekly limits override the short window and reset times are chronological', () => {
  const summary = summarizeAccounts([
    fixture('limited', { quota: {
      hourly_percentage: 80, weekly_percentage: 0, hourly_reset_time: 120, weekly_reset_time: 180,
    } }),
    fixture('single', { quota: {
      hourly_percentage: 0, weekly_percentage: 34, hourly_window_present: false,
      weekly_window_present: true, weekly_reset_time: 110,
    } }),
    fixture('projection', { api_provider_id: 'cockpit_chatgpt_plan' }),
  ], 100);
  assert.equal(summary.total, 2);
  assert.equal(summary.available, 1);
  assert.equal(summary.limited, 1);
  assert.deepEqual(summary.resets.map(item => [item.account.id, item.time, item.remaining]), [
    ['single', 110, 34], ['limited', 120, 0], ['limited', 180, 0],
  ]);
});

test('stale quotas and API keys are excluded while authorization or quota errors need attention', () => {
  const quota = { hourly_percentage: 40, weekly_percentage: 80 };
  const summary = summarizeAccounts([
    fixture('expired', { quota: { ...quota, hourly_reset_time: 100 } }),
    fixture('pending', { authorization_status: 'pending' }),
    fixture('unavailable', { quota, quota_error: { message: 'quota query failed', timestamp: 90 } }),
    fixture('proxy', { quota, quota_error: { message: 'PROXY_RUNTIME_BUSY', timestamp: 90 } }),
    fixture('api', { auth_mode: 'apikey', quota }),
    fixture('unknown'),
  ], 100);
  const { shortcuts, ...counts } = summary;
  assert.equal(shortcuts.length, 6);
  assert.deepEqual(counts, { cards: 6, total: 6, available: 1, limited: 0, attention: 2, resets: [] });
});

test('only confirmed identities share usage and the current card keeps its own credentials', () => {
  const older = fixture('a', { desk_identity_id: 'a', usage_updated_at: 10,
    quota: { hourly_percentage: 80, weekly_percentage: 70, hourly_reset_time: 200 } });
  const newer = fixture('b', { desk_identity_id: 'a', usage_updated_at: 20, requires_reauth: true,
    quota: { hourly_percentage: 0, weekly_percentage: 70, hourly_reset_time: 240 } });
  const separate = fixture('c', { email: older.email, quota: { hourly_percentage: 40, weekly_percentage: 50 } });
  for (const cards of [[older, newer, separate], [newer, older, separate]]) {
    const summary = summarizeAccounts(cards, 100, 'a');
    assert.deepEqual([summary.cards, summary.total, summary.available, summary.limited, summary.attention], [3, 2, 1, 1, 0]);
    assert.deepEqual(summary.resets.map(item => [item.account.id, item.time]), [['b', 240]]);
    assert.deepEqual(summary.shortcuts.map(card => card.id), ['a', 'c']);
    assert.equal(summary.shortcuts[0].quota, newer.quota);
    assert.equal(summary.shortcuts[0].tokens, older.tokens);
    assert.equal(older.quota?.hourly_percentage, 80);
  }
});

test('an exhausted snapshot wins ties and failed duplicate cards only need attention once', () => {
  const healthy = fixture('a', { desk_identity_id: 'a', quota: { hourly_percentage: 30, weekly_percentage: 20 } });
  const exhausted = fixture('b', { desk_identity_id: 'a', quota: { hourly_percentage: 30, weekly_percentage: 0 } });
  for (const cards of [[healthy, exhausted], [exhausted, healthy]]) {
    assert.equal(summarizeAccounts(cards, 100).limited, 1);
  }
  const report = summarizeAccounts([healthy, exhausted].map(card => ({ ...card, requires_reauth: true })), 100);
  assert.equal(report.attention, 1);
  assert.equal(report.available + report.limited, 0);
});

test('same-second duplicate quota keeps the stricter active window and matching metadata independently of card order', () => {
  const a = fixture('a', { desk_identity_id: 'a', usage_updated_at: 100, quota: {
    hourly_percentage: 70, weekly_percentage: 18, hourly_reset_time: 110, weekly_reset_time: 800,
    hourly_window_minutes: 300, weekly_window_minutes: 10080,
  } });
  const b = fixture('b', { desk_identity_id: 'a', usage_updated_at: 100, quota: {
    hourly_percentage: 20, weekly_percentage: 80, hourly_reset_time: 180, weekly_reset_time: 650,
    hourly_window_minutes: 180, weekly_window_minutes: 7200,
  } });
  for (const cards of [[a, b], [b, a]]) {
    const display = summarizeAccounts(cards, 100).shortcuts[0].quota;
    assert.deepEqual([display?.hourly_percentage, display?.weekly_percentage], [20, 18]);
    assert.deepEqual([display?.hourly_reset_time, display?.weekly_reset_time], [180, 800]);
    assert.deepEqual([display?.hourly_window_minutes, display?.weekly_window_minutes], [180, 10080]);
    assert.equal(summarizeAccounts(cards, 660).shortcuts[0].quota?.weekly_reset_time, 800);
  }
  assert.equal(a.quota?.hourly_percentage, 70);
  assert.equal(b.quota?.weekly_percentage, 80);
});
