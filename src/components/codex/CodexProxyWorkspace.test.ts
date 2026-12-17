import assert from 'node:assert/strict';
import test from 'node:test';
import { loadHookModule } from '../../../tests/helpers/reactHookHarness';

function elements(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node?.props ? [node, ...elements(node.props.children)] : [];
}

function workspace() {
  const shared = {
    'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
    './useCodexProxyExitEditor': { useCodexProxyAccountName: () => String },
    '../SingleSelectDropdown': { SingleSelectDropdown: 'platform-select' },
  };
  let section = 'resources';
  const h = loadHookModule(new URL('./CodexProxyWorkspace.tsx', import.meta.url), {
    ...shared,
    './CodexProxyWorkspaceContext': { useCodexProxyWorkspace: () => ({
      section, accounts: [], traffic: { ready: false }, goSection: (id: string) => { section = id; },
    }) },
    './codexProxySections': {
      PROXY_SECTION_IDS: ['resources', 'accounts'],
      PROXY_SECTION_ICONS: { resources: 'i', accounts: 'i' },
      PROXY_SECTION_COMPONENTS: { accounts: 'codex-accounts', resources: 'resources', settings: 'settings', logs: 'logs' },
      PROXY_DIAGNOSTIC_IDS: ['settings', 'logs'],
      PROXY_SECTION_LABEL_KEYS: { resources: 'resources', accounts: 'accounts', settings: 'settings', logs: 'logs' },
    },
    './CodexAccountPlanBadge': {},
    '../../utils/codexAccountProxy': { canUseCodexAccountProxy: () => true },
    '../../utils/codexProxyTraffic': {},
  });
  h.render(() => h.exports.CodexProxyWorkspace({}));
  return {
    click(label: string) {
      const buttons = elements(h.flush()).filter((node) => node.type === 'button').reverse();
      const target = buttons.find(({ props }) =>
        props.children === label || (Array.isArray(props.children) && props.children.includes(label))
        || elements(props.children).some((child) => child.props.children === label));
      assert.ok(target, `missing button: ${label}`);
      target.props.onClick();
      h.flush();
    },
    assertCodexOnly() {
      const tree = elements(h.flush());
      assert.ok(tree.some(node => node.type === 'codex-accounts'));
      assert.ok(!tree.some(node => node.type === 'platform-select'));
    },
  };
}

test('Codex proxy accounts remain the only platform after diagnostics or switching tabs', () => {
  const page = workspace();
  page.click('accounts');
  page.assertCodexOnly();
  page.click('codex.proxy.manager.tools');
  page.click('logs');
  page.click('accounts');
  page.assertCodexOnly();
  page.click('resources');
  page.click('accounts');
  page.assertCodexOnly();
});
