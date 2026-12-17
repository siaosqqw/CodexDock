import { invoke } from '@tauri-apps/api/core';
import { refreshCodexApiKeyUsageForAccounts } from '../services/codexApiKeyUsageRefreshService';
import { getCodexAccountGroups, resolveCodexAccountAutoRefreshMinutes } from '../services/codexAccountGroupService';
import { refreshCodexQuotasBatch } from '../services/codexService';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { isCodexApiKeyAccount, isCodexNewApiAccount, isCodexPendingOAuthAccount, type CodexAccount } from '../types/codex';
import { loadAccountRefreshOverrides } from '../utils/currentAccountRefresh';
import { createCodexAutomaticQuotaRefreshPredicate } from '../utils/codexAutoRefreshPlanScope';

function usesProvider(account: CodexAccount) {
  return isCodexApiKeyAccount(account) && !isCodexNewApiAccount(account);
}

const providerReads = new Map<string, Promise<void>>();

export function refreshProviderBalance(account: CodexAccount, manual = true) {
  const pending = providerReads.get(account.id);
  if (pending) return pending;
  const read = refreshCodexApiKeyUsageForAccounts([account], { force: manual }).then(results => {
    const result = results[account.id];
    if (!result && !manual) return;
    if (!result || result.unavailable) throw new Error('当前服务商未配置可用的余额查询方式。');
    if (result.error) throw new Error(result.error);
  }).finally(() => providerReads.delete(account.id));
  providerReads.set(account.id, read);
  return read;
}

export async function refreshDeskQuotas(accounts: CodexAccount[], currentId?: string) {
  // The native batch owns OAuth and New API. Query other providers as one
  // batch so their metadata and the latest account cache are read only once.
  const providers = accounts.filter(usesProvider);
  const current = providers.findIndex(account => account.id === currentId);
  if (current > 0) providers.unshift(...providers.splice(current, 1));
  const [quotas, balances] = await Promise.allSettled([
    useCodexAccountStore.getState().refreshAllQuotas(),
    refreshCodexApiKeyUsageForAccounts(providers, { force: true }),
  ]);
  const errors: string[] = [];
  if (quotas.status === 'rejected') errors.push(String(quotas.reason));
  if (balances.status === 'rejected') errors.push(String(balances.reason));
  else {
    const failed = Object.values(balances.value).filter(item => item.error || item.unavailable);
    if (failed.length) errors.push(failed.length + ' 个供应商余额未更新，请查看账号详情');
  }
  if (errors.length) throw new Error(errors.join('。'));
}

interface RefreshSettings {
  codex_auto_refresh_minutes: number;
  codex_auto_refresh_plan_types: string[];
  codex_hide_relay_quota: boolean;
}

export async function refreshFloatingQuota(account: CodexAccount) {
  if (isCodexPendingOAuthAccount(account) || loadAccountRefreshOverrides()?.codex?.[account.email] === -1) return;
  const config = await invoke<RefreshSettings>('get_general_config');
  if (isCodexNewApiAccount(account) && config.codex_hide_relay_quota) return;
  const provider = usesProvider(account);
  if (!provider && !createCodexAutomaticQuotaRefreshPredicate(config.codex_auto_refresh_plan_types)(account)) return;
  const groups = await getCodexAccountGroups(true);
  const interval = resolveCodexAccountAutoRefreshMinutes(account.id, groups, config.codex_auto_refresh_minutes);
  if (interval <= 0) return;
  // The main window already schedules custom group intervals and the current account.
  const store = useCodexAccountStore.getState();
  if (resolveCodexAccountAutoRefreshMinutes(account.id, groups, -1) > 0 && !provider) return;
  if (store.currentAccount?.id === account.id && !isCodexApiKeyAccount(account)) return;
  if (provider) return refreshProviderBalance(account, false);
  await refreshCodexQuotasBatch([account.id], { respectGroupQuotaRefresh: true, background: true });
  await store.fetchAccounts({ throwOnError: true });
}
