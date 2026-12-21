import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexAccount } from '../../types/codex';
import type { CodexLocalAccessAccountHealth, CodexOverloadPoolEntry } from '../../types/codexLocalAccess';
import { overloadCountdown, overloadPoolSnapshot, overloadServiceMembers, poolActionIds, poolCardGroups, poolMemberAction, poolReportRows } from './codexOverloadPoolModel';
import { defaultPoolCapacity, type PoolHealth } from './codexPoolCapacity';
import { summarizeAccountPoolHealth } from './codexLocalAccessModalModel';

function account(id: string): CodexAccount {
  return { id, email: id + '@example.test', tokens: { id_token: 'fixture', access_token: 'fixture' }, created_at: 1, last_used: 1 };
}

const entry: CodexOverloadPoolEntry = {
  accountId: 'a', reason: 'rateLimit', enteredAt: 100, model: 'example-model', retryAt: 30_000,
  retryAfterUntil: 20_000, trialTimedOut: false, testing: false,
};

test('account filters respect upstream waiting, expiry, real trial and membership changes', () => {
  const accounts = [account('a'), account('b'), account('c'), account('d')];
  const records = [entry, { ...entry, accountId: 'b', testing: true }, { ...entry, accountId: 'removed' }];
  const before = overloadPoolSnapshot(accounts, records, 1_000);
  assert.deepEqual(before.counts, { all: 4, normal: 2, cooling: 1, pending: 1, quota: 0, auth: 0, paused: 0, unavailable: 0 });
  assert.equal(before.rows[0].forcedUntil, 20_000);
  assert.equal(before.nextChange, 20_000);
  const early = overloadPoolSnapshot(accounts, records, 20_000);
  assert.equal(early.rows[0].forcedUntil, null);
  assert.equal(early.nextChange, 30_000);
  const due = overloadPoolSnapshot(accounts, records, 30_000);
  assert.deepEqual(due.counts, { all: 4, normal: 2, cooling: 0, pending: 2, quota: 0, auth: 0, paused: 0, unavailable: 0 });
  assert.equal(due.nextChange, Infinity);
  const summary = summarizeAccountPoolHealth(accounts, accounts.map(item => item.id), {
    accountHealth: [], accountPoolHealth: [], recoverySuppressedAccountIds: ['a'],
    overloadPool: { entries: records, speedDispatch: false, autoEnabled: true, cooldownMinutes: 5, persistenceError: null },
  });
  assert.equal(summary.available, 2);
  assert.equal(summary.cooldown, 0);
  assert.equal(summary.abnormal, 0);
});

test('a shared source has one visible status and retains only its selected endpoints for actions', () => {
  const paired = { ...account('chatgpt_plan_example'), api_provider_id: 'cockpit_chatgpt_plan', api_service_source_account_id: 'a' };
  const records = [entry, { ...entry, accountId: paired.id }];
  const both = overloadPoolSnapshot([account('a'), paired], records, 2_000);
  assert.deepEqual(both.counts, { all: 1, normal: 0, cooling: 1, pending: 0, quota: 0, auth: 0, paused: 0, unavailable: 0 });
  assert.deepEqual(both.rows[0].accountIds, ['a', paired.id]);
  assert.equal(both.rows[0].account.id, paired.id);
  const onlyOfficial = overloadPoolSnapshot([paired], records, 2_000);
  assert.deepEqual(onlyOfficial.rows[0].records.map(record => record.accountId), [paired.id]);
  assert.deepEqual(onlyOfficial.rows[0].accountIds, [paired.id]);
});

test('remaining time rounds up to the next second and preserves long Retry-After periods', () => {
  assert.equal(overloadCountdown(1), '00:01');
  assert.equal(overloadCountdown(-1), '00:00');
  assert.equal(overloadCountdown(300_000), '05:00');
  assert.equal(overloadCountdown(86_400_001), '24:00:01');
});

test('independent Key, named pool, routing and image members keep their actual scope without adding unrelated accounts', () => {
  const members = [account('a')];
  const all = [...members, account('b'), account('c'), account('d'), account('e'), account('unselected')];
  const scope = overloadServiceMembers(members, all, {
    accountPools: [{ id: 'named', label: 'selected', accountIds: ['a', 'c'] }],
    imageGenerationAccountIds: ['e'],
    apiKeys: [{
      id: 'k', key: 'fixture', label: 'custom', enabled: true, tokenUsed: 0, createdAt: 1, updatedAt: 1,
      accountIds: ['b', 'c'], excludedModels: [], allowedModels: [], modelRouting: { routes: [{ providerAccountId: 'd' }] },
    }],
  });
  const { rows, counts } = overloadPoolSnapshot(members, [{ ...entry, accountId: 'b' }], 120, scope);
  assert.deepEqual(counts, { all: 5, normal: 4, cooling: 1, pending: 0, quota: 0, auth: 0, paused: 0, unavailable: 0 });
  assert.deepEqual(rows.filter(row => !row.origin).map(row => row.account.id), ['a']);
  assert.deepEqual(rows[2].origin, new Set(['命名账号池', '客户端 Key']));
  assert.deepEqual(rows[1].accountIds, ['b']);
  assert.equal(rows[1].status, 'cooling');
  const dedicated = overloadPoolSnapshot(members, [], 120, scope, {
    healthByAccountId: new Map(['a', 'b', 'c'].map(id => [id, health(id)])),
  }).rows.slice(3);
  assert.deepEqual(dedicated.map(row => row.status), ['unavailable', 'unavailable']);
  assert.deepEqual(dedicated.flatMap(poolActionIds), ['d', 'e']);
});

function health(accountId: string, changes: Partial<CodexLocalAccessAccountHealth> = {}): CodexLocalAccessAccountHealth {
  return {
    accountId, email: accountId + '@example.test', available: true, consecutiveFailures: 0, lastSuccessAt: null,
    lastFailureAt: null, lastFailureStatus: null, lastFailureCategory: null, lastFailureMessage: null,
    imageGenerationStatus: 'unknown', imageGenerationCheckedAt: null, schedulerAvailable: null, schedulerReason: null,
    schedulerNextRetryAt: null, cooldowns: [], ...changes,
  };
}

test('到期后只统计可验证账号，额度重置会重新进入待验证', () => {
  const accounts: CodexAccount[] = [
    { ...account('empty'), quota: { hourly_percentage: 0, weekly_percentage: 70, hourly_reset_time: 40 } },
    { ...account('floor'), quota: { hourly_percentage: 10, weekly_percentage: 70 } },
    { ...account('rejected'), quota_error: { message: 'API 返回错误 401', timestamp: 1 } },
    { ...account('apiOnly'), requires_reauth: true, reauth_reason: 'refresh_token_expired',
      tokens: { id_token: 'fixture', access_token: 'at-fixture' } },
    account('allModels'), account('oneModel'), account('unknown'), account('paused'),
    { ...account('testing'), requires_reauth: true },
  ];
  const accountIds = accounts.map(item => item.id);
  const entries = accountIds.map(accountId => ({ ...entry, accountId, testing: accountId === 'testing' }));
  const accountHealth = ['allModels', 'oneModel'].map(id => health(id, { available: false, cooldowns: [
    { modelId: id === 'allModels' ? '*' : 'gpt-test', reason: 'quota_exhausted', nextRetryAt: 50_000, remainingMs: 20_000 },
  ] }));
  const collection = { accountIds, pausedAccountIds: ['paused'], accountQuotaFloors: { floor: { hourlyPercent: 10, weeklyPercent: null } } };
  const state = { collection, accountHealth, quotaReserveStatus: null,
    overloadPool: { entries, autoEnabled: true, speedDispatch: true, cooldownMinutes: 5, persistenceError: null } };
  const read = (now: number) => {
    const snapshot = overloadPoolSnapshot(accounts, entries, now, undefined, {
      ...collection, healthByAccountId: new Map(accountHealth.map(item => [item.accountId, item])),
    });
    const capacity = defaultPoolCapacity(state, accounts, now);
    assert.equal(capacity.pending, snapshot.counts.pending);
    assert.equal(capacity.unavailable, snapshot.counts.quota + snapshot.counts.auth);
    return snapshot;
  };
  assert.equal(read(29_000).counts.cooling, 7);
  const due = read(30_000);
  assert.deepEqual(due.cards.map(card => card.status),
    ['quota', 'quota', 'auth', 'pending', 'quota', 'pending', 'pending', 'paused', 'pending']);
  assert.equal(due.nextChange, 40_000);
  assert.equal(read(40_000).counts.pending, 5);
  assert.equal(read(50_000).counts.pending, 6);
});

test('同源账号有一个可试用的接入端即可待验证，暂停该端后显示另一端的授权限制', () => {
  const accounts = [{ ...account('a'), requires_reauth: true },
    { ...account('official'), api_provider_id: 'cockpit_chatgpt_plan', api_service_source_account_id: 'a' }];
  const read = (pausedAccountIds: string[]) => overloadPoolSnapshot(accounts, [entry], entry.retryAt, undefined,
    { healthByAccountId: new Map(), pausedAccountIds });
  assert.equal(read([]).rows[0].status, 'pending');
  assert.deepEqual(read([]).cards.map(card => card.status), ['auth', 'pending']);
  assert.equal(read(['official']).rows[0].status, 'auth');
});

test('card filters distinguish current quota, confirmed auth failures and pauses without replaying old failures', () => {
  const accounts = ['ok', 'overloaded', 'due', 'quota', 'auth', 'paused'].map(account);
  const records = [{ ...entry, accountId: 'overloaded' }, { ...entry, accountId: 'due', retryAt: 900, retryAfterUntil: null },
    { ...entry, accountId: 'paused' }];
  const healthByAccountId = new Map([
    ['ok', health('ok', { lastFailureStatus: 401, schedulerReason: 'reauthorization_required', schedulerAvailable: true })],
    ['quota', health('quota', { available: false, cooldowns: [
      { modelId: 'gpt-test', reason: 'quota_exhausted', nextRetryAt: 3_000, remainingMs: 2_000 },
      { modelId: 'other', reason: 'throttled', nextRetryAt: 2_000, remainingMs: 1_000 },
    ] })],
    ['auth', health('auth', { available: false, schedulerReason: 'reauthorization_required', schedulerAvailable: false })],
  ]);
  const state = { healthByAccountId, pausedAccountIds: ['paused'] };
  const snapshot = overloadPoolSnapshot(accounts, records, 1_000, undefined, state);
  assert.deepEqual(snapshot.counts, { all: 6, normal: 1, cooling: 1, pending: 1, quota: 1, auth: 1, paused: 1, unavailable: 0 });
  assert.deepEqual(snapshot.rows.map(row => row.status), ['normal', 'cooling', 'pending', 'quota', 'auth', 'paused']);
  assert.deepEqual(snapshot.rows[3].channels[0].quotas.map(item => item.modelId), ['gpt-test']);
  assert.equal(snapshot.rows[4].channels[0].authHint, undefined);
  assert.equal(snapshot.nextChange, 3_000);
  const later = overloadPoolSnapshot(accounts, records, 3_000, undefined, state);
  assert.equal(later.rows[3].status, 'unavailable'); // still unavailable until the service publishes a healthy snapshot
  assert.equal(later.nextChange, 20_000);
});

test('shared credentials keep one row, a healthy transport and its own targeted authorization action', () => {
  const oauth = { ...account('a'), requires_reauth: true };
  const official = { ...account('chatgpt_plan_example'), api_provider_id: 'cockpit_chatgpt_plan', api_service_source_account_id: 'a' };
  const healthByAccountId = new Map([[official.id, health(official.id)]]);
  const both = overloadPoolSnapshot([oauth, official], [], 1_000, undefined, { healthByAccountId });
  assert.equal(both.counts.all, 1);
  assert.equal(both.rows[0].status, 'normal');
  assert.deepEqual(both.rows[0].channels.map(item => item.auth && !item.authHint), [true, false]);
  const one = overloadPoolSnapshot([oauth, official], [], 1_000, undefined, { healthByAccountId, pausedAccountIds: [official.id] });
  assert.equal(one.rows[0].status, 'auth');
  assert.equal(one.rows[0].channels[0].blocked, false);
  const bound = overloadPoolSnapshot([oauth], [], 1_000, undefined, { healthByAccountId: new Map([['a', health('a')]]), officialAccountBindings: { a: 'grant' } });
  assert.equal(bound.rows[0].status, 'normal');
  assert.equal(bound.rows[0].channels[0].auth, false);
});

test('no guessed quota reset date or OAuth login for unsupported ACP credentials', () => {
  const accounts = [account('quota'), { ...account('key'), auth_mode: 'apikey' as const }, account('workbuddy-oauth:abc')];
  const healthByAccountId = new Map(accounts.map(({ id }) => [id, health(id, id === 'quota'
    ? { cooldowns: [{ modelId: '*', reason: 'quota_exhausted', nextRetryAt: 0, remainingMs: 0 }] }
    : { schedulerAvailable: false, schedulerReason: 'reauthorization_required' })]));
  const snapshot = overloadPoolSnapshot(accounts, [], 3_000, undefined, { healthByAccountId });
  assert.equal(snapshot.nextChange, Infinity);
  assert.deepEqual(snapshot.rows.map(row => row.status), ['quota', 'auth']);
  assert.match(snapshot.rows[1].channels[0].authHint!, /编辑.*API Key/);
  assert.equal(snapshot.rows.some(row => row.account.id === 'workbuddy-oauth:abc'), false);
});

test('batch actions respect forced waits, trials in progress, pauses and exact selected endpoint IDs', () => {
  const accounts = ['a', 'b', 'c', 'd', 'e'].map(account);
  const records = [entry, { ...entry, accountId: 'b', retryAfterUntil: null },
    { ...entry, accountId: 'c', testing: true, retryAfterUntil: null }];
  const state = { healthByAccountId: new Map([['e', health('e')]]), pausedAccountIds: ['d'] };
  const before = overloadPoolSnapshot(accounts, records, 1_000, undefined, state);
  assert.deepEqual(before.rows.map(poolMemberAction), [undefined, 'tryEarly', undefined, undefined, 'move']);
  assert.deepEqual(before.rows.filter(row => poolMemberAction(row) === 'tryEarly').flatMap(poolActionIds), ['b']);
  assert.deepEqual(before.rows.filter(row => poolMemberAction(row) === 'move').flatMap(poolActionIds), ['e']);
  const after = overloadPoolSnapshot(accounts, records, 20_000, undefined, state);
  assert.deepEqual(after.rows.filter(row => poolMemberAction(row) === 'tryEarly').flatMap(poolActionIds), ['a', 'b']);
  const due = overloadPoolSnapshot(accounts, records, 30_000, undefined, state);
  assert.deepEqual(due.rows.filter(row => poolMemberAction(row) === 'tryEarly').flatMap(poolActionIds), []);
});

test('pool counts follow the overview by confirmed identity and respect upstream waits on every alias', () => {
  const accounts = ['a', 'b', 'c'].map(account);
  const identityIds = { a: 'a', b: 'a' };
  const accountHealth = accounts.map(item => health(item.id));
  const state = {
    collection: { accountIds: accounts.map(item => item.id) }, accountHealth, quotaReserveStatus: null,
    overloadPool: { entries: [entry], identityIds, autoEnabled: true, speedDispatch: false, cooldownMinutes: 5, persistenceError: null },
  };
  const ids = new Set(state.collection.accountIds);
  for (const now of [1_000, 20_000, 30_000]) {
    const { cards } = overloadPoolSnapshot(accounts, [entry], now, undefined, {
      identityIds, healthByAccountId: new Map(accountHealth.map(item => [item.accountId, item])),
    });
    const capacity = defaultPoolCapacity(state, accounts, now);
    const { counts, filtered, eligible, cardCount } = poolCardGroups(cards, ids, '', 'all');
    assert.equal(cardCount, capacity.cards);
    assert.equal(counts.all, capacity.total);
    assert.equal(counts.normal, capacity.ready);
    assert.equal(counts.pending, capacity.pending);
    assert.equal(counts.cooling, capacity.cooling);
    assert.deepEqual(filtered.map(group => group.cards.length), [2, 1]);
    assert.deepEqual(eligible.flatMap(poolActionIds), ['c']);
    assert.deepEqual(poolCardGroups(cards, ids, '', 'cooling').eligible.flatMap(poolActionIds), now === 20_000 ? ['a'] : []);
  }
});

test('matching one alias selects it once and cannot bring a Key-only grant into default pool actions', () => {
  const members = [{ ...account('a'), requires_reauth: true }, account('paused')];
  const sibling = { ...account('b'), account_note: '紫水晶', tags: ['EMBER'] };
  const state = {
    identityIds: { a: 'a', b: 'a' }, pausedAccountIds: ['paused'],
    healthByAccountId: new Map([['b', health('b')]]),
  };
  const scope = { extras: [sibling], sources: new Map([['b', new Set(['客户端 Key'])]]) };
  const { cards } = overloadPoolSnapshot(members, [], 1_000, scope, state);
  const all = poolCardGroups(cards, null, '', 'all');
  assert.equal(all.counts.all, 2);
  assert.equal(all.counts.normal, 1);
  assert.equal(all.counts.attention, 1);
  assert.deepEqual(all.eligible.flatMap(poolActionIds), ['b']);
  const defaults = poolCardGroups(cards, new Set(['a', 'paused']), '', 'all');
  assert.equal(defaults.counts.normal, 0);
  assert.equal(defaults.counts.auth, 1);
  assert.equal(defaults.eligible.length, 0);
  assert.deepEqual(poolCardGroups(cards, null, '', 'attention').matchingCards.map(card => card.account.id), ['a']);
  for (const phrase of ['紫水晶', ' embeR ', 'b@example.test']) {
    const match = poolCardGroups(cards, null, phrase, 'all');
    assert.equal(match.cardCount, 1);
    assert.deepEqual(match.eligible.flatMap(poolActionIds), ['b']);
    assert.equal(poolCardGroups(cards, new Set(['a']), phrase, 'all').counts.all, 0);
  }
});

test('neither identical emails nor stale local identities merge different workspaces or independent bindings', () => {
  const accounts = ['a', 'b'].map(id => ({ ...account(id), email: 'same@example.test', organization_id: id, desk_identity_id: 'a' }));
  const healthByAccountId = new Map(accounts.map(item => [item.id, health(item.id)]));
  const cases: PoolHealth[] = [
    { healthByAccountId, identityIds: {} },
    { healthByAccountId, identityIds: { b: 'a' }, officialAccountBindings: { a: 'independent' } },
  ];
  for (const settings of cases) {
    const { cards } = overloadPoolSnapshot(accounts, [], 1_000, undefined, settings);
    const groups = poolCardGroups(cards, null, 'same@', 'all');
    assert.equal(groups.counts.all, 2);
    assert.deepEqual(groups.eligible.flatMap(poolActionIds), ['a', 'b']);
  }
});

test('paired usage stays aggregated while filtered reports retain only the visible endpoint', () => {
  const oauth = { ...account('a'), requires_reauth: true };
  const official = { ...account('chatgpt_plan_example'), api_provider_id: 'cockpit_chatgpt_plan', api_service_source_account_id: 'a' };
  const { rows, cards } = overloadPoolSnapshot([oauth, official], [], 1_000, undefined, {
    healthByAccountId: new Map([[official.id, health(official.id)]]),
  });
  assert.equal(cards.length, 2);
  assert.deepEqual(poolReportRows(rows, cards).map(row => row.accountIds), [['a', official.id]]);
  const matches = poolCardGroups(cards, null, '', 'normal');
  assert.deepEqual(matches.matchingCards.map(card => card.account.id), [official.id]);
  assert.deepEqual(poolReportRows(rows, matches.matchingCards).map(row => row.accountIds), [[official.id]]);
});
