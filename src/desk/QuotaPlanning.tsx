import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { ChevronDown, Copy } from 'lucide-react';
import { queryCodexLocalAccessStats, queryCodexOverloadCounts } from '../services/codexLocalAccessService';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { isMainWindowContentVisible, subscribeMainWindowContentVisibility } from '../utils/mainWindowContentVisibility';
import type { DeskLink } from './navigation';
import { summarizeAccounts } from './overview';
import { WorkspacePlanning } from './WorkspacePlanning';
import { dailyReport, type AccountSummary } from './workspaceMetrics';

function CopyReport({ summary }: { summary: AccountSummary }) {
  const [status, setStatus] = useState<'idle' | 'busy' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('idle'), 3000);
    return () => window.clearTimeout(timer);
  }, [status]);
  const copy = async () => {
    setStatus('busy');
    try {
      const now = Date.now();
      const start = new Date(now).setHours(0, 0, 0, 0);
      const [today, attempts] = await Promise.all([queryCodexLocalAccessStats(start, now), queryCodexOverloadCounts(start, now)]);
      await writeText(dailyReport(now, today.totals, Object.values(attempts).reduce((a, b) => a + b, 0), summary));
      setStatus('copied');
    } catch (error) {
      console.warn('[CodexDock] 日报生成或复制失败', error);
      setStatus('failed');
    }
  };
  return <button type="button" className="desk-copy-report" disabled={status === 'busy'} onClick={copy} aria-live="polite"
    title="复制今日请求、Token、满载及临时故障次数和账号额度汇总。日报不含账号名称、密钥或对话内容。">
    <Copy />{{ idle: '复制日报', busy: '正在生成…', copied: '日报已复制', failed: '复制失败，重试' }[status]}
  </button>;
}

interface Props {
  navigate: (target: DeskLink) => void;
  onImport: () => void;
}

function PlanningContent({ navigate, onImport }: Props) {
  const accounts = useCodexAccountStore(state => state.accounts);
  const currentId = useCodexAccountStore(state => state.currentAccount?.id);
  const ready = useCodexAccountStore(state => state.accountsLoaded);
  const error = useCodexAccountStore(state => state.error);
  const visible = useSyncExternalStore(subscribeMainWindowContentVisibility, isMainWindowContentVisible);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [visible]);
  const summary = useMemo(() => summarizeAccounts(accounts, now / 1000, currentId), [accounts, now, currentId]);
  if (error) return <p role="alert" className="desk-error">{error}</p>;
  if (!ready) return <p role="status">正在读取账号…</p>;
  return <>
    <div className="desk-planning-overview">
      <span>独立账号 {summary.total} · 额度可用 {summary.available} · 用尽 {summary.limited} · 需要关注 {summary.attention}</span>
      <CopyReport summary={summary} />
    </div>
    <WorkspacePlanning summary={summary} empty={!summary.total} now={now} visible={visible}
      navigate={navigate} onImport={onImport} />
  </>;
}

export default function QuotaPlanning(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return <section className="desk-workspace">
    <button className="desk-planning-toggle" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <ChevronDown />额度续航与重置时间 <small>错峰建议 · 日报</small>
    </button>
    {expanded && <PlanningContent {...props} />}
  </section>;
}
