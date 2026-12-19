import test from 'node:test';
import assert from 'node:assert/strict';
import { accountSections, deskPage, deskSection, instanceSections, navigationGroups, navigationTitle, restoreAccountTab, tools } from './navigation';

test('精简侧栏只有五项，子页保留当前分组', () => {
  assert.deepEqual(navigationGroups.flat().map(link => link.label), ['账号管理', 'API 服务', '实例与会话', '工具', '设置']);
  for (const item of accountSections) {
    assert.equal(deskSection('codex', item.id), 'overview');
    assert.equal(navigationTitle('codex', item.id), '账号管理');
  }
  for (const item of instanceSections) assert.equal(deskSection('codex', item.id), 'instances');
  for (const item of tools) {
    const tab = restoreAccountTab(item.id, null);
    assert.equal(deskSection(deskPage(item.id), tab), 'desk-tools');
    assert.equal(navigationTitle(deskPage(item.id), tab), item.label);
  }
});

test('旧工作台和布局页回到账号列表，保留会话、工具与 API 服务入口', () => {
  for (const saved of [null, 'dashboard', 'team-spaces']) {
    assert.equal(deskPage(saved), 'codex');
    assert.equal(restoreAccountTab(saved, 'sessions'), 'overview');
  }
  assert.equal(restoreAccountTab('codex', 'top-layout'), 'overview');
  for (const saved of ['instances', 'sessions', 'quota-history', 'providers', 'wakeup']) {
    assert.equal(restoreAccountTab('codex', saved), saved);
  }
  assert.equal(restoreAccountTab('codex-instances', 'overview'), 'instances');
  for (const page of ['codex-api-service', 'desk-tools', '2fa', 'manual', 'settings']) assert.equal(deskPage(page), page);
});
