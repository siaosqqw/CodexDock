import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexRefreshItem } from '../../services/codexService';
import { loadHookModule } from '../../../tests/helpers/reactHookHarness';
import type { CodexAccount } from '../../types/codex';
import type { useCodexRefreshReport } from './CodexRefreshReport';
import * as model from './codexRefreshReportModel';
import { accountRefreshScope, failedRefreshIds, mergeRefreshRetry, planRefreshRetry, visibleRefreshAccounts } from './codexRefreshReportModel';

const rows: CodexRefreshItem[] = [
  { accountId: 'a', status: 'success', reason: '已处理' },
  { accountId: 'b', status: 'failed', reason: '查询超时' },
  { accountId: 'c', status: 'skipped', reason: '分组已关闭额度刷新' },
  { accountId: 'd', status: 'failed', reason: '网络请求失败' },
];

test('retry addresses only failed members still eligible and retains all other outcomes in order', () => {
  const plan = planRefreshRetry(rows, new Set(['a', 'b', 'c', 'e']));
  assert.deepEqual(plan.ids, ['b']);
  assert.deepEqual(plan.skipped.map(item => [item.accountId, item.status]), [['d', 'skipped']]);
  const revised = mergeRefreshRetry(rows, [
    { accountId: 'b', status: 'success', reason: '已处理' },
    ...plan.skipped,
  ]);
  assert.deepEqual(revised.map(item => item.accountId), ['a', 'b', 'c', 'd']);
  assert.deepEqual(revised.map(item => item.status), ['success', 'success', 'skipped', 'skipped']);
  assert.deepEqual(failedRefreshIds(revised), []);
  assert.deepEqual(failedRefreshIds(rows), ['b', 'd']);
});

test('failed retry can be attempted again without re-querying a recovered account', () => {
  const next = mergeRefreshRetry(rows, [
    { accountId: 'd', status: 'success', reason: '已处理' },
    { accountId: 'b', status: 'failed', reason: '上游限流' },
  ]);
  assert.equal(next[1].reason, '上游限流');
  assert.deepEqual(failedRefreshIds(next), ['b']);
});

const accounts = new Map<string, CodexAccount>(['a', 'b', 'd', 'plain'].map(id => [id, {
  id, email: id + '@example.invalid', auth_mode: id === 'plain' ? 'apikey' : 'oauth',
  tokens: { id_token: 'fixture', access_token: 'fixture' }, created_at: 1, last_used: 1,
}]));

function reportHarness() {
  const calls: { ids: string[]; respect: boolean; apiOnly: boolean }[] = [];
  const reloads: boolean[] = [];
  const hook = loadHookModule(new URL('./CodexRefreshReport.tsx', import.meta.url), {
    './codexRefreshReportModel': model,
    '../../services/codexService': {
      refreshCodexQuotasDetailed: async (ids: string[], respect: boolean, apiOnly: boolean) => {
        calls.push({ ids: [...ids], respect, apiOnly });
        return rows.filter(row => ids.includes(row.accountId));
      },
    },
  });
  hook.render(() => hook.exports.useCodexRefreshReport(async (apiOnly: boolean) => { reloads.push(apiOnly); }, false));
  return { calls, reloads, current: (): ReturnType<typeof useCodexRefreshReport> => hook.flush() };
}

test('explicit group retries preserve the original group and do not query moved or unsupported members', async () => {
  const batch = reportHarness();
  const original = { groupId: 'ops' };
  await batch.current().run(original, ['a', 'b', 'd']);
  const report = batch.current();
  const members = accountRefreshScope(report.result?.task, accounts, [
    { id: 'other', accountIds: ['b'] },
    { id: 'ops', accountIds: ['a', 'd', 'plain'] },
  ], null);
  assert.deepEqual([...members.keys()], ['a', 'd']);
  await report.retry(members);
  assert.deepEqual(batch.calls, [
    { ids: ['a', 'b', 'd'], respect: false, apiOnly: false },
    { ids: ['d'], respect: false, apiOnly: false },
  ]);
  assert.equal(accountRefreshScope(original, accounts, [], null).size, 0);
});

test('account-page service refresh and retry are API-only and exclude paused or removed members', async () => {
  const batch = reportHarness();
  await batch.current().run('service', ['a', 'b', 'd']);
  const report = batch.current();
  const eligible = accountRefreshScope(report.result?.task, accounts, [],
    { accountIds: ['b', 'd', 'plain'], pausedAccountIds: ['d'] });
  await report.retry(eligible);
  assert.deepEqual(batch.calls, [
    { ids: ['a', 'b', 'd'], respect: true, apiOnly: true },
    { ids: ['b'], respect: true, apiOnly: true },
  ]);
  assert.deepEqual(batch.reloads, [true, true]);
  assert.equal(accountRefreshScope('service', accounts, [], null).size, 0);
  const rebound = accountRefreshScope('service', accounts, [], { accountIds: ['b'], officialAccountBindings: { b: 'grant' } });
  assert.equal(rebound.size, 0);
});

test('refresh and retry use only selected visible local credentials inside the current scope', () => {
  const listed = [...accounts.values()];
  const hidden = new Set(['hidden']);
  assert.equal(visibleRefreshAccounts(listed, hidden, false).size, 0);
  assert.deepEqual([...visibleRefreshAccounts(listed, new Set(['a', 'hidden']), false).keys()], ['a']);
  const scope = {
    rows: new Map([
      ['a', { activeEndpoints: ['a'] }], ['b', { activeEndpoints: ['b'] }],
      ['d', { activeEndpoints: [] }], ['plain', { activeEndpoints: ['plain'] }],
    ]),
    official: { a: 'registered' },
  };
  const visible = visibleRefreshAccounts(listed, new Set(), false, scope);
  assert.deepEqual([...visible.keys()], ['b']);
  assert.deepEqual(planRefreshRetry(rows, visible).ids, ['b']);
  assert.equal(visibleRefreshAccounts(listed, new Set(['a', 'd']), false, scope).size, 0);
  const linked = new Map([['a', { activeEndpoints: ['other-endpoint'] }]]);
  assert.equal(visibleRefreshAccounts(listed, new Set(['a']), false, { rows: linked }).size, 0);
});
