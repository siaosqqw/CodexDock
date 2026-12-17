import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { useCodexRelayBalanceDisabled } from '../hooks/useCodexRelayBalanceDisabled';
import { useCodexRemoteUsageCache } from '../hooks/useCodexRemoteUsageCache';
import { resolveDashboardCodexBalance } from '../pages/dashboardAccountHelpers';
import { buildCodexAccountPresentation } from '../presentation/platformAccountPresentation';
import { refreshProviderBalance } from './quotaRefresh';
import { listCodexModelProviders, type CodexModelProvider } from '../services/codexModelProviderService';
import { formatModelProviderUsageMoney, presentNewApiQuota } from '../services/modelProviderUsageService';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import {
  isCodexApiKeyAccount, isCodexChatCompletionsApiKeyAccount, isCodexNewApiAccount,
  isCodexPendingOAuthAccount, type CodexAccount,
} from '../types/codex';
import { getCodexAccountQuotaError } from '../utils/codexProxyRuntimeError';

export function QuickQuota({ account, minimal = false }: { account: CodexAccount; minimal?: boolean }) {
  const { t } = useTranslation();
  const disabled = useCodexRelayBalanceDisabled();
  const cache = useCodexRemoteUsageCache();
  const [providers, setProviders] = useState<CodexModelProvider[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const bridge = isCodexChatCompletionsApiKeyAccount(account);
  const providerUsage = isCodexApiKeyAccount(account) && !isCodexNewApiAccount(account);
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    void listCodexModelProviders().then(value => { if (live) setProviders(value); })
      .catch(reason => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [bridge]);

  if (isCodexPendingOAuthAccount(account)) return <p>等待完成授权</p>;
  const { visible, usage } = resolveDashboardCodexBalance(account, disabled, providers, cache[account.id]);
  if (!visible) return <p className="desk-quota-hint">{error || '未启用余额查询'}</p>;
  const refresh = async () => {
    setBusy(true);
    setError(undefined);
    try {
      if (providerUsage) {
        await refreshProviderBalance(account);
      } else {
        await useCodexAccountStore.getState().refreshQuota(account.id);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };
  const summary = usage?.summary;
  const metrics = providerUsage ? [] : buildCodexAccountPresentation(account, t).quotaItems;
  const balance = summary?.mode === 'new_api' ? presentNewApiQuota(summary, '不限量', '暂无数据') : null;
  const warning = usage?.error || usage?.unavailable || getCodexAccountQuotaError(account.quota_error);
  return <div className="desk-quick-quota">
    <div className="desk-float-quotas">
      {providerUsage ? <>
        <div className="desk-float-quota">
          <div>API 余额<b>{balance?.text ?? (summary?.quotaUnlimited ? '不限量' : summary
            ? formatModelProviderUsageMoney(summary.remaining ?? summary.balance ?? summary.quotaRemaining, summary.unit)
            : '暂无数据')}</b></div>
          {!minimal && balance?.expiresAt && balance.expiresAt > 0
            ? <small>到期 {new Date(balance.expiresAt * 1000).toLocaleDateString('zh-CN')}</small> : null}
        </div>
        {!minimal && summary?.todayRequests != null && <div className="desk-float-quota"><div>今日请求<b>{summary.todayRequests}</b></div></div>}
      </> : metrics.length ? metrics.slice(0, minimal ? 2 : 4).map(item =>
        <div className="desk-float-quota" key={item.key} title={item.hintText}>
          <div>{item.label === 'Weekly' ? '每周' : item.label}<b>{item.valueText}</b></div>
          {item.showProgress !== false && <progress value={item.percentage} max={100} />}
          {!minimal && item.resetText && <small>{item.resetText}</small>}
        </div>) : <span className="desk-quota-hint">暂无额度数据</span>}
    </div>
    {!minimal && <button title="刷新此账号额度" aria-label="刷新此账号额度" disabled={busy} onClick={refresh}>
      <RefreshCw className={busy ? 'loading-spinner' : ''} />
    </button>}
    {(error || warning) && <span className="desk-quota-hint" role="alert">{error || (summary ? '余额刷新失败，显示上次记录' : '额度查询失败')}</span>}
  </div>;
}
