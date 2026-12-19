import { useMemo, useState, type ReactNode } from 'react';
import { openServiceAccounts } from '../../desk/accountNavigation';
import { CodexAccountBatches } from './CodexAccountBatches';
import './CodexPoolInsights.css';
import { ProjectionRow, useQuotaHistory } from '../../desk/WorkspacePlanning';
import { getCodexEffectiveQuotaPercentages, getCodexQuotaWindows } from '../../types/codex';
import type { CodexApiServiceViewProps } from '../../pages/CodexApiServiceView';
import type { CodexLocalAccessAccountStats, CodexLocalAccessCollection } from '../../types/codexLocalAccess';
import { poolActivity } from './codexPoolInsightsModel';
import type { OverloadMember } from './codexOverloadPoolModel';

type Props = Pick<CodexApiServiceViewProps, 'maskAccountText' | 'accountDisplayNames' | 'displaying'
  | 'selectedStatsRangeTitle' | 'formatDateTime'> & {
  rows: OverloadMember[];
  collection: CodexLocalAccessCollection;
  stats: ReadonlyMap<string, CodexLocalAccessAccountStats>;
  total?: number;
  lastSeen: ReadonlyMap<string, number>;
  since: number;
  overloads: Record<string, number> | null;
  renderUsage: (row: OverloadMember) => ReactNode;
};

const filters = ['全部', '授权异常', '额度耗尽', '反复满载', '近 7 天空闲', '可恢复'] as const;
type Filter = typeof filters[number];

function Forecast({ row, name, displaying }: { row: OverloadMember; name: string; displaying: boolean }) {
  const result = useQuotaHistory(row.account.id, displaying);
  const history = result?.history;
  const windows = getCodexQuotaWindows(row.details.quota);
  const { weeklyBlocksHourly } = getCodexEffectiveQuotaPercentages(row.details.quota);
  return <div className="dock-pool-forecast">
    <strong>{name} · 额度预测</strong>
    {!result ? <p role="status">正在读取本机额度记录…</p>
      : !history ? <p role="alert">未能读取本机额度记录，请稍后重试。</p>
      : windows.map(item => <ProjectionRow key={item.id} item={item} history={history}
        now={Date.now()} blocked={item.id === 'primary' && weeklyBlocksHourly} />)}
    <p>按当前账号近两小时的本机记录估算，未扣除服务额度预留。</p>
  </div>;
}

export function CodexPoolInsights({ rows, collection, stats, total, lastSeen, since, overloads, accountDisplayNames, displaying,
  selectedStatsRangeTitle, formatDateTime, maskAccountText, renderUsage }: Props) {
  const [filter, setFilter] = useState<Filter>('全部');
  const [checking, setChecking] = useState<string>();
  const report = useMemo(() => {
    const activity = poolActivity(collection, lastSeen, since, Date.now());
    return rows.map(row => {
      const { account } = row;
      const item = activity(row);
      const count = total == null ? null : stats.get(account.id)?.usage.requestCount ?? 0;
      const hits = overloads && row.accountIds.reduce((sum, id) => sum + (overloads[id] ?? 0), 0);
      return { ...item, row, count, hits, name: accountDisplayNames.get(account.id) ?? account.email };
    }).sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
  }, [rows, stats, total, overloads, lastSeen, since, collection, accountDisplayNames]);
  const matches = (item: typeof report[number], key: Filter) => {
    switch (key) {
      case '全部': return true;
      case '授权异常': return item.auth;
      case '额度耗尽': return item.exhausted;
      case '反复满载': return item.hits != null && item.hits >= 2;
      case '近 7 天空闲': return item.idle;
      case '可恢复': return item.resumeIds.length > 0;
    }
  };
  const visible = report.filter(item => matches(item, filter));
  return <div className="dock-pool-report">
    <h2>账号利用率</h2>
    <div className="dock-overload-filters" role="group" aria-label="账号利用率筛选">
      {filters.map(key => <button type="button" key={key} aria-pressed={filter === key}
        disabled={(key === '反复满载' && !overloads) || (key === '近 7 天空闲' && !since)}
        onClick={() => { setFilter(key); setChecking(undefined); }}>
        {key} <b>{(key === '反复满载' && !overloads) || (key === '近 7 天空闲' && !since) ? '—' : report.filter(item => matches(item, key)).length}</b>
      </button>)}
    </div>
    <p>{selectedStatsRangeTitle} · 按账号承接的请求数排序，占比以服务请求总数为准。反复满载指该时段内至少 2 次。{total == null && '请求统计暂不可用。'}{!overloads && '满载统计暂不可用。'}</p>
    <div className="dock-pool-report-list">
      <CodexAccountBatches items={visible} render={items => items.map(item => {
        const { row, grade, count, reason, last, idle } = item;
        const id = row.account.id;
        const name = maskAccountText(item.name);
        const share = total && count != null ? count / total * 100 : null;
        const canCheck = row.channels.some(channel => channel.endpoint.id === id && !channel.bound && channel.quota);
        return <div className="dock-pool-report-line" key={id}>
          <button type="button" className="dock-log-account-name" title={name}
            onClick={() => openServiceAccounts(row.origin ? null : 'all', id)}>{name}</button>
          <span className="dock-pool-grade" data-grade={grade}>{grade}</span>
          <span className="dock-pool-share">{count == null ? '—' : count.toLocaleString() + ' 次'}
            {share != null && <> · {share.toFixed(1)}%<progress max={100} value={share} /></>}
          </span>
          <span>{reason ?? (idle ? '暂无明确限制，核对模型与优先级' : '暂无明确限制')}
            <small>{last ? '最近 ' + formatDateTime(last) : since ? '尚无请求记录' : '历史未就绪'}</small>
          </span>
          <div className="dock-pool-row-actions">
            {canCheck && <button type="button" aria-expanded={checking === id}
              onClick={() => setChecking(checking === id ? undefined : id)}>{checking === id ? '收起预测' : '额度预测'}</button>}
          </div>
          {renderUsage(row)}
          {checking === id && canCheck && <Forecast row={row} name={name} displaying={displaying} />}
        </div>;
      })} />
      {!visible.length && <p>没有符合条件的账号</p>}
    </div>
    <p>近 7 天空闲表示本机统计覆盖 7 天且未见请求或近期尝试，原因按当前配置列出。</p>
    <p>近 15 分钟至少 3 次样本才评级。健康分低于 60 为异常，其余首字中位数达到 8 秒为较慢，剩余账号按 90 分区分优秀和正常。</p>
  </div>;
}
