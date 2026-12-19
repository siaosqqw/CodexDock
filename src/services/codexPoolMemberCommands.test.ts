import assert from 'node:assert/strict';
import test from 'node:test';
import { loadHookModule } from '../../tests/helpers/reactHookHarness';

test('default-pool removal and individual rule edits each send a single scoped command', async () => {
  const state = { collection: { accountIds: ['remaining'] } };
  const calls: unknown[] = [];
  const service = loadHookModule(new URL('./codexLocalAccessService.ts', import.meta.url), {
    '@tauri-apps/api/core': { invoke: async (command: string, args: unknown) => {
      calls.push([command, structuredClone(args)]);
      return state;
    } },
    '../utils/accountSyncEvents': {},
    '../stores/useCodexPathRecoveryStore': {},
  });
  assert.equal(await service.exports.removeCodexLocalAccessAccounts(['one', 'two']), state);
  assert.equal(await service.exports.updateCodexLocalAccessMemberRule('remaining', 'lowest', 'disabled'), state);
  assert.deepEqual(calls, [
    ['codex_local_access_remove_members', { accountIds: ['one', 'two'] }],
    ['codex_local_access_update_member_rule', { accountId: 'remaining', priority: 'lowest', imagePolicy: 'disabled' }],
  ]);
  service.unmount();
});
