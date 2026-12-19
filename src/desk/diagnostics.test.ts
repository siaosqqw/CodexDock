import test from 'node:test';
import assert from 'node:assert/strict';
import { version } from '../../package.json';
import { buildSummary, deskReleases, summarizeChecks, versionImpact, type ConfigurationCheck } from './diagnostics';

test('version record matches the shipped package and copy excludes the local application path', () => {
  assert.equal(deskReleases[0].version, version);
  assert.equal(new Set(deskReleases.map(item => item.version)).size, deskReleases.length);
  const sha256 = '0123456789abcdef'.repeat(4);
  const text = buildSummary({ version, sha256, platform: 'macos', arch: 'aarch64', path: '/Users/private/CodexDock.app' });
  assert.equal(text, 'CodexDock ' + version + '\nmacOS · arm64\nSHA-256 ' + sha256);
});

test('configuration summary keeps errors and warnings visible without treating inactive services as failures', () => {
  const levels = ['info', 'warning', 'ok', 'error'] as const;
  const checks = levels.map((level): ConfigurationCheck => ({ level, title: level, section: 'api', detail: level }));
  const summary = summarizeChecks(checks);
  assert.deepEqual(summary.issues.map(item => item.level), ['warning', 'error']);
  assert.deepEqual(summary.rest.map(item => item.level), ['info', 'ok']);
});

test('版本切换预览区分在途对话、下游收尾、空闲与服务未运行', () => {
  assert.match(versionImpact({ busy: true, running: true, activeTurns: 2 }), /2 条对话.*等所有请求结束/);
  assert.match(versionImpact({ busy: true, running: true, activeTurns: 0 }), /正在处理或发送结果/);
  assert.match(versionImpact({ busy: true, running: false, activeTurns: null }), /等服务空闲/);
  assert.match(versionImpact({ busy: false, running: true, activeTurns: 0 }), /短暂停止/);
  assert.match(versionImpact({ busy: false, running: false, activeTurns: null }), /未运行/);
});
