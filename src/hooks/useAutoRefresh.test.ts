import assert from 'node:assert/strict';
import test from 'node:test';
import { loadHookModule, settlePromises } from '../../tests/helpers/reactHookHarness';
import type { AutoRefreshSchedulerTask } from '../utils/autoRefreshScheduler';
import { createCodexAutomaticQuotaRefreshPredicate } from '../utils/codexAutoRefreshPlanScope';
import { resolveCodexAccountAutoRefreshMinutes } from '../services/codexAccountGroupService';

test('group timers honor plan filters and survive a disabled global interval without duplicate current refreshes', async (t) => {
  const window = new EventTarget();
  const accounts = ['group', 'excluded', 'regular'].map(id => ({
    id, email: id + '@example.test', plan_type: id === 'excluded' ? 'free' : 'plus',
    tokens: { id_token: 'fixture', access_token: 'fixture' },
  }));
  const state = {
    accounts, currentAccount: accounts[0], fetchAccounts: async () => {}, fetchCurrentAccount: async () => {},
  };
  const store = Object.assign((selector: (value: typeof state) => string) => selector(state), {
    getState: () => state,
  });
  let interval = 15;
  let durableSettingsError = false;
  let tasks: AutoRefreshSchedulerTask[] = [];
  const requests: string[][] = [];
  const hook = loadHookModule(new URL('./useAutoRefresh.ts', import.meta.url), {
    '@tauri-apps/api/core': {
      invoke: async (command: string) => {
        assert.equal(command, 'get_general_config');
        return { codex_auto_refresh_minutes: interval, codex_auto_refresh_plan_types: ['plus'] };
      },
    },
    '../stores/useCodexAccountStore': { useCodexAccountStore: store },
    '../services/codexService': {
      refreshCodexQuotasBatch: async (ids: string[]) => requests.push([...ids]),
    },
    '../services/codexApiKeyUsageRefreshService': { refreshCodexApiKeyUsageForAccounts: async () => {} },
    '../services/codexAccountGroupService': {
      getCodexAccountGroups: async () => [{ accountIds: ['group', 'excluded'], quotaAutoRefreshMinutes: 4 }],
      getCodexCustomQuotaRefreshAccountIdsByMinutes: async () => new Map([[4, ['group', 'excluded']]]),
      getCodexInheritPlatformQuotaRefreshAccountIds: async (ids: string[]) => ids.filter(id => id === 'regular'),
      resolveCodexAccountAutoRefreshMinutes,
    },
    '../utils/autoRefreshScheduler': {
      createAutoRefreshScheduler: () => ({
        start() {}, stop() {}, replaceTasks(next: AutoRefreshSchedulerTask[]) { tasks = [...next]; },
      }),
    },
    '../utils/codexAutoRefreshPlanScope': { createCodexAutomaticQuotaRefreshPredicate },
    '../utils/durableUiSettings': {
      hydrateDurableUiSettings: async () => {
        if (durableSettingsError) throw new Error('settings unavailable');
      },
    },
    '../utils/currentAccountRefresh': {
      CURRENT_ACCOUNT_REFRESH_PREFERENCES_CHANGED_EVENT: 'current-interval-change',
      getAccountRefreshMinutes: () => 1, loadCurrentAccountRefreshMinutesMap: () => ({ codex: 1 }),
    },
  }, { window });
  hook.render(() => hook.exports.useAutoRefresh());
  t.after(() => hook.unmount());
  await settlePromises();
  assert.deepEqual(tasks.map(task => task.key), ['full:codex', 'full:codex-group:4']);
  for (const task of tasks) await task.run();
  assert.deepEqual(requests, [['regular'], ['group']]);

  interval = -1;
  window.dispatchEvent(new Event('config-updated'));
  await settlePromises();
  assert.deepEqual(tasks.map(task => task.key), ['full:codex-group:4']);
  await tasks[0].run();
  assert.deepEqual(requests[requests.length - 1], ['group']);

  durableSettingsError = true;
  interval = 15;
  window.dispatchEvent(new Event('config-updated'));
  await settlePromises();
  assert.deepEqual(tasks.map(task => task.key), ['full:codex', 'full:codex-group:4']);
});
