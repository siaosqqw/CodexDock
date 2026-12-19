import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { buildCodexAccountPresentation } from '../../presentation/platformAccountPresentation';
import { ChevronDown, History, RefreshCw } from 'lucide-react';
import { useApiServiceAccountMask } from './CodexApiServiceFields';
import { poolTrialRate, summarizePoolHistory, type PoolEvent } from './codexOverloadHistoryModel';
import type { OverloadMember } from './codexOverloadPoolModel';

type Reading = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; events: PoolEvent[] };

export function CodexOverloadHistory({ rows, visible }: { rows: OverloadMember[]; visible: boolean }) {
  const [open, setOpen] = useState(false);
  return <details className="dock-api-fold dock-pool-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><History size={15} />满载与试用统计<small>近 7 天 · 最多 1,000 条</small><ChevronDown size={15} /></summary>
    {open && visible && <PoolHistoryReport rows={rows} />}
  </details>;
}

function PoolHistoryReport({ rows }: { rows: OverloadMember[] }) {
  const mask = useApiServiceAccountMask();
  const { t } = useTranslation();
  const [reading, setReading] = useState<Reading>({ status: 'loading' });
  const [byModel, setByModel] = useState(false);
  const [revision, setRevision] = useState(0);
  const membership = JSON.stringify(rows.map(row => [row.identity, row.entry?.enteredAt, row.entry?.testing]));
  useEffect(() => {
    let cancelled = false;
    setReading({ status: 'loading' });
    void invoke<PoolEvent[]>('desk_overload_history').then(
      events => { if (!cancelled) setReading({ status: 'ready', events }); },
      cause => { if (!cancelled) setReading({ status: 'failed', message: String(cause) }); },
    );
    return () => { cancelled = true; };
  }, [membership, revision]);

  const report = useMemo(() => reading.status === 'ready' && summarizePoolHistory(reading.events, byModel), [reading, byModel]);
  const names = useMemo(() => {
    const labels = new Map<string, string>();
    for (const row of rows) {
      if (!labels.has(row.identity) || row.identity === row.account.id) {
        labels.set(row.identity, buildCodexAccountPresentation(row.account, t).displayName);
      }
    }
    return labels;
  }, [rows, t]);
  const counts = report && report.total;
  return <div className="dock-pool-history-body">
    <div className="dock-overload-row">
      <div role="group" className="dock-overload-filters" aria-label="满载统计维度">
        <button type="button" aria-pressed={!byModel} onClick={() => setByModel(false)}>按账号</button>
        <button type="button" aria-pressed={byModel} onClick={() => setByModel(true)}>按账号和模型</button>
      </div>
      <button className="btn btn-secondary btn-sm" type="button" disabled={reading.status === 'loading'}
        onClick={() => setRevision(value => value + 1)}><RefreshCw size={13} />刷新统计</button>
    </div>
    {reading.status === 'loading' && <p>正在读取满载记录…</p>}
    {reading.status === 'failed' && <p role="alert">读取满载记录失败 · {reading.message}</p>}
    {counts && <p className="dock-pool-history-total">
      <strong>满载 {counts.overloads} 次</strong>
      {counts.succeeded + counts.failed > 0
        ? <span>试用成功率 {poolTrialRate(counts)}（{counts.succeeded}/{counts.succeeded + counts.failed}）</span>
        : <span>暂无已完成的试用</span>}
      <span>再次满载 {counts.repeated} 次</span><span>取消或中断 {counts.cancelled} 次</span>
      <span>手动移入 {counts.manual} 次</span>
    </p>}
    {report && (report.rows.length ? <div className="dock-pool-history-scroll">
      <table>
        <thead><tr><th>{byModel ? '账号 / 实际模型' : '独立账号'}</th><th>满载</th><th>最长连续</th>
          <th>试用成功 / 失败</th><th>再次满载</th><th>取消</th><th>手动</th></tr></thead>
        <tbody>{report.rows.map(row => {
          const name = mask(names.get(row.accountId) ?? '未识别账号');
          return <tr key={row.key}>
            <th scope="row"><span title={name}>{name}</span>{byModel && <small>{row.model ?? '未指定模型'}</small>}</th>
            <td>{row.overloads}</td><td data-repeat={row.peak > 1}>{row.peak}</td>
            <td>{row.succeeded} / {row.failed}</td><td>{row.repeated}</td><td>{row.cancelled}</td><td>{row.manual}</td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <p>当前成员尚无满载或试用记录。</p>)}
    <p>从 0.7.0 起记录当前成员。连续满载按同一账号{byModel && '、同一模型'}连续被上游拒绝的次数计算，取消不打断。再次满载计入试用失败，取消和手动移入不计入成功率。</p>
  </div>;
}
