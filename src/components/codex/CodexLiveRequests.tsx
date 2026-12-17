import { useEffect, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronRight, Radio } from 'lucide-react';
import { isMainWindowContentVisible, subscribeMainWindowContentVisibility } from '../../utils/mainWindowContentVisibility';
import { desktopEvidence, formatLiveDuration, stageLabels, summarizeLiveRequests, type LiveSnapshot } from './codexLiveRequestsModel';
import './CodexLiveRequests.css';

type Reading = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; snapshot: LiveSnapshot };
const protocol = { websocket: 'WebSocket', http: 'HTTP' };
const time = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function useLiveRequests(keyId?: string, sinceMs?: number) {
  const visible = useSyncExternalStore(subscribeMainWindowContentVisibility, isMainWindowContentVisible);
  const [reading, setReading] = useState<Reading>({ status: 'loading' });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let timer: number;
    const read = async () => {
      try {
        const snapshot = await invoke<LiveSnapshot>('desk_live_requests', { keyId, sinceMs });
        if (disposed) return;
        setReading({ status: 'ready', snapshot });
        timer = window.setTimeout(read, snapshot.activeCount ? 1000 : 2500);
      } catch (error) {
        if (!disposed) setReading({ status: 'failed', message: String(error) });
      }
    };
    setReading({ status: 'loading' });
    void read();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [visible, revision, keyId, sinceMs]);
  return { reading, retry: () => setRevision(n => n + 1) };
}

function ReadFailure({ message, retry }: { message: string; retry: () => void }) {
  return <div className="dock-live-error" role="alert">读取请求状态失败，{message}
    <button type="button" onClick={retry}>重新读取</button>
  </div>;
}

export function LiveCount({ openLogs }: { openLogs: () => void }) {
  const { reading, retry } = useLiveRequests();
  const failed = reading.status === 'failed';
  return <button type="button" onClick={failed ? retry : openLogs}
    title={failed ? reading.message : '查看本机正在进行的 Responses 请求'}>
    <Radio size={18} />
    <span>{failed ? '读取失败，重试' : '进行中'}</span>
    <strong>{reading.status === 'ready' ? reading.snapshot.activeCount : '—'}</strong>
    <ChevronRight size={15} />
  </button>;
}

export function CodexLiveRequests({ initiallyExpanded }: { initiallyExpanded: boolean }) {
  const { reading, retry } = useLiveRequests();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  if (reading.status === 'failed') return <ReadFailure message={reading.message} retry={retry} />;
  if (reading.status === 'loading') return null;
  const { activeCount, requests, recent } = reading.snapshot;
  const live = summarizeLiveRequests(requests);
  return <section className="dock-live" aria-label="进行中的请求">
    <header>
      <Radio size={15} aria-hidden="true" />
      <strong>进行中 {activeCount}</strong>
      <span>本机 API 服务 · 全部 Responses 对话</span>
      {!activeCount && recent && <span>最近收到 {time.format(recent.receivedAt)}</span>}
      {requests.length > 0 && <button type="button" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '查看 ' + requests.length + ' 条'}</button>}
    </header>
    {requests.length > 0 && <div className="dock-live-summary">
      {activeCount !== requests.length && <span>已记录的 {requests.length} 条中</span>}
      <span>等待正文 <strong>{live.waiting}</strong></span>
      <span>正在输出 <strong>{requests.length - live.waiting}</strong></span>
      <span>涉及重试 <strong>{live.retried}</strong></span>
      {live.waiting > 0 && <span>最长等待 <strong>{formatLiveDuration(live.longestWaitMs)}</strong></span>}
    </div>}
    {expanded && requests.map(row => (
      <div className="dock-live-turn" key={row.id} data-stage={row.stage}>
        <span title={row.model}>{row.model}</span>
        <span>{protocol[row.transport]}</span>
        <div>
          <strong>{stageLabels[row.stage]}</strong>
          {row.charsPerSecond != null && <span title="近 4 秒转发的正文字符数，按实际观察时长折算"> · {row.charsPerSecond} 字/秒</span>}
          {row.textIdleMs != null && row.textIdleMs >= 1000 &&
            <div className={row.textIdleMs >= 8000 ? 'dock-live-gap' : undefined}>
              距上次出字 {formatLiveDuration(row.textIdleMs)}
            </div>}
        </div>
        <span>{row.attempts ? '第 ' + row.attempts + ' 次尝试' : '尚未发出'}</span>
        <span>已用 {formatLiveDuration(row.elapsedMs)}</span>
      </div>
    ))}
    {activeCount > requests.length && <p>当前并发较高，另有 {activeCount - requests.length} 条请求仅计入总数。</p>}
  </section>;
}

export function CodexDesktopEvidence({ keyId, connectedAt }: { keyId: string; connectedAt: number | null }) {
  const [since, setSince] = useState<number | null>(null);
  const { reading, retry } = useLiveRequests(keyId, since ?? connectedAt ?? undefined);
  if (reading.status === 'failed') return <ReadFailure message={reading.message} retry={retry} />;
  if (reading.status === 'loading') return null;
  const { recent } = reading.snapshot;
  const evidence = desktopEvidence(recent, since ?? connectedAt);
  const checking = since !== null && evidence !== 'desktop';
  const label = {
    desktop: '收到本机 Codex Desktop 标识的请求',
    codex: '仅检测到其他 Codex 标识，无法确认桌面端',
    unknown: '收到请求，未识别桌面端来源',
    unseen: '尚未观察到当前 Key 的新请求',
  }[evidence];
  return <div className="dock-live-evidence">
    <div>
      <strong>接入验证</strong> <span>{label}</span>
      {evidence !== 'unseen' && recent && <span> · {time.format(recent.receivedAt)} · {protocol[recent.transport]}</span>}
      <div>{checking ? '请在官方 Codex 窗口发起新对话，等待网关收到请求。' : '仅观察当前 Key 的请求。客户端标识不能区分具体窗口。'}</div>
    </div>
    <button type="button" className="btn btn-secondary btn-sm"
      onClick={() => setSince(checking ? null : Date.now())}>
      {checking ? '结束验证' : '验证新对话'}
    </button>
  </div>;
}
