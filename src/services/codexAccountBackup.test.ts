import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { ACCOUNT_TRANSFER_SCHEMA, ACCOUNT_TRANSFER_VERSION } from './accountTransferService';
import { DATA_TRANSFER_SCHEMA, DATA_TRANSFER_VERSION, exportDataTransferBundle, importDataTransferJson, previewCodexBackup } from './dataTransferService';
import { invalidateCodexModelProviderCache } from './codexModelProviderService';
import { CODEX_ACCOUNT_SELECTION, autoBackupModeToSelection, restoreCodexBackup, runAutoBackupCycle } from './scheduledBackupService';

const accounts = [{ id: 'fixture', auth_mode: 'apikey', api_base_url: 'https://fixture.invalid', openai_api_key: 'test' }];

test.beforeEach(() => {
  invalidateCodexModelProviderCache();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
});
test.afterEach(() => {
  clearMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

test('scheduled Codex backup exports only managed accounts without discovery or implicit upload', async () => {
  const calls: string[] = [];
  mockIPC((command, args) => {
    calls.push(command);
    switch (command) {
      case 'get_auto_backup_settings':
        return { enabled: true, include_accounts: true, include_config: false, retention_days: 15 };
      case 'list_codex_accounts': return accounts;
      case 'export_codex_accounts':
        assert.deepEqual(args, { accountIds: ['fixture'] });
        return JSON.stringify(accounts);
      case 'write_auto_backup_file': {
        assert.ok(args && 'content' in args && typeof args.content === 'string');
        const bundle = JSON.parse(args.content);
        assert.deepEqual(bundle.sections, { accounts: true, config: false });
        assert.deepEqual(bundle.accounts.platforms, { codex: { account_count: 1, exported_data: accounts } });
        assert.equal(bundle.accounts.summary.platform_count, 1);
        return '/fixture/saved';
      }
      case 'cleanup_auto_backup_files': return [];
      case 'update_auto_backup_last_run': return;
      case 'get_webdav_sync_settings': return { enabled: false, username: 'fixture', has_password: true };
      default: throw new Error(command);
    }
  });
  const result = await runAutoBackupCycle();
  assert.equal(result?.path, '/fixture/saved');
  assert.match(result.file_name, /^codexdock_auto_backup_accounts_.*\.json$/);
  assert.deepEqual(calls, [
    'get_auto_backup_settings', 'list_codex_accounts', 'export_codex_accounts', 'write_auto_backup_file',
    'cleanup_auto_backup_files', 'update_auto_backup_last_run', 'get_webdav_sync_settings',
  ]);
});

test('a disabled schedule or missing selection never reads accounts', async () => {
  for (const settings of [{ enabled: false, include_accounts: true }, { enabled: true, include_accounts: false }]) {
    mockIPC(command => {
      assert.equal(command, 'get_auto_backup_settings');
      return settings;
    });
    assert.equal(await runAutoBackupCycle(), null);
  }
});

test('CodexDock restores only Codex entries from a mixed backup and rejects unrelated legacy rows', async () => {
  const calls: string[] = [];
  mockIPC((command, args) => {
    calls.push(command);
    assert.equal(command, 'import_codex_from_json');
    assert.deepEqual(args, { jsonContent: JSON.stringify(accounts) });
    return accounts;
  });
  const other = [{ id: 'claude_test', auth_mode: 'api_key' }];
  const bundle = {
    schema: ACCOUNT_TRANSFER_SCHEMA,
    version: ACCOUNT_TRANSFER_VERSION,
    platforms: { codex: { account_count: 1, exported_data: accounts }, claude_manager: other },
  };
  const full = { schema: DATA_TRANSFER_SCHEMA, version: DATA_TRANSFER_VERSION, accounts: bundle, config: {} };
  for (const data of [full, bundle, accounts]) {
    const result = await importDataTransferJson(JSON.stringify(data), CODEX_ACCOUNT_SELECTION);
    assert.equal(result.imported_account_count, 1);
    assert.equal(result.config_result, null);
    assert.deepEqual(result.account_result?.details.map(item => item.platform), ['codex']);
  }
  await assert.rejects(importDataTransferJson(JSON.stringify(other), CODEX_ACCOUNT_SELECTION), /unsupported_legacy/);
  assert.deepEqual(calls, Array(3).fill('import_codex_from_json'));
});

test('Codex configuration and full archives round trip without restoring a running task or global settings', async () => {
  const writes: string[] = [];
  const credentials = { id: 'api-key-1', name: 'fixture', apiKey: 'provider-secret', createdAt: 1, updatedAt: 1 };
  const provider = {
    id: 'example', name: 'Example', baseUrl: 'https://fixture.invalid', supportsWebsockets: true,
    apiKeys: [credentials], createdAt: 1, updatedAt: 1,
    customUsage: { endpoint: '/usage', mappings: { balance: 'amount' }, headers: { Authorization: 'usage-secret' } },
  };
  const groups = [{ id: 'g1', name: 'Work', accountIds: ['fixture'], sortOrder: 1, createdAt: 1 }];
  const wakeup = {
    enabled: true, tasks: [{
      id: 'w1', accountIds: ['fixture'], enabled: true, name: 'Check', schedule: { kind: 'daily', dailyTime: '13:30' },
      updatedAt: 1, createdAt: 1,
    }], modelPresets: [],
  };
  const saved: { name: string; content: string }[] = [];
  mockIPC((command, args) => {
    switch (command) {
      case 'get_auto_backup_settings': return { enabled: true, include_accounts: false, include_config: true, retention_days: 15 };
      case 'list_codex_accounts': return accounts;
      case 'export_codex_accounts': return JSON.stringify(accounts);
      case 'load_account_group_snapshot': return { data: JSON.stringify(groups), revision: 1 };
      case 'load_codex_model_providers': return JSON.stringify([provider]);
      case 'codex_wakeup_get_state': return wakeup;
      case 'load_user_memory': return { lists: {}, dismissed: {} };
      case 'migrate_ui_preference_values': return { values: {} };
      case 'write_auto_backup_file': {
        assert.ok(args && 'content' in args && typeof args.content === 'string');
        assert.ok('fileName' in args && typeof args.fileName === 'string');
        saved.push({ name: args.fileName, content: args.content });
        return '/fixture/private';
      }
      case 'cleanup_auto_backup_files': return [];
      case 'update_auto_backup_last_run': return;
      case 'get_webdav_sync_settings': return { enabled: false };
      case 'save_codex_model_providers': {
        assert.ok(args && 'data' in args && typeof args.data === 'string');
        assert.equal(JSON.parse(args.data)[0].apiKeys[0].apiKey, 'provider-secret');
        writes.push(command);
        return;
      }
      case 'save_codex_account_groups': {
        assert.ok(args && 'data' in args && typeof args.data === 'string');
        assert.deepEqual(JSON.parse(args.data)[0].accountIds, ['fixture']);
        writes.push(command);
        return 2;
      }
      case 'codex_wakeup_save_state':
        assert.ok(args && 'enabled' in args && !args.enabled);
        writes.push(command);
        return { ...wakeup, enabled: false };
      case 'save_user_memory_list': return;
      case 'update_ui_preference': {
        assert.ok(args && 'key' in args && typeof args.key === 'string' && 'value' in args);
        return { values: { [args.key]: args.value } };
      }
      default: throw new Error('unexpected command: ' + command);
    }
  });
  await runAutoBackupCycle();
  assert.equal(saved.length, 1);
  assert.match(saved[0].name, /^codexdock_auto_backup_config_.*\.json$/);
  const config = saved[0].content;
  assert.doesNotMatch(config, /provider-secret|usage-secret|openai_api_key|webdav|antigravity|verification_records/);
  assert.deepEqual(previewCodexBackup(config), { accountCount: 0, credentialProviders: 0, groups: 1, providers: 1, tasks: 1, skippedConfig: false });
  const full = await exportDataTransferBundle(autoBackupModeToSelection('full'));
  const content = JSON.stringify(full);
  assert.match(content, /provider-secret/);
  assert.equal(previewCodexBackup(content).accountCount, 1);
  assert.equal(previewCodexBackup(content, true).groups, undefined);
  assert.equal(writes.length, 0);
  const result = await restoreCodexBackup(content, autoBackupModeToSelection('config'));
  assert.match(saved[1].name, /^codexdock_manual_backup_config_.*\.json$/);
  assert.equal(result.config_result?.applied, true);
  assert.equal(result.config_result?.unresolved_account_ref_count, 0);
  assert.deepEqual(writes, ['save_codex_model_providers', 'codex_wakeup_save_state', 'save_codex_account_groups']);
});

test('malformed configuration stops a combined restore before any account import', async () => {
  const content = JSON.stringify({
    schema: DATA_TRANSFER_SCHEMA, version: DATA_TRANSFER_VERSION,
    accounts: { schema: ACCOUNT_TRANSFER_SCHEMA, version: ACCOUNT_TRANSFER_VERSION, platforms: { codex: accounts } },
    config: { scope: 'codexdock-v1', codex_account_groups: 'invalid' },
  });
  const calls: string[] = [];
  mockIPC(command => calls.push(command));
  assert.throws(() => previewCodexBackup(content), /配置备份无效/);
  await assert.rejects(importDataTransferJson(content, autoBackupModeToSelection('full')), /配置备份无效/);
  assert.deepEqual(calls, []);
});

test('WebDAV failure retains the named local backup and reports a manual retry', async () => {
  const calls: string[] = [];
  mockIPC(command => {
    calls.push(command);
    switch (command) {
      case 'get_auto_backup_settings': return { enabled: true, include_accounts: true, include_config: false, retention_days: 7 };
      case 'list_codex_accounts': return accounts;
      case 'export_codex_accounts': return JSON.stringify(accounts);
      case 'write_auto_backup_file': return '/fixture/private';
      case 'cleanup_auto_backup_files': return [];
      case 'update_auto_backup_last_run': return;
      case 'get_webdav_sync_settings': return { enabled: true };
      case 'upload_auto_backup_to_webdav': throw new Error('offline');
      default: throw new Error(command);
    }
  });
  await assert.rejects(runAutoBackupCycle(), /本地已保存 codexdock_auto_backup_accounts_.*补传。\s*Error: offline/);
  assert.equal(calls.filter(command => command === 'write_auto_backup_file').length, 1);
  assert.equal(calls.filter(command => command === 'upload_auto_backup_to_webdav').length, 1);
});

test('provider credentials with no accounts can be selected and local deletion markers survive restore', async () => {
  const secret = { id: 'key-1', apiKey: 'backup-secret', name: 'key', createdAt: 1, updatedAt: 1 };
  const active = {
    id: 'active', name: 'Active', baseUrl: 'https://active.invalid', apiKeys: [secret],
    createdAt: 1, updatedAt: 1, supportsWebsockets: true,
  };
  const removed = { ...active, id: 'removed', name: 'Removed', baseUrl: 'https://removed.invalid' };
  let providers = JSON.stringify([active, removed]);
  const writes: string[] = [];
  mockIPC((command, args) => {
    switch (command) {
      case 'list_codex_accounts': return [];
      case 'load_account_group_snapshot': return { data: '[]', revision: 1 };
      case 'load_codex_model_providers': return providers;
      case 'codex_wakeup_get_state': return { enabled: false, tasks: [], modelPresets: [] };
      case 'load_user_memory': return { lists: {}, dismissed: {} };
      case 'migrate_ui_preference_values': return { values: {} };
      case 'save_codex_model_providers':
        assert.ok(args && 'data' in args && typeof args.data === 'string');
        providers = args.data;
        writes.push(command);
        return;
      case 'codex_wakeup_save_state': return { enabled: false, tasks: [], modelPresets: [] };
      case 'save_codex_account_groups': return 2;
      case 'update_ui_preference': return { values: {} };
      default: throw new Error(command);
    }
  });
  const full = await exportDataTransferBundle(autoBackupModeToSelection('full'));
  const content = JSON.stringify(full);
  const preview = previewCodexBackup(content);
  assert.equal(preview.credentialProviders, 2);
  assert.equal(preview.accountCount, 0);
  const tombstone = { ...removed, apiKeys: [], deletedAt: 123 };
  const unrelated = { ...tombstone, id: 'other', baseUrl: 'https://other.invalid' };
  providers = JSON.stringify([tombstone, unrelated]);
  invalidateCodexModelProviderCache();
  const result = await importDataTransferJson(content, autoBackupModeToSelection('full'));
  assert.equal(result.config_result?.skipped_deleted_provider_count, 1);
  assert.deepEqual(writes, ['save_codex_model_providers']);
  const restored = JSON.parse(providers);
  assert.deepEqual(restored.map((provider: { id: string }) => provider.id), ['removed', 'other', 'active']);
  assert.equal(restored[0].deletedAt, 123);
  assert.equal(restored[1].deletedAt, 123);
  assert.deepEqual(restored[0].apiKeys, []);
  assert.equal(restored[2].apiKeys[0].apiKey, 'backup-secret');
});

test('invalid, duplicated and conflicting provider identities stop before checkpoint and import', async () => {
  const provider = { id: 'p', name: 'P', baseUrl: 'https://example.invalid', apiKeys: [], supportsWebsockets: true, createdAt: 1, updatedAt: 1 };
  const calls: string[] = [];
  mockIPC(command => {
    calls.push(command);
    if (command === 'load_codex_model_providers') return JSON.stringify([provider]);
    throw new Error(command);
  });
  for (const [providers, error] of [
    [[{ ...provider, baseUrl: 'bad' }], /配置备份无效/],
    [[provider, provider], /配置备份无效/],
    [[{ ...provider, baseUrl: 'https://another.invalid' }], /地址与本机不同/],
  ] as const) {
    const content = JSON.stringify({
      schema: DATA_TRANSFER_SCHEMA, version: DATA_TRANSFER_VERSION,
      accounts: { schema: ACCOUNT_TRANSFER_SCHEMA, version: ACCOUNT_TRANSFER_VERSION, platforms: { codex: accounts } },
      config: {
        scope: 'codexdock-v1', codex_account_groups: [], codex_model_providers: providers,
        codex_wakeup: { enabled: false, tasks: [], model_presets: [] },
        codex_top_layout: { order: [] }, codex_account_sort: { active: false, account_refs: [] }, codex_refresh_minutes: 1,
      },
    });
    await assert.rejects(restoreCodexBackup(content, autoBackupModeToSelection('full')), error);
  }
  assert.deepEqual(calls, ['load_codex_model_providers']);
});
