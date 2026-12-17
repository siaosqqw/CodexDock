import { isCodexApiKeyAccount, isCodexChatgptPlanAccount, isCodexNewApiAccount, isCodexPendingOAuthAccount, type CodexAccount } from '../../types/codex';
import type { CodexRefreshItem } from '../../services/codexService';

export type RefreshTask = 'quota' | 'auth' | 'service' | { groupId: string };

export function canRefreshMember(account: CodexAccount) {
  return !isCodexApiKeyAccount(account) || isCodexNewApiAccount(account);
}

// Re-evaluate the same visible selection for retries. A linked official
// endpoint in the pool must never trigger a refresh of the local credential.
export function visibleRefreshAccounts(
  accounts: readonly CodexAccount[], selected: ReadonlySet<string>, hideRelayQuota: boolean,
  pool?: { rows: ReadonlyMap<string, { activeEndpoints: string[] }>; official?: Readonly<Record<string, string>> },
) {
  const eligible = new Map<string, CodexAccount>();
  for (const account of accounts) {
    const id = account.id;
    if (selected.size && !selected.has(id)) continue;
    if (isCodexChatgptPlanAccount(account) || isCodexPendingOAuthAccount(account)) continue;
    if (pool && (!pool.rows.get(id)?.activeEndpoints.includes(id) || pool.official?.[id])) continue;
    if (!canRefreshMember(account) && (pool || account.api_credential_kind !== 'workbuddy_acp')) continue;
    if (hideRelayQuota && isCodexNewApiAccount(account)) continue;
    eligible.set(id, account);
  }
  return eligible;
}

export function accountRefreshScope(
  task: RefreshTask | undefined, accounts: ReadonlyMap<string, CodexAccount>,
  groups: readonly { id: string; accountIds: string[] }[],
  service: { accountIds: string[]; pausedAccountIds?: string[] | null; officialAccountBindings?: Record<string, string> } | null,
) {
  if (typeof task !== 'object' && task !== 'service') return accounts;
  const members = task === 'service' ? service?.accountIds : groups.find(group => group.id === task.groupId)?.accountIds;
  const paused = new Set(task === 'service' ? service?.pausedAccountIds : undefined);
  return new Set(members?.filter(id => {
    const account = accounts.get(id);
    return account && !paused.has(id) && !(task === 'service' && service?.officialAccountBindings?.[id])
      && canRefreshMember(account);
  }));
}

export function failedRefreshIds(items: CodexRefreshItem[]) {
  return items.filter(item => item.status === 'failed').map(item => item.accountId);
}

// A member can be paused or leave the pool between the report and the retry.
export function planRefreshRetry(items: CodexRefreshItem[], eligible: Pick<ReadonlySet<string>, 'has'>) {
  const ids: string[] = [];
  const skipped: CodexRefreshItem[] = [];
  for (const accountId of failedRefreshIds(items)) {
    if (eligible.has(accountId)) ids.push(accountId);
    else skipped.push({ accountId, status: 'skipped', reason: '账号已不在本次可刷新范围内' });
  }
  return { ids, skipped };
}

export function mergeRefreshRetry(previous: CodexRefreshItem[], results: CodexRefreshItem[]) {
  const updated = new Map(results.map(item => [item.accountId, item]));
  return previous.map(item => item.status === 'failed' ? updated.get(item.accountId) ?? item : item);
}
