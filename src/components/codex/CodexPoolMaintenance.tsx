import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, ShieldCheck } from 'lucide-react';
import type { CodexLocalAccessState } from '../../types/codexLocalAccess';
import { requestCodexOpenAddAccount } from '../../utils/codexAddAccountRequest';
import { resolveCodexAccountDisplayName } from '../../utils/codexAccountDisplayName';
import { CodexRefreshReport, useCodexRefreshReport } from './CodexRefreshReport';
import { useCodexAccountStore } from '../../stores/useCodexAccountStore';
import type { OverloadMember } from './codexOverloadPoolModel';
import { poolMaintenance } from './codexServiceOverviewModel';

export function usePoolMaintenance(reloadState: () => Promise<CodexLocalAccessState | null>) {
  return useCodexRefreshReport(async () => {
    const [state] = await Promise.all([reloadState(), useCodexAccountStore.getState().fetchAccounts({ throwOnError: true })]);
    if (!state) throw new Error('本机状态已变化，请重新核对。');
  }, true);
}

export function usePoolMaintenancePlan(rows: OverloadMember[], displaying: boolean) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!displaying) return;
    const timer = window.setInterval(() => setTick(value => value + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [displaying]);
  return useMemo(() => {
    const now = Date.now();
    return { ...poolMaintenance(rows, now), now };
  }, [rows, tick, displaying]);
}

interface Props {
  rows: OverloadMember[];
  maintenance: ReturnType<typeof usePoolMaintenance>;
  maskAccountText: (text: string) => string;
  busy: boolean;
  displaying: boolean;
}

export function CodexPoolMaintenance({ rows, busy, maskAccountText, displaying, maintenance }: Props) {
  const { issues, refreshIds, checkIds } = usePoolMaintenancePlan(rows, displaying && rows.length > 0);
  const { pending, run } = maintenance;
  const disabled = busy || !!pending;
  const accounts = useMemo(() => new Map(rows.flatMap(row =>
    row.channels.map(({ endpoint }) => [endpoint.id, endpoint] as const))), [rows]);
  return <>
    {refreshIds.length > 0 && <button type="button" className="btn btn-secondary btn-sm" disabled={disabled}
      title="只刷新所选账号中已用尽且预计 1 小时内重置的额度"
      onClick={() => void run('quota', refreshIds)}><RefreshCw size={14} />
      {pending === 'quota' ? '刷新中…' : '刷新临近重置额度（' + refreshIds.length + '）'}</button>}
    {checkIds.length > 0 && <button type="button" className="btn btn-secondary btn-sm" disabled={disabled}
      title="用额度查询检查所选 Codex OAuth 账号的授权，遵守分组刷新设置，不发起对话"
      onClick={() => void run('auth', checkIds)}><ShieldCheck size={14} />
      {pending === 'auth' ? '核验中…' : '检查授权（' + checkIds.length + '）'}</button>}
    <CodexRefreshReport batch={maintenance} disabled={busy} eligible={new Set(maintenance.result?.task === 'quota' ? refreshIds : checkIds)}
      label={id => {
        const account = accounts.get(id);
        return account && maskAccountText(resolveCodexAccountDisplayName(account));
      }} />
    {issues.length > 0 && <details className="dock-selected-auth">
      <summary>授权异常（{issues.length}）</summary>
      <ul>
        {issues.map(({ endpoint, authHint, paused }) => (
          <li key={endpoint.id}><strong>{maskAccountText(resolveCodexAccountDisplayName(endpoint))}{paused && ' · 已暂停'}</strong>
            {authHint ? <span>{authHint}</span> :
              <button type="button" className="btn btn-secondary btn-sm" disabled={disabled}
                onClick={() => requestCodexOpenAddAccount({ targetAccountId: endpoint.id, tab: 'oauth' })}>重新授权</button>}
          </li>
        ))}
      </ul>
    </details>}
  </>;
}
