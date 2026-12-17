import { useEffect, useRef } from 'react';
import { isCodexApiKeyAccount, isCodexNewApiAccount } from '../types/codex';
import type { DeskPage } from './navigation';
import { refreshProviderBalance } from './quotaRefresh';
import { invoke } from '@tauri-apps/api/core';
import { syncLanguage } from '../i18n';
import { initLocalTimeZone } from '../utils/localTimeZone';
import { applyReducedMotion } from '../utils/reducedMotion';
import { applyWebviewUiScale, isUiScaleResetKey, isUiScaleZoomInKey, isUiScaleZoomOutKey, stepUiScale, UI_SCALE_DEFAULT } from '../utils/uiScale';
import { recoverLegacyCodexPath } from '../utils/codexPathRecoveryEvents';
import { subscribeTauriEvent } from '../utils/tauriEventListener';
import { ACCOUNTS_CHANGED_EVENT, CURRENT_ACCOUNT_CHANGED_EVENT, createAccountReadQueue, type AccountSyncEventPayload } from '../utils/accountSyncEvents';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { isPrivacyModeEnabledByDefault, maskSensitiveValue } from '../utils/privacy';
import { useGlobalModal } from '../hooks/useGlobalModal';

interface Appearance {
  theme: string;
  theme_color: string;
  reduced_motion_enabled: boolean;
  ui_scale: number;
  language: string;
}

export function useDeskAppearance(floating: boolean) {
  useEffect(() => {
    let request = 0;
    let systemTheme = false;
    let scale = UI_SCALE_DEFAULT;
    let timer: number | undefined;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const applySystemTheme = () => {
      if (systemTheme) document.documentElement.dataset.theme = media.matches ? 'dark' : 'light';
    };
    const load = async () => {
      const sequence = ++request;
      try {
        const config = await invoke<Appearance>('get_general_config');
        if (sequence !== request) return;
        systemTheme = config.theme === 'system';
        if (systemTheme) applySystemTheme();
        else document.documentElement.dataset.theme = config.theme;
        document.documentElement.dataset.themeColor = config.theme_color;
        applyReducedMotion(config.reduced_motion_enabled);
        await syncLanguage(config.language);
        if (sequence !== request) return;
        scale = await applyWebviewUiScale(config.ui_scale);
      } catch (error) {
        console.error('[CodexDock] 无法应用界面设置', error);
      }
    };
    const shortcuts = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key.toLowerCase() === 'r' && !event.shiftKey) {
        event.preventDefault();
        if (event.repeat) return;
        const buttons = document.querySelectorAll<HTMLButtonElement>('.main-wrapper button:is([data-desk-refresh], .btn.btn-secondary.icon-only):enabled');
        Array.from(buttons).find(button => button.getClientRects().length && button.querySelector('svg.lucide-refresh-cw'))?.click();
        return;
      }
      if (!isUiScaleResetKey(event) && !isUiScaleZoomInKey(event) && !isUiScaleZoomOutKey(event)) return;
      event.preventDefault();
      scale = isUiScaleResetKey(event) ? UI_SCALE_DEFAULT : stepUiScale(scale, isUiScaleZoomInKey(event) ? 1 : -1);
      void applyWebviewUiScale(scale).catch(error => console.warn('[CodexDock] 缩放失败', error));
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void invoke('patch_general_config', { updates: { ui_scale: scale } })
          .then(() => window.dispatchEvent(new Event('config-updated')))
          .catch(error => console.warn('[CodexDock] 缩放设置保存失败', error));
      }, 250);
    };
    void initLocalTimeZone();
    void load();
    media.addEventListener('change', applySystemTheme);
    window.addEventListener('config-updated', load);
    if (floating) window.addEventListener('focus', load);
    if (!floating) window.addEventListener('keydown', shortcuts, true);
    return () => {
      request++;
      window.clearTimeout(timer);
      media.removeEventListener('change', applySystemTheme);
      window.removeEventListener('config-updated', load);
      if (floating) window.removeEventListener('focus', load);
      window.removeEventListener('keydown', shortcuts, true);
    };
  }, [floating]);
}

type MissingPath = {
  app: string;
  retry?: Parameters<typeof recoverLegacyCodexPath>[0];
};
type QuotaAlert = {
  platform: string;
  lowest_percentage: number;
  threshold_display: string;
  low_models: string[];
  current_email: string;
  recommended_account_id?: string;
  recommended_email?: string;
};

async function reloadAccounts() {
  const store = useCodexAccountStore.getState();
  await Promise.all([store.fetchAccounts(), store.fetchCurrentAccount()]);
}

export function useDeskRuntime(page: DeskPage, openAccounts: () => void, openQuotaSettings: () => void) {
  const { showModal } = useGlobalModal();
  // One read at startup, on first opening the account suite and when returning
  // to the API service. Lazy page mounts must not race the initial read.
  const lastPage = useRef<DeskPage | undefined>(undefined);
  const openedAccounts = useRef(false);
  useEffect(() => {
    const previous = lastPage.current;
    if (previous === page) return;
    lastPage.current = page;
    if (!previous) void useCodexAccountStore.getState().restoreActiveTakeoverIfNeeded();
    if (!previous || page === 'codex-api-service' || (page === 'codex' && !openedAccounts.current)) {
      void reloadAccounts();
    }
    if (page === 'codex') openedAccounts.current = true;
  }, [page]);

  useEffect(() => {
    let inFlight = false;
    let interval: number | undefined;
    const checkBackup = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { runAutoBackupCycle } = await import('../services/scheduledBackupService');
        await runAutoBackupCycle();
      } catch (error) {
        showModal({ title: '定期备份未全部完成', description: String(error) });
      } finally {
        inFlight = false;
      }
    };
    const startup = window.setTimeout(() => {
      void checkBackup();
      interval = window.setInterval(checkBackup, 60 * 60 * 1000);
    }, 5 * 60 * 1000);
    return () => {
      window.clearTimeout(startup);
      window.clearInterval(interval);
    };
  }, [showModal]);

  useEffect(() => {
    let disposed = false;
    const reload = createAccountReadQueue(async () => {
      if (!disposed) await reloadAccounts();
    });
    const recover = (detail: MissingPath) => {
      if (detail.app === 'codex') recoverLegacyCodexPath(detail.retry);
    };
    const onMissing = (event: Event) => recover((event as CustomEvent<MissingPath>).detail);
    window.addEventListener('app-path-missing', onMissing);
    let refreshingCurrent = false;
    const refreshCurrent = async () => {
      if (refreshingCurrent) return;
      refreshingCurrent = true;
      try {
        const store = useCodexAccountStore.getState();
        await store.fetchCurrentAccount({ throwOnError: true });
        const account = useCodexAccountStore.getState().currentAccount;
        if (!account) throw new Error('当前实例没有绑定账号');
        if (isCodexApiKeyAccount(account)) {
          if (isCodexNewApiAccount(account)) await store.refreshQuota(account.id);
          else await refreshProviderBalance(account);
        } else {
          await invoke('refresh_current_codex_quota');
          await Promise.all([store.fetchAccounts({ throwOnError: true }), store.fetchCurrentAccount({ throwOnError: true })]);
        }
      } catch (error) {
        showModal({ title: '额度刷新失败', description: String(error) });
      } finally {
        refreshingCurrent = false;
      }
    };
    const subscriptions = [
      subscribeTauriEvent<MissingPath>('app:path_missing', ({ payload }) => recover(payload)),
      subscribeTauriEvent<AccountSyncEventPayload>(ACCOUNTS_CHANGED_EVENT, ({ payload }) => {
        if (payload.platformId === 'codex' && ['model-catalog-refresh', 'login-quota-refresh', 'auto_import_from_local'].includes(payload.reason ?? '')) void reload();
      }),
      subscribeTauriEvent<AccountSyncEventPayload>(CURRENT_ACCOUNT_CHANGED_EVENT, ({ payload }) => {
        if (payload.platformId === 'codex' && payload.sourceWindowLabel !== 'main') void reload();
      }),
      subscribeTauriEvent('tray:refresh_quota', refreshCurrent),
      subscribeTauriEvent<QuotaAlert>('quota:alert', ({ payload }) => {
        if (payload.platform !== 'codex') return;
        const privacy = isPrivacyModeEnabledByDefault();
        const target = payload.recommended_account_id;
        const recommended = payload.recommended_email;
        showModal({
          title: 'Codex 额度提醒',
          width: 'md',
          description: [
            `${maskSensitiveValue(payload.current_email, privacy)} 的最低剩余额度为 ${payload.lowest_percentage}%。`,
            `触发周期为 ${payload.low_models.join('、')}。`,
            `提醒阈值为 ${payload.threshold_display.replace('short_cycle', '短周期').replace('weekly', '每周').replace(/<=/g, ' ≤ ')}。`,
          ].join('\n'),
          actions: [
            { label: '稍后处理', variant: 'secondary' },
            { label: '调整预警设置', variant: 'secondary', onClick: openQuotaSettings },
            { label: '查看账号', onClick: openAccounts },
            ...(target && recommended ? [{
              label: `切换到 ${maskSensitiveValue(recommended, privacy)}`,
              onClick: async () => { await useCodexAccountStore.getState().switchAccount(target); },
            }] : []),
          ],
        });
      }),
    ];
    return () => {
      disposed = true;
      window.removeEventListener('app-path-missing', onMissing);
      subscriptions.forEach(stop => stop());
    };
  }, [openAccounts, openQuotaSettings, showModal]);
}
