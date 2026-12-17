import { useId, useState } from 'react';
import { Gauge, Route } from 'lucide-react';
import type { CodexApiServiceViewProps } from '../../pages/CodexApiServiceView';
import { previewCodexRoute } from '../../services/codexLocalAccessService';
import { formatOutputSpeed } from '../../utils/codexOutputSpeed';
import { routeCapacity } from './codexKeyWatchModel';
import type { CodexLocalAccessCollection, CodexRoutePreview } from '../../types/codexLocalAccess';
import './CodexRoutePreview.css';

type Props = Pick<CodexApiServiceViewProps, 'busy' | 'accountDisplayNames' | 'maskAccountText' | 'formatLatencyMs'> & {
  collection: CodexLocalAccessCollection;
  modelIds: string[];
  running: boolean;
  speedDispatch: boolean;
  onSpeedChange: (enabled: boolean) => void;
};

type Reading = { status: 'pending' } | { status: 'failed'; message: string }
  | { status: 'ready'; data: CodexRoutePreview };

const preferenceLabels: Record<NonNullable<CodexRoutePreview['preference']>, string> = {
  priority: '账号优先级更高',
  keyPriority: '在此 Key 的优先账号中排名更靠前',
  slow: '避开连续慢响应的账号',
  demoted: '避开近期多次失败或慢响应的账号',
  load: '并发占用比例更低',
  health: '健康评分档位更高',
  latency: '首字耗时档位更低',
  generation: '同模型生成速度档位更高',
  quota: '剩余额度档位更高',
  busy: '全部候选并发已满，当前没有空闲名额',
  trial: '优先用下一条允许切换的请求验证恢复情况',
  only: '仅此账号符合条件',
  available: '其他候选并发已满',
};

export function CodexRoutePreviewPanel(props: Props) {
  const { collection, modelIds, busy, running, speedDispatch, maskAccountText } = props;
  const [selected, setSelected] = useState<string>();
  const automatic = collection.routingStrategy === 'auto';
  const keys = collection.apiKeys.length ? collection.apiKeys.filter(key => key.enabled)
    : [{ id: 'native:primary', label: '默认 Key', modelPrefix: null }];
  const defaultId = collection.apiKeys.find(key => key.enabled && key.key === collection.apiKey)?.id;
  const active = keys.find(key => key.id === selected) ?? keys.find(key => key.id === defaultId) ?? keys[0];
  const prefix = active?.modelPrefix?.replace(/\/+$/, '');
  const models = prefix ? modelIds.map(model => prefix + '/' + model) : modelIds;
  return <section className="dock-route-preview" aria-label="智能健康调度和预演">
    <div className="dock-route-policy">
      <label><Gauge size={15} />智能健康调度
        <input type="checkbox" checked={speedDispatch} disabled={busy || (!automatic && !speedDispatch)}
          onChange={event => props.onSpeedChange(event.target.checked)} />
      </label>
      <span>{automatic ? '同等优先级内参考并发占用、健康分、首字耗时、同模型生成速度和剩余额度。5 分钟内同模型连续 3 次普通请求首字达到 8 秒，暂避该账号 5 分钟，缺少其他健康候选时仍可使用。'
        : '仅自动策略生效。' + (speedDispatch ? '切回自动策略时恢复启用。' : '')}</span>
    </div>
    {!running ? <p>启动本机原生 API 服务后可预演调度。</p> : !active ? <p>暂无已启用的 Key 可供预演。</p> :
      <RouteForm key={[active.id, collection.updatedAt, speedDispatch].join(':')} {...props} keyId={active.id} models={models}
        keySelector={<label>API Key<select aria-label="预演 Key" value={active.id} disabled={busy}
          onChange={event => setSelected(event.target.value)}>
          {keys.map(key => <option key={key.id} value={key.id}>{maskAccountText(key.label)}</option>)}
        </select></label>} />}
  </section>;
}

function RouteForm({ keyId, models, keySelector, busy, collection, accountDisplayNames, maskAccountText, formatLatencyMs }:
  Props & { keyId: string; models: string[]; keySelector: React.ReactNode }) {
  const [model, setModel] = useState(models[0] ?? '');
  const [reading, setReading] = useState<Reading>();
  const list = useId();
  const pending = reading?.status === 'pending';
  const result = reading?.status === 'ready' ? reading.data : null;
  const displayAccount = (id: string) => {
    const name = accountDisplayNames.get(id);
    return name ? maskAccountText(name) : '未识别账号';
  };
  const run = async () => {
    setReading({ status: 'pending' });
    try {
      const data = await previewCodexRoute(keyId, model.trim());
      setReading({ status: 'ready', data });
    } catch (cause) {
      setReading({ status: 'failed', message: String(cause) });
    }
  };
  return <>
    <div className="dock-route-inputs">
      {keySelector}
      <label>请求模型<input aria-label="预演模型" list={list} placeholder="输入模型名，可带 Key 前缀"
        value={model} disabled={busy || pending} onChange={event => { setModel(event.target.value); setReading(undefined); }} /></label>
      <datalist id={list}>{models.map(id => <option key={id} value={id} />)}</datalist>
      <button className="btn btn-secondary btn-sm" type="button" disabled={busy || pending || !model.trim()} onClick={run}>
        <Route size={14} />{pending ? '预演中…' : '调度预演'}
      </button>
    </div>
    <p>按已保存的设置模拟一次新对话，不发送上游请求，不占用试用名额。实际调度还受会话绑定和并发变化影响。</p>
    {reading?.status === 'failed' && <p role="alert">{reading.message}</p>}
    {result && <div role="status">
      <p><strong>{result.candidates.length} 个候选 · {routeCapacity(result, new Map(Object.entries(collection.officialAccountSourceIds ?? {}))).text}</strong> · {result.randomSelection ? '随机策略的一次示例'
        : result.softFallback ? '仅有临时冷却中的候选' : result.speedDispatch ? '已启用智能健康调度' : '按当前策略排序'}
      </p>
      {result.preference && <p>
        {result.preference !== 'busy' && <strong>首选 {displayAccount(result.candidates[0].accountId)} · </strong>}
        {preferenceLabels[result.preference]}
      </p>}
      {result.excludedSummary && <p>本次排除 · {result.excludedSummary}</p>}
      {!!result.excludedPricing?.length && <details>
        <summary>已排除 {result.excludedPricing.length} 个缺少定价的账号</summary>
        <p>此 Key 启用了金额预算。请为以下上游模型补充定价后重新预演。</p>
        {result.excludedPricing.map(({ accountId, model }) =>
          <p key={accountId}>{displayAccount(accountId)} · {model}</p>)}
      </details>}
      <ol>{result.candidates.map(({ accountId, model, speed, trial, busy, activeRequests, concurrencyLimit, slowUntilMs }, index) => {
        const outputSpeed = formatOutputSpeed(speed.tokensPerSecond ?? null);
        const demoted = result.speedDispatch && speed.recentFailures + speed.recentSlow >= 2;
        return <li key={accountId}>
          <b>{index + 1}</b>
          <span>{displayAccount(accountId)}</span>
          <span>{model}<br />并发 {activeRequests} / {concurrencyLimit || '不限'}</span>
          <span>健康分 {speed.score ?? '—'}
            {speed.successRate === null ? ' · 暂无样本' : <>
              <br />首字 P50 {speed.medianMs === null ? '—' : (speed.medianMs === 0 ? '0ms' : formatLatencyMs(speed.medianMs)) + '（' + speed.samples + ' 次）'}
              {outputSpeed && <><br />生成 {outputSpeed} tok/s（{speed.generationSamples} 次）</>}
              <br />成功率 {speed.successRate}% · 满载 {speed.overloads} 次</>}
          </span>
          <span>{busy ? '并发已满' : trial ? '待验证' : result.speedDispatch && slowUntilMs
            ? <>慢响应暂避<br />至 {new Date(slowUntilMs).toLocaleTimeString('zh-CN', { hour12: false })}</>
            : demoted ? '临时降权' : index === 0 ? '优先' : '候选'}</span>
        </li>;
      })}</ol>
      <details>
        <summary>样本与排序规则</summary>
        <p>每个账号按上游模型统计近 15 分钟最多 12 次请求，至少 3 次才评分。切号后首字单独计时，1 MiB 及以上的长请求和高推理请求只计成败。</p>
        <p>生成速度只统计未切号、未重试且成功的普通请求，每次至少输出 100 个 token，生成时间至少 100 毫秒。满 3 次后按总输出量除以总生成时间计算。样本不足时采用候选中位值。</p>
        <p>不限并发的账号按在途请求数分流。与有限额的账号一起调度时，以候选中的最大并发上限折算占用比例。</p>
      </details>
    </div>}
  </>;
}
