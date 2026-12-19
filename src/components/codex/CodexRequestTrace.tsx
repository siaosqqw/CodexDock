import type { TFunction } from 'i18next';
import { ChevronRight, Route } from 'lucide-react';
import type { CodexAccount } from '../../types/codex';
import type { CodexLocalAccessRequestAttempt, CodexRouteAvailability } from '../../types/codexLocalAccess';
import { resolveCodexAccountReferenceDisplayName } from '../../utils/codexAccountDisplayName';
import { resolveCodexApiServiceLogModelPair } from '../../utils/codexApiServiceLogModel';
import { attemptFailure, isClientInterruption, recoveryLabels } from '../../utils/codexRequestOutcome';
import { waitBreakdown, workloadLabels } from './codexRequestInsightsStats';
import { analyzeHandoffs, checkpointLabels, continuationLabels, describeResends, duration, type TraceDetail, type TraceEvent } from './codexRequestTraceReport';
import { hasRequestFirstResponse, requestAuthorizationRouteKey, requestDiagnosticPhaseLabel } from '../../utils/codexRequestDiagnostics';

interface Props {
  event: TraceEvent;
  detail: TraceDetail | null;
  accounts: ReadonlyMap<string, Pick<CodexAccount, 'api_provider_name'>>;
  accountDisplayNames: ReadonlyMap<string, string>;
  maskAccountText: (value?: string | null) => string;
  t: TFunction;
}

function attemptOutcome(attempt: CodexLocalAccessRequestAttempt, label: string | undefined, t: TFunction) {
  if (attempt.success) return '成功';
  if (attempt.transport !== 'preflight' && attempt.status != null && attempt.status >= 400 && attempt.status <= 599) {
    return 'HTTP ' + attempt.status + (label ? ' · ' + label : '');
  }
  if (label) return label;
  return attempt.failurePhase ? '失败 · ' + requestDiagnosticPhaseLabel(attempt.failurePhase, t) : '失败';
}

const availabilityReasons = [
  ['quota', '额度不足'], ['overloaded', '满载'], ['unauthorized', '待授权'],
  ['paused', '暂停'], ['cooling', '冷却中'], ['attempted', '已尝试'],
] as const;

function Availability({ snapshot }: { snapshot: CodexRouteAvailability }) {
  return <div className="codex-trace-availability" aria-label="请求当时的账号状态">
    <strong>当时可用 {snapshot.available} / {snapshot.eligible} 个账号</strong>
    {availabilityReasons.map(([key, label]) => snapshot[key] > 0 &&
      <span key={key}>{label} {snapshot[key]}</span>)}
    {snapshot.retryAtMs != null && <span>当时预计最早可重试 <strong>{
      new Date(snapshot.retryAtMs).toLocaleString('zh-CN', { hour12: false })
    }</strong></span>}
  </div>;
}

export function CodexRequestTrace({ event, detail, accounts, accountDisplayNames, maskAccountText, t }: Props) {
  const { requestedModel, upstreamModel } = resolveCodexApiServiceLogModelPair(event);
  const accountLabel = (id: string, email?: string | null) => {
    const label = resolveCodexAccountReferenceDisplayName(id, email, accountDisplayNames, t('common.apiKeyAccount'));
    return label ? maskAccountText(label) : '未记录';
  };
  const provider = accounts.get(event.accountId)?.api_provider_name?.trim();
  const proxy = event.proxyRoute;
  const proxyName = proxy?.kind === 'direct' ? t('common.requestProxy.direct')
    : (proxy?.kind === 'node' || proxy?.kind === 'proxy') && proxy.name.trim()
      ? maskAccountText(proxy.name) : t('common.requestProxy.unknown');
  const firstEvent = detail?.firstResponseMs ?? event.firstResponseMs;
  const text = event.responseTiming?.firstTextMs;
  // Both use response_started in the gateway. The per-dispatch timer has a different origin.
  const wait = hasRequestFirstResponse(firstEvent) && text != null && text >= firstEvent ? text - firstEvent : null;
  const longest = waitBreakdown({ ...event, firstResponseMs: firstEvent });
  const switches = analyzeHandoffs(event, detail);
  const resends = describeResends(detail?.resendChain);
  const recovery = resends?.latest.success && !resends.latest.canceled ? recoveryLabels.resent : switches?.recovery;
  const complete = detail && !(detail.attemptsTruncated ?? detail.truncated);
  const finalAttempt = complete ? detail.attempts[detail.attempts.length - 1] : undefined;
  const checkpoint = finalAttempt?.checkpointState;
  const showCheckpoint = checkpoint || (event.success && event.responseTiming?.stream === 'websocket');
  const availability = !event.success && !isClientInterruption(event) && detail
    ? detail.availability ?? switches?.availability
    : undefined;
  const history = <>
    {detail && detail.attempts.length > 0 && <div className="codex-trace-attempts" aria-label="跳转至尝试详情">
      {detail.attempts.map((attempt, index) => {
        const failure = attemptFailure(attempt);
        const transfer = switches?.transfers[index];
        const label = failure?.label ?? (attempt.overloadDetected ? '上游满载' : undefined);
        return <button type="button" key={attempt.sequence}
          title={'查看第 ' + attempt.sequence + ' 次尝试的详情'}
          onClick={() => document.getElementById('codex-attempt-' + attempt.sequence)?.focus()}>
          <span>#{attempt.sequence}</span>
          <span>{attempt.transport === 'preflight' ? '本地预检' : accountLabel(attempt.accountId, attempt.accountEmail)}</span>
          <strong className={attempt.success ? 'is-ok' : failure?.canceled ? '' : 'is-error'}>{attemptOutcome(attempt, label, t)}</strong>
          <span>{attempt.latencyMs} ms</span>
          <span className="codex-trace-waits">
            {attempt.workload && <span>{workloadLabels[attempt.workload]}</span>}
            {attempt.transport === 'websocket' && <>
              <span title="向上游写入本次生成帧的时间，不含预加载">上传 {duration(attempt.uploadMs)}</span>
              <span title="写入完成至收到上游第一个业务事件，不含心跳">等待上游 {duration(attempt.upstreamWaitMs)}</span>
            </>}
            {attempt.continuationSource && <span>{continuationLabels[attempt.continuationSource]}</span>}
            {attempt.firstTextMs != null && <span title="从该次上游尝试发出到首次转发正文">本次首字 {attempt.firstTextMs} ms</span>}
            {transfer && <span>{transfer.delay === null ? '已切号' : '切换耗时 ' + transfer.delay + ' ms'}</span>}
            {attempt.overloadRetry && <span>重试等待 {attempt.overloadRetry.waitMs} ms</span>}
          </span>
          <ChevronRight size={12} aria-hidden="true" />
        </button>;
      })}
    </div>}
    {switches?.reason && <div className="codex-trace-stopped">
      <strong>{switches.count ? '停止切号' : '未自动切号'}</strong>
      <span>{switches.reason}</span>
    </div>}
    {availability && <Availability snapshot={availability} />}
    {resends && <div className="codex-trace-resends" aria-label="重发链路">
      <header>
        <h4>客户端重发链路</h4>
        <strong className={resends.latest.canceled ? '' : resends.latest.success ? 'is-ok' : 'is-error'}>{resends.summary}</strong>
      </header>
      <ol>
        {resends.rows.map(row => <li key={row.label} aria-current={row.current ? 'step' : undefined}>
          <strong>{row.label}{row.current && <span>本次</span>}</strong>
          <span>{row.outcome}</span>
          <span>{row.metrics}</span>
        </li>)}
      </ol>
    </div>}
  </>;
  return <section className="codex-request-trace" aria-label="请求链路">
    <header>
      <h4><Route size={15} aria-hidden="true" />请求链路</h4>
      <span>{t(requestAuthorizationRouteKey(event.accountId, event.authorizationRoute))}</span>
      {detail?.truncated && <span>{detail.attemptsTruncated ? '尝试记录已截断' : '诊断已截断'}</span>}
      {!(detail?.attemptsTruncated ?? detail?.truncated) && event.upstreamRetryCount != null &&
        <span>上游重试 {event.upstreamRetryCount} 次</span>}
      {switches && switches.count > 0 && <span>自动切号 <strong>{switches.count} 次</strong></span>}
      {recovery && <strong className="is-ok">{recovery}</strong>}
      {longest && <span>{longest}</span>}
      {wait !== null && <span>首响至首字 <strong>{wait} ms</strong></span>}
      {event.responseTiming?.maxTextGapMs != null &&
        <span title="成功转发的相邻两段正文之间的最长间隔，包含中间的推理或工具等待">
          最长出字间隔 <strong>{event.responseTiming.maxTextGapMs} ms</strong>
        </span>}
    </header>
    <div className="codex-trace-route">
      <div><span>{event.requestedModel ? '请求模型' : '日志模型'}</span><strong>{requestedModel === '--' ? '未记录' : requestedModel}</strong></div>
      <ChevronRight size={14} aria-hidden="true" />
      <div><span>上游模型</span><strong>{upstreamModel || '未记录'}</strong></div>
      <ChevronRight size={14} aria-hidden="true" />
      <div><span>账号</span><strong>{accountLabel(event.accountId, event.email)}</strong>
        {provider && <span>当前供应商 {maskAccountText(provider)}</span>}
      </div>
      <ChevronRight size={14} aria-hidden="true" />
      <div><span>{proxy?.kind === 'proxy' ? '代理入口' : '请求代理'}</span><strong>{proxyName}</strong></div>
    </div>
    {(event.responseTiming || showCheckpoint) && <div className="codex-trace-records">
      {event.responseTiming && <span title="从首个上游片段到生成完成的时间，与首字计时有重叠">生成 <strong>{duration(event.outputGenerationMs)}</strong></span>}
      {showCheckpoint && <span data-checkpoint={checkpoint} title="仅表示本轮完成时的记录状态。缓存可能过期或被清理。">
        本轮续接记录 <strong>{checkpoint ? checkpointLabels[checkpoint] : '未记录'}</strong>
      </span>}
    </div>}
    {recovery ? <details className="codex-trace-recovery">
      <summary>查看已恢复的异常和尝试记录</summary>
      {history}
    </details> : history}
  </section>;
}
