import { useState } from 'react';
import { ChevronDown, RefreshCw, X } from 'lucide-react';
import { refreshCodexQuotasDetailed, type CodexRefreshItem } from '../../services/codexService';
import { failedRefreshIds, mergeRefreshRetry, planRefreshRetry, type RefreshTask } from './codexRefreshReportModel';
import './CodexRefreshReport.css';

const labels = { quota: '额度刷新', group: '分组刷新', auth: '授权检查', service: 'API 服务额度刷新' };
const outcomes = { failed: '失败', success: '已处理', skipped: '跳过' };
type Report = { task: RefreshTask; items: CodexRefreshItem[] };

export function useCodexRefreshReport(reload: (apiOnly: boolean) => Promise<void>, apiServiceOnly: boolean) {
  const [pending, setPending] = useState<RefreshTask>();
  const [result, setResult] = useState<Report>();
  const [error, setError] = useState<string>();
  const dismiss = () => { setResult(undefined); setError(undefined); };

  async function run(task: RefreshTask, ids: string[], retry?: { previous: Report; skipped: CodexRefreshItem[] }) {
    if (pending) return;
    if (!retry) setResult(undefined);
    setPending(task);
    setError(undefined);
    let processed = false;
    try {
      const apiOnly = apiServiceOnly || task === 'service';
      const fresh = ids.length ? await refreshCodexQuotasDetailed(ids, typeof task !== 'object', apiOnly) : [];
      const items = retry ? mergeRefreshRetry(retry.previous.items, fresh.concat(retry.skipped)) : fresh;
      setResult({ task, items });
      processed = true;
      await reload(apiOnly);
      return fresh;
    } catch (cause) {
      setError((processed ? '本机状态读取失败，操作结果已保留。' : '批量操作失败。') + String(cause));
    } finally {
      setPending(undefined);
    }
  }

  async function retry(eligible: Pick<ReadonlySet<string>, 'has'>) {
    if (!result) return;
    const { ids, skipped } = planRefreshRetry(result.items, eligible);
    await run(result.task, ids, { previous: result, skipped });
  }
  return { pending, result, error, dismiss, run, retry };
}

type Props = {
  batch: ReturnType<typeof useCodexRefreshReport>;
  label: (id: string) => string | undefined;
  eligible: Pick<ReadonlySet<string>, 'has'>;
  disabled?: boolean;
};

export function CodexRefreshReport({ batch, label, eligible, disabled }: Props) {
  const { result, pending, error, dismiss, retry } = batch;
  if (!result && !error) return null;
  const failed = result && failedRefreshIds(result.items).length;
  const busy = !!pending || disabled;
  return <section className="dock-refresh-report" aria-label="批量操作结果">
    <div className="dock-refresh-heading">
      <span role="status">{result && (result.items.length
        ? <>{labels[typeof result.task === 'object' ? 'group' : result.task]} · 已处理 {result.items.filter(item => item.status === 'success').length}
          {' · '}跳过 {result.items.filter(item => item.status === 'skipped').length}
          {' · '}<strong data-failed={!!failed}>失败 {failed}</strong></>
        : '没有可查询的账号，仅检查本机记录。')}</span>
      {!!failed && <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
        onClick={() => void retry(eligible)}><RefreshCw size={13} />{pending ? '重试中…' : '仅重试失败'}</button>}
      <button type="button" className="btn btn-icon" aria-label="关闭批量结果" disabled={!!pending}
        onClick={dismiss}><X size={15} /></button>
    </div>
    {error && <div role="alert">{error}</div>}
    {result && result.items.length > 0 && <details>
      <summary>逐号结果 · 可能沿用本机缓存<ChevronDown size={14} /></summary>
      <div className="dock-refresh-items">
        {result.items.map((item, index) => <div key={item.accountId}>
          <span>{label(item.accountId) ?? '记录 ' + (index + 1)}</span>
          <strong data-failed={item.status === 'failed'}>{outcomes[item.status]}</strong>
          <span>{item.reason}</span>
        </div>)}
      </div>
    </details>}
  </section>;
}
