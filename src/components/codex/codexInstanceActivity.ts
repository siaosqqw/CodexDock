import type { CodexSessionRecord } from '../../types/codex';
import type { InstanceProfile } from '../../types/instance';

export type InstanceFilter = 'all' | 'running' | 'stopped' | 'ready' | 'missing';
export type RecentSession = {
  updatedAtMs: number | null;
  cwd: string;
  projectName: string | null;
};

export function latestSessionsByInstance(sessions: CodexSessionRecord[]) {
  const result = new Map<string, RecentSession>();
  for (const session of sessions) {
    // Copies can be edited independently. The merged record can belong to a different instance.
    for (const { instanceId, updatedAt, cwd, projectName } of session.locations) {
      const updatedAtMs = updatedAt != null && updatedAt > 0 ? updatedAt * 1000 : null;
      const previous = result.get(instanceId);
      if (previous && (updatedAtMs === null || (previous.updatedAtMs !== null && previous.updatedAtMs >= updatedAtMs))) continue;
      result.set(instanceId, { updatedAtMs, cwd, projectName });
    }
  }
  return result;
}

export function instanceState(instance: InstanceProfile) {
  if (instance.running) return 'running';
  if (instance.launchMode === 'cli' && instance.lastLaunchedAt) return 'ready';
  return 'stopped';
}

export function matchesInstanceFilter(instance: InstanceProfile, filter: InstanceFilter, missing: boolean) {
  if (filter === 'missing') return missing;
  return filter === 'all' || instanceState(instance) === filter;
}

export function instanceProject(instance: InstanceProfile, session?: RecentSession) {
  if (instance.workingDir) return { label: '工作目录', path: instance.workingDir };
  if (session?.updatedAtMs && session.cwd) return { label: '最近项目', path: session.cwd };
  return null;
}

export function lastInstanceActivity(instance: InstanceProfile, session?: RecentSession) {
  if (session?.updatedAtMs && (!instance.lastLaunchedAt || session.updatedAtMs >= instance.lastLaunchedAt)) {
    return { label: '会话更新', time: session.updatedAtMs };
  }
  if (instance.lastLaunchedAt) {
    return { label: instance.launchMode === 'cli' ? '准备命令' : '启动实例', time: instance.lastLaunchedAt };
  }
  return null;
}
