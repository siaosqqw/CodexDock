import { useEffect, useMemo, useState } from 'react';
import { Bell, X } from 'lucide-react';
import { previewCodexRoute } from '../../services/codexLocalAccessService';
import type { CodexRoutePreview } from '../../types/codexLocalAccess';
import { parseKeyWatches, requestedModel, routeCapacity, watchId, type KeyWatch } from './codexKeyWatchModel';
import type { keyAvailability } from './codexServiceOverviewModel';

type Settings = { watches: KeyWatch[]; error?: string };

function readWatches(storageKey: string): Settings {
  try {
    return { watches: parseKeyWatches(localStorage.getItem(storageKey)) };
  } catch (cause) {
    return { watches: [], error: '无法读取本机关注列表 · ' + String(cause) };
  }
}

export function useKeyWatches(createdAt: number) {
  const storageKey = 'codexdock.keyWatches.v1.' + createdAt;
  const [settings, setSettings] = useState(() => readWatches(storageKey));
  const save = (watches: KeyWatch[]) => {
    try {
      if (watches.length) localStorage.setItem(storageKey, JSON.stringify(watches));
      else localStorage.removeItem(storageKey);
      setSettings({ watches });
    } catch (cause) {
      setSettings({ ...settings, error: '无法保存本机关注列表 · ' + String(cause) });
    }
  };
  return { ...settings, save };
}

type Props = ReturnType<typeof keyAvailability> & ReturnType<typeof useKeyWatches> & {
  displaying: boolean;
  running: boolean;
  updatedAt: number;
  maskAccountText: (value: string) => string;
};
type Probe = { preview: CodexRoutePreview } | { error: string };
type Reading = { at: number; results: Map<string, Probe> };

export function CodexKeyWatches({ estimates, sources, watches, save, running, displaying, updatedAt, maskAccountText }: Props) {
  const index = useMemo(() => new Map(estimates.map(key => [key.id, key])), [estimates]);
  const checks = watches.map(watch => {
    const key = index.get(watch.keyId);
    return { ...watch, id: watchId(watch), requested: requestedModel(watch.model, key?.prefix),
      blocked: key ? key.blocked : 'Key 已移除' };
  });
  // Only changes to the watched scopes trigger an immediate check. Live state
  // snapshots can otherwise replace the whole collection on every request.
  const scope = JSON.stringify([updatedAt, checks]);
  const [reading, setReading] = useState<Reading & { scope: string }>();
  useEffect(() => {
    if (!displaying || !running) return;
    let disposed = false;
    let timer: number | undefined;
    const refresh = async () => {
      const results = new Map<string, Probe>();
      for (const check of checks) {
        if (disposed) return;
        if (check.blocked) continue;
        try {
          const preview = await previewCodexRoute(check.keyId, check.requested);
          results.set(check.id, { preview });
        } catch (cause) {
          results.set(check.id, { error: String(cause) });
        }
      }
      if (disposed) return;
      setReading({ scope, at: Date.now(), results });
      timer = window.setTimeout(refresh, 30_000);
    };
    setReading(undefined);
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [displaying, running, scope]);

  const current = running && reading?.scope === scope ? reading : null;
  return <div className="dock-key-watches">
    <div className="dock-service-line">
      <h2><Bell size={14} />关注的 Key 与模型</h2>
      <span>{running ? '总览显示时每 30 秒核对，少于 2 个可用账号时提醒。' : '本机原生服务未运行，核对已暂停。'}</span>
      {current && <time>{new Date(current.at).toLocaleTimeString('zh-CN', { hour12: false })} 核对</time>}
    </div>
    <ul role="status">{checks.map(check => {
      const key = index.get(check.keyId);
      const result = current?.results.get(check.id);
      const capacity = result && 'preview' in result ? routeCapacity(result.preview, sources) : null;
      const message = check.blocked ?? (!running ? '未核对' : result && 'error' in result ? '无法预演 · ' + result.error :
        capacity?.text ?? '核对中…');
      const alert = Boolean(check.blocked || (result && 'error' in result) || (capacity && !capacity.backups));
      return <li key={check.id} data-alert={alert}>
        <strong>{key ? maskAccountText(key.label) : '已移除的 Key'}</strong><span>{check.model}</span>
        <b>{message}</b>
        <button type="button" title="取消关注" aria-label={'取消关注 ' + (key ? maskAccountText(key.label) : '已移除的 Key') + ' ' + check.model}
          onClick={() => save(watches.filter(watch => watchId(watch) !== check.id))}><X size={14} /></button>
      </li>;
    })}</ul>
  </div>;
}
