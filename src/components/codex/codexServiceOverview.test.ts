import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultPoolCapacity } from './codexPoolCapacity';
import { parseCapacityThreshold } from './useCodexCapacityThreshold';
import { hour } from '../../desk/workspaceMetrics';
import type { CodexAccount, CodexQuota } from '../../types/codex';
import type { CodexLocalAccessAccountHealth, CodexLocalAccessApiKey, CodexOverloadPoolEntry, CodexRoutePreview } from '../../types/codexLocalAccess';
import { overloadPoolSnapshot } from './codexOverloadPoolModel';
import { keyAvailability, poolMaintenance, previewAvailability } from './codexServiceOverviewModel';

const now = Date.UTC(2026, 11, 16, 6);
const reset = (hours: number) => (now + hours * hour) / 1000;
const exhausted: CodexQuota = { hourly_percentage: 0, weekly_percentage: 42, hourly_reset_time: reset(1) };
function account(id: string, changes: Partial<CodexAccount> = {}): CodexAccount {
  return { id, email: id + '@example.test', tokens: { id_token: 'fixture', access_token: 'fixture' }, created_at: 1, last_used: 1, ...changes };
}
function health(accountId: string, changes: Partial<CodexLocalAccessAccountHealth> = {}): CodexLocalAccessAccountHealth {
  return {
    accountId, email: accountId + '@example.test', available: true, consecutiveFailures: 0, lastSuccessAt: null,
    lastFailureAt: null, lastFailureStatus: null, lastFailureCategory: null, lastFailureMessage: null,
    imageGenerationStatus: 'unknown', imageGenerationCheckedAt: null, schedulerAvailable: null, schedulerReason: null,
    schedulerNextRetryAt: null, cooldowns: [], ...changes,
  };
}
function isolation(accountId: string, hours: number): CodexOverloadPoolEntry {
  return { accountId, reason: 'rateLimit', enteredAt: now - 1000, model: 'example-model',
    retryAt: now + hours * hour, retryAfterUntil: null, trialTimedOut: false, testing: false };
}
function key(id: string, changes: Partial<CodexLocalAccessApiKey> = {}): CodexLocalAccessApiKey {
  return { id, label: id, key: 'private-placeholder', enabled: true, tokenUsed: 0, createdAt: 1, updatedAt: 1,
    allowedModels: [], excludedModels: [], ...changes };
}
const inherits = (item: CodexLocalAccessApiKey) => item.inheritAccountPool ?? !item.accountIds?.length;

test('forecast separates quota from trials and uses the last exhausted window without masking short balances', () => {
  const accounts = [
    account('near', { quota: exhausted }),
    account('both', { quota: { ...exhausted, weekly_percentage: 0, weekly_reset_time: reset(6) } }),
    account('weekly', { quota: { hourly_percentage: 64, hourly_reset_time: reset(32), weekly_percentage: 0, weekly_reset_time: reset(24) } }),
    account('unknown', { quota: { hourly_percentage: 0, weekly_percentage: 90 } }),
    account('expired', { quota: { ...exhausted, hourly_reset_time: reset(-1) } }),
    account('busy', { quota: exhausted }), account('trial'), account('paused', { quota: exhausted }),
    account('auth', { quota: exhausted, requires_reauth: true }),
  ];
  const { rows } = overloadPoolSnapshot(accounts, [isolation('busy', 4), isolation('trial', 0)], now,
    undefined, { healthByAccountId: new Map(), pausedAccountIds: ['paused'] });
  const plan = poolMaintenance(rows, now);
  assert.deepEqual(plan.windows, [{ hours: 1, quota: 1, trial: 0 }, { hours: 6, quota: 2, trial: 1 }, { hours: 24, quota: 3, trial: 1 }]);
  assert.equal(plan.unknown, 2);
  assert.deepEqual(plan.refreshIds, ['near']);
  assert.deepEqual(plan.checkIds, ['near', 'both', 'weekly', 'unknown', 'expired']);
  assert.deepEqual(plan.issues.map(item => item.endpoint.id), ['auth']);
});

test('满载与额度同时受限时按较晚的期限预测，已到期的额度受限账号可手动核验', () => {
  const accounts = [
    account('due', { quota: exhausted }),
    account('later', { quota: { ...exhausted, hourly_reset_time: reset(6) } }),
    account('unknown', { quota: { hourly_percentage: 0, weekly_percentage: 60 } }),
    account('trial'), account('testing', { quota: exhausted }),
    account('auth', { requires_reauth: true }), account('unavailable', { service_source_issue: 'unavailable' }),
  ];
  const entries = accounts.map(({ id }) => ({ ...isolation(id, id === 'later' || id === 'unavailable' ? 1 : 0), testing: id === 'testing' }));
  const { rows } = overloadPoolSnapshot(accounts, entries, now, undefined, { healthByAccountId: new Map() });
  const plan = poolMaintenance(rows, now);
  assert.deepEqual(plan.windows, [{ hours: 1, quota: 1, trial: 0 }, { hours: 6, quota: 2, trial: 0 }, { hours: 24, quota: 2, trial: 0 }]);
  assert.equal(plan.unknown, 1);
  assert.deepEqual(plan.refreshIds, ['due']);
  assert.deepEqual(plan.checkIds, ['due', 'unknown']);
  assert.deepEqual(plan.issues.map(item => item.endpoint.id), ['auth']);
});

test('同源授权有可试用接入端时，不重复预测另一个接入端的额度重置', () => {
  const accounts = [account('a', { quota: exhausted }),
    account('chatgpt_plan_a', { api_provider_id: 'cockpit_chatgpt_plan', api_service_source_account_id: 'a' })];
  const { rows } = overloadPoolSnapshot(accounts, [isolation('a', 0)], now, undefined, { healthByAccountId: new Map() });
  const plan = poolMaintenance(rows, now);
  assert.ok(plan.windows.every(window => window.quota === 0 && window.trial === 0));
  assert.equal(plan.unknown, 0);
});

test('quota cooldowns distinguish model limits, unknown dates, and account-wide deadlines', () => {
  const accounts = ['model', 'unknown', 'scheduled', 'both'].map(id => account(id, { quota: id === 'both' ? exhausted : undefined }));
  const healthByAccountId = new Map(accounts.map(({ id }) => [id, health(id, { cooldowns: [{
    modelId: id === 'model' ? 'gpt-test' : '*', reason: 'quota_exhausted',
    nextRetryAt: id === 'unknown' ? 0 : now + (id === 'both' ? 6 : 1) * hour, remainingMs: 0,
  }] })]));
  const plan = poolMaintenance(overloadPoolSnapshot(accounts, [], now, undefined, { healthByAccountId }).rows, now);
  assert.equal(plan.modelOnly, 1);
  assert.equal(plan.unknown, 1);
  assert.deepEqual(plan.refreshIds, ['scheduled']);
  assert.deepEqual(plan.windows.map(item => item.quota), [1, 2, 2]);
});

test('maintenance only queries active native OAuth endpoints and never authorizes linked providers as Codex', () => {
  const accounts = [
    account('a', { requires_reauth: true }), account('bound', { quota: exhausted }), account('third', { auth_mode: 'apikey' }),
    account('chatgpt_plan_a', { api_provider_id: 'cockpit_chatgpt_plan', api_service_source_account_id: 'a' }),
    account('workbuddy-oauth:abc'), account('native'),
  ];
  const healthByAccountId = new Map([['third', health('third', { schedulerAvailable: false, schedulerReason: 'reauthorization_required' })]]);
  const { rows } = overloadPoolSnapshot(accounts, [], now, undefined, { healthByAccountId, officialAccountBindings: { bound: 'grant' } });
  const plan = poolMaintenance(rows, now);
  assert.deepEqual(plan.refreshIds, []);
  assert.deepEqual(plan.checkIds, ['native']);
  assert.deepEqual(plan.issues.map(item => [item.endpoint.id, !!item.authHint]), [['a', false], ['third', true]]);
});

test('a healthy endpoint does not grant another Key access to its unavailable sibling', () => {
  const paired = account('chatgpt_plan_a', { api_provider_id: 'cockpit_chatgpt_plan', api_service_source_account_id: 'a' });
  const accounts = [account('a', { requires_reauth: true }), paired, account('busy'), account('other'), account('unknown')];
  const healthByAccountId = new Map(accounts.slice(0, 4).map(item => [item.id, health(item.id)]));
  const { rows } = overloadPoolSnapshot(accounts, [isolation('busy', 1)], now, undefined, { healthByAccountId });
  const keys = [
    key('default'), key('pinned', { accountIds: ['a'] }), key('isolated', { accountIds: ['busy'] }),
    key('empty', { inheritAccountPool: false, accountIds: [] }),
    key('named', { accountPoolId: 'team', accountIds: ['other'] }), key('missing', { accountPoolId: 'missing' }),
    key('route', { modelRouting: { routes: [{ providerAccountId: 'other' }] } }),
  ];
  const collection = { accountIds: ['a', paired.id, 'busy', 'unknown'], apiKeys: keys,
    accountPools: [{ id: 'team', label: 'team', accountIds: ['other'] }] };
  const report = keyAvailability(collection, rows, now, inherits);
  assert.deepEqual(report.estimates.map(item => item.estimate), [
    { total: 3, ready: 1 }, { total: 1, ready: 0 }, { total: 1, ready: 0 }, { total: 0, ready: 0 },
    { total: 1, ready: 1 }, { total: 0, ready: 0 }, null,
  ]);
  assert.ok(!JSON.stringify(report.estimates).includes('private-placeholder'));
  assert.equal(keyAvailability({ ...collection, apiKeys: [] }, rows, now, inherits).estimates[0].id, 'native:primary');
});

test('key restrictions use UTC budget periods and keep disabled keys out of availability estimates', () => {
  const daily = { usedMicrousd: 550, imageRequests: 0, start: Date.UTC(2026, 11, 16) };
  const budget = { period: 'lifetime' as const, dailyLimitMicrousd: 500, limitMicrousd: null, maxConcurrent: null, dailyImageLimit: null };
  const budgetUsage = { lifetimeMicrousd: 550, unmeteredRequests: 0, daily, weekly: daily, monthly: daily };
  const accounts = [account('a')];
  const { rows } = overloadPoolSnapshot(accounts, [], now, undefined, { healthByAccountId: new Map([['a', health('a')]]) });
  const collection = { accountIds: ['a'], apiKeys: [key('disabled', { enabled: false }), key('tokens', { tokenUsed: 6, tokenLimit: 6 }),
    key('budget', { budget, budgetUsage })] };
  const report = keyAvailability(collection, rows, now, inherits);
  assert.deepEqual(report.estimates.map(item => item.blocked), ['已停用', 'Token 已用尽', '今日预算已用尽']);
  assert.deepEqual(report.estimates.map(item => item.estimate?.ready), [0, 0, 0]);
  assert.equal(keyAvailability(collection, rows, now + 24 * hour, inherits).estimates[2].estimate?.ready, 1);
});

test('native preview counts idle sources once and excludes pending trials, busy and soft-fallback candidates', () => {
  const preview: CodexRoutePreview = { softFallback: false, randomSelection: false, speedDispatch: false,
    candidates: ['a', 'official', 'b', 'c'].map(accountId => ({ accountId, model: 'test', busy: accountId === 'b', trial: accountId === 'c', activeRequests: 0, concurrencyLimit: 0, slowUntilMs: null,
      speed: { samples: 0, medianMs: null, recentFailures: 0, recentSlow: 0, score: null, successRate: null, overloads: 0 } })) };
  const sources = new Map([['official', 'a']]);
  assert.equal(previewAvailability(preview, sources), 1);
  assert.equal(previewAvailability({ ...preview, softFallback: true }, sources), 0);
});

test('capacity counts confirmed identities, keeps every card editable and checks health within each Key', () => {
  const identityIds = { a: 'a', b: 'a' };
  const accounts = ['a', 'b', 'c'].map(id => account(id));
  const accountHealth = accounts.map(({ id }) => health(id));
  const state = {
    collection: { accountIds: ['a', 'b', 'c'] },
    overloadPool: { entries: [], speedDispatch: true, cooldownMinutes: 5, autoEnabled: true, persistenceError: null, identityIds },
    accountHealth, quotaReserveStatus: null,
  };
  assert.deepEqual(defaultPoolCapacity(state, accounts, now),
    { cards: 3, total: 2, ready: 2, pending: 0, cooling: 0, paused: 0, unavailable: 0 });
  const scope = { healthByAccountId: new Map(accountHealth.map(item => [item.accountId, item])), identityIds, pausedAccountIds: ['b'] };
  const { rows } = overloadPoolSnapshot(accounts, [], now, undefined, scope);
  assert.deepEqual(rows.map(row => row.account.id), ['a', 'b', 'c']);
  assert.deepEqual(keyAvailability({ ...state.collection, apiKeys: [key('all'), key('fixed', { accountIds: ['b'] })] },
    rows, now, inherits).estimates.map(item => item.estimate), [{ ready: 2, total: 2 }, { ready: 0, total: 1 }]);
  const blocked = { ...state, overloadPool: { ...state.overloadPool, entries: [isolation('a', 1)] } };
  assert.equal(defaultPoolCapacity(blocked, accounts, now).ready, 1);
  assert.equal(defaultPoolCapacity(blocked, accounts, now + hour).pending, 1);
  const isolatedRows = overloadPoolSnapshot(accounts, blocked.overloadPool.entries, now, undefined, scope).rows;
  assert.equal(poolMaintenance(isolatedRows, now).windows[0].trial, 1);
  assert.equal(keyAvailability({ ...state.collection, apiKeys: [key('b', { accountIds: ['b'] })] },
    overloadPoolSnapshot(accounts, blocked.overloadPool.entries, now, undefined, { ...scope, pausedAccountIds: [] }).rows,
    now, inherits).estimates[0].estimate?.ready, 0);
});

test('authoritative service IDs separate an independent official binding from a duplicate catalog card', () => {
  const cards = ['a', 'b'].map(id => account(id, { desk_identity_id: 'a' }));
  const accountHealth = cards.map(item => health(item.id));
  const state = {
    collection: { accountIds: ['a', 'b'], officialAccountBindings: { a: 'grant' } },
    overloadPool: { entries: [isolation('a', 1)], speedDispatch: false, cooldownMinutes: 5, autoEnabled: true, persistenceError: null, identityIds: {} },
    accountHealth, quotaReserveStatus: null,
  };
  assert.deepEqual(defaultPoolCapacity(state, cards, now),
    { cards: 2, total: 2, ready: 1, pending: 0, cooling: 1, paused: 0, unavailable: 0 });
  assert.equal(defaultPoolCapacity({ ...state, collection: { accountIds: ['a', 'b'] } }, cards, now).total, 2);
});

test('a blocked OAuth reserve follows confirmed aliases across Keys without blocking an independent official binding', () => {
  const cards = ['a', 'b', 'c'].map(id => account(id, { desk_identity_id: id === 'b' ? 'a' : id }));
  const accountHealth = cards.map(item => health(item.id));
  const state = {
    collection: { accountIds: ['a', 'b', 'c'] }, accountHealth,
    overloadPool: { entries: [], speedDispatch: false, cooldownMinutes: 5, autoEnabled: true, persistenceError: null,
      identityIds: { a: 'a', b: 'a' } },
    quotaReserveStatus: { accountId: 'a', blocked: true, warning: false, snapshotFresh: true, snapshotUpdatedAt: now,
      effectiveWindow: 'hourly' as const, effectiveRemainingPercent: 8, effectiveReservePercent: 10 },
  };
  assert.deepEqual(defaultPoolCapacity(state, cards, now),
    { cards: 3, total: 2, ready: 1, pending: 0, cooling: 0, paused: 0, unavailable: 1 });
  const scope = { healthByAccountId: new Map(accountHealth.map(item => [item.accountId, item])),
    quotaReserveStatus: state.quotaReserveStatus, identityIds: state.overloadPool.identityIds };
  const keys = { accountIds: [], apiKeys: [key('b', { accountIds: ['b'] }), key('c', { accountIds: ['c'] })] };
  const { rows } = overloadPoolSnapshot(cards, [], now, undefined, scope);
  assert.deepEqual(keyAvailability(keys, rows, now, inherits).estimates.map(item => item.estimate?.ready), [0, 1]);
  const separate = overloadPoolSnapshot(cards, [], now, undefined, { ...scope, identityIds: {}, officialAccountBindings: { a: 'grant' } });
  assert.deepEqual(separate.rows.map(row => row.status), ['normal', 'normal', 'normal']);
  const aliases = { ...scope, identityIds: {}, quotaReserveStatus: { ...state.quotaReserveStatus, sharedAccountIds: ['b'] } };
  const withoutBoundCard = cards.slice(1);
  const limited = overloadPoolSnapshot(withoutBoundCard, [], now, undefined, aliases);
  assert.deepEqual(limited.rows.map(row => row.status), ['quota', 'normal']);
  assert.deepEqual(keyAvailability(keys, limited.rows, now, inherits).estimates.map(item => item.estimate?.ready), [0, 1]);
  for (const options of [{ officialAccountBindings: { b: 'grant' } },
    { quotaReserveStatus: { ...aliases.quotaReserveStatus, blocked: false } }]) {
    const released = overloadPoolSnapshot(withoutBoundCard, [], now, undefined, { ...aliases, ...options });
    assert.deepEqual(released.rows.map(row => row.status), ['normal', 'normal']);
  }
});

test('duplicate OAuth cards use the newest quota and each window’s strictest floor even when the scoped Key only selects one card', () => {
  const cards = [
    account('a', { quota: { hourly_percentage: 75, weekly_percentage: 55 }, usage_updated_at: 100 }),
    account('b', { quota: { hourly_percentage: 50, weekly_percentage: 25 }, usage_updated_at: 200 }),
  ];
  const scope = { identityIds: { a: 'a', b: 'a' }, healthByAccountId: new Map(cards.map(item => [item.id, health(item.id)])),
    accountQuotaFloors: { a: { hourlyPercent: 20, weeklyPercent: 30 }, b: { hourlyPercent: 40, weeklyPercent: 10 } } };
  for (const ordered of [cards, [...cards].reverse()]) {
    const { rows } = overloadPoolSnapshot(ordered, [], now, undefined, scope);
    for (const row of rows) {
      assert.deepEqual(row.channels[0].floor, { hourlyPercent: 40, weeklyPercent: 30 });
      assert.equal(row.channels[0].reserved, true);
      assert.equal(row.status, 'quota');
      assert.equal(row.details.quota?.weekly_percentage, 25);
    }
    assert.equal(keyAvailability({ accountIds: [], apiKeys: [key('b', { accountIds: ['b'] })] }, rows, now, inherits).estimates[0].estimate?.ready, 0);
  }
  const cleared = overloadPoolSnapshot(cards, [], now, undefined, { ...scope, accountQuotaFloors: { b: scope.accountQuotaFloors.b } });
  assert.ok(cleared.rows.every(row => row.channels[0].ready));
  assert.equal(cards[0].quota?.weekly_percentage, 55);
});

test('team credits keep a depleted window usable, while explicit spending restrictions, pending authorization and cooldowns block it', () => {
  const withCredits = { ...exhausted, raw_data: { plan_type: 'team', credits: { has_credits: true } } };
  const accounts = [account('credits', { quota: withCredits }),
    account('blocked', { quota: { ...withCredits, raw_data: { ...withCredits.raw_data, spend_control: { reached: true } } } }),
    account('pending', { authorization_status: 'pending' }), account('cooldown'), account('missing')];
  const accountHealth = accounts.slice(0, 4).map(item => health(item.id, item.id !== 'cooldown' ? {} : {
    available: false, cooldowns: [{ modelId: '*', reason: 'upstream_error', nextRetryAt: now + 3600, remainingMs: 3600 }],
  }));
  const state = {
    collection: { accountIds: accounts.map(item => item.id) }, accountHealth, quotaReserveStatus: null,
    overloadPool: { entries: [], speedDispatch: true, autoEnabled: true, cooldownMinutes: 5, persistenceError: null },
  };
  assert.equal(defaultPoolCapacity(state, accounts, now).ready, 1);
  const { rows } = overloadPoolSnapshot(accounts, [], now, undefined, {
    healthByAccountId: new Map(accountHealth.map(item => [item.accountId, item])),
  });
  assert.deepEqual(rows.map(row => row.status), ['normal', 'quota', 'auth', 'unavailable', 'unavailable']);
  assert.deepEqual(poolMaintenance(rows, now).refreshIds, ['blocked']);
});

test('same-second Team spending limits retain the original credit evidence in either card order', () => {
  const a = account('a', { usage_updated_at: 100, quota: { ...exhausted, hourly_percentage: 80,
    raw_data: { plan_type: 'team', credits: { has_credits: true } } } });
  const scope = { identityIds: { a: 'a', b: 'a' }, healthByAccountId: new Map(['a', 'b'].map(id => [id, health(id)])) };
  for (const raw of [
    { plan_type: 'team', spend_control: { reached: true }, credits: { has_credits: true, balance: 5 } },
    { plan_type: 'team', credits: { overage_limit_reached: true, balance: 10 } },
  ]) {
    const b = account('b', { usage_updated_at: 100, quota: { ...exhausted, raw_data: raw } });
    for (const cards of [[a, b], [b, a]]) {
      const { rows } = overloadPoolSnapshot(cards, [], now, undefined, scope);
      assert.deepEqual(rows.map(row => row.status), ['quota', 'quota']);
      for (const row of rows) assert.equal(row.details.quota?.raw_data, raw);
      assert.equal(poolMaintenance(rows, now).windows[0].quota, 1);
    }
  }
});

test('local capacity threshold defaults to three, accepts zero to disable and rejects invalid persisted values', () => {
  for (const raw of [null, '', '-1', '1.2', 'Infinity', 'foo']) assert.equal(parseCapacityThreshold(raw), 3);
  assert.equal(parseCapacityThreshold('0'), 0);
  assert.equal(parseCapacityThreshold('12'), 12);
});
