import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { activateCodexLocalAccess } from '../services/codexLocalAccessService';
import { invalidateCodexModelProviderCache, syncImportedCodexModelProviders } from '../services/codexModelProviderService';
import {
  filterCodexLocalAccessAccountIds,
  resolveCodexLocalAccessInitialAccountIds,
  resolveCodexMemberImagePolicy,
  resolveImportedCodexAccountIdsForLocalAccess,
} from '../utils/codexLocalAccessAccounts.ts';
import type { CodexAccount } from '../types/codex';
import { buildCodexLocalImportInstanceOptions } from '../utils/codexLocalImportInstances';
import { isCodexLaunchUnconfirmed } from '../utils/codexLaunchConfirmation';
import { prepareCodexServiceJoins } from '../utils/codexServiceJoin';
import { canChooseCodexServiceAuthorization } from '../utils/codexAccountServiceNavigation';
import { accountServiceSourceId, defaultServiceRemovalIds } from './codexAccountServiceStatus';
import { isSameHttpBaseUrl, resolveSavedProviderKeyId } from './codexAccountsControllerModel';
import { resolveCodexModelProviderForApiKey } from '../utils/codexModelProviderKeyConfig';
import { contextWindowDraftsFromRecord } from '../utils/codexModelContextWindows';
import { poolImpact } from '../components/codex/codexPoolInsightsModel';
import { parseCodexSwitchAuthFailure } from '../utils/codexSwitchAuthFailure';

// Exercise the production handlers without mounting their unrelated page UI.
function handler(file: string, name: string, context: Record<string, unknown>) {
  const source = ts.createSourceFile(file, readFileSync(new URL(file, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && node.name.getText(source) === name) {
      initializer = node.initializer;
    }
    if (ts.isFunctionDeclaration(node) && node.name?.getText(source) === name && node.body) {
      initializer = ts.factory.createFunctionExpression(
        node.modifiers?.filter((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword),
        node.asteriskToken, undefined, node.typeParameters, node.parameters, node.type, node.body,
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(initializer, `Missing production handler: ${name}`);
  const callback = ts.isCallExpression(initializer) ? initializer.arguments[0] : initializer;
  const expression = ts.createPrinter().printNode(ts.EmitHint.Expression, callback, source);
  const compiled = ts.transpileModule(`(${expression})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return vm.runInNewContext(compiled, context) as (...args: unknown[]) => Promise<unknown>;
}

function harness(file: string, name: string, enabled: boolean, confirmResult = true, firstError?: Error) {
  const calls: { enabled: boolean[]; activate: [string | null, boolean][]; confirm: string[]; busy: boolean[]; resetTestChat: number } = {
    enabled: [], activate: [], confirm: [], busy: [], resetTestChat: 0,
  };
  const next = { collection: { enabled: !enabled } };
  const notifications: unknown[] = [];
  const state: { value: unknown } = { value: null };
  const messages: string[] = [];
  const errors: string[] = [];
  const retries: (() => Promise<void>)[] = [];
  const context = {
    DEFAULT_CODEX_INSTANCE_ID: "__default__",
    collection: { enabled }, localAccessCollection: { enabled },
    mountedRef: { current: true },
    stateRequestSeqRef: { current: 0 },
    t: (key: string, options?: { error?: string }) => [key, options?.error].filter(Boolean).join(' '),
    console: { info() {}, error() {} }, performance: { now: () => 0 },
    confirmDialog: async (message: string) => { calls.confirm.push(message); return confirmResult; },
    codexLocalAccessService: {
      setCodexLocalAccessEnabled: async (value: boolean) => { calls.enabled.push(value); return next; },
      activateCodexLocalAccess: async (instanceId: string | null, launchAfterSwitch: boolean) => {
        calls.activate.push([instanceId, launchAfterSwitch]);
        if (firstError && calls.activate.length === 1) throw firstError;
        return next;
      },
    },
    setState: (value: unknown) => { state.value = value; },
    setLocalAccessState: (value: unknown) => { state.value = value; },
    setLocalAccessSaving: (value: boolean) => calls.busy.push(value),
    notifyApiLaunchResult: (value: unknown) => notifications.push(value),
    setActivating: (value: boolean) => calls.busy.push(value),
    setLocalAccessLaunchCurrent() {},
    setMessage({ text }: { text: string }) { messages.push(text); },
    setError(text: string) { if (text) errors.push(text); },
    setNotice(text: string) { if (text) messages.push(text); },
    resetTestChat: () => { calls.resetTestChat += 1; },
    fetchCurrentAccount: async () => {}, refreshApiServiceCurrent: async () => {},
    runAction: async (action: () => Promise<void>) => { await action(); return true; },
    isCodexLaunchUnconfirmed,
    presentWindowsOperationError: ({ retry }: { retry: () => Promise<void> }) => {
      retries.push(retry);
      return true;
    },
  };
  return { action: handler(file, name, context), calls, state, next, messages, errors, retries, context, notifications };
}

test('local import reads the official default directly and prompts only for actual additional instances', async () => {
  const instances = [{ id: '__default__', isDefault: true, name: '', userDataDir: '/fixture/.codex' }];
  const imported: string[] = [];
  const selected: string[] = [];
  const openImport = handler('./useCodexAccountsAccessController.tsx', 'handleImportFromLocal', {
    page: { setAddStatus() {}, setAddMessage() {} }, t: (key: string) => key,
    codexInstanceStore: { refreshInstances: async () => instances },
    buildCodexLocalImportInstanceOptions, setLocalImportError() {},
    setLocalImportInstances: (options: { id: string }[]) => selected.push(...options.map(({ id }) => id)),
    importCodexLocalAccountDirectly: async (id: string) => imported.push(id),
  });
  await openImport();
  assert.deepEqual(imported, ['__default__']);
  assert.deepEqual(selected, []);
  instances.unshift({ id: 'other', isDefault: false, name: 'Other', userDataDir: '/fixture/other' });
  await openImport();
  assert.deepEqual(imported, ['__default__']);
  assert.deepEqual(selected, ['__default__', 'other']);
});

test('a saved key entered before its URL selects its own configuration and never substitutes a different key', () => {
  const keys = [{ id: 'first', apiKey: 'first-value' }, { id: 'second', apiKey: 'second-value' }];
  assert.equal(resolveSavedProviderKeyId(keys, ' second-value '), 'second');
  assert.equal(resolveSavedProviderKeyId(keys, 'typed-key'), '');
  assert.equal(resolveSavedProviderKeyId(keys, ''), 'first');
  assert.equal(resolveSavedProviderKeyId([], ''), '');
  assert.equal(isSameHttpBaseUrl('https://A.example/Tenant/v1/', 'https://a.example/Tenant/v1'), true);
  assert.equal(isSameHttpBaseUrl('https://a.example/Tenant/v1', 'https://a.example/tenant/v1'), false);
});

test('switching custom endpoints drops saved credentials while preserving manual input', async () => {
  const file = './useCodexAccountsAccessController.tsx';
  const key = { id: 'key-a', apiKey: 'saved-key' };
  const provider = { id: 'a', name: 'A', baseUrl: 'https://a.example/v1', apiKeys: [key], modelCatalog: ['model-a'] };
  const other = { id: 'b', name: 'B', baseUrl: 'https://b.example/v1', apiKeys: [], modelCatalog: ['model-b'] };
  const draft = { key: key.apiKey, name: provider.name, models: 'model-a', visible: true };
  const context = {
    selectedManagedProvider: provider, selectedManagedProviderApiKey: key, managedProviders: [provider, other],
    CODEX_API_PROVIDER_CUSTOM_ID: 'custom', isSameHttpBaseUrl, resolveCodexModelProviderForApiKey, contextWindowDraftsFromRecord,
    setApiBaseUrlInput() {}, setManagedProviderId() {}, setManagedProviderApiKeyId() {}, setApiProviderPresetId() {},
    setApiModelCatalogError() {}, setApiModelContextWindowsInput() {},
    setApiKeyInput(value: string) { draft.key = value; },
    setApiKeyInputVisible(value: boolean) { draft.visible = value; },
    setNewManagedProviderNameInput(value: string | ((old: string) => string)) {
      draft.name = typeof value === 'string' ? value : value(draft.name);
    },
    setApiModelCatalogInput(value: string | ((old: string) => string)) {
      draft.models = typeof value === 'string' ? value : value(draft.models);
    },
  };
  const changeUrl = handler(file, 'handleApiBaseUrlInputChange', context);
  await changeUrl(provider.baseUrl + '/');
  assert.equal(draft.key, key.apiKey);
  await changeUrl('https://manual.example/v1');
  assert.deepEqual(draft, { key: '', name: '', models: '', visible: false });
  draft.key = key.apiKey;
  await handler(file, 'handleSelectManagedProvider', context)(other.id);
  assert.deepEqual(draft, { key: '', name: 'B', models: 'model-b', visible: false });
  Object.assign(draft, { key: 'typed-key', name: 'Typed', models: 'typed-model' });
  await handler(file, 'handleApiBaseUrlInputChange', { ...context, selectedManagedProviderApiKey: null })(other.baseUrl);
  assert.deepEqual(draft, { key: 'typed-key', name: 'Typed', models: 'typed-model', visible: false });
});

test('Codex imports skip unrelated provider storage and continue API sync on provider errors', async (test) => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  invalidateCodexModelProviderCache();
  const reads: string[] = [];
  mockIPC((command) => {
    reads.push(command);
    return 'invalid-provider-secret';
  });
  test.after(() => {
    invalidateCodexModelProviderCache();
    clearMocks();
    Reflect.deleteProperty(globalThis, 'window');
  });
  const file = './useCodexAccountsAccessController.tsx';
  const oauth = { id: 'oauth', auth_mode: 'oauth', tokens: { access_token: 'token' } };
  const key = { id: 'key', auth_mode: 'apikey', api_provider_mode: 'openai_builtin', openai_api_key: 'fixture' };
  const notified: string[] = [];
  const synced: string[][] = [];
  const messages: string[] = [];
  const t = (id: string, options?: { error?: string }) => [id, options?.error].filter(Boolean).join(' ');
  const notifyImportedAccounts = handler(file, 'notifyImportedAccounts', {
    SyntaxError, t, syncImportedCodexModelProviders,
    emitAccountsChanged: async ({ reason }: { reason: string }) => notified.push(reason),
  });
  const context = {
    t, notifyImportedAccounts, fetchAccounts() {}, assignCodexAccountsToTargetGroup() {},
    codexService: {
      importCodexFromLocal: async () => oauth,
      importCodexFromJson: async (value: string) => {
        if (value === 'bad') throw new Error('invalid account');
        return [oauth, key];
      },
      confirmCodexBatchImport: async () => ({ imported: [oauth, key], tagFailures: [] }),
    },
    syncImportedAccountsToApiService: async (ids: string[]) => { synced.push(Array.from(ids)); },
  };
  const local = await handler(file, 'importCodexLocalAccount', context)(null);
  assert.deepEqual(JSON.parse(JSON.stringify(local)), { account: oauth, warning: '' });
  assert.deepEqual(reads, []);

  await handler(file, 'performTokenImport', {
    ...context, resolveImportedCodexAccountIdsForLocalAccess, syncImportedToApiService: true,
    setImporting() {}, setTokenImportProgress() {}, setSavedMfaRecords() {}, upsertSavedMfaRecords: async () => [],
    splitCodexImportPayloads: () => ['valid', 'bad'],
    page: { setAddStatus() {}, setAddMessage: (message: string) => messages.push(message) },
  })('mixed');
  const pasted = messages[messages.length - 1];
  assert.match(pasted, /codex.token.importPartial/);
  assert.match(pasted, /codex.import.providerSyncFailed/);
  assert.doesNotMatch(pasted, /invalid-provider-secret/);

  let batchWarning = '';
  let cleaned = false;
  await handler(file, 'handleConfirmBatchImport', {
    ...context, batchImportSelectedIds: ['item'], batchImportSelectableIdSet: new Set(['item']),
    batchImportSessionId: 'session', batchImportTargetGroupId: null, batchImportCheckQuota: false, batchImportTagsInput: '',
    setBatchImportBusy() {}, setBatchImportProgress() {}, setBatchImportResult() {}, reloadCodexGroups() {},
    setBatchImportError: (message: string) => { batchWarning = message; },
    cleanupBatchImportListeners: () => { cleaned = true; },
    syncImportedAccountsToApiService: async (ids: string[]) => {
      synced.push(Array.from(ids));
      throw new Error('API unavailable');
    },
  })();
  assert.match(batchWarning, /codex.import.providerSyncFailed/);
  assert.match(batchWarning, /codex.importApiService.syncFailed API unavailable/);
  assert.equal(cleaned, true);
  assert.deepEqual(reads, ['load_codex_model_providers', 'load_codex_model_providers']);
  assert.deepEqual(synced, [['oauth'], ['oauth', 'key'], ['oauth', 'key']]);
  assert.deepEqual(notified, ['import', 'import', 'import']);
});

test('API service enables and disables without the retired risk prompt', async () => {
  for (const enabled of [false, true]) {
    const h = harness('./CodexApiServicePage.tsx', 'handleToggleEnabled', enabled, false);
    await h.action();
    assert.deepEqual(h.calls.enabled, [!enabled]);
    assert.deepEqual(h.calls.confirm, []);
    assert.equal(h.state.value, h.next);
    assert.equal(h.calls.resetTestChat, enabled ? 1 : 0);
  }
});

for (const [file, activateName] of [
  ['./useCodexAccountsLocalAccessController.tsx', 'handleActivateLocalAccess'],
  ['./CodexApiServicePage.tsx', 'handleActivateService'],
]) {
  const target = file === './CodexApiServicePage.tsx' ? null : 'instance-a';
  const activation = (launchAfterSwitch: boolean) =>
    target === null ? launchAfterSwitch : { instanceId: target, launchAfterSwitch };

  test(`${file}: an enabled service honors launch and switch-only without another prompt`, async () => {
    for (const launch of [false, true]) {
      const h = harness(file, activateName, true, false);
      await h.action(activation(launch));
      assert.deepEqual(h.calls.activate, [[target, launch]]);
      assert.deepEqual(h.calls.confirm, []);
      assert.equal(h.state.value, h.next);
      if (target === null) assert.deepEqual(h.calls.busy, [true, false]);
      else assert.deepEqual(h.notifications, [h.next]);
    }
  });

  test(`${file}: declining enable-and-switch still prevents activation`, async () => {
    const h = harness(file, activateName, false, false);
    await h.action(activation(true));
    assert.deepEqual(h.calls.confirm, ['codex.localAccess.enableBeforeActivateMessage']);
    assert.deepEqual(h.calls.activate, []);
    assert.deepEqual(h.calls.busy, []);
    assert.deepEqual(h.notifications, []);
  });

  test(`${file}: accepting enable-and-switch activates without a second prompt`, async () => {
    const h = harness(file, activateName, false);
    await h.action(activation(false));
    assert.deepEqual(h.calls.confirm, ['codex.localAccess.enableBeforeActivateMessage']);
    assert.deepEqual(h.calls.activate, [[target, false]]);
    assert.equal(h.state.value, h.next);
    if (target === null) assert.deepEqual(h.calls.busy, [true, false]);
    else assert.deepEqual(h.notifications, [h.next]);
  });
}

test('a key can override switch notices and return to the service default', async () => {
  const page = './CodexApiServicePage.tsx';
  const draftFrom = handler(page, 'apiKeyPolicyDraftFromValue', {
    budgetDraft: () => ({}), serializeModelRules: () => '', apiKeyInheritsAccountPool: () => true,
  });
  const dirty = handler(page, 'apiKeyPolicyDraftIsDirty', {
    apiKeyPolicyDraftFromValue: draftFrom, sameStringList: handler(page, 'sameStringList', {}),
  });
  for (const mode of [undefined, 'off', 'simple', 'detailed', 'full']) {
    const key = { switchNoticeMode: mode };
    const draft = await draftFrom(key) as { switchNoticeMode: string };
    assert.equal(draft.switchNoticeMode, mode ?? 'inherit');
    assert.equal(await dirty(key, draft), false);
    assert.equal(await dirty(key, { ...draft, switchNoticeMode: mode ? 'inherit' : 'off' }), true);
  }
});

test('saving routing options sends the mapping draft and accepts the persisted state', async () => {
  for (const enabled of [false, true]) {
    const calls: any[] = [];
    const next = { collection: { sessionIdentityMappingEnabled: enabled } };
    let saved: unknown;
    const busy: boolean[] = [];
    const action = handler('./CodexApiServicePage.tsx', 'handleSaveRoutingOptions', {
      switchNoticeModeDraft: "detailed",
      sessionIdentityMappingEnabledDraft: enabled,
      sessionAffinityDraft: true, sessionAffinityTtlDraft: '3600',
      responsesWebsocketsEnabledDraft: false, maxRetryCredentialsDraft: '0', maxRetryIntervalDraft: '3',
      disableCoolingDraft: false, immediateSseResponseDraft: false,
      maxConcurrentImageRequestsDraft: '1', maxAccountConcurrencyDraft: '2', accountConcurrencyWaitDraft: '120',
      parseIntegerDraft: Number, routingSaving: false,
      setRoutingSaving: (value: boolean) => busy.push(value),
      setError: (error: string) => assert.fail(error),
      setState: (value: unknown) => { saved = value; },
      t: (key: string) => key,
      runAction: async (run: () => Promise<void>) => run(),
      codexLocalAccessService: { updateCodexLocalAccessRoutingOptions: async (payload: unknown) => { calls.push(payload); return next; } },
    });
    await action();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].switchNoticeMode, "detailed");
    assert.equal(calls[0].sessionIdentityMappingEnabled, enabled);
    assert.equal(calls[0].sessionAffinity, true);
    assert.equal(saved, next);
    assert.deepEqual(busy, [true, false]);
  }
});


test('a platform card adds the source member without requiring a Codex account row', async () => {
  for (const platform of ['antigravity', 'workbuddy']) {
    const member = `${platform}-oauth:source`;
    const requested: string[][] = [];
    const progress: (string | null)[] = [];
    const events: string[] = [];
    const messages: string[] = [];
    const state = { collection: { accountIds: [member] } };
    let applied: unknown;
    const local = { id: 'saved-link', api_credential_kind: platform + '_acp', api_credential_ref: 'source' };
    const add = handler('./useCodexAccountsLocalAccessController.tsx', 'addToDefaultPool', {
      accountServiceSourceId, prepareCodexServiceJoins, canChooseCodexServiceAuthorization,
      serviceAccounts: new Map([[member, { id: member, auth_mode: 'apikey' }]]),
      localAccessAccountIdSet: new Set(), addingLocalAccessAccountId: null,
      setAddingLocalAccessAccountId: (id: string | null) => progress.push(id),
      codexLocalAccessService: {
        appendCodexLocalAccessAccounts: async (ids: string[]) => {
          requested.push(Array.from(ids));
          return { state, skippedAccounts: [] };
        },
      },
      applyAccountServiceState: (next: unknown) => { applied = next; },
      Event,
      window: { dispatchEvent: (event: Event) => events.push(event.type) },
      setMessage: (message: { text: string }) => messages.push(message.text),
      t: (key: string) => key,
    });
    await add([local]);
    assert.deepEqual(requested, [[member]]);
    assert.deepEqual(progress, [local.id, null]);
    assert.equal(applied, state);
    assert.deepEqual(events, ['codex-local-access-state-updated']);
    assert.deepEqual(messages, ['已将 1 个账号加入默认池']);
  }
});

test('removing selected members respects filtered endpoints, warns about independent routes and supports cancel', async () => {
  const account = { id: 'local' };
  const rows = new Map([[account.id, { endpoints: ['local', 'direct'] }]]);
  const state = { collection: { accountIds: ['official', 'other'] } };
  const removed: string[][] = [];
  const messages: string[] = [];
  const warnings: string[] = [];
  let confirmed = false;
  let applied: unknown;
  const remove = handler('./useCodexAccountsLocalAccessController.tsx', 'removeFromDefaultPool', {
    accountServiceSourceId, defaultServiceRemovalIds, poolImpact, addingLocalAccessAccountId: null,
    localAccessAccountIdSet: new Set(['local', 'official', 'other']),
    accountServiceMembership: { defaultBySource: new Map([[account.id, ['local', 'official']]]) },
    localAccessCollection: {
      accountIds: ['local', 'official', 'other'], accountPools: [{ id: 'named', accountIds: ['local'] }],
      apiKeys: [{ id: 'default', label: 'private-key-label', inheritAccountPool: true, allowedModels: ['private-model'] }],
      accountModelRules: [], excludedModels: [], pausedAccountIds: [],
    },
    maskAccountText: (text: string) => text.replace('private', '***'),
    resolvePresentation: () => ({ displayName: 'private-account' }),
    confirmDialog: (warning: string) => { warnings.push(warning); return confirmed; },
    codexLocalAccessService: {
      removeCodexLocalAccessAccounts: (ids: string[]) => { removed.push(Array.from(ids)); return state; },
    },
    setAddingLocalAccessAccountId() {}, applyAccountServiceState: (next: unknown) => { applied = next; },
    setMessage: (message: { text: string }) => messages.push(message.text), Event, window: { dispatchEvent() {} },
  });
  await remove([account], rows);
  assert.equal(removed.length, 0);
  assert.equal(messages.length, 0);
  assert.match(warnings[0], /本机账号会保留/);
  assert.match(warnings[0], /独立命名池/);
  assert.doesNotMatch(warnings[0], /private/);
  assert.match(warnings[0], /-account/);
  assert.match(warnings[0], /-key-label/);
  assert.match(warnings[0], /-model/);
  confirmed = true;
  await remove([account], rows);
  assert.deepEqual(removed, [['local']]);
  assert.equal(applied, state);
  assert.match(messages[0], /独立授权仍保留/);
});

test('saving affinity during a partial read keeps saved members and routing, but never adds unknown accounts', async () => {
  const collection = { accountIds: ['a', 'b', 'paused'], pausedAccountIds: ['paused'] };
  const accounts = [{ id: 'a', auth_mode: 'apikey' }] as CodexAccount[];
  const selected = new Set(resolveCodexLocalAccessInitialAccountIds(
    collection.accountIds, accounts, true, collection,
  ));
  assert.deepEqual([...selected], collection.accountIds);
  const requests: unknown[][] = [];
  const errors: string[] = [];
  const save = handler('../utils/codexApiServiceMemberSelection.ts', 'saveCodexApiServiceMembers', {
    filterCodexLocalAccessAccountIds,
    saveCodexLocalAccessAccounts: async (...args: unknown[]) => requests.push(args),
  });
  const t = (key: string) => key;
  let preview: string | undefined;
  const submit = handler('../components/CodexLocalAccessModal.tsx', 'handleSaveMembers', {
    get filteredMembers() { return filterCodexLocalAccessAccountIds([...selected], accounts, collection); },
    get removalKey() { return selected.has('b') ? null : 'remove-b'; },
    get reviewingRemoval() { return preview === 'remove-b'; },
    setRemovalPreview: (value: string) => { preview = value; },
    accountsLoaded: true, memberSaveInFlight: { current: false }, memberSaveEpoch: { current: 1 },
    setError: (error: string) => { if (error) errors.push(error); },
    setNotice() {}, setSessionAffinityTtlError() {}, setMemberSavePending() {}, onClose() {},
    selected, collection, completeLocalAccessAccounts: accounts,
    localAccessAccountById: new Map(accounts.map(account => [account.id, account])),
    sessionAffinityTtlSeconds: '600', sessionAffinity: false, sessionIdentityMappingEnabled: true, switchNoticeMode: 'off',
    customRoutingDraft: { b: { isBackup: true } }, customRoutingRuleByAccountId: new Map(),
    imageGenerationPolicies: {}, filterCodexLocalAccessAccountIds, resolveCodexMemberImagePolicy, t,
    onSaveAccounts: (options: { accountIds: string[] }) => save(options.accountIds, accounts, collection, options, t),
  });
  await submit();
  assert.deepEqual(errors, []);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].slice(0, 4))), [collection.accountIds, ['b'], [], false]);
  assert.equal(requests[0][8], 'off');
  selected.delete('b');
  await submit();
  assert.equal(preview, 'remove-b');
  assert.equal(requests.length, 1);
  await submit();
  assert.deepEqual(requests[1][0], ['a', 'paused']);
  selected.add('unknown');
  await submit();
  assert.deepEqual(errors, ['codex.localAccess.noEligibleAccountsSelected']);
  assert.equal(requests.length, 2);
});

test('member selection preserves selected Free accounts regardless of the legacy flag', async () => {
  const memberIds = ['codex-member', 'antigravity-oauth:existing', 'antigravity-oauth:new', 'codex-free', 'workbuddy-oauth:free'];
  const accounts = [
    ...memberIds.slice(0, 3).map((id) => ({ id, auth_mode: 'apikey' })),
    { id: 'codex-free', auth_mode: 'oauth', plan_type: 'FREE' },
    { id: 'workbuddy-oauth:free', auth_mode: 'apikey', plan_type: 'FREE' },
    { id: 'unselected-free', auth_mode: 'oauth', plan_type: 'FREE' },
  ];
  const collection = { accountIds: memberIds.slice(0, 2), restrictFreeAccounts: true };
  const requests: string[] = [];
  const savedState = { collection: { accountIds: memberIds } };
  const options = {
    backupAccountIds: ['antigravity-oauth:existing', 'unselected'],
    preferredAccountIds: ['antigravity-oauth:new'],
    sessionIdentityMappingEnabled: true,
    sessionAffinity: true,
    sessionAffinityTtlMs: 3600,
    imageGenerationAccountPolicies: {},
    officialAccountBindings: {},
  };
  const saveCodexApiServiceMembers = handler('../utils/codexApiServiceMemberSelection.ts', 'saveCodexApiServiceMembers', {
    filterCodexLocalAccessAccountIds,
    saveCodexLocalAccessAccounts: async (...args: unknown[]) => {
      requests.push(JSON.stringify(args));
      return savedState;
    },
  });
  const result = await saveCodexApiServiceMembers(memberIds, accounts, collection, options, (key: string) => key);
  assert.equal(result, savedState);
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0]).slice(0, 3), [
    memberIds, ['antigravity-oauth:existing'], ['antigravity-oauth:new'],
  ]);
});

test('editing a routing rule sends only the chosen account and never resubmits stale pool membership', async () => {
  const requests: unknown[][] = [];
  const state = { collection: { accountIds: ['other', 'chosen', 'just-added'] } };
  const applied: unknown[] = [];
  const save = handler('./CodexApiServicePage.tsx', 'handleSaveRoutingMember', {
    runAction: async (run: () => Promise<void>) => run(),
    setState: (next: unknown) => applied.push(next),
    codexLocalAccessService: {
      updateCodexLocalAccessMemberRule: async (...args: unknown[]) => {
        requests.push(args);
        return state;
      },
    },
  });
  await save('chosen', 'highest', 'inherit');
  assert.deepEqual(requests, [['chosen', 'highest', 'inherit']]);
  assert.deepEqual(applied, [state]);
});

test('batch import passes normalized tags once, refreshes once and reports tag errors without skipping API sync', async () => {
  const ids = Array.from({ length: 100 }, (_, index) => String(index));
  const imported = ids.map(id => ({ id }));
  const writes: string[][] = [];
  let reads = 0;
  let warning = '';
  let sync: string[] = [];
  await handler('./useCodexAccountsAccessController.tsx', 'handleConfirmBatchImport', {
    batchImportSelectedIds: ids, batchImportSelectableIdSet: new Set(ids),
    batchImportSessionId: 'session', batchImportTargetGroupId: null, batchImportCheckQuota: false,
    batchImportTagsInput: ' One, two，ONE  Three ',
    setBatchImportBusy() {}, setBatchImportProgress() {}, setBatchImportResult() {}, reloadCodexGroups() {},
    setBatchImportError: (value: string) => { warning = value; },
    cleanupBatchImportListeners() {}, assignCodexAccountsToTargetGroup() {},
    maskAccountText: () => 'masked', t: (key: string, args?: {error: string}) => args?.error ?? key,
    notifyImportedAccounts: async () => [],
    fetchAccounts: () => { reads++; },
    codexService: {
      confirmCodexBatchImport: async (_session: string, _ids: string[], tags: string[]) => {
        writes.push(Array.from(tags));
        return { imported, tagFailures: [{ email: 'private@example.invalid', error: 'busy' }] };
      },
    },
    syncImportedAccountsToApiService: async (accounts: string[]) => { sync = Array.from(accounts); },
  })();
  assert.equal(reads, 1);
  assert.deepEqual(writes, [['one', 'two', 'three']]);
  assert.equal(warning, 'masked: busy');
  assert.deepEqual(sync, ids);
});

test('default switch starts progress before target read and shows failure without waiting for reconciliation', async () => {
  const store = '../stores/useCodexAccountStore.ts';
  const modelRouting = { enabled: false, version: 1, routes: [] };
  for (const launchAfterSwitch of [false, true]) {
    const events: string[] = [];
    const record = (value: string) => { events.push(value); };
    const base = { performance, console: { info() {} } };
    const switchCodexAccount = handler('../services/codexService.ts', 'switchCodexAccount', {
      ...base, codexPathRecoveryKey: () => 'switch', withCodexPathRecovery: (run: () => unknown) => run(),
      presentProxyEnginePrerequisite() {}, normalizeCodexSwitchError: (error: Error) => error,
      CustomEvent: class { constructor(public type: string, public init: { detail: { type: string } }) {} },
      window: { dispatchEvent: (event: { type: string; init: {detail: {type: string; modelRouting?: unknown}} }) => {
        if (event.init.detail.type === 'start') assert.deepEqual(event.init.detail.modelRouting, modelRouting);
        if (event.type === 'codex-switch-progress') record(event.init.detail.type);
      } },
      invoke: async (command: string, args: {accountId: string; modelRouting?: unknown}) => {
        assert.deepEqual(args.modelRouting, modelRouting);
        record(command + '/' + args.accountId);
        throw new Error('target removed');
      },
    });
    const action = handler(store, 'switchAccount', {
      ...base, codexService: { switchCodexAccount },
      get: () => ({
        fetchAccounts() { record('list'); return new Promise(() => {}); },
        fetchCurrentAccount() { record('current'); },
      }),
    });
    await assert.rejects(action('target', { launchAfterSwitch, modelRouting }), /target removed/);
    assert.deepEqual(events, ['start', 'switch_codex_account/target', 'error', 'list', 'current']);
  }
});

test('instance switch sends an explicit routing change once and omits untouched routes', async () => {
  const calls: unknown[] = [];
  const switchAccount = handler('../services/codexInstanceService.ts', 'switchInstanceAccount', {
    codexPathRecoveryKey: () => 'switch', withCodexPathRecovery: (run: () => unknown) => run(),
    withProxyEnginePrerequisite: (result: unknown) => result,
    invoke: async (command: string, args: object) => { calls.push([command, { ...args }]); return false; },
  });
  const modelRouting = { enabled: false, version: 1, routes: [] };
  await switchAccount('second', 'B', 'standard', undefined, undefined, modelRouting);
  await switchAccount('second', 'B', 'standard');
  const args = { instanceId: 'second', bindAccountId: 'B', appSpeed: 'standard', launchMode: undefined, workingDir: undefined };
  assert.deepEqual(calls, [
    ['codex_switch_instance_account', { ...args, modelRouting }],
    ['codex_switch_instance_account', args],
  ]);
});

test('cached preview reads only the requested account and never restores a concurrently removed entry', async () => {
  const account = { id: 'target', cached: true };
  const live = { id: 'target', cached: false };
  let accounts = [account];
  const reads: string[] = [];
  const action = handler('../stores/useCodexAccountStore.ts', 'readCodexAccountForEditing', {
    CODEX_STALE_ACCOUNT_ERROR: 'stale',
    isCodexAccountDisplayCache: (entry: typeof account) => entry.cached,
    reconcileAccountUpdates: (value: unknown) => value,
    codexService: { getCodexAccount: async (id: string) => { reads.push(id); return live; } },
    useCodexAccountStore: { getState: () => ({ accounts }), setState() {} },
  });
  assert.equal(await action(account), live);
  const pending = action(account);
  accounts = [];
  await assert.rejects(pending, /stale/);
  assert.deepEqual(reads, ['target', 'target']);
});

test('a successful default switch patches just the target and leaves concurrent list refreshes in the background', async () => {
  const store = '../stores/useCodexAccountStore.ts';
  const other = { id: 'other' };
  const target = { id: 'target', last_used: 2 };
  const mergeCodexAccountIntoList = handler(store, 'mergeCodexAccountIntoList', {});
  for (const loading of [false, true]) {
    const calls: string[] = [];
    const state = {
      accountsLoaded: true, loading, currentAccount: other,
      accounts: [other, { id: 'target', last_used: 1 }],
      fetchAccounts() { calls.push('reload'); return new Promise(() => {}); },
      hydrateAccountProfilesIfNeeded() {},
    };
    const action = handler(store, 'switchAccount', {
      performance, console: { info() {} },
      get: () => state,
      set: (update: (value: typeof state) => unknown) => Object.assign(state, update(state)),
      codexService: { switchCodexAccount: async () => { calls.push('switch'); return target; } },
      mergeCodexAccountIntoList, reconcileAccountUpdates: (value: unknown) => value,
      invalidateCodexFetchRequests() {}, persistCodexAccountsCache() {}, persistCodexCurrentAccountCache() {},
      emitCurrentAccountChanged() { calls.push('changed'); },
    });
    assert.equal(await action('target'), target);
    assert.equal(state.accounts[0], other);
    assert.equal(state.accounts[1], target);
    assert.equal(state.currentAccount, target);
    assert.deepEqual(calls, loading ? ['switch', 'reload', 'changed'] : ['switch', 'changed']);
  }
});

function previewHarness(instanceId: string, enabled: boolean, confirm = true, firstError?: Error) {
  const file = './useCodexAccountsLocalAccessController.tsx';
  const h = harness(file, 'handleActivateLocalAccess', enabled, confirm, firstError);
  const changes: string[] = [];
  const run = handler(file, 'handleExecuteLocalAccessLaunchPreview', {
    ...h.context,
    launchPreviewInstanceId: instanceId,
    reloadLocalAccessState: async () => { changes.push('reload'); },
    CODEX_LAUNCH_PREVIEW_API_SERVICE_CARD_KEY: 'service', CODEX_API_SERVICE_BIND_ID: 'api',
    handleActivateLocalAccess: h.action,
    persistCodexLaunchPreviewLastInstanceId: () => changes.push('remember'),
    codexInstanceStore: {
      updateInstance: () => changes.push('prebind'),
      fetchInstances: () => changes.push('read'),
    },
    setLocalAccessLaunchPreviewOpen: () => changes.push('closed'),
  });
  return { ...h, changes, run };
}

test('API service preview sends the chosen action and instance only after confirmation', async () => {
  for (const id of ['__default__', 'second']) {
    for (const launch of [false, true]) {
      for (const confirm of [false, true]) {
        const h = previewHarness(id, false, confirm);
        assert.equal(await h.run(launch, {
          saveAfterConfirmation: async () => { h.changes.push('save'); return true; },
        }), confirm);
        assert.deepEqual(h.calls.activate, confirm ? [[id, launch]] : []);
        assert.deepEqual(h.changes, confirm ? ['save', 'remember', 'read', 'closed'] : []);
      }
    }
  }
});

test('unconfirmed instance launch requests a state refresh without announcing success or replaying', async () => {
  const h = previewHarness('__default__', true, true, new Error('CODEX_START_CONFIRMATION_UNCERTAIN:{}'));
  assert.equal(await h.run(true), false);
  assert.deepEqual(h.calls.activate, [['__default__', true]]);
  assert.deepEqual(h.notifications, ['unconfirmed']);
  assert.deepEqual(h.messages, []);
  assert.deepEqual(h.changes, ['read', 'closed', 'reload']);
});

test('API service retry preserves the original target and launch flag without saving the preview again', async () => {
  for (const launch of [false, true]) {
    const error = new Error('sidecar failed');
    const page = harness('./CodexApiServicePage.tsx', 'handleActivateService', true, true, error);
    await page.action(launch);
    assert.equal(page.retries.length, 1);
    await page.retries[0]();
    assert.deepEqual(page.calls.activate, [[null, launch], [null, launch]]);
    assert.equal(page.state.value, page.next);

    const preview = previewHarness('second', true, true, error);
    await preview.run(launch, {
      saveAfterConfirmation: async () => { preview.changes.push('save'); return true; },
    });
    assert.equal(preview.retries.length, 1);
    await preview.retries[0]();
    assert.deepEqual(preview.calls.activate, [['second', launch], ['second', launch]]);
    assert.deepEqual(preview.changes, ['save', 'read', 'closed', 'remember', 'read']);
    assert.equal(preview.state.value, preview.next);
  }
});

test('API service activation keeps the switched profile and reports terminal errors without replay', async () => {
  const expected = 'codex.localAccess.terminalLaunchFailed terminal unavailable';
  const page = harness('./CodexApiServicePage.tsx', 'handleActivateService', false);
  Object.assign(page.next, { terminalLaunchError: 'terminal unavailable' });
  await page.action(true);
  assert.equal(page.state.value, page.next);
  assert.deepEqual(page.calls.activate, [[null, true]]);
  assert.deepEqual(page.retries, []);
  assert.deepEqual(page.errors, [expected]);
  assert.deepEqual(page.messages, []);

  const preview = previewHarness('second', false);
  Object.assign(preview.next, { terminalLaunchError: 'terminal unavailable' });
  await assert.rejects(preview.run(true), { message: expected });
  assert.equal(preview.state.value, preview.next);
  assert.deepEqual(preview.calls.activate, [['second', true]]);
  assert.deepEqual(preview.retries, []);
  assert.deepEqual(preview.messages, []);
  assert.deepEqual(preview.changes, ['remember', 'read']);
});

test('API service invoke sends an explicit launch choice for the default and additional instances', async (test) => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  test.after(() => {
    clearMocks();
    Reflect.deleteProperty(globalThis, 'window');
  });
  const calls: unknown[] = [];
  mockIPC((command, args) => {
    calls.push([command, args]);
    return { running: true };
  });
  for (const instanceId of [null, '__default__', 'second']) {
    for (const launchAfterSwitch of [false, true]) {
      await activateCodexLocalAccess(instanceId, launchAfterSwitch);
      assert.deepEqual(calls.splice(0), [['codex_local_access_activate', {
        autoRepairMode: null, pathRecoveryManaged: true, instanceId, launchAfterSwitch,
      }]]);
    }
  }
});

test('removing a shared tag reloads once, continues on failure, then retries only the remaining account', async () => {
  for (const file of ['../stores/useCodexAccountStore.ts', '../stores/createProviderAccountStore.ts']) {
    const accounts = Array.from({ length: 200 }, (_, index) => ({
      id: String(index), tags: index < 100 ? ['shared', 'keep'] : ['keep'],
    }));
    let reloads = 0;
    let reject = true;
    const updates: string[] = [];
    const write = async (id: string, tags: string[]) => {
      updates.push(id);
      if (reject && id === '10') throw new Error('busy');
      accounts[Number(id)].tags = Array.from(tags);
    };
    const fetchAccounts = async () => { reloads++; };
    const updateAccountTags = handler(file, 'updateAccountTags', {
      service: { updateAccountTags: write }, codexService: { updateCodexAccountTags: write },
      get: () => ({ fetchAccounts }),
    });
    let error = '';
    let remaining = 0;
    const remove = handler('../hooks/useProviderAccountsPage.ts', 'confirmDeleteTag', {
      tagDeleteConfirm: { tag: 'shared', count: 100 }, deletingTag: false,
      config: { getDisplayEmail: () => 'hidden@example.invalid' }, maskAccountText: () => 'masked',
      setDeletingTag() {}, setTagFilter() {}, accounts, fetchAccounts, updateAccountTags,
      normalizeTag: (tag: string) => tag,
      setTagDeleteConfirm: (pending: {count: number} | null) => { remaining = pending?.count ?? 0; },
      setTagDeleteConfirmError: (value: string) => { error = value; },
      t: (_key: string, args: {failList: string}) => args.failList,
    });
    await remove();
    assert.equal(reloads, 1);
    assert.equal(updates.length, 100);
    assert.equal(remaining, 1);
    assert.equal(error, 'masked: busy');
    assert.deepEqual(accounts.filter(a => a.tags.includes('shared')).map(a => a.id), ['10']);
    reject = false;
    await remove();
    assert.equal(remaining, 0);
    assert.equal(reloads, 2);
    assert.deepEqual(updates.slice(100), ['10']);
    assert.ok(accounts.every(account => account.tags.join() === 'keep'));
    await updateAccountTags('1', ['single']);
    assert.equal(reloads, 3);
  }
});

test('partial member saves show masked account errors in the open member picker and allow retry', async () => {
  const failing = 'workbuddy-oauth:bad';
  const members = [failing, 'antigravity-oauth:ok'].map(id => ({ id, auth_mode: 'apikey', email: 'test@example.invalid' }));
  let saved = false;
  let closed = false;
  let error = '';
  const pending: boolean[] = [];
  const submit = handler('../components/CodexLocalAccessModal.tsx', 'handleSaveMembers', {
    setFailedRuntimes() {}, acpRuntimeIssue: () => undefined,
    removalKey: null, filteredMembers: members.map(item => item.id),
    accountsLoaded: true, memberSaveInFlight: {current: false}, memberSaveEpoch: {current: 1},
    setError: (message: string) => { error = message; }, onClose() { closed = true; },
    setNotice() {}, setSessionAffinityTtlError() {}, setMemberSavePending: (value: boolean) => pending.push(value),
    selected: new Set(members.map(item => item.id)), collection: { accountIds: [] },
    completeLocalAccessAccounts: members, localAccessAccountById: new Map(members.map(item => [item.id, item])),
    sessionAffinityTtlSeconds: '600', sessionAffinity: false, sessionIdentityMappingEnabled: true, switchNoticeMode: 'off',
    customRoutingDraft: {}, customRoutingRuleByAccountId: new Map(), imageGenerationPolicies: {},
    filterCodexLocalAccessAccountIds, resolveCodexMemberImagePolicy,
    getCodexServiceMemberName: (account: CodexAccount) => account.email, maskAccountText: () => 'masked',
    formatAcpCodexError: () => 'expired', t: (key: string, args?: {failList: string}) => args?.failList ?? key,
    onSaveAccounts: () => ({
      collection: {accountIds: saved ? members.map(item => item.id) : ['antigravity-oauth:ok']},
      skippedAccounts: saved ? [] : [{accountId: failing, reason: 'reauth'}],
    }),
  });
  await submit();
  assert.equal(error, 'codex.localAccess.saveSuccess\nmasked: reauth');
  assert.equal(closed, false);
  saved = true;
  await submit();
  assert.equal(closed, true);
  assert.equal(error, '');
  assert.deepEqual(pending, [true, false, true, false]);
});

test('API service activation displays the bound account error without exposing the protocol envelope', async () => {
  const activate = handler('../services/codexLocalAccessService.ts', 'activateCodexLocalAccess', {
    performance, console: { info() {} }, parseCodexSwitchAuthFailure,
    CODEX_PATH_RECOVERY_CANCELLED: 'cancelled', codexPathRecoveryKey: () => 'activation',
    withCodexPathRecovery: (run: () => Promise<unknown>) => run(),
    invoke: async () => {
      throw new Error('CODEX_SWITCH_AUTH_REQUIRED:' + JSON.stringify({accountId: 'linked', message: 'expired'}));
    },
  });
  await assert.rejects(activate('second', true), {message: 'expired'});
});
