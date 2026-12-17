import {
  getCodexQuotaWindows, isCodexApiKeyAccount, isCodexChatgptPlanAccount,
  isCodexPendingOAuthAccount, type CodexAccount,
} from '../types/codex';
import { mergeQuotaSnapshot } from '../components/codex/codexPoolCapacity';
import { getCodexAccountQuotaError } from '../utils/codexProxyRuntimeError';
import { isCodexOverviewAccountAbnormal } from '../utils/codexAccountOverview';

type Reset = { id: string; time: number; label: string; remaining: number; account: CodexAccount };

export function deskIdentity(account: CodexAccount) {
  return account.desk_identity_id ?? account.id;
}

function needsAttention(account: CodexAccount) {
  return isCodexPendingOAuthAccount(account) || isCodexOverviewAccountAbnormal(account)
    || !!getCodexAccountQuotaError(account.quota_error);
}

export function summarizeAccounts(accounts: CodexAccount[], now: number, currentId?: string) {
  const groups = new Map<string, CodexAccount[]>();
  let cards = 0;
  for (const account of accounts) {
    if (isCodexChatgptPlanAccount(account)) continue;
    cards++;
    const id = deskIdentity(account);
    const group = groups.get(id);
    if (group) group.push(account);
    else groups.set(id, [account]);
  }
  let available = 0;
  let limited = 0;
  let attention = 0;
  const resets: Reset[] = [];
  const shortcuts: CodexAccount[] = [];
  for (const group of groups.values()) {
    // Keep the quota card's original ID for history and the selected card's ID for actions.
    const account = group.reduce((best, card) => mergeQuotaSnapshot(best, card, now * 1000));
    const usable = group.find(card => !needsAttention(card));
    const selected = group.find(card => card.id === currentId) ?? usable ?? account;
    shortcuts.push(selected === account || !account.quota ? selected
      : { ...selected, quota: account.quota, usage_updated_at: account.usage_updated_at });
    if (!usable) {
      attention++;
      continue;
    }
    if (isCodexApiKeyAccount(account)) continue;
    const windows = getCodexQuotaWindows(account.quota);
    for (const item of windows) {
      if (item.resetTime && item.resetTime > now) {
        resets.push({ id: item.id, time: item.resetTime, label: item.label, remaining: item.percentage, account });
      }
    }
    if (!windows.length || windows.some(item => item.resetTime && item.resetTime <= now)) continue;
    if (windows.every(item => item.percentage > 0)) available++;
    else limited++;
  }
  resets.sort((left, right) => left.time - right.time);
  return { cards, total: groups.size, available, limited, attention, resets, shortcuts };
}
