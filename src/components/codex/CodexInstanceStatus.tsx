import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { OfficialAccessStatus } from './CodexOfficialAccess';
import { Clock3, Folder } from 'lucide-react';
import { readSessionIndex } from './codexSessionNavigation';
import type { InstanceProfile } from '../../types/instance';
import { maskSensitiveValue } from '../../utils/privacy';
import {
  type InstanceFilter, type RecentSession, instanceProject, instanceState, lastInstanceActivity, latestSessionsByInstance,
} from './codexInstanceActivity';
import './CodexInstanceStatus.css';

type Snapshot = { readAt: Date; sessions: ReadonlyMap<string, RecentSession> };
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function useCodexInstanceActivity(active: boolean, macOS: boolean) {
  const [official, setOfficial] = useState<OfficialAccessStatus>();
  const [officialError, setOfficialError] = useState<string>();
  const readVersion = useRef(0);
  const readOfficial = useCallback(async () => {
    if (!macOS || !active) return;
    const version = ++readVersion.current;
    setOfficialError(undefined);
    setOfficial(undefined);
    try {
      const status = await invoke<OfficialAccessStatus>('desk_official_codex_status');
      if (version === readVersion.current) setOfficial(status);
    } catch (cause) {
      if (version === readVersion.current) setOfficialError(String(cause));
    }
  }, [active, macOS]);

  useEffect(() => {
    void readOfficial();
    return () => { readVersion.current++; };
  }, [readOfficial]);

  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef<Promise<void> | null>(null);

  function read() {
    if (pending.current) return pending.current;
    setReading(true);
    setError(undefined);
    pending.current = readSessionIndex().then(records => {
      setSnapshot({ readAt: new Date(), sessions: latestSessionsByInstance(records) });
    }).catch(cause => setError(String(cause))).finally(() => {
      pending.current = null;
      setReading(false);
    });
    return pending.current;
  }
  const refresh = () => Promise.all([readOfficial(), snapshot || error ? read() : undefined]);
  return { active, snapshot, reading, error, read, refresh, official, officialError };
}

export type CodexInstanceStatus = ReturnType<typeof useCodexInstanceActivity>;

export function CodexBindingHint({ instance, gateway, status }: {
  instance: InstanceProfile; gateway: boolean; status: CodexInstanceStatus;
}) {
  const { official, officialError } = status;
  const route = instance.isDefault && (
    officialError ? '接入配置读取失败' : official?.needsUpdate ? 'API 接入需更新' :
      official?.connected && !official.takeover ? '已配置 API 接入' : null
  );
  const source = instance.followLocalAccount && instance.bindAccountId ? '跟随当前账号' : gateway ? '供应商网关' : null;
  if (!route && !source) return null;
  return <span className="codex-instance-hint" title={instance.isDefault ? officialError : undefined}>
    {[source, route].filter(Boolean).join(' · ')}
  </span>;
}

type FilterBarProps = {
  activity: CodexInstanceStatus;
  instances: InstanceProfile[];
  isMissing: (instance: InstanceProfile) => boolean;
  filter: InstanceFilter;
  onFilter: (value: InstanceFilter) => void;
};

export function CodexInstanceFilterBar({ activity, instances, isMissing, filter, onFilter }: FilterBarProps) {
  const counts = { all: instances.length, running: 0, stopped: 0, ready: 0, missing: 0 };
  for (const instance of instances) {
    counts[instanceState(instance)]++;
    if (isMissing(instance)) counts.missing++;
  }
  const filters: [InstanceFilter, string][] = [['all', '全部'], ['running', '运行中'], ['stopped', '未运行']];
  if (counts.ready || filter === 'ready') filters.push(['ready', 'CLI 已准备']);
  if (counts.missing || filter === 'missing') filters.push(['missing', '绑定失效']);
  return (
    <>
      <div className="codex-instance-summary">
        <div className="codex-instance-filters" role="group" aria-label="筛选实例状态">
          {filters.map(([key, label]) => (
            <button type="button" key={key} aria-pressed={filter === key}
              onClick={() => onFilter(key)}>{label}<b>{counts[key]}</b></button>
          ))}
        </div>
        <div className="codex-instance-read">
          {activity.snapshot && <span>含归档 · {dateFormat.format(activity.snapshot.readAt)} 读取</span>}
          <button type="button" disabled={activity.reading} onClick={() => void activity.read()}
            title="按实例读取本地会话及归档的最新更新时间和项目目录，不会打开会话">
            <Clock3 size={14} />
            {activity.reading ? '读取中…' : activity.snapshot ? '刷新会话活动' : '查看最近会话活动'}
          </button>
        </div>
      </div>
      {activity.error && <div role="alert" className="action-message error">
        会话活动读取失败{activity.snapshot && '，仍显示上次读取的数据'}。{activity.error}
      </div>}
    </>
  );
}

export function CodexInstanceProject({ instance, session, masked }: {
  instance: InstanceProfile; session?: RecentSession; masked: boolean;
}) {
  const project = instanceProject(instance, session);
  const path = project && maskSensitiveValue(project.path, masked);
  return (
    <span className="codex-instance-project" title={project ? `${project.label} · ${path}` : undefined}>
      <Folder size={13} />
      {project ? <><span>{project.label}</span><b><bdi>{path}</bdi></b></> : '未指定工作目录'}
    </span>
  );
}

export function CodexInstanceLastActivity({ instance, snapshot }: {
  instance: InstanceProfile; snapshot?: Snapshot;
}) {
  const session = snapshot?.sessions.get(instance.id);
  const latest = lastInstanceActivity(instance, session);
  if (!latest) return <span className="codex-instance-hint">
    {session ? '会话时间未知' : snapshot ? '暂无活动记录' : '会话未读取'}
  </span>;
  return <div className="codex-instance-last">
    <span>{latest.label}</span>
    <time dateTime={new Date(latest.time).toISOString()}>{dateFormat.format(latest.time)}</time>
  </div>;
}
