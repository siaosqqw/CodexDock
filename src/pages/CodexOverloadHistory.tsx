import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { queryCodexOverloadAttempts, queryCodexOverloadCounts, type CodexOverloadAttempt } from '../services/codexLocalAccessService';
import { formatRequestDiagnosticError } from '../utils/codexRequestDiagnostics';
import { scrollElementIntoView } from '../utils/reducedMotion';
import { isMainWindowContentVisible, subscribeMainWindowContentVisibility } from '../utils/mainWindowContentVisibility';

const PAGE_SIZE = 50;
const POLL_INTERVAL_MS = 5_000;

export function formatOverloadSwitchReason(reason: string) {
  switch (reason) {
    case 'overload': return '上游满载';
    case 'limited': return '临时限流';
    case 'quota': return '额度耗尽';
    case 'timeout': return '上游超时';
    case 'network': return '网络失败';
    case 'authorization': return '鉴权失败';
    case 'upstream': return '上游错误';
    default: return reason;
  }
}

function startVisibleOverloadPolling(
  load: () => Promise<void>,
  inFlight: { current: Promise<void> | null },
) {
  let stopped = false;
  let refreshPending = false;
  let timer: number | undefined;

  const poll = (refreshWhenReady: boolean) => {
    if (stopped || !isMainWindowContentVisible()) return;
    if (inFlight.current) {
      if (refreshWhenReady && !refreshPending) {
        refreshPending = true;
        void inFlight.current.then(() => {
          refreshPending = false;
          poll(true);
        });
      }
      return;
    }

    // Keep the native request in flight across effect changes until it settles.
    const finish = () => { inFlight.current = null; };
    inFlight.current = load().then(finish, finish);
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };

  const syncVisibility = () => {
    if (!isMainWindowContentVisible()) {
      clearTimer();
    } else if (timer === undefined) {
      timer = window.setInterval(() => poll(false), POLL_INTERVAL_MS);
      poll(true);
    }
  };

  const unsubscribe = subscribeMainWindowContentVisibility(syncVisibility);
  syncVisibility();
  return () => {
    stopped = true;
    clearTimer();
    unsubscribe();
  };
}

export function useCodexOverloadCounts(startAt: number, endAt: number, visible: boolean) {
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  const [error, setError] = useState(false);
  const inFlight = useRef<Promise<void> | null>(null);
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    setCounts(null);
    setError(false);
    const stop = startVisibleOverloadPolling(async () => {
      try {
        const value = await queryCodexOverloadCounts(startAt, endAt);
        if (!disposed) { setCounts(value); setError(false); }
      } catch {
        if (!disposed) setError(true);
      }
    }, inFlight);
    return () => { disposed = true; stop(); };
  }, [startAt, endAt, visible]);
  return { counts, error };
}

export function CodexOverloadHistory({ accountId, accountName, accountDisplayNames, maskAccountText, startAt, endAt, onClose }: {
  accountDisplayNames: ReadonlyMap<string, string>;
  maskAccountText: (value: string) => string;
  accountId: string; accountName: string; startAt: number; endAt: number; onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState<Array<CodexOverloadAttempt | undefined>>([undefined]);
  const [attempts, setAttempts] = useState<CodexOverloadAttempt[] | null>(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const section = useRef<HTMLElement>(null);
  useEffect(() => { scrollElementIntoView(section.current, { block: 'start' }); }, [accountId]);

  const label = (id: string) => {
    if (id === accountId) return accountName;
    const name = accountDisplayNames.get(id);
    return name ? maskAccountText(name) : '已移除账号';
  };
  const before = page[page.length - 1];
  const inFlight = useRef<Promise<void> | null>(null);

  useEffect(() => {
    let disposed = false;
    setAttempts(null);
    setError('');
    const stop = startVisibleOverloadPolling(async () => {
      try {
        const rows = await queryCodexOverloadAttempts(accountId, startAt, endAt, before);
        if (!disposed) { setAttempts(rows); setError(''); }
      } catch (cause) {
        if (!disposed) setError(formatRequestDiagnosticError(cause, t));
      }
    }, inFlight);
    return () => { disposed = true; stop(); };
  }, [accountId, startAt, endAt, before, refresh, t]);

  return <section ref={section} className="codex-api-service-panel">
    <div className="codex-api-service-panel-head">
      <h2>{t('codex.overload.history')} · {accountName}</h2>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>{t('common.close')}</button>
    </div>
    <p className="codex-request-diagnostics-hint">{t('codex.overload.countHint')}</p>
    {error && <p role="alert">{error} <button type="button" className="btn btn-secondary btn-sm"
      onClick={() => setRefresh((value) => value + 1)}>{t('common.retry')}</button></p>}
    {!attempts && !error && <p role="status">{t('common.loading')}</p>}
    {attempts?.length === 0 && <p>{t('codex.overload.empty')}</p>}
    {!!attempts?.length && <div className="codex-api-service-config-list">
      {attempts.slice(0, PAGE_SIZE).map((attempt) => {
        const outcome = attempt.outcome === 'recovered'
          ? (attempt.finalAccountId === attempt.accountId ? 'sameAccount' : 'otherAccount')
          : (attempt.outcome ?? 'pending');
        return <div key={attempt.id} className="codex-api-service-account-meta codex-overload-attempt">
          <time dateTime={new Date(attempt.timestamp).toISOString()}>{new Date(attempt.timestamp).toLocaleString(i18n.language)}</time>
          <code>{attempt.model}</code>
          <span>{t('codex.overload.attempt', { number: attempt.sequence })}</span>
          {attempt.nextAccountId && <span className="dock-overload-route">
            {label(attempt.accountId)} → {label(attempt.nextAccountId)}
            {attempt.switchMs != null && <> · 切换 {attempt.switchMs} ms</>}
            {attempt.switchReason && <> · 原因 {formatOverloadSwitchReason(attempt.switchReason)}</>}
            {attempt.switchStatus != null && <> · HTTP {attempt.switchStatus}</>}
          </span>}
          <span className="dock-overload-route">{t(`codex.overload.${outcome}`)}
            {attempt.finalAccountId && attempt.finalAccountId !== attempt.nextAccountId &&
              attempt.finalAccountId !== attempt.accountId && <> · 最终账号 {label(attempt.finalAccountId)}</>}
          </span>
          <code title={attempt.requestId}>{attempt.requestId}</code>
        </div>;
      })}
      <div className="codex-api-service-head-actions">
        <button type="button" className="btn btn-secondary btn-sm" disabled={page.length < 2}
          onClick={() => setPage((value) => value.slice(0, -1))}>{t('pagination.prev')}</button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={attempts.length <= PAGE_SIZE}
          onClick={() => setPage((value) => [...value, attempts[PAGE_SIZE - 1]])}>{t('pagination.next')}</button>
      </div>
    </div>}
  </section>;
}
