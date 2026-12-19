import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, loadHookModule, settlePromises } from '../../tests/helpers/reactHookHarness';
import {
  codexImportConfirmation, externalImportOrigin, type ExternalProviderImportPayload,
} from '../utils/externalProviderImport';

function fixture(requests: ExternalProviderImportPayload[], accept: boolean) {
  const calls: string[] = [];
  const imports: string[] = [];
  const confirmations: string[] = [];
  const errors: string[] = [];
  const done = deferred<void>();
  let notify: () => void = () => { throw new Error('listener not ready'); };
  const showModal = ({ description }: { description: string }) => errors.push(description);
  const h = loadHookModule(new URL('./useDeskExternalImport.ts', import.meta.url), {
    '@tauri-apps/api/core': {
      invoke: async (name: string) => { calls.push(name); return requests.shift() ?? null; },
    },
    '@tauri-apps/plugin-dialog': {
      confirm: async (text: string) => { confirmations.push(text); return accept; },
    },
    '../hooks/useGlobalModal': { useGlobalModal: () => ({ showModal }) },
    '../utils/tauriEventListener': {
      listenSafely: async (event: string, receive: () => void) => {
        calls.push(event);
        notify = receive;
        return () => calls.push('stop');
      },
    },
    '../utils/externalProviderImport': {
      externalImportOrigin,
      dispatchExternalProviderImportEvent: async (payload: ExternalProviderImportPayload) => {
        imports.push(payload.token);
        await done.promise;
      },
    },
  });
  const openAccounts = () => calls.push('open');
  h.render(() => h.exports.useDeskExternalImport(openAccounts));
  return { h, done, calls, errors, imports, confirmations, notify: () => notify() };
}

const first: ExternalProviderImportPayload = {
  providerId: 'codex', page: 'codex', token: 'first', activate: false, autoImport: true,
};

test('cold start consumes pending links in order and event notifications do not repeat them', async () => {
  const f = fixture([first, { ...first, token: 'second' }], true);
  await settlePromises();
  assert.deepEqual(f.calls, ['external:provider-import', 'external_import_take_pending', 'open']);
  f.notify();
  await settlePromises();
  assert.deepEqual(f.imports, ['first']);
  f.done.resolve();
  await settlePromises();
  assert.deepEqual(f.imports, ['first', 'second']);
  f.h.unmount();
  assert.equal(f.calls[f.calls.length - 1], 'stop');
});

test('remote cancellation prevents lazy navigation and download even when auto-import is requested', async () => {
  const f = fixture([{ ...first, token: '', importUrl: 'https://example.invalid/private?token=secret' }], false);
  await settlePromises();
  assert.equal(f.confirmations.length, 1);
  assert.match(f.confirmations[0], /example\.invalid/);
  assert.doesNotMatch(f.confirmations[0], /secret|private/);
  assert.equal(f.calls.includes('open'), false);
  assert.deepEqual(f.imports, []);
  f.h.unmount();
});

test('API destinations and activation are shown without credentials or query strings', () => {
  const prompt = codexImportConfirmation([
    { base_url: 'https://one.invalid/v1?key=secret' },
    { apiBaseUrl: 'http://127.0.0.1:9876/v1' },
  ], true);
  assert.match(prompt, /https:\/\/one\.invalid/);
  assert.match(prompt, /127\.0\.0\.1:9876/);
  assert.match(prompt, /默认实例切至/);
  assert.doesNotMatch(prompt, /secret/);
  assert.match(codexImportConfirmation([{}], false), /不切换当前账号/);
  for (const invalid of ['file:///tmp/test', 'https://un:pw@invalid.example', 'not-a-url']) {
    assert.throws(() => externalImportOrigin(invalid));
  }
});
