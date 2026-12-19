import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowDown, ArrowUp, ChartNoAxesColumn, ChevronDown, ChevronRight, RefreshCw, TriangleAlert } from 'lucide-react';
import type { CodexApiServiceViewProps } from '../../pages/CodexApiServiceView';
import { isCodexChatgptPlanAccount, isCodexOfficialApiAccount } from '../../types/codex';
import type { CodexLocalAccessUsageEvent } from '../../types/codexLocalAccess';
import { formatOutputSpeed } from '../../utils/codexOutputSpeed';
import { requestFailure } from '../../utils/codexRequestOutcome';
import { subscribeTauriEvent } from '../../utils/tauriEventListener';
import { CodexSpeedTrend } from './CodexSpeedTrend';
import { CodexRequestDetailModal } from './CodexRequestDetailModal';
import {
  accountImpactReasons, dimensions, impactLabels, metrics, rankRequests, requestAlerts, requestSegments,
  summarizeInsights, summarizeSwitches, turnOutcomes, waitBreakdown,
  type AccountImpactSnapshot, type Dimension, type Identity, type InsightSnapshot, type Metric,
} from './codexRequestInsightsStats';
import './CodexRequestInsights.css';

type Props = Pick<CodexApiServiceViewProps, 'displaying' | 'accountDisplayNames' | 'localAccessAccounts'
  | 'maskAccountText' | 'formatDateTime' | 'formatLatencyMs' | 'openTimeoutSettings'>;
type Snapshot<T = InsightSnapshot> = { status: 'loading' } | { status: 'failed'; message: string }
  | { status: 'ready'; data: T };

const dimensionKeys: Dimension[] = ['provider', 'model', 'account', 'proxy', 'protocol', 'workload'];
const metricKeys: Metric[] = ['count', 'p50', 'p95', 'speed', 'retry', 'success'];
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function useInsights(visible: boolean, days: 1 | 7, revision: number) {
  const [result, setResult] = useState<Snapshot>({ status: 'loading' });
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let timer: number | undefined;
    let nextRead = 0;
    const read = async () => {
      timer = undefined;
      nextRead = Date.now() + 15000;
      try {
        const data = await invoke<InsightSnapshot>('desk_request_insights', { days });
        if (!disposed) setResult({ status: 'ready', data });
      } catch (cause) {
        if (!disposed) setResult({ status: 'failed', message: String(cause) });
      }
    };
    setResult({ status: 'loading' });
    // Each query is bounded by the backend. A burst requires just one trailing snapshot.
    timer = window.setTimeout(read, 100);
    const stop = subscribeTauriEvent('codex-local-access-request-logs-committed', () => {
      if (timer === undefined) timer = window.setTimeout(read, Math.max(500, nextRead - Date.now()));
    });
    return () => {
      disposed = true;
      stop();
      window.clearTimeout(timer);
    };
  }, [visible, days, revision]);
  return result;
}

export function CodexRequestInsights(props: Props) {
  const [expanded, setExpanded] = useState(false);
  const [days, setDays] = useState<1 | 7>(1);
  const [revision, setRevision] = useState(0);
  const [dimension, setDimension] = useState<Dimension>('provider');
  const [sort, setSort] = useState<{ by: Metric; desc: boolean }>({ by: 'p50', desc: false });
  const [selected, setSelected] = useState<CodexLocalAccessUsageEvent | null>(null);
  const snapshot = useInsights(props.displaying, days, revision);
  const data = snapshot.status === 'ready' ? snapshot.data : null;
  const { localAccessAccounts, accountDisplayNames, maskAccountText } = props;
  const identities = useMemo(() => {
    const map = new Map<string, Identity>();
    for (const account of localAccessAccounts) {
      const provider = isCodexChatgptPlanAccount(account) ? 'ChatGPT'
        : isCodexOfficialApiAccount(account) ? 'OpenAI'
        : account.api_provider_name?.trim() || (account.auth_mode === 'oauth' ? 'ChatGPT' : undefined);
      map.set(account.id, { provider, account: accountDisplayNames.get(account.id) });
    }
    return map;
  }, [localAccessAccounts, accountDisplayNames]);
  const summary = useMemo(() => data && summarizeInsights(data.samples), [data]);
  const switches = data && summarizeSwitches(data.switches);
  const ranking = useMemo(() => expanded && data
    ? rankRequests(data.samples, identities, dimension, sort.by, sort.desc) : [], [data, identities, dimension, sort, expanded]);
  const alerts = useMemo(() => data && requestAlerts(data.samples, identities, data.checkedAt), [data, identities]);
  const warnings = alerts ? [...alerts.alerts, ...alerts.failing.map(name => maskAccountText(name) + ' 最近 3 次请求均失败')] : [];
  const time = (ms: number | null | undefined) => ms == null ? '—' : ms === 0 ? '0ms' : props.formatLatencyMs(ms);
  const label = (name?: string, key?: string) => {
    if (!name) return '未识别';
    if (dimension === 'proxy') return key === 'direct' ? '直连' : (key?.startsWith('node:') ? '节点 · ' : '代理 · ') + maskAccountText(name);
    return dimension === 'provider' || dimension === 'account' ? maskAccountText(name) : name;
  };
  const metric = (key: Metric, value: number | null) => {
    if (value == null) return '—';
    if (key === 'speed') return formatOutputSpeed(value) + ' tok/s';
    if (key === 'p50' || key === 'p95') return time(value);
    return key === 'count' ? value : percent.format(value);
  };
  return <section className="desk-insights" aria-label="慢请求分析" aria-busy={snapshot.status === 'loading'}>
    <div className="desk-insights-head">
      <button className="desk-insights-toggle" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChartNoAxesColumn size={16} /><strong>慢请求分析</strong>
        <span>{days === 1 ? '近 24 小时' : '近 7 天'}</span>
        {summary && <span>{summary.count} 条 · 首字 P95 <b>{time(summary.p95)}</b> · 重试率 <b>{metric('retry', summary.retry)}</b></span>}
        {data && data.switches.hops > 0 && <span>自动切号 <b>{data.switches.hops} 次</b></span>}
        <span className="desk-insights-rank-label">供应商排行 <ChevronDown size={14} /></span>
      </button>
      <button type="button" aria-label="刷新慢请求分析" title={data ? '上次读取 ' + clock.format(data.checkedAt) : '刷新'}
        disabled={snapshot.status === 'loading'} onClick={() => setRevision(n => n + 1)}><RefreshCw size={14} /></button>
    </div>
    {snapshot.status === 'failed' && <p role="alert">分析读取失败，{snapshot.message}</p>}
    {warnings.length > 0 && data && <div role="alert" className="desk-insights-alert"><TriangleAlert size={15} />
      <span>{clock.format(data.checkedAt)} 前 15 分钟内，{warnings.join(' · ')}。请在请求详情核对上游尝试。</span>
    </div>}
    {expanded && <div className="desk-insights-body">
      <div className="desk-insights-controls">
        <div>{dimensionKeys.map(key => <button type="button" key={key} aria-pressed={dimension === key}
          onClick={() => setDimension(key)}>{dimensions[key]}</button>)}</div>
        <div>{([1, 7] as const).map(n => <button type="button" key={n} aria-pressed={days === n}
          onClick={() => setDays(n)}>{n === 1 ? '24 小时' : '7 天'}</button>)}</div>
      </div>
      {snapshot.status === 'loading' && <p role="status">正在读取请求记录…</p>}
      {data && <>
        <CodexSpeedTrend snapshot={data} time={time} />
        {data.overload && <div className="desk-insights-overload" aria-label="满载与临时故障恢复统计">
          <strong>满载与临时故障恢复</strong>
          <span>{data.overload.requests} 条请求 · 触发 {data.overload.attempts} 次</span>
          <span>恢复 <b>{data.overload.recovered}</b></span>
          <span>失败 <b>{data.overload.failed}</b></span>
          <span>取消 <b>{data.overload.cancelled}</b></span>
          {data.overload.pending > 0 && <span>结果未记录 <b>{data.overload.pending}</b></span>}
        </div>}
        {switches && <div className="desk-insights-overload" aria-label="自动切号统计">
          <strong>自动切号</strong>
          {data.switches.samples === 0 ? <span>此时段暂无完整的账号尝试记录</span> : <>
            <span>{data.switches.samples} 条可分析请求中，{data.switches.requests} 条切号，共 <b>{data.switches.hops} 次</b></span>
            {switches.success !== null && <>
              <span>最终成功 <b>{data.switches.recovered} 条 · {percent.format(switches.success)}</b></span>
              <span title="从前一次尝试结束到下一账号开始，仅统计有完整计时的切换">
                切换耗时 P50 <b>{time(data.switches.p50Ms)}</b> · P95 <b>{time(data.switches.p95Ms)}</b>（{data.switches.delaySamples} 次）
              </span>
              <span className="desk-insights-reasons">切号前的错误 · {switches.reasons.map(({ label, count }) => label + ' ' + count + ' 次').join('　')}</span>
            </>}
          </>}
        </div>}
      </>}
      <AccountImpactPanel displaying={props.displaying} revision={revision} time={time}
        identities={identities} maskAccountText={maskAccountText} />
      {data && <>
        <p>{clock.format(data.checkedAt)} 更新 · 满载与临时故障按整个时段统计。切号和排行取{data.limited ? '最近 1,000 条日志中的' : '时段内的'}文本请求，排除本地拒绝和已取消请求，独立于下方筛选。供应商按最终账号的当前配置归类。</p>
        {ranking.length === 0 ? <p>此时段没有可分析的文本请求。</p> : <>
          <div className="desk-insights-scroll">
            <table><thead><tr><th>{dimensions[dimension]}</th>
              {metricKeys.map(key => <th key={key} aria-sort={sort.by !== key ? 'none' : sort.desc ? 'descending' : 'ascending'}>
                <button type="button" onClick={() => setSort({ by: key, desc: sort.by === key ? !sort.desc : key !== 'p50' && key !== 'p95' })}>
                  {metrics[key]}{sort.by === key && (sort.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}
                </button>
              </th>)}
            </tr></thead>
            <tbody>{ranking.map(row => <tr key={row.key ?? ''}>
              <td title={label(row.label, row.key)}>{label(row.label, row.key)}</td>
              {metricKeys.map(key => {
                const count = key === 'speed' ? row.speedCount : key === 'retry' ? row.retryCount : key === 'p50' || key === 'p95' ? row.timingCount : row.count;
                return <td key={key} title={count + ' 条有效样本'}>{metric(key, row[key])}
                  {count > 0 && count !== row.count && <small> ({count})</small>}</td>;
              })}
            </tr>)}</tbody></table>
          </div>
          <p>P50 为中位数，P95 表示 95% 的首字样本不超过该值。重试率为有重试的请求占比。括号为有效样本数，缺少记录显示 —。</p>
          {dimension === 'workload' && <p>按最终尝试分组。输入或上游请求达到 1 MiB 计入长上下文，高推理和长请求只参与调度成败统计。缺少诊断时单列为未识别。</p>}
          {dimension === 'account' && <p>首字按最终账号的独立计时统计。旧日志仅在确认没有重试时采用整轮首字，重试前的等待不计入接手账号。</p>}
          {dimension === 'proxy' && <p>按请求日志记录的出站代理分组。首字等待包含本地处理、上游响应和重试，不能单独归因于代理。</p>}
          {data.failedWithoutTextCount > 0 && <div className="desk-insights-slow">
            <strong>未出字就失败 · {data.failedWithoutTextCount} 条</strong>
            {data.failedWithoutText.map(row => <button type="button" key={row.requestId || row.timestamp}
              disabled={!row.requestId} onClick={() => setSelected(row)}>
              <span>{props.formatDateTime(row.timestamp)}</span>
              <span>{row.upstreamModel || '未记录模型'}</span>
              <span>{labelForAccount(identities.get(row.accountId), maskAccountText)}</span>
              <b>{time(row.latencyMs)}</b><ChevronRight size={14}/>
              <small>
                <span>{requestFailure(row)?.label ?? (row.httpStatus ? 'HTTP ' + row.httpStatus : '请求失败')}</span>
                {row.upstreamRetryCount != null && <span>上游重试 {row.upstreamRetryCount} 次</span>}
                {row.firstResponseMs != null && <span>首响 {time(row.firstResponseMs)}</span>}
              </small>
            </button>)}
            <p>仅统计已记录流式计时的失败请求，按失败前总等待时间列出最长 5 条。</p>
          </div>}
          {data.slowest.length > 0 && <div className="desk-insights-slow"><strong>首字等待最长的请求</strong>
            {data.slowest.map((row, i) => {
              const longest = waitBreakdown(row);
              return <button type="button" key={i} disabled={!row.requestId} onClick={() => setSelected(row)}>
                <span>{props.formatDateTime(row.timestamp)}</span>
                <span>{row.upstreamModel || '未记录模型'}</span>
                <span>{labelForAccount(identities.get(row.accountId), maskAccountText)}</span>
                <b>{time(row.responseTiming?.firstTextMs)}</b><ChevronRight size={14}/>
                <small>{longest && <strong>{longest}</strong>}{requestSegments(row).map(({ label, ms }) => <span key={label}>{label} <b>{time(ms)}</b></span>)}</small>
              </button>;
            })}
            <p>发出至首响包含代理和上游等待。首响至结束包含首字等待，各项耗时不能直接相加。</p>
          </div>}
        </>}
      </>}
    </div>}
    {selected && <CodexRequestDetailModal event={selected} accounts={localAccessAccounts}
      accountDisplayNames={accountDisplayNames} maskAccountText={maskAccountText}
      onOpenTimeoutSettings={field => { setSelected(null); props.openTimeoutSettings(field); }}
      onClose={() => setSelected(null)} />}
  </section>;
}

function labelForAccount(identity: Identity | undefined, mask: (value: string) => string) {
  return identity?.account ? mask(identity.account) : '未识别账号';
}

function AccountImpactPanel({ displaying, revision, identities, maskAccountText, time }:
  Pick<Props, 'displaying' | 'maskAccountText'> & {
    revision: number;
    identities: Map<string, Identity>;
    time: (ms: number) => string;
  }) {
  const [expanded, setExpanded] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot<AccountImpactSnapshot>>({ status: 'loading' });
  useEffect(() => {
    if (!displaying || !expanded) return;
    let disposed = false;
    setSnapshot({ status: 'loading' });
    invoke<AccountImpactSnapshot>('desk_account_impact').then(
      data => { if (!disposed) setSnapshot({ status: 'ready', data }); },
      cause => { if (!disposed) setSnapshot({ status: 'failed', message: String(cause) }); },
    );
    return () => { disposed = true; };
  }, [displaying, expanded, revision]);
  const data = snapshot.status === 'ready' ? snapshot.data : null;
  return <section className="desk-impact" aria-label="账号异常统计">
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
      <ChevronRight size={14} /><strong>账号异常 · 近 24 小时</strong>
      <span>{expanded && data ? clock.format(data.checkedAt) + ' 更新' : '按异常尝试累计耗时排序'}</span>
    </button>
    {expanded && <div className="desk-impact-body">
      {snapshot.status === 'loading' && <p role="status">正在读取账号尝试记录…</p>}
      {snapshot.status === 'failed' && <p role="alert">账号异常读取失败，{snapshot.message}</p>}
      {data && <>
        <p>近 24 小时保留的文本请求中，可分析 <b>{data.samples}</b> 条，排除已取消请求。
          诊断缺失 {data.missing} 条，截断 {data.truncated} 条，无有效尝试或记录不完整 {data.incomplete} 条。</p>
        {data.accounts.length > 0 && <div className="desk-insights-overload" aria-label="按异常对话轮次统计">
          <strong>异常轮次</strong>
          {(['switched', 'resent', 'retried', 'failed', 'canceled'] as const).map(key =>
            <span key={key}>{turnOutcomes[key]} <b>{data.turns[key]}</b></span>)}
        </div>}
        {data.accounts.length === 0
          ? <p>{data.samples ? '可分析的请求中未发现异常尝试。' : '暂无可分析的账号尝试记录。'}</p>
          : <>
            <div className="desk-impact-list">{data.accounts.map((account, index) => {
              const identity = identities.get(account.accountId);
              const name = identity?.account ? labelForAccount(identity, maskAccountText) : '未识别账号 ' + (index + 1);
              return <details key={account.accountId}>
                <summary>
                  <ChevronRight size={14} /><strong title={name}>{name}</strong>
                  <span>影响 <b>{account.requests}</b> 轮</span>
                  <span>异常 <b>{account.attempts}</b> 次</span>
                  <span>最终成功 <b>{account.recovered}</b> 轮</span>
                  <span>累计 <b>{time(account.latencyMs)}</b></span>
                </summary>
                <div>{accountImpactReasons(account.reasons).map(reason =>
                  <span key={reason.label}>{reason.label} {reason.attempts} 次 · <b>{time(reason.latencyMs)}</b></span>)}</div>
                <ol className="desk-impact-recent" aria-label="最近异常尝试">
                  {account.recent.map((incident, i) => <li key={i}>
                    <time>{new Date(incident.timestamp).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
                    <span>{impactLabels.get(incident.reason)}{incident.status != null && ' · ' + incident.status}</span>
                    <span>{time(incident.latencyMs)}</span>
                    <span>{turnOutcomes[incident.outcome]}</span>
                  </li>)}
                </ol>
              </details>;
            })}</div>
            <p>每个账号展示最近 10 次异常尝试。仅凭明确的重发证据合并轮次。同一轮多次切号只计一次，补发后恢复单列。耗时只累计异常尝试。</p>
          </>}
      </>}
    </div>}
  </section>;
}
