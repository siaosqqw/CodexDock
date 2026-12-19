import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { refreshCodexQuotasBatch } from '../services/codexService';
import { refreshCodexApiKeyUsageForAccounts } from '../services/codexApiKeyUsageRefreshService';
import {
  getCodexAccountGroups,
  getCodexCustomQuotaRefreshAccountIdsByMinutes,
  getCodexInheritPlatformQuotaRefreshAccountIds,
  resolveCodexAccountAutoRefreshMinutes,
} from '../services/codexAccountGroupService';
import { createAutoRefreshScheduler, type AutoRefreshSchedulerTask } from '../utils/autoRefreshScheduler';
import { createCodexAutomaticQuotaRefreshPredicate } from '../utils/codexAutoRefreshPlanScope';
import { hydrateDurableUiSettings } from '../utils/durableUiSettings';
import {
  CURRENT_ACCOUNT_REFRESH_PREFERENCES_CHANGED_EVENT,
  getAccountRefreshMinutes,
  loadCurrentAccountRefreshMinutesMap,
} from '../utils/currentAccountRefresh';

interface RefreshConfig {
  codex_auto_refresh_minutes: number;
  codex_auto_refresh_plan_types?: string[];
}

async function refreshTasks(): Promise<AutoRefreshSchedulerTask[]> {
  const [config, groups, custom] = await Promise.all([
    invoke<RefreshConfig>('get_general_config'),
    getCodexAccountGroups(),
    getCodexCustomQuotaRefreshAccountIdsByMinutes(),
  ]);
  try {
    await hydrateDurableUiSettings();
  } catch (error) {
    console.warn('[CodexDock] 界面设置恢复失败，继续配置自动刷新', error);
  }
  const eligible = createCodexAutomaticQuotaRefreshPredicate(config.codex_auto_refresh_plan_types);
  const tasks: AutoRefreshSchedulerTask[] = [];
  function schedule(key: string, minutes: number, refresh: () => Promise<void>) {
    if (minutes <= 0) return;
    tasks.push({
      key, label: key, intervalMs: minutes * 60_000,
      run: async () => {
        try {
          await refresh();
        } catch (error) {
          console.error('[CodexDock] 额度刷新失败', key, error);
        } finally {
          const store = useCodexAccountStore.getState();
          await store.fetchAccounts();
          await store.fetchCurrentAccount();
        }
      },
    });
  }

  if (config.codex_auto_refresh_minutes > 0) {
    schedule('full:codex', config.codex_auto_refresh_minutes, async () => {
      const { accounts } = useCodexAccountStore.getState();
      const inherited = await getCodexInheritPlatformQuotaRefreshAccountIds(
        accounts.filter(eligible).map((account) => account.id),
      );
      try {
        if (inherited.length) {
          await refreshCodexQuotasBatch(inherited, { respectGroupQuotaRefresh: true, background: true });
        }
      } finally {
        await refreshCodexApiKeyUsageForAccounts(accounts);
      }
    });
    const { currentAccount } = useCodexAccountStore.getState();
    if (currentAccount) {
      const minutes = getAccountRefreshMinutes('codex', currentAccount.email, loadCurrentAccountRefreshMinutesMap().codex);
      const interval = resolveCodexAccountAutoRefreshMinutes(currentAccount.id, groups, minutes);
      // Custom groups already have their own timer, which includes the active account.
      if (!eligible(currentAccount) || !custom.get(interval)?.includes(currentAccount.id)) {
        schedule('current:codex', interval, async () => {
          const active = useCodexAccountStore.getState().currentAccount;
          if (active?.id !== currentAccount.id) return;
          try {
            await invoke('refresh_current_codex_quota', { background: true });
          } finally {
            await refreshCodexApiKeyUsageForAccounts([active]);
          }
        });
      }
    }
  }
  // Group schedules are independent of the global interval and respect plan filters.
  for (const [minutes, ids] of custom) {
    const members = new Set(ids);
    schedule(`full:codex-group:${minutes}`, minutes, async () => {
      const selected = useCodexAccountStore.getState().accounts
        .filter((account) => members.has(account.id) && eligible(account))
        .map((account) => account.id);
      if (selected.length) {
        await refreshCodexQuotasBatch(selected, { respectGroupQuotaRefresh: false, background: true });
      }
    });
  }
  return tasks;
}

export function useAutoRefresh() {
  const currentId = useCodexAccountStore((state) => state.currentAccount?.id);
  useEffect(() => {
    let revision = 0;
    const scheduler = createAutoRefreshScheduler([]);
    const configure = () => {
      const requested = ++revision;
      void refreshTasks().then((tasks) => {
        if (requested !== revision) return;
        scheduler.replaceTasks(tasks);
        scheduler.start();
      }).catch((error) => {
        if (requested !== revision) return;
        scheduler.replaceTasks([]);
        console.error('[CodexDock] 无法读取自动刷新设置', error);
      });
    };
    configure();
    window.addEventListener('config-updated', configure);
    window.addEventListener(CURRENT_ACCOUNT_REFRESH_PREFERENCES_CHANGED_EVENT, configure);
    return () => {
      revision++;
      scheduler.stop();
      window.removeEventListener('config-updated', configure);
      window.removeEventListener(CURRENT_ACCOUNT_REFRESH_PREFERENCES_CHANGED_EVENT, configure);
    };
  }, [currentId]);
}
