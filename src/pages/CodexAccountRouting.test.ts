import assert from 'node:assert/strict';
import test from 'node:test';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadHookModule, settlePromises } from '../../tests/helpers/reactHookHarness';
import { overloadPoolSnapshot, type OverloadMember } from '../components/codex/codexOverloadPoolModel';
import { endpointRecoveryAction } from '../components/codex/codexRecoveryEligibility';
import type { AccountRecoveryResult } from '../components/codex/codexLocalAccessModalModel';
import type { CodexAccount } from '../types/codex';
import type { CodexLocalAccessAccountHealth } from '../types/codexLocalAccess';

function fixture(id: string): CodexAccount {
  return { id, email: id + '@example.test', tokens: { id_token: 'fixture', access_token: 'fixture' }, created_at: 1, last_used: 1 };
}
const health: CodexLocalAccessAccountHealth = {
  accountId: 'local', email: 'local@example.test', available: false, consecutiveFailures: 3,
  lastSuccessAt: null, lastFailureAt: null, lastFailureStatus: 503, lastFailureCategory: null,
  lastFailureMessage: null, imageGenerationStatus: 'unknown', imageGenerationCheckedAt: null,
  schedulerAvailable: false, schedulerReason: 'transient_upstream', schedulerNextRetryAt: 2500, cooldowns: [],
};
const local = fixture('local');
const snapshot = { healthByAccountId: new Map([[local.id, health]]) };
const [failed] = overloadPoolSnapshot([local], [], 1000, undefined, snapshot).cards;

test('failure reset respects deliberate pauses, upstream overload, authorization and per-endpoint diagnostics', () => {
  const decide = (row: OverloadMember) => endpointRecoveryAction(row, [], []);
  assert.equal(decide(failed), 'reset');
  assert.equal(endpointRecoveryAction(failed, ['local'], []), undefined);
  const [paused] = overloadPoolSnapshot([local], [], 1000, undefined, { ...snapshot, pausedAccountIds: ['local'] }).cards;
  assert.equal(decide(paused), undefined);
  const [overloaded] = overloadPoolSnapshot([local], [{ accountId: 'local', reason: 'rateLimit', model: 'model',
    testing: false, trialTimedOut: false, enteredAt: 10, retryAt: 2000, retryAfterUntil: 1500 }], 1000, undefined, snapshot).cards;
  assert.equal(decide(overloaded), undefined);
  const status = { accountId: 'local', accountEmail: health.email, available: false, reasonCode: 'model_excluded', reasonMessage: '' };
  assert.equal(endpointRecoveryAction(failed, [], [{ accountStatuses: [status] }]), undefined);
  assert.equal(endpointRecoveryAction(failed, [], [{ accountStatuses: [{ ...status, accountId: 'other' }] }]), 'reset');
  assert.equal(endpointRecoveryAction(failed, [], [{ accountStatuses: [{ ...status, reasonCode: 'unauthorized' }] }]), 'reauthorize');
});

type ActionProps = { children?: ReactNode; onClick?: () => void; onSave?: (value: number) => Promise<void> };
function elements(tree: ReactNode): ReactElement<ActionProps>[] {
  return Children.toArray(tree).flatMap(child => isValidElement<ActionProps>(child)
    ? [child, ...elements(child.props.children)] : []);
}

function routing(members: OverloadMember[], accountIds: string[]) {
  const calls: string[] = [];
  let emit: (payload: AccountRecoveryResult) => void;
  const harness = loadHookModule(new URL('./CodexAccountRouting.tsx', import.meta.url), {
    'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
    '../components/codex/CodexPoolAccountConcurrency': { CodexPoolAccountConcurrency: 'test-concurrency' },
    '../components/codex/CodexPoolMemberSpeed': { CodexPoolMemberSpeed: 'test-speed' },
    '../components/codex/CodexPoolQuotaFloor': { CodexPoolQuotaFloor: 'test-floor' },
    '../components/codex/CodexOverloadPool': { PoolMemberHealth: () => null, PoolMemberPerformance: () => null },
    '../desk/accountNavigation': { openServiceLogs: (id: string, name: string) => calls.push('logs:' + id + ':' + name) },
    '../hooks/useCodexStatsRangeSelection': { useCodexStatsRangeSelection: () => ({ key: 'custom', range: { startInput: '2026-01-01', endInput: '2026-01-03' } }) },
    '../hooks/useDurableUiSetting': { useDurableUiSetting: () => null },
    './CodexOverloadHistory': { useCodexOverloadCounts: () => ({ counts: { local: 4, dedicated: 5 } }) },
    '../utils/tauriEventListener': { listenSafely: async (name: string, cb: (event: { payload: AccountRecoveryResult }) => void) => {
      assert.equal(name, 'codex-local-access-recovery-result');
      emit = payload => cb({ payload });
      return () => { calls.push('stop'); };
    } },
    '../services/codexLocalAccessService': {
      recoverCodexLocalAccessAccounts: async (ids: string[]) => { calls.push('reset:' + ids.join()); },
      updateCodexLocalAccessAccountConcurrencyLimit: async (id: string, value: number) => { calls.push('limit:' + id + ':' + value); },
    },
  });
  const state = { collection: { accountIds, accountModelRules: [] }, accountPoolHealth: [] };
  harness.render(() => harness.exports.CodexAccountRouting({ members, state, applyState: () => calls.push('apply'),
    mask: (value: string) => value.includes('@') ? 'masked' : value, onClose: () => calls.push('close') }));
  return { ...harness, calls, emit: (payload: AccountRecoveryResult) => emit(payload) };
}

test('only default members can edit settings, independent log links use the masked label and real endpoint', async t => {
  const key = { ...fixture('key'), auth_mode: 'apikey' };
  const official = { ...fixture('chatgpt_plan_1'), api_provider_id: 'cockpit_chatgpt_plan', api_service_source_account_id: 'local' };
  const { cards } = overloadPoolSnapshot([local, key, official], [], 1000,
    { sources: new Map([['dedicated', new Set(['客户端 Key'])]]), extras: [fixture('dedicated')] }, snapshot);
  const view = routing(cards, [local.id, key.id, official.id]);
  t.after(view.unmount);
  const nodes = elements(view.flush());
  const controls = (type: string) => nodes.filter(node => node.type === type);
  assert.equal(controls('test-floor').length, 1);
  assert.equal(controls('test-speed').length, 1);
  assert.equal(controls('test-concurrency').length, 3);
  const channels = controls('test-concurrency');
  for (const [index, item] of channels.entries()) await item.props.onSave?.(index + 1);
  const logs = controls('button').filter(node => Children.toArray(node.props.children).includes('查看记录'));
  assert.equal(logs.length, 4);
  logs[3].props.onClick?.();
  assert.deepEqual(view.calls, [
    'limit:local:1', 'apply', 'limit:chatgpt_plan_1:2', 'apply', 'limit:key:3', 'apply',
    'close', 'logs:dedicated:masked',
  ]);
});

test('an immediate acknowledgement never hides an asynchronously rejected reset', async t => {
  const view = routing([failed], ['local']);
  t.after(view.unmount);
  const button = elements(view.flush()).find(node => node.props.children === '重置失败冷却');
  assert.ok(button?.props.onClick);
  button.props.onClick();
  await settlePromises();
  assert.deepEqual(view.calls, ['reset:local', 'apply']);
  view.emit({ accountIds: ['other'], errors: {} });
  assert.match(renderToStaticMarkup(view.flush()), /正在重置/);
  view.emit({ accountIds: ['local'], errors: { local: '刷新失败' } });
  const html = renderToStaticMarkup(view.flush());
  assert.match(html, /重置失败 · 刷新失败/);
  assert.doesNotMatch(html, /已重置失败冷却/);
  assert.deepEqual(view.calls, ['reset:local', 'apply', 'stop']);
});

test('closing the drawer before the recovery listener is ready cancels dispatch and removes the listener', async () => {
  const view = routing([failed], ['local']);
  const button = elements(view.flush()).find(node => node.props.children === '重置失败冷却');
  assert.ok(button?.props.onClick);
  button.props.onClick();
  view.unmount();
  await settlePromises();
  assert.deepEqual(view.calls, ['stop']);
});
