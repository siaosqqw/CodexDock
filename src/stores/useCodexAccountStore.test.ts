import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { deferred } from '../../tests/helpers/reactHookHarness';
import type { CodexAccount } from '../types/codex';

test('a saved Codex account releases the list spinner and cannot be replaced by a stale read', async (t) => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { addEventListener: () => {} },
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
  t.after(() => {
    clearMocks();
    Reflect.deleteProperty(globalThis, 'localStorage');
    Reflect.deleteProperty(globalThis, 'window');
  });
  const { useCodexAccountStore: store } = await import('./useCodexAccountStore');
  const previous = { id: 'fixture', email: 'fixture@example.invalid', token_generation: 1 } as CodexAccount;
  const saved = { ...previous, token_generation: 2 };
  const pending = deferred<CodexAccount[]>();
  mockIPC((command) => {
    assert.equal(command, 'list_codex_accounts');
    return pending.promise;
  });
  store.setState({ accounts: [previous], accountsLoaded: true, currentAccount: previous });
  const reading = store.getState().fetchAccounts();
  assert.equal(store.getState().loading, true);
  store.getState().applyAccountSnapshot(saved);
  assert.equal(store.getState().loading, false);
  pending.resolve([previous]);
  await reading;
  assert.equal(store.getState().loading, false);
  assert.equal(store.getState().accounts[0].token_generation, 2);
  assert.equal(store.getState().currentAccount?.token_generation, 2);

  const duplicate = { ...saved, desk_identity_id: 'another-card', user_id: 'member', account_id: 'workspace' };
  store.setState({ accounts: [duplicate] });
  store.getState().applyAccountSnapshot({ ...saved, user_id: 'member', account_id: 'workspace' });
  assert.equal(store.getState().accounts[0].desk_identity_id, 'another-card');
  store.getState().applyAccountSnapshot({ ...saved, user_id: 'member', account_id: 'different-workspace' });
  assert.equal(store.getState().accounts[0].desk_identity_id, undefined);

  // A mutation during the very first load must still discover the other accounts.
  const first = deferred<CodexAccount[]>();
  const reloaded = deferred<CodexAccount[]>();
  const other = { ...saved, id: 'other' };
  let reads = 0;
  mockIPC(() => ++reads === 1 ? first.promise : reloaded.promise);
  store.setState({
    accountsLoaded: false, accounts: [], currentAccount: null,
    hydrateAccountProfilesIfNeeded: async () => {},
  });
  const cold = store.getState().fetchAccounts();
  store.getState().applyAccountSnapshot(saved);
  assert.equal(store.getState().accounts[0].token_generation, 2);
  first.resolve([previous]);
  await cold;
  assert.equal(reads, 2);
  reloaded.resolve([saved, other]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(store.getState().loading, false);
  assert.deepEqual(store.getState().accounts.map((a) => a.id), ['fixture', 'other']);

  // IPC returns separate objects. A real change, even inside a nested field, must
  // replace the snapshot, while repeated reads can keep the existing references.
  const stable = store.getState().accounts;
  const active = stable[0];
  store.setState({ currentAccount: active });
  let snapshot = structuredClone(stable);
  mockIPC((command) => command === 'get_current_codex_account' ? structuredClone(snapshot[0]) : structuredClone(snapshot));
  await Promise.all([store.getState().fetchAccounts(), store.getState().fetchCurrentAccount()]);
  assert.equal(store.getState().accounts, stable);
  assert.equal(store.getState().currentAccount, active);
  snapshot = [{ ...active, tags: ['recent'] }, ...stable.slice(1)];
  await Promise.all([store.getState().fetchAccounts(), store.getState().fetchCurrentAccount()]);
  assert.deepEqual(store.getState().accounts[0].tags, ['recent']);
  assert.deepEqual(store.getState().currentAccount?.tags, ['recent']);
  snapshot.reverse();
  await store.getState().fetchAccounts();
  assert.deepEqual(store.getState().accounts.map(account => account.id), snapshot.map(account => account.id));
});
