import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { loadHookModule, settlePromises } from '../../../tests/helpers/reactHookHarness';
import type { CodexAutomaticSessionRepair } from '../../types/codex';
import { openDeskSettings, subscribeDeskSettings } from '../../desk/settingsNavigation';

function elements(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node?.props ? [node, ...elements(node.props.children)] : [];
}

test('only desktop adds the fifth target and saves the configured prompt for that instance', async () => {
  for (const launchMode of ['app', 'cli']) {
    const saved: any[] = [];
    const h = loadHookModule(new URL('./CodexSessionResumeDialog.tsx', import.meta.url), {
      'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
      '../../hooks/useEscClose': { useEscCloseTopmost() {} },
      '../../hooks/useModalFocusTrap': { useModalFocusTrap() {} },
      '../ModalErrorMessage': { ModalErrorMessage: 'error' },
      '../SingleSelectDropdown': { SingleSelectDropdown: 'select' },
      '../../services/codexInstanceService': {
        getCodexSessionResumeSettings: async () => ({ enabled: true, target: 'specific', prompt: 'continue' }),
        saveCodexSessionResumeSettings: async (id: string, settings: object) => saved.push([id, { ...settings }]),
      },
    });
    h.render(() => {
      const dialog = h.exports.CodexSessionResumeDialog({ instances: [{ id: 'test', launchMode }] });
      const form = elements(dialog).find(item => item.type.name === 'ResumeForm');
      return form.type(form.props);
    });
    await settlePromises();
    const select = elements(h.flush()).find(item => item.type === 'select').props;
    const original = ['recentActivity', 'lastCreated', 'previousDesktopSession', 'specific'];
    assert.deepEqual(Array.from(select.options, (v: any) => v.value),
      launchMode === 'cli' ? original : [...original, 'allRunning']);
    if (launchMode === 'app') {
      select.onChange('allRunning');
      const view = elements(h.flush());
      assert.ok(view.some(item => item.props.children === 'codex.instances.sessionResume.allRunningHint'));
      view.find(item => item.type === 'form').props.onSubmit({ preventDefault() {} });
      await settlePromises();
      assert.deepEqual(saved, [['test', { enabled: true, target: 'allRunning', prompt: 'continue', threadId: null }]]);
    }
    h.unmount();
  }
});

test('only pending or retryable rows have actions, and cancelling one leaves the rest intact', async () => {
  const calls: string[] = [];
  const h = loadHookModule(new URL('./CodexRecoveryResults.tsx', import.meta.url), {
    'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
    '@tauri-apps/api/core': { invoke: async (cmd: string, { actionId }: any) => {
      calls.push(cmd + '/' + actionId);
      return actionId === 'a';
    } },
  });
  const rows = [
    { threadId: '1', name: 'A', status: 'waiting', actionId: 'a' },
    { threadId: '2', name: null, status: 'waiting', actionId: 'b' },
    { threadId: '3', status: 'turnNotReady', actionId: 'c' },
    { threadId: '4', status: 'uncertain' },
    { threadId: '5', status: 'native' },
    { threadId: '6', status: 'approval' },
  ];
  const render = (completed: boolean) => elements(h.render(() => h.exports.CodexRecoveryResults({
    rows, completed, retrying: null, onRetry: (id: string) => calls.push('retry/' + id),
  }))).filter(item => item.type === 'button');
  const buttons = render(false);
  assert.equal(buttons.length, 3);
  assert.ok(buttons[2].props.disabled);
  buttons[0].props.onClick();
  buttons[1].props.onClick();
  await settlePromises();
  const remaining = render(false);
  assert.equal(remaining.length, 2);
  assert.equal(remaining[0].props['aria-label'], 'codex.desktopResume.cancel · 2');
  const retry = render(true).find(item => item.props.children === 'codex.desktopResume.retry').props;
  assert.ok(!retry.disabled);
  retry.onClick();
  assert.deepEqual(calls, ['codex_cancel_pending_resume/a', 'codex_cancel_pending_resume/b', 'retry/c']);
});

for (const variant of ['general', 'quick-settings']) {
  test(`${variant} shows the same three repair modes and only exposes CLI refresh on macOS`, () => {
    const h = loadHookModule(new URL('./CodexSessionSettings.tsx', import.meta.url), {
      'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
      '../SingleSelectDropdown': { SingleSelectDropdown: 'select-mode' },
    });
    let cliAutoRefresh: boolean | undefined;
    let sessionRepair: CodexAutomaticSessionRepair | undefined;
    const render = (isMacOS: boolean) => {
      const view = elements(h.render(() => h.exports.CodexSessionSettings({
        variant, isMacOS, cliAutoRefresh, sessionRepair,
        onCliAutoRefreshChange: (value: boolean) => { cliAutoRefresh = value; },
        onSessionRepairChange: (value: CodexAutomaticSessionRepair) => { sessionRepair = value; },
      })));
      return {
        cli: view.find((item) => item.type === 'input')?.props,
        repair: view.find((item) => item.type === 'select-mode').props,
      };
    };
    const initial = render(true);
    assert.equal(initial.cli.checked, false);
    assert.equal(initial.cli['aria-label'], 'codex.cliDaemon.autoRefresh');
    assert.equal(initial.repair.value, 'quick');
    assert.deepEqual(Array.from(initial.repair.options, (option: any) => option.value), ['off', 'index_only', 'quick']);
    initial.cli.onChange({ target: { checked: true } });
    initial.repair.onChange('index_only');
    assert.equal(render(true).cli.checked, true);
    const otherOS = render(false);
    assert.equal(otherOS.cli, undefined);
    assert.equal(otherOS.repair.value, 'index_only');
    otherOS.repair.onChange('off');
    assert.equal(render(false).repair.value, 'off');
    assert.equal(render(true).cli.checked, true);
  });
}

test('CodexDock edits session settings once and links to them from account preferences', () => {
  const quick = readFileSync(new URL('../QuickSettingsPopover.tsx', import.meta.url), 'utf8');
  const general = readFileSync(new URL('../DeskSettings.tsx', import.meta.url), 'utf8');
  assert.match(general, /<CodexSessionSettings\s+variant="general"/);
  assert.match(general, /cliAutoRefresh=\{config\.codex_cli_auto_refresh_on_switch\}/);
  assert.match(general, /sessionRepair=\{config\.codex_automatic_session_repair\}/);
  assert.match(general, /save\(\{ codex_cli_auto_refresh_on_switch: enabled \}\)/);
  assert.match(general, /save\(\{ codex_automatic_session_repair: mode \}\)/);
  assert.doesNotMatch(quick, /<CodexSessionSettings|<CodexQuotaHistorySettings/);
  assert.match(quick, /'客户端与会话'/);
  assert.match(quick, /openDeskSettings\(tab\)/);
});

test('settings shortcuts send the exact tab and detach when the main window unmounts', () => {
  const tabs: string[] = [];
  const unsubscribe = subscribeDeskSettings(tab => tabs.push(tab));
  openDeskSettings('账号与额度');
  openDeskSettings('客户端与会话');
  openDeskSettings('网络与命令行');
  unsubscribe();
  openDeskSettings('通用与数据');
  assert.deepEqual(tabs, ['账号与额度', '客户端与会话', '网络与命令行']);
});
