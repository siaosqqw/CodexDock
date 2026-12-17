import { useState } from 'react';
import { Activity, ChevronDown, ChevronRight } from 'lucide-react';
import type { CodexApiServiceViewProps } from '../../pages/CodexApiServiceView';
import type { CodexLocalAccessUsageEvent } from '../../types/codexLocalAccess';
import { resolveCodexApiServiceLogModelPair } from '../../utils/codexApiServiceLogModel';
import { requestFailure, requestFailureTitle } from '../../utils/codexRequestOutcome';
import { formatOutputSpeed } from '../../utils/codexOutputSpeed';
import { CodexOutputSpeed } from './CodexOutputSpeed';
import { CodexRequestDetailModal } from './CodexRequestDetailModal';
import { summarizeRequestPerformance } from './measureRequestPerformance';
import './CodexRequestPerformance.css';

type Props = Pick<CodexApiServiceViewProps,
  'requestLogEvents' | 'requestLogError' | 'requestLogLoaded' | 'requestLogLoading' |
  'requestLogCurrentPage' | 'requestLogLive' | 'hasRequestLogFilters' |
  'formatDateTime' | 'formatLatencyMs' | 'openTimeoutSettings' | 'localAccessAccounts' |
  'accountDisplayNames' | 'maskAccountText' | 't'
>;

const recentLimit = 5;
const retryHint = '首次发出后再次发往上游的次数，包含切换账号后的重发。预检和确认未发出的连接不计入，诊断缺失或截断时显示 —。';

export function CodexRequestPerformance(props: Props) {
  const { requestLogEvents, requestLogLive, requestLogCurrentPage, requestLogError, requestLogLoaded, t } = props;
  const [expanded, setExpanded] = useState(true);
  const [selected, setSelected] = useState<CodexLocalAccessUsageEvent | null>(null);
  const rows = requestLogEvents.slice(0, recentLimit);
  const summary = summarizeRequestPerformance(rows);
  const speed = formatOutputSpeed(summary.speed.tokensPerSecond);
  const firstText = (ms: number | null | undefined) => ms == null ? '—' : ms === 0 ? '0ms' : props.formatLatencyMs(ms);
  const scope = requestLogCurrentPage === 1 ? '最近' : '第 ' + requestLogCurrentPage + ' 页前';
  const live = requestLogLive && !requestLogError;
  return (
    <section className="codex-performance" aria-label="请求性能" aria-busy={props.requestLogLoading}>
      <button type="button" className="codex-performance-summary" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>
        <span className="codex-performance-title">
          <Activity size={16} aria-hidden="true" />
          <strong>{live ? '实时性能' : '请求性能'}</strong>
          {requestLogError ? '读取失败' : rows.length > 0
            ? (props.hasRequestLogFilters ? '筛选后' : '') + scope + ' ' + rows.length + ' 条'
            : requestLogLoaded ? '暂无记录' : '加载中'}
        </span>
        {rows.length > 0 && !requestLogError &&
          <span className="codex-performance-metrics">
            <span title={t('codex.requestDiagnostics.firstTextHint')}>首字中位数 <strong>{firstText(summary.medianFirstTextMs)}</strong> <small>{summary.firstTextSamples} 条样本</small></span>
            <span title={t('common.outputSpeed.hint')}>加权速度 <strong>{speed == null ? '—' : t('common.outputSpeed.value', { value: speed })}</strong> <small>{summary.speed.samples} 条样本</small></span>
            <span title={retryHint}>上游重试 <strong>{summary.retries == null ? '—' : summary.retries + ' 次'}</strong> <small>{summary.retrySamples} 条样本</small></span>
          </span>}
        <ChevronDown size={15} aria-hidden="true" className="codex-performance-chevron" />
      </button>
      {expanded && (requestLogError ? <p role="alert">请求日志读取失败，{requestLogError}</p> : !rows.length
        ? <p>{!requestLogLoaded ? '正在读取请求日志…' : live ? '符合当前筛选条件的请求完成后，性能数据会自动出现。' : '当前日期和筛选条件内没有请求。'}</p>
        : <div className="codex-performance-data">
          <table>
            <thead><tr>
              <th scope="col">请求时间</th>
              <th scope="col">实际模型</th>
              <th scope="col">客户端协议</th>
              <th scope="col" title={t('codex.requestDiagnostics.firstTextHint')}>首字</th>
              <th scope="col" title={t('common.outputSpeed.hint')}>生成速度</th>
              <th scope="col" title={retryHint}>重试</th>
              <th scope="col">结果</th>
              <th scope="col">详情</th>
            </tr></thead>
            <tbody>{rows.map((event, index) => {
              const { requestedModel, upstreamModel } = resolveCodexApiServiceLogModelPair(event);
              const timing = event.responseTiming;
              const failure = requestFailure(event);
              const time = props.formatDateTime(event.timestamp);
              return <tr key={[event.timestamp, event.requestId, index].join("-")}>
                <td>{time}</td>
                <td title={'请求模型 ' + requestedModel + (upstreamModel ? ' · 实际模型 ' + upstreamModel : '')}>{upstreamModel || '—'}</td>
                <td>{!timing ? '—' : timing.stream === 'websocket' ? 'WebSocket' : 'HTTP SSE'}</td>
                <td>{firstText(timing?.firstTextMs)}</td>
                <td><CodexOutputSpeed event={event} t={t} hideLabel /></td>
                <td>{event.upstreamRetryCount ?? '—'}</td>
                <td className={event.success || failure?.canceled ? '' : 'is-failure'} title={failure ? requestFailureTitle(event, failure) : event.errorCategory}>
                  {failure?.label ?? (event.success ? '成功' : event.httpStatus && event.httpStatus >= 400 ? event.httpStatus : '失败')}
                </td>
                <td>{event.requestId && <button type="button" aria-label={'查看 ' + time + ' 的请求详情'}
                  onClick={() => setSelected(event)}><ChevronRight size={15} aria-hidden="true" /></button>}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>)}
      {selected && <CodexRequestDetailModal event={selected} accounts={props.localAccessAccounts}
        accountDisplayNames={props.accountDisplayNames} maskAccountText={props.maskAccountText}
        onOpenTimeoutSettings={field => { setSelected(null); props.openTimeoutSettings(field); }}
        onClose={() => setSelected(null)} />}
    </section>
  );
}
