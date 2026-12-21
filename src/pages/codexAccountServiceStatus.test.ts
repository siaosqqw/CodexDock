import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexAccount } from '../types/codex';
import type { CodexLocalAccessAccountHealth, CodexOverloadPoolEntry } from '../types/codexLocalAccess';
import { overloadPoolSnapshot } from '../components/codex/codexOverloadPoolModel';
import { includeServiceOnlyAccounts, projectDefaultAccounts, visibleSelection, accountPoolAction, buildAccountServiceMembership, buildAccountServiceRows, defaultServiceRemovalIds, selectedPoolActions, smartAccountOrder } from './codexAccountServiceStatus';

function account(id: string, remaining?: number): CodexAccount {
  return {
    id, email: id + '@example.test', created_at: 1, last_used: 1,
    tokens: { id_token: 'fixture', access_token: 'fixture' },
    quota: remaining == null ? undefined : { hourly_percentage: remaining, weekly_percentage: 70 },
  };
}

function health(accountId: string): CodexLocalAccessAccountHealth {
  return {
    accountId, email: accountId + '@example.test', available: true, consecutiveFailures: 0,
    lastSuccessAt: 100, lastFailureAt: null, lastFailureStatus: null, lastFailureCategory: null,
    lastFailureMessage: null, imageGenerationStatus: 'unknown', imageGenerationCheckedAt: null,
    schedulerAvailable: true, schedulerReason: null, schedulerNextRetryAt: null, cooldowns: [],
  };
}

function snapshot(ids: string[], entries: CodexOverloadPoolEntry[] = []): Parameters<typeof buildAccountServiceRows>[1] {
  return {
    collection: { accountIds: ids, apiKeys: [] }, running: true, accountHealth: ids.map(health),
    overloadPool: { autoEnabled: true, cooldownMinutes: 5, speedDispatch: true, entries, persistenceError: null },
  };
}

const entry: CodexOverloadPoolEntry = {
  accountId: 'a', reason: 'modelCapacity', model: 'demo', enteredAt: 10, retryAfterUntil: 50, retryAt: 100, trialTimedOut: false, testing: false,
};

test('账号管理和默认池区分到期待验证与仍受限的账号，保留原满载记录', () => {
  const accounts = [account('a', 0), { ...account('auth'), requires_reauth: true }, account('trial')];
  const ids = accounts.map(item => item.id);
  const state = snapshot(ids, ids.map(accountId => ({ ...entry, accountId })));
  state.accountHealth = [];
  const { cards } = overloadPoolSnapshot(accounts, state.overloadPool.entries, entry.retryAt, undefined,
    { healthByAccountId: new Map() });
  const members = new Map(cards.map(item => [item.account.id, item]));
  const { rows } = buildAccountServiceRows(accounts, state, entry.retryAt, undefined, members);
  assert.deepEqual([...rows.values()].map(row => [row.status, row.reason]),
    [['limited', '额度耗尽'], ['limited', '授权异常'], ['pending', undefined]]);
  assert.ok([...rows.values()].every(row => row.entry && !accountPoolAction(row)));
  const pending = projectDefaultAccounts(accounts, rows, cards, new Set(ids), 'pending');
  assert.equal(pending.counts.unavailable, 2);
  assert.deepEqual([...pending.allowed], ['trial']);
});

test('网络验证超时只在冷却期间标记，仍遵守上游等待期限和单次验证规则', () => {
  const state = snapshot(['a'], [{ ...entry, reason: 'trialFailed', trialTimedOut: true }]);
  const read = (at: number) => buildAccountServiceRows([account('a')], state, at).rows.get('a')!;
  assert.equal(read(20).reason, '验证超时');
  assert.equal(accountPoolAction(read(20)), undefined);
  assert.equal(accountPoolAction(read(50)), 'tryEarly');
  assert.equal(read(100).status, 'pending');
  assert.equal(read(100).reason, undefined);
  assert.equal(accountPoolAction(read(100)), undefined);
});

test('source and official transports show one status and only their selected active endpoints can be managed', () => {
  const accounts = [account('a'), account('b'), account('c')];
  const state = snapshot(['a', 'chatgpt_plan_1', 'chatgpt_plan_2', 'c']);
  state.serviceMembers = [
    { sourceAccountId: 'a', accountId: 'a', mode: 'codex', paused: true },
    { sourceAccountId: 'a', accountId: 'chatgpt_plan_1', mode: 'official', paused: false },
  ];
  state.collection!.pausedAccountIds = ['c'];
  const membership = buildAccountServiceMembership(accounts, state, new Map([['2', 'b']]));
  const { rows } = buildAccountServiceRows(accounts, state, 0, membership);
  assert.equal(rows.get('a')?.defaultMember, true);
  assert.deepEqual(rows.get('a')?.activeEndpoints, ['chatgpt_plan_1']);
  assert.deepEqual(rows.get('b')?.activeEndpoints, ['chatgpt_plan_2']);
  assert.equal(rows.get('a')?.status, 'available');
  assert.equal(rows.get('c')?.status, 'paused');
  assert.equal(accountPoolAction(rows.get('c')!), undefined);
});

test('extra scopes remain distinct from default membership and an unknown health snapshot is not reported as available', () => {
  const accounts = ['a', 'b', 'c', 'd'].map(id => account(id));
  const state = snapshot(['a', 'b']);
  state.collection!.accountPools = [{ id: 'p', label: 'Pool', accountIds: ['c'] }];
  state.collection!.imageGenerationAccountIds = ['c'];
  state.accountHealth[0].schedulerAvailable = false;
  const { rows } = buildAccountServiceRows(accounts, state, 0);
  assert.deepEqual([...rows.values()].map(row => row.status), ['limited', 'available', 'joined', 'outside']);
  assert.deepEqual(rows.get('c')?.scopes, ['命名账号池', '图片转发']);
  assert.equal(rows.get('c')?.defaultMember, false);
  assert.equal(accountPoolAction(rows.get('d')!), undefined);
  state.running = false;
  assert.equal(buildAccountServiceRows(accounts, state, 0).rows.get('b')?.status, 'stopped');
});

test('forced waiting, expiry and active trials do not allow a premature second trial', () => {
  const state = snapshot(['a'], [entry]);
  const read = (at: number) => buildAccountServiceRows([account('a')], state, at);
  assert.equal(read(20).nextChange, 50);
  assert.equal(accountPoolAction(read(20).rows.get('a')!), undefined);
  assert.equal(read(50).nextChange, 100);
  assert.equal(accountPoolAction(read(50).rows.get('a')!), 'tryEarly');
  assert.equal(read(100).rows.get('a')?.status, 'pending');
  assert.equal(accountPoolAction(read(100).rows.get('a')!), undefined);
  state.overloadPool.entries = [{ ...entry, testing: true }];
  assert.equal(read(60).rows.get('a')?.status, 'pending');
  assert.equal(accountPoolAction(read(60).rows.get('a')!), undefined);
});

test('batch operations apply only to eligible, visible, selected accounts', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const accounts = ids.map(id => account(id));
  const state = snapshot(ids, [entry]);
  state.collection!.pausedAccountIds = ['d'];
  const { rows } = buildAccountServiceRows(accounts, state, 75);
  const actions = selectedPoolActions(accounts.slice(0, 4), new Set(['a', 'b', 'd', 'e']), rows);
  assert.deepEqual(actions.move.map(row => row.accountId), ['b']);
  assert.deepEqual(actions.tryEarly.map(row => row.accountId), ['a']);
});

test('smart ordering preserves ties and separates missing windows from exhausted and failed accounts', () => {
  const accounts = [account('unknown'), account('zero', 0), account('first', 50), account('second', 50),
    account('high', 75), { ...account('invalid', 98), requires_reauth: true }, account('paused', 100)];
  const ids = accounts.map(account => account.id);
  const state = snapshot(ids);
  state.collection!.pausedAccountIds = ['paused'];
  const { rows } = buildAccountServiceRows(accounts, state, 0);
  const ordered = smartAccountOrder(accounts, rows);
  assert.deepEqual(ordered.map(item => item.id), ['high', 'first', 'second', 'unknown', 'paused', 'zero', 'invalid']);
  assert.deepEqual(accounts.map(account => account.id), ids);
});


test('removing a paused historical transport targets the default pool even after its grant is deleted', () => {
  const accounts = [account('source'), account('other')];
  const state = snapshot(['chatgpt_plan_legacy']);
  state.collection = {
    accountIds: ['chatgpt_plan_legacy'], pausedAccountIds: ['chatgpt_plan_legacy'],
    officialAccountSourceIds: { chatgpt_plan_legacy: 'source', scoped: 'source', routed: 'source' },
    imageGenerationAccountIds: ['other'],
    apiKeys: [{
      id: 'key', key: 'test', label: 'Team', enabled: true, tokenUsed: 0, createdAt: 1, updatedAt: 1,
      accountIds: ['scoped'], excludedModels: [], allowedModels: [], modelRouting: { routes: [{ providerAccountId: 'routed' }] },
    }],
  };
  const membership = buildAccountServiceMembership(accounts, state);
  const { rows } = buildAccountServiceRows(accounts, state, 0, membership);
  assert.equal(rows.get('source')?.defaultMember, true);
  assert.deepEqual(rows.get('source')?.activeEndpoints, ['scoped', 'routed']);
  assert.deepEqual(defaultServiceRemovalIds(membership, 'source'), ['chatgpt_plan_legacy']);
  assert.equal(rows.get('other')?.defaultMember, false);
  assert.throws(() => defaultServiceRemovalIds(membership, 'other'), /已不在默认账号池/);
});

test('default scope excludes independent grants, deduplicates aliases after search and isolates manual issues', () => {
  const accounts = [account('a'), account('alias'), account('paused'), account('quota', 0),
    { ...account('reauth'), requires_reauth: true }, account('onlyKey')];
  const state = snapshot(accounts.slice(0, 5).map(item => item.id));
  state.collection!.pausedAccountIds = ['paused'];
  state.collection!.accountPools = [{ id: 'p', label: 'Studio', accountIds: ['onlyKey'] }];
  state.accountHealth.push(health('onlyKey'));
  const { cards } = overloadPoolSnapshot(accounts, [], 10, undefined, {
    identityIds: { alias: 'a' }, pausedAccountIds: ['paused'],
    healthByAccountId: new Map(state.accountHealth.map(item => [item.accountId, item])),
  });
  const byId = new Map(cards.map(item => [item.account.id, item]));
  const rows = buildAccountServiceRows(accounts, state, 10, undefined, byId).rows;
  const defaults = new Set(state.collection!.accountIds);
  const all = projectDefaultAccounts(accounts, rows, cards, defaults, 'all');
  assert.deepEqual(all.counts, { all: 4, ready: 1, cooling: 0, pending: 0, paused: 1, unavailable: 2, attention: 1 });
  assert.deepEqual(all.related.get('a')?.map(item => item.id), ['alias']);
  assert.equal(rows.get('quota')?.reason, '额度耗尽');
  assert.equal(rows.get('reauth')?.reason, '授权异常');
  assert.deepEqual([...projectDefaultAccounts(accounts, rows, cards, defaults, 'attention').allowed], ['reauth']);
  const search = projectDefaultAccounts(accounts.slice(1), rows, cards, defaults, 'ready');
  assert.deepEqual(search.accounts.map(item => item.id), ['alias']);
  assert.deepEqual([...search.allowed], ['alias']);
  assert.deepEqual([...visibleSelection(new Set(['a', 'onlyKey', 'alias']), ['alias'])], ['alias']);
});

test('service-only endpoints never become switchable local records or steal an existing source', () => {
  const local = [account('local')];
  const endpoints = [...local, account('grok'), account('legacy'), account('bound')];
  const state = snapshot(endpoints.map(item => item.id));
  state.collection!.officialAccountSourceIds = { legacy: 'gone', bound: 'local' };
  const display = includeServiceOnlyAccounts(local, endpoints, buildAccountServiceMembership(endpoints, state));
  assert.deepEqual([...display.serviceOnly.keys()], ['grok', 'legacy']);
  assert.deepEqual(local.map(item => item.id), ['local']);
  const { rows } = buildAccountServiceRows(display.display, state, 10, display.membership);
  assert.deepEqual(rows.get('local')?.endpoints, ['local', 'bound']);
  assert.deepEqual(rows.get('legacy')?.endpoints, ['legacy']);
  assert.equal(rows.get('grok')?.defaultMember, true);
});

test('one source with mixed transports keeps an action within the selected status', () => {
  const accounts = [account('a'), account('auth')];
  const state = snapshot(['a', 'auth']);
  state.collection!.officialAccountSourceIds = { auth: 'a' };
  state.collection!.pausedAccountIds = ['auth'];
  const membership = buildAccountServiceMembership(accounts, state);
  const pool = overloadPoolSnapshot(accounts, [], 10, undefined, {
    officialAccountSourceIds: { auth: 'a' }, pausedAccountIds: ['auth'],
    serviceMembers: [{ accountId: 'auth', sourceAccountId: 'a', mode: 'official', paused: true }],
    healthByAccountId: new Map(state.accountHealth.map(item => [item.accountId, item])),
  });
  const local = accounts.slice(0, 1);
  const rows = buildAccountServiceRows(local, state, 10, membership).rows;
  const { allowed } = projectDefaultAccounts(local, rows, pool.cards, new Set(['a', 'auth']), 'ready');
  assert.deepEqual([...allowed], ['a']);
  assert.deepEqual(buildAccountServiceRows(local, state, 10, membership, undefined, allowed).rows.get('a')?.endpoints, ['a']);
});
