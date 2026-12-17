import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Activity, ChevronDown, ChevronRight, KeyRound, RefreshCw, TimerReset } from 'lucide-react';
import type { CodexApiServiceViewProps } from '../../pages/CodexApiServiceView';
import { previewCodexRoute } from '../../services/codexLocalAccessService';
import type { CodexLocalAccessCollection } from '../../types/codexLocalAccess';
import { requestFailure } from '../../utils/codexRequestOutcome';
import { useInsights } from './CodexRequestInsights';
import { impactLabels, summarizeInsights, summarizeSwitches } from './codexRequestInsightsStats';
import type { OverloadMember } from './codexOverloadPoolModel';
import { usePoolMaintenancePlan } from './CodexPoolMaintenance';
import { keyAvailability } from './codexServiceOverviewModel';
import { CodexKeyWatches, useKeyWatches } from './CodexKeyWatches';
import { requestedModel, routeCapacity } from './codexKeyWatchModel';
import './CodexServiceOverview.css';

type OverviewProps = Pick<CodexApiServiceViewProps, 'openOverviewLogs' | 'displaying' | 'maskAccountText'
  | 'formatLatencyMs' | 'accountDisplayNames' | 'apiKeyInheritsAccountPool' | 'busy'> & {
  collection: CodexLocalAccessCollection;
  rows: OverloadMember[];
  modelIds: string[];
  running: boolean;
};

const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function RequestHealth({ displaying, openOverviewLogs, accountDisplayNames, maskAccountText, formatLatencyMs }: OverviewProps) {
  const [revision, setRevision] = useState(0);
  const snapshot = useInsights(displaying, 1, revision);
  const data = snapshot.status === 'ready' ? snapshot.data : null;
  const stats = useMemo(() => data && summarizeInsights(data.samples), [data]);
  const time = (ms: number | null) => ms === null ? '—' : ms === 0 ? '0ms' : formatLatencyMs(ms);
  const switches = data && summarizeSwitches(data.switches);
  const failures = data?.samples.filter(sample => !sample.success).slice(0, 2);
  const recent = data?.switches.recent;
  const label = (id: string) => {
    const name = accountDisplayNames.get(id);
    return name ? maskAccountText(name) : '未知账号';
  };
  return <div className="dock-service-health">
    <div className="dock-service-line">
      <h2><Activity size={15} />最近切号</h2>
      {data && <span title="统计排除本地拦截和已取消请求。点击指标可查看同时段的完整文本请求日志。">近 24 小时{data.limited && ' · 最近 1,000 条日志'} · {clock.format(data.checkedAt)} 更新</span>}
      <button type="button" aria-label="刷新服务指标" disabled={snapshot.status === 'loading'}
        onClick={() => setRevision(value => value + 1)}><RefreshCw size={13} /></button>
    </div>
    {snapshot.status === 'loading' && <p>正在读取本机请求记录…</p>}
    {snapshot.status === 'failed' && <p role="alert">读取请求记录失败 · {snapshot.message}</p>}
    {data && stats && switches && <>
      {recent ? <button type="button" className="dock-recent-switch"
        onClick={() => openOverviewLogs(recent.success ? 'switched_success' : 'switched_failed', undefined, data.checkedAt)}>
        <time>{clock.format(recent.timestamp)}</time>
        <strong>{label(recent.fromAccountId)} → {label(recent.toAccountId)}</strong>
        <span>{impactLabels.get(recent.reason)}{recent.delayMs != null && ' · ' + time(recent.delayMs)}</span>
        <b data-success={recent.success}>{recent.success ? '最终成功' : '最终失败'}</b>
        <ChevronRight size={14} />
      </button> : <p>暂无完整的跨账号切换记录</p>}
      <details className="dock-api-fold dock-service-metrics">
        <summary>请求表现与异常<small>{data.samples.length} 条文本请求</small><ChevronDown size={15} /></summary>
      <div className="dock-service-kpis">
        <button type="button" onClick={() => openOverviewLogs('all', undefined, data.checkedAt)}>
          <span>请求成功率</span><b>{stats.success === null ? '—' : percent.format(stats.success)}</b>
        </button>
        <button type="button" title={stats.timingCount + ' 条有首字计时的请求'}
          onClick={() => openOverviewLogs('all', undefined, data.checkedAt)}>
          <span>首字 P50 / P95</span><b>{time(stats.p50)} <small>/ {time(stats.p95)}</small></b>
        </button>
        <button type="button" title="查看切号后成功的请求，仅统计有完整切号记录的样本"
          onClick={() => openOverviewLogs('switched_success', undefined, data.checkedAt)}>
          <span>切号后成功</span><b>{switches.success === null ? '—' : percent.format(switches.success)}
            {data.switches.requests > 0 && <small> {data.switches.recovered}/{data.switches.requests}</small>}</b>
        </button>
        <button type="button" onClick={() => openOverviewLogs('no_text_failed', undefined, data.checkedAt)}>
          <span>未出字就失败</span><b>{data.failedWithoutTextCount}</b>
        </button>
      </div>
      <div className="dock-service-alerts">
        <button type="button" onClick={() => openOverviewLogs('failed', undefined, data.checkedAt)}>最近异常<ChevronRight size={13} /></button>
        {!failures?.length ? <span>样本中暂无失败请求</span> : failures.map((sample, index) => {
          const name = accountDisplayNames.get(sample.accountId);
          const failure = requestFailure(sample);
          return <button type="button" key={index} title={failure?.hint}
            onClick={() => openOverviewLogs('failed', sample.accountId, data.checkedAt)}>
            <time>{clock.format(sample.timestamp)}</time>
            <span>{name ? maskAccountText(name) : '未识别账号'} · {sample.upstreamModel}</span>
            <strong>{failure?.label ?? (sample.httpStatus ? 'HTTP ' + sample.httpStatus : '请求失败')}</strong>
          </button>;
        })}
      </div>
      </details>
    </>}
  </div>;
}

type Keys = ReturnType<typeof keyAvailability>;
function KeyChecks({ estimates, sources, running, busy, modelIds, maskAccountText, watches, save }: Keys & ReturnType<typeof useKeyWatches> &
  Pick<OverviewProps, 'running' | 'busy' | 'modelIds' | 'maskAccountText'>) {
  const list = useId();
  const [model, setModel] = useState(modelIds[0] ?? '');
  const [pending, setPending] = useState(false);
  const [reading, setReading] = useState<{ at: number; results: Map<string, string> }>();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const run = async () => {
    setPending(true);
    setReading(undefined);
    const results = new Map<string, string>();
    // Each preview reads the native scheduler and budgets. Do not fan out over a large key list.
    for (const key of estimates) {
      if (!alive.current) return;
      if (!key.enabled) continue;
      const requested = requestedModel(model.trim(), key.prefix);
      try {
        const preview = await previewCodexRoute(key.id, requested);
        results.set(key.id, routeCapacity(preview, sources).text);
      } catch (cause) {
        results.set(key.id, '无法预演 · ' + String(cause));
      }
    }
    if (!alive.current) return;
    setReading({ at: Date.now(), results });
    setPending(false);
  };
  return <>
    <div className="dock-service-line dock-keys-input">
      {running ? <>
        <label>请求模型<input list={list} maxLength={512} placeholder="输入模型名，不带 Key 前缀" value={model} disabled={pending}
          onChange={event => { setModel(event.target.value); setReading(undefined); }} /></label>
        <datalist id={list}>{modelIds.map(item => <option key={item} value={item} />)}</datalist>
        <button type="button" className="btn btn-secondary btn-sm"
          disabled={busy || pending || !model.trim() || !estimates.some(key => key.enabled)}
          onClick={() => void run()}>{pending ? '核对中…' : '按模型核对'}</button>
        {reading && <span role="status">{clock.format(reading.at)} 预演快照</span>}
      </> : <span>启动本机原生 API 服务后可按模型核对。</span>}
    </div>
    <p>按已保存范围去重，核对时自动添加 Key 前缀。备用数量为可用账号减一，排除并发已满、待验证及临时冷却账号。关注后定期在本机预演新对话，不发送推理请求。</p>
    <ul className="dock-key-availability">
      {estimates.map(key => <li key={key.id}>
        <strong>{maskAccountText(key.label)}</strong>
        <span>{key.named ? maskAccountText(key.scope) : key.scope}
          {key.prefix && ' · ' + maskAccountText(key.prefix) + '/'}
          {key.modelLimits && (key.modelLimits.allowed || key.modelLimits.excluded) ?
            ' · 允许 ' + (key.modelLimits.allowed || '全部') + ' / 排除 ' + key.modelLimits.excluded : key.estimate ? ' · 未设模型限制' : ' · 依路由而定'}</span>
        <b>{key.blocked ?? (key.estimate ? '估算 ' + key.estimate.ready + '/' + key.estimate.total : '需按模型核对')}</b>
        <div className="dock-watch-action">
          {reading?.results.has(key.id) && <span>{reading.results.get(key.id)}</span>}
          {running && key.enabled && (watches.some(watch => watch.keyId === key.id && watch.model === model.trim())
            ? <span>已关注</span>
            : <button type="button" disabled={pending || !model.trim() || busy}
                onClick={() => save([...watches, { keyId: key.id, model: model.trim() }])}>关注</button>)}
        </div>
      </li>)}
    </ul>
  </>;
}

function KeyPanel(props: OverviewProps & { now: number }) {
  const { collection, rows, apiKeyInheritsAccountPool, now } = props;
  const settings = useKeyWatches(collection.createdAt);
  const [opened, setOpened] = useState(false);
  const active = opened || settings.watches.length > 0;
  const keys = useMemo(() => active && keyAvailability(collection, rows, now, apiKeyInheritsAccountPool),
    [collection, rows, apiKeyInheritsAccountPool, active, now]);
  return <>
    {keys && settings.watches.length > 0 && <CodexKeyWatches {...settings} {...keys}
      running={props.running} displaying={props.displaying} maskAccountText={props.maskAccountText}
      updatedAt={collection.updatedAt} />}
    {settings.error && <p role="alert">{settings.error}</p>}
    <details className="dock-api-fold dock-key-checks" onToggle={event => setOpened(event.currentTarget.open)}>
      <summary><KeyRound size={15} />各 Key 可用账号<small>按模型核对与关注</small><ChevronDown size={15}/></summary>
      {opened && keys && <KeyChecks key={collection.updatedAt + ':' + props.running} {...props} {...keys} {...settings} />}
    </details>
  </>;
}

export function CodexServiceOverview(props: OverviewProps) {
  const { collection, rows, displaying } = props;
  const plan = usePoolMaintenancePlan(rows, displaying);
  return <section className="codex-api-service-panel dock-service-overview" aria-label="切号与恢复">
    <RequestHealth {...props} />
    <details className="dock-api-fold dock-service-recovery">
      <summary><TimerReset size={15} />预计恢复<small>额度重置与满载试用</small><ChevronDown size={15} /></summary>
      <div className="dock-recovery-windows">
        {plan.windows.map(window => <div key={window.hours}>
          <span>{window.hours} 小时内</span>
          <b>{window.quota} <small>额度重置</small></b>
          <span>{window.trial} 待验证</span>
        </div>)}
      </div>
      <p>各时段为累计账号数。满载冷却后需真实请求验证。
        {plan.unknown > 0 && '另有 ' + plan.unknown + ' 个重置时间待确认。'}
        {plan.modelOnly > 0 && '另有 ' + plan.modelOnly + ' 个仅模型受限。'}</p>
    </details>
    <KeyPanel key={collection.createdAt} {...props} now={plan.now} />
  </section>;
}
