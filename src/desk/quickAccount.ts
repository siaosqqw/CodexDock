import { invoke } from '@tauri-apps/api/core';
import { confirm } from '@tauri-apps/plugin-dialog';
import { listInstancesForLaunchConfirmation, startInstance, switchInstanceAccount } from '../services/codexInstanceService';
import { showInstanceFloatingCardWindow, type FloatingCardInstanceContext } from '../services/floatingCardService';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { getCodexQuotaWindows, isCodexApiKeyAccount, isCodexPendingOAuthAccount, type CodexAccount } from '../types/codex';
import { resolveCodexAccountDisplayName } from '../utils/codexAccountDisplayName';
import { resolveCodexProviderBindAccountId } from '../utils/codexDeepSeekAccess';
import { getCodexAccountQuotaError } from '../utils/codexProxyRuntimeError';
import { isCodexAccountReauthRequired } from '../utils/codexSwitchAuthFailure';
import { canSwitchCodexFromCard, getRecommendedCodexAccount } from '../utils/floatingCardSelectors';
import { isPrivacyModeEnabledByDefault, maskSensitiveValue } from '../utils/privacy';

export function accountLabel(account: CodexAccount) {
  return maskSensitiveValue(resolveCodexAccountDisplayName(account), isPrivacyModeEnabledByDefault());
}

export function canQuickSwitch(account: CodexAccount) {
  return canSwitchCodexFromCard(account) && !isCodexPendingOAuthAccount(account) && !isCodexAccountReauthRequired(account);
}

export function recommendAccount(accounts: CodexAccount[], currentId?: string) {
  const now = Date.now() / 1000;
  // Keep the current row for the original selector's two-account threshold.
  const eligible = accounts.filter(account => {
    if (account.id === currentId) return true;
    if (!canQuickSwitch(account) || isCodexApiKeyAccount(account) || getCodexAccountQuotaError(account.quota_error)) return false;
    const windows = getCodexQuotaWindows(account.quota);
    return windows.length > 0 && windows.every(item => item.percentage > 0 && (!item.resetTime || item.resetTime > now));
  });
  return getRecommendedCodexAccount(eligible, currentId);
}

export async function switchQuickAccount(account: CodexAccount, target: 'default' | FloatingCardInstanceContext) {
  const instances = await listInstancesForLaunchConfirmation();
  const instance = instances.find(item => target === 'default' ? item.isDefault : item.id === target.instanceId);
  if (!instance) throw new Error('找不到目标实例，请在多实例管理中确认。');
  const launch = target === 'default'
    ? (await invoke<{ codex_launch_on_switch: boolean }>('get_general_config')).codex_launch_on_switch
    : instance.running;
  if (instance.running || launch) {
    const action = instance.running ? (launch ? '重启' : '停止') : '启动';
    const name = instance.isDefault ? '本机官方 Codex' : instance.name;
    const confirmed = await confirm(`将${name}切换到「${accountLabel(account)}」，并${action}该实例。${instance.running ? '请先保存正在进行的工作。' : ''}`, {
      title: '切换账号', kind: 'warning', okLabel: `切换并${action}`, cancelLabel: '取消',
    });
    if (!confirmed) return;
  }
  if (target === 'default') {
    await useCodexAccountStore.getState().switchAccount(account.id, { launchAfterSwitch: launch });
    return;
  }
  const bindAccountId = resolveCodexProviderBindAccountId(account);
  if (launch) await startInstance(instance.id, { pendingSwitch: { bindAccountId } });
  else await switchInstanceAccount(instance.id, bindAccountId);
  const next = { ...target, boundAccountId: account.id };
  await showInstanceFloatingCardWindow(next);
  return next;
}
