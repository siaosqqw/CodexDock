import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowRight, ChevronRight, Clock3, FileInput, History, TrendingDown, TriangleAlert } from 'lucide-react';
import { SingleSelectDropdown } from '../components/SingleSelectDropdown';
import type { QuotaHistory } from '../components/codex/codexQuotaHistoryChart';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { getCodexEffectiveQuotaPercentages, getCodexQuotaWindows, type CodexQuotaWindow } from '../types/codex';
import { subscribeTauriEvent } from '../utils/tauriEventListener';
import { accountLabel } from './quickAccount';
import { deskIdentity } from './overview';
import { forecastWindow, hour, recoveryPlan, type AccountSummary } from './workspaceMetrics';
import './workspaceMonitor.css';
import type { DeskLink } from './navigation';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dateTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const windowLabel = (label: string) => label === 'Weekly' ? '每周' : label;

export function useQuotaHistory(accountId: string | undefined, visible: boolean) {
  const [result, setResult] = useState<{ accountId: string; history?: QuotaHistory; checkedAt: number }>();
  useEffect(() => {
    if (!visible || !accountId) return;
    let disposed = false;
    let sequence = 0;
    const read = async () => {
      const current = ++sequence;
      const to = Date.now();
      try {
        const history = await invoke<QuotaHistory>('get_codex_quota_history', {
          accountId, from: to - 2 * hour, to, intervalMinutes: 5,
        });
        if (!disposed && current === sequence) setResult({ accountId, history, checkedAt: to });
      } catch (error) {
        if (!disposed && current === sequence) {
          console.warn('[CodexDock] 额度历史读取失败', error);
          setResult({ accountId, checkedAt: to });
        }
      }
    };
    let timer = window.setTimeout(read, 100);
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 250);
    };
    const stop = subscribeTauriEvent<string[]>('codex:quota-history-recorded', ({ payload }) => {
      if (payload.includes(accountId)) schedule();
    });
    const cleanup = subscribeTauriEvent('codex:quota-history-cleaned', schedule);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      stop();
      cleanup();
    };
  }, [accountId, visible]);
  return result?.accountId === accountId ? result : undefined;
}

export function ProjectionRow({ item, history, now, blocked }: {
  item: CodexQuotaWindow; history: QuotaHistory; now: number; blocked: boolean;
}) {
  const projection = forecastWindow(item, history.points, now);
  const duration = (minutes: number) => minutes < 60 ? minutes + ' 分钟'
    : Math.floor(minutes / 60) + ' 小时' + (minutes % 60 ? ' ' + minutes % 60 + ' 分钟' : '');
  const labels = {
    exhausted: blocked ? '受周额度限制，暂不可用' : '当前无可用额度',
    stale: '额度记录已变化或过期，请刷新',
    flat: '近期未观察到消耗',
    insufficient: '连续样本不足，暂无法预测',
    overdue: '估计用尽时间已过，请刷新确认',
    afterReset: '预计重置前仍有剩余',
  };
  return <div className="workspace-projection">
    <div><span>{windowLabel(item.label)} · 剩余 {item.percentage}%</span>
      {item.resetTime && <time>{dateTime.format(item.resetTime * 1000)} 重置</time>}</div>
    <strong data-warning={['beforeReset', 'overdue', 'exhausted'].includes(projection.state)}>
      {projection.state === 'beforeReset' ? '预计还可用 ' + duration(projection.minutes) : labels[projection.state]}
    </strong>
    {'consumed' in projection && <small>近 {projection.observedMinutes} 分钟消耗 {projection.consumed} 个百分点</small>}
  </div>;
}

export function WorkspacePlanning({ summary, empty, now, visible, navigate, onImport }: {
  summary: AccountSummary; empty: boolean; now: number; visible: boolean;
  navigate: (page: DeskLink) => void; onImport: () => void;
}) {
  const currentId = useCodexAccountStore(state => state.currentAccount?.id);
  const [selectedId, setSelectedId] = useState<string>();
  const [slot, setSlot] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  const plan = useMemo(() => recoveryPlan(summary, now), [summary, now]);
  const current = summary.shortcuts.find(account => account.id === currentId);
  const accounts = useMemo(() => new Map(summary.resets.map(item => [deskIdentity(item.account), item.account])), [summary]);
  const account = (selectedId ? accounts.get(selectedId) : undefined) ?? (current ? accounts.get(deskIdentity(current)) : undefined)
    ?? summary.resets[0]?.account;
  const reading = useQuotaHistory(account?.id, visible);
  const history = reading?.history;
  const weeklyBlock = getCodexEffectiveQuotaPercentages(account?.quota).weeklyBlocksHourly;
  const options = useMemo(() => [...accounts].map(([value, row]) => ({ value, label: accountLabel(row) })), [accounts]);
  const total = plan.groups.reduce((sum, group) => sum + group.resets.length, 0);
  const peak = Math.max(...plan.groups.map(group => group.resets.length));
  const rows = slot == null ? summary.resets : plan.groups[slot].resets;
  const recovery = plan.recoveryTimes.length ? '最早 ' + dateTime.format(plan.recoveryTimes[0]) : undefined;
  return <div className="desk-columns workspace-planning">
    <section className="desk-panel desk-resets">
      <div className="desk-panel-title">
        <h2><History />额度重置时间</h2>
      </div>
      {summary.resets.length > 0 ? <>
        <div className="workspace-caption workspace-reset-count">
          未来 24 小时 · {total} 个窗口重置
          {slot != null && <button type="button" onClick={() => { setSlot(undefined); setExpanded(false); }}>全部时间</button>}
        </div>
        <div className="workspace-time-slots" role="group" aria-label="未来 24 小时重置分布">
          {plan.groups.map((group, index) => <button key={index} type="button" aria-pressed={slot === index}
            aria-label={dateTime.format(group.from) + ' 起四小时，重置 ' + group.resets.length + ' 个窗口'}
            title={dateTime.format(group.from) + ' 至 ' + dateTime.format(group.from + 4 * hour)}
            disabled={!group.resets.length && slot !== index}
            onClick={() => { setSlot(index === slot ? undefined : index); setExpanded(false); }}>
            <b>{group.resets.length}</b>
            <i><span style={{ height: (peak ? group.resets.length / peak * 100 : 0) + '%' }} /></i>
            <time>{clock.format(group.from)}</time>
          </button>)}
        </div>
        <div className="workspace-caption workspace-reset-count">
          {slot == null ? '全部时间' : dateTime.format(plan.groups[slot].from) + ' 起 4 小时'} · {rows.length} 个窗口
          <span>点击账号查看续航</span>
        </div>
        <ol>{rows.slice(0, expanded ? rows.length : 5).map(item => {
          const name = accountLabel(item.account);
          const instant = new Date(item.time * 1000);
          return <li key={item.account.id + '-' + item.id}>
            <time dateTime={instant.toISOString()}>{dateTime.format(instant)}</time>
            <button className="desk-timeline-name" type="button" title={name + ' · 查看续航'}
              onClick={() => setSelectedId(deskIdentity(item.account))}>{name}</button>
            <span>{windowLabel(item.label)}</span>
            <b>剩余 {item.remaining}%</b>
          </li>;
        })}</ol>
        {rows.length > 5 && <button type="button" className="workspace-expand" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '查看全部 ' + rows.length + ' 条'}</button>}
        {summary.limited > 0 && <p className="workspace-caption">
          未来 24 小时内预计恢复 {plan.recoveryTimes.length} 个已用尽账号{recovery && '，' + recovery}。
        </p>}
      </> : <div className="desk-reset-empty">
        <div className="desk-illustration" aria-hidden="true"><span /><Clock3 /><span /></div>
        <h3>{empty ? '添加第一个 Codex 账号' : '暂无待重置的额度窗口'}</h3>
        <p>{empty ? '登录或导入账号后，即可查看额度和下次重置时间。' : '按账号最近一次查询结果，显示即将重置的窗口。'}</p>
        {empty && <button className="desk-import-link" onClick={onImport}><FileInput />从 Cockpit Tools 迁移 <ArrowRight /></button>}
      </div>}
    </section>
    <section className="desk-panel workspace-forecast">
      <div className="desk-panel-title"><h2><TrendingDown />额度续航</h2></div>
      {account ? <>
        <SingleSelectDropdown value={deskIdentity(account)} options={options} ariaLabel="预测账号" onChange={setSelectedId}
          search={{ label: '搜索账号', emptyLabel: '没有匹配的账号' }} />
        {!reading ? <p className="workspace-caption">正在读取本机额度历史…</p>
          : !history ? <p className="desk-error" role="alert">读取额度历史失败，请检查额度趋势中的记录。</p>
          : getCodexQuotaWindows(account.quota).map(item =>
              <ProjectionRow key={item.id} item={item} history={history} now={Math.max(now, reading.checkedAt)}
                blocked={item.id === 'primary' && weeklyBlock} />)}
        <p className="workspace-caption">按近 2 小时内同一窗口的消耗速度估算，至少需要 3 个样本并覆盖 10 分钟。任一窗口用尽都会影响使用。</p>
      </> : <p className="workspace-caption">暂无带重置时间的订阅额度记录。</p>}
      {summary.limited > 0 && !summary.available && <p className="workspace-warning">
        <TriangleAlert />有效记录中没有剩余额度可用的订阅账号{recovery ? '，' + recovery + ' 可复查。' : '，请刷新额度确认。'}
      </p>}
      {account && <div className="workspace-stagger">
        <strong>错峰建议</strong>
        <p>{plan.cluster
          ? '从 ' + clock.format(plan.cluster.from) + ' 起的 1 小时内，' + plan.cluster.count
            + ' 个 5 小时窗口集中重置。可留一部分账号到下一小时再开始使用。'
          : plan.hasShortResets ? '暂无多个 5 小时窗口集中重置。优先使用即将重置且周额度充足的账号。'
          : '未来 24 小时内暂无可用于错峰的 5 小时窗口，请同时留意周额度。'}</p>
        <button type="button" onClick={() => navigate('wakeup')}>查看自动化任务 <ChevronRight /></button>
      </div>}
    </section>
  </div>;
}
