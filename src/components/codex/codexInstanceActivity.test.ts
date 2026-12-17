import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexSessionLocation, CodexSessionRecord } from '../../types/codex';
import type { InstanceProfile } from '../../types/instance';
import { instanceProject, instanceState, lastInstanceActivity, latestSessionsByInstance, matchesInstanceFilter } from './codexInstanceActivity';

function instance(changes: Partial<InstanceProfile>): InstanceProfile {
  return { id: 'm', name: 'Managed', userDataDir: '/fixture/managed', extraArgs: '', createdAt: 1, running: false, ...changes };
}

function copy(instanceId: string, updatedAt: number | null, cwd: string): CodexSessionLocation {
  return { instanceId, instanceName: instanceId, running: false, cwd, updatedAt, title: 'Private title', projectName: null };
}

function record(id: string, locations: CodexSessionLocation[]): CodexSessionRecord {
  return { sessionId: id, title: 'Combined title', updatedAt: 999, cwd: '/combined', locationCount: locations.length, locations };
}

test('recent activity belongs to the individual copy, never the newest copy in another instance', () => {
  const rows = latestSessionsByInstance([
    record('shared', [copy('m', 80, '/old'), copy('__default__', 140, '/other')]),
    record('other', [copy('m', 100, '/latest')]),
    record('older', [copy('m', 60, '/older'), copy('n', null, '/unknown')]),
    record('unknown', [copy('m', null, '/no-time')]),
  ]);
  assert.equal(rows.size, 3);
  assert.deepEqual(rows.get('m'), { updatedAtMs: 100000, cwd: '/latest', projectName: null });
  assert.equal(rows.get('__default__')?.updatedAtMs, 140000);
  assert.equal(instanceProject(instance({}), rows.get('n')), null);
  assert.equal(lastInstanceActivity(instance({}), rows.get('n')), null);
});

test('a configured working directory wins over the latest project and launch times stay in ms', () => {
  const info = { updatedAtMs: 160000, cwd: '/recent', projectName: null };
  const profile = instance({ workingDir: '/configured', lastLaunchedAt: 120000 });
  assert.deepEqual(instanceProject(profile, info), { label: '工作目录', path: '/configured' });
  assert.deepEqual(instanceProject(instance({}), info), { label: '最近项目', path: '/recent' });
  assert.deepEqual(lastInstanceActivity(profile, info), { label: '会话更新', time: 160000 });
  assert.deepEqual(lastInstanceActivity(profile), { label: '启动实例', time: 120000 });
  assert.deepEqual(lastInstanceActivity(instance({ launchMode: 'cli', lastLaunchedAt: 180000 }), info),
    { label: '准备命令', time: 180000 });
  assert.equal(lastInstanceActivity(instance({ isDefault: true, running: true })), null);
});

test('CLI prepared is distinct from running and a broken binding can overlap either state', () => {
  const cli = instance({ launchMode: 'cli', lastLaunchedAt: 102000 });
  assert.equal(instanceState(cli), 'ready');
  assert.equal(instanceState(instance({ launchMode: 'cli' })), 'stopped');
  assert.equal(instanceState({ ...cli, running: true }), 'running');
  assert.equal(matchesInstanceFilter(cli, 'missing', true), true);
  assert.equal(matchesInstanceFilter(cli, 'missing', false), false);
  assert.equal(matchesInstanceFilter(cli, 'stopped', true), false);
  assert.equal(matchesInstanceFilter(cli, 'all', true), true);
});
