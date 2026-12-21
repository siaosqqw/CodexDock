import { useEffect, useMemo, useState } from 'react';
import { poolGrade } from './codexPoolInsightsModel';
import { Clock3 } from 'lucide-react';
import { isCodexChatgptPlanAccount, type CodexAccount } from '../../types/codex';
import type { CodexLocalAccessAccountHealth, CodexLocalAccessCollection, CodexLocalAccessState, CodexOverloadPool } from '../../types/codexLocalAccess';
import { overloadCountdown, servicePoolSnapshot, poolAttention, type OverloadMember } from './codexOverloadPoolModel';
import { saveCapacityThreshold, useCodexCapacityThreshold } from './useCodexCapacityThreshold';
import type { defaultPoolCapacity } from './codexPoolCapacity';
import './CodexOverloadPool.css';

type SaveSettings = (autoEnabled: boolean, cooldownMinutes: number) => Promise<boolean>;

export function useOverloadPool(members: CodexAccount[], accounts: CodexAccount[], healthAccounts: CodexAccount[], collection: CodexLocalAccessCollection | null,
  state: CodexLocalAccessState | null, healthByAccountId: ReadonlyMap<string, CodexLocalAccessAccountHealth>, visible: boolean) {
  const [revision, setRevision] = useState(0);
  const { rows, cards, defaultIds, nextChange } = useMemo(() => servicePoolSnapshot(
    members, accounts, healthAccounts, collection, state, healthByAccountId, Date.now(),
  ), [members, accounts, healthAccounts, state, healthByAccountId, collection, visible, revision]);

  // Only refresh the list at a state transition. Per-second ticks stay inside the clocks.
  useEffect(() => {
    if (!visible || !Number.isFinite(nextChange)) return;
    const timer = window.setTimeout(() => setRevision(value => value + 1),
      Math.min(Math.max(0, nextChange - Date.now()), 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [nextChange, visible, revision]);

  return { rows, cards, defaultIds, visible };
}

export function PoolCapacity({ capacity, running }: { capacity: ReturnType<typeof defaultPoolCapacity>; running: boolean }) {
  const threshold = useCodexCapacityThreshold();
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState<string>();
  const number = Number(draft);
  const valid = draft !== '' && Number.isSafeInteger(number) && number >= 0;
  const low = running && capacity.total > 0 && capacity.ready < threshold;
  return <div className="dock-capacity" data-low={low}>
    <span title="按默认池的授权、暂停、满载与额度状态去重。指定 Key、模型和并发限制请用调度预演核对。">
      默认池 · {capacity.total} 个独立账号{capacity.cards !== capacity.total && '（' + capacity.cards + ' 个接入端）'}
    </span>
    {low && <strong role="status">{capacity.ready ? '仅 ' + capacity.ready + ' 个可用，低于 ' + threshold + ' 个'
      : capacity.pending ? '暂无可用账号，符合条件的请求将依次试用待验证账号' : '暂无可用账号'}</strong>}
    {draft == null ? <button type="button" onClick={() => setDraft(String(threshold))}>
      {threshold ? '可用少于 ' + threshold + ' 个时提醒' : '可用数量提醒已关'}
    </button> : <form onSubmit={event => {
      event.preventDefault();
      if (!valid) return;
      try {
        saveCapacityThreshold(number);
        setDraft(undefined);
        setError(undefined);
      } catch (reason) {
        setError('无法保存本机提醒设置。' + String(reason));
      }
    }}>
      <label>低于 <input type="number" min={0} step={1} value={draft} required aria-label="可用账号提醒阈值"
        aria-invalid={!valid} onChange={event => setDraft(event.target.value)} /> 个时提醒</label>
      <span>0 关闭提醒</span>
      <button type="submit" disabled={!valid}>保存</button>
      <button type="button" onClick={() => { setDraft(undefined); setError(undefined); }}>取消</button>
      {error && <span role="alert">{error}</span>}
    </form>}
  </div>;
}

export function OverloadSettings({ pool, busy, onSave }: { pool: CodexOverloadPool; busy: boolean; onSave: SaveSettings }) {
  const [auto, setAuto] = useState(pool.autoEnabled);
  const [minutes, setMinutes] = useState(String(pool.cooldownMinutes));
  const value = Number(minutes);
  const valid = Number.isInteger(value) && value >= 1 && value <= 1440;
  const changed = auto !== pool.autoEnabled || value !== pool.cooldownMinutes;
  return <form className="dock-overload-settings" onSubmit={event => {
    event.preventDefault();
    if (!busy && valid && changed) void onSave(auto, value);
  }}>
    <strong>满载池设置</strong>
    <label><input type="checkbox" role="switch" checked={auto} disabled={busy}
      onChange={event => setAuto(event.target.checked)} />自动移入</label>
    <label>冷却时间<input type="number" min={1} max={1440} required value={minutes} aria-invalid={!valid}
      disabled={busy} onChange={event => setMinutes(event.target.value)} />分钟</label>
    <button type="submit" className="btn btn-secondary btn-sm" disabled={busy || !valid || !changed}>保存设置</button>
    {!valid && <span role="alert">请输入 1–1440 的整数</span>}
    <p>冷却期间所有 Key 暂停使用该账号。到期后优先用文字请求验证，成功才恢复。生图和改图优先用健康账号。验证时如遇网络超时，按设置重新冷却，最长 2 分钟。上游要求等待更久时按上游时间执行。</p>
  </form>;
}

export function Countdown({ until, visible }: { until: number; visible: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [until, visible]);
  return <time dateTime={new Date(until).toISOString()} title={'预计可试用时间 ' + new Date(until).toLocaleString()}>
    <Clock3 size={13} />{overloadCountdown(until - now)}
  </time>;
}

export function PoolMemberHealth({ row, busy, formatTime, onReauthorize }: {
  row: OverloadMember; busy: boolean; formatTime: (at: number) => string;
  onReauthorize: (id: string) => void;
}) {
  return row.channels.map(({ endpoint, health, paused, auth, blocked, quotas, authHint, duplicate, floor, reserved, exhausted }) => {
    const label = row.channels.length > 1 ? (isCodexChatgptPlanAccount(endpoint) ? '官方 · ' : 'Codex · ') : '';
    const unavailable = row.status === 'unavailable';
    const attention = !auth && poolAttention(row);
    const hasIssue = paused || auth || unavailable || quotas.length > 0 || duplicate || floor || reserved || exhausted || attention;
    if (!hasIssue) return null;
    return <div className="dock-pool-health" key={endpoint.id}>
      <div className="dock-pool-issue">
        {duplicate && <span>重复卡片 · 共享并发、满载和额度限制</span>}
        {floor && <span>生效预留{floor.hourlyPercent != null && ' · 短周期 ' + floor.hourlyPercent + '%'}
          {floor.weeklyPercent != null && ' · 周 ' + floor.weeklyPercent + '%'}</span>}
        {reserved && <strong>{label}已触发额度保护</strong>}
        {exhausted && !quotas.length && <strong>{label}额度耗尽</strong>}
        {unavailable && <strong>{label}{!health ? '健康状态待确认' : health.cooldowns.length ? '临时冷却中' : '暂不可用'}</strong>}
        {paused && <strong>{label}已暂停 · 已停止调度</strong>}
        {auth && <div className="dock-overload-row">
          <strong>{label}{blocked ? '授权失效 · 已停止调度' : '需要重新授权'}</strong>
          {!authHint && <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
            onClick={() => onReauthorize(endpoint.id)}>重新授权</button>}
        </div>}
        {authHint && <span>{authHint}</span>}
        {attention && <span>{attention}</span>}
        {quotas.map(item => <div key={item.modelId}>
          <strong>{label}{item.modelId === '*' ? '账号' : item.modelId} {reserved && !exhausted ? '额度预留' : '额度耗尽'}</strong>
          <span>{item.nextRetryAt === 0 ? '上游未提供重置时间 · 本地等待 5 分钟后可再试' : '预计 ' + formatTime(item.nextRetryAt) + ' 重置'}</span>
        </div>)}
      </div>
    </div>;
  });
}

export function PoolMemberPerformance({ row, formatLatencyMs }: {
  row: OverloadMember; formatLatencyMs: (ms: number) => string;
}) {
  return row.channels.map(({ endpoint, health }) => {
    const performance = health?.performance;
    if (!performance) return null;
    const label = row.channels.length > 1 ? (isCodexChatgptPlanAccount(endpoint) ? '官方 · ' : 'Codex · ') : '';
    return (
      <div key={endpoint.id} className="dock-pool-score"
        title={'近 15 分钟，每个模型最多取 12 次。共 ' + performance.samples + ' 次，慢响应 ' + performance.slow + ' 次。至少 3 次才评分。首字只统计可独立计时的普通请求。'}>
        <div className="dock-overload-row">
          <strong>{label}健康分 {performance.score ?? '—'} · <span className="dock-pool-grade" data-grade={poolGrade(performance)}>{poolGrade(performance)}</span></strong>
          <span>近 15 分钟 · {performance.samples ? performance.samples + ' 次' : '暂无样本'}</span>
        </div>
        {performance.samples > 0 && <div className="dock-pool-metrics">
          <span>首字 P50 <b>{performance.medianMs === null ? '—' : performance.medianMs === 0 ? '0ms' : formatLatencyMs(performance.medianMs)}</b></span>
          <span>成功率 <b>{performance.successRate === null ? '—' : performance.successRate + '%'}</b></span>
          <span>满载 <b>{performance.overloads} 次</b></span>
        </div>}
      </div>
    );
  });
}
