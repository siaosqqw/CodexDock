import assert from 'node:assert/strict';
import test from 'node:test';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { loadHookModule, settlePromises } from '../../../tests/helpers/reactHookHarness';

type Button = { children?: ReactNode; disabled: boolean; onClick(): void };

function buttons(node: ReactNode): ReactElement<Button>[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<Button>(node)) return [];
  return node.type === 'button' ? [node] : buttons(node.props.children);
}

test('switching the official default refreshes access, blocks a second connection and restores only on confirmation', async () => {
  const calls: string[] = [];
  const messages: string[] = [];
  let takeover = false;
  let confirmed = false;
  let switching = false;
  const h = loadHookModule(new URL('./CodexOfficialAccess.tsx', import.meta.url), {
    './CodexLiveRequests': { CodexDesktopEvidence: 'desktop-evidence' },
    '@tauri-apps/api/core': {
      invoke: async (command: string) => {
        calls.push(command);
        if (command === 'desk_restore_official_codex') takeover = false;
        return { takeover, connected: false, canRestore: takeover, needsUpdate: false };
      },
    },
    '@tauri-apps/plugin-dialog': {
      confirm: async (text: string) => { messages.push(text); return confirmed; },
    },
  });
  h.render(() => h.exports.CodexOfficialAccess({
    running: true, port: 45000, selectedKeyId: "main", websocketEnabled: true, switching, connectDisabled: switching,
    saving: false, setSaving() {}, onRestored: async () => { calls.push('refreshed'); }
  }));
  await settlePromises();
  const states = () => Array.from(buttons(h.flush()), ({ props }) => props.disabled);
  const evidenceKeys = () => Children.toArray(h.flush().props.children).flatMap(child =>
    isValidElement<{ keyId: string }>(child) && child.type === 'desktop-evidence' ? [child.props.keyId] : []);
  assert.deepEqual(states(), [false, true]);
  assert.deepEqual(evidenceKeys(), []);
  switching = true;
  assert.deepEqual(states(), [true, true]);
  takeover = true;
  switching = false;
  h.flush();
  await settlePromises();
  assert.deepEqual(states(), [true, false]);
  assert.deepEqual(evidenceKeys(), ['main']);
  buttons(h.flush())[1].props.onClick();
  await settlePromises();
  assert.match(messages[0], /配置和登录/);
  assert.match(messages[0], /手动重启/);
  assert.deepEqual(calls, ['desk_official_codex_status', 'desk_official_codex_status']);
  confirmed = true;
  buttons(h.flush())[1].props.onClick();
  await settlePromises();
  assert.deepEqual(calls.slice(2), ['desk_restore_official_codex', 'refreshed']);
  assert.deepEqual(states(), [false, true]);
  assert.deepEqual(evidenceKeys(), []);
  h.unmount();
});

test('disabling all keys blocks a new connection without blocking recovery', async () => {
  const h = loadHookModule(new URL('./CodexOfficialAccess.tsx', import.meta.url), {
    './CodexLiveRequests': { CodexDesktopEvidence: 'desktop-evidence' },
    '@tauri-apps/api/core': {
      invoke: async () => ({ takeover: false, connected: false, canRestore: true, needsUpdate: true }),
    },
    '@tauri-apps/plugin-dialog': { confirm: async () => false },
  });
  h.render(() => h.exports.CodexOfficialAccess({
    running: true, port: 45000, websocketEnabled: false, switching: false, connectDisabled: false,
    saving: false, setSaving() {}, onRestored: async () => {},
  }));
  await settlePromises();
  assert.deepEqual(Array.from(buttons(h.flush()), ({ props }) => props.disabled), [true, false]);
  h.unmount();
});
