import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexSessionRecord } from '../../types/codex';
import { findSessionRows, indexSessionLocations, searchSessionLocations } from './codexSessionSearch';

const original = {
  instanceId: '__default__', instanceName: '默认实例', running: true,
  title: '应用设计', cwd: '/projects/desktop', projectName: '工作台', updatedAt: 100,
};
const copy = {
  instanceId: 'dev-02', instanceName: '测试环境', running: false,
  title: '登录检查', cwd: '/projects/mobile', projectName: '手机版', updatedAt: 125,
};
const sessions: CodexSessionRecord[] = [{
  sessionId: 'Thread-42', title: original.title, cwd: original.cwd, updatedAt: original.updatedAt,
  projectName: original.projectName, locationCount: 2, locations: [original, copy],
}];
const index = indexSessionLocations(sessions);

test('quick search sorts per copy and combines keywords within one location', () => {
  assert.equal(searchSessionLocations(index, '')[0].location.instanceId, 'dev-02');
  for (const query of [' dev-02  42  ', '测试 手机', 'THREAD-42 MOBILE', '登录检查']) {
    const results = searchSessionLocations(index, query);
    assert.equal(results.length, 1);
    assert.equal(results[0].location, copy);
  }
  assert.equal(searchSessionLocations(index, '测试 应用设计').length, 0);
  assert.equal(searchSessionLocations(index, '官方 工作台')[0].location, original);
});

test('session manager locates the selected copy without changing cross-instance action scope', () => {
  const matches = searchSessionLocations(index, 'thread-42');
  const rows = findSessionRows(sessions, matches, { sessionId: 'Thread-42', instanceId: copy.instanceId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, copy.title);
  assert.equal(rows[0].cwd, copy.cwd);
  assert.equal(rows[0].projectName, copy.projectName);
  assert.equal(rows[0].locations, sessions[0].locations);
  assert.equal(sessions[0].title, original.title);
  assert.equal(findSessionRows(sessions, matches, null).length, 1);
  assert.equal(findSessionRows(sessions, matches, { sessionId: 'Thread-42', instanceId: 'removed' }).length, 0);
  assert.equal(findSessionRows(sessions, matches, { sessionId: 'Thread-4', instanceId: copy.instanceId }).length, 0);
});
