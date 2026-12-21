import type { CodexAccount } from '../types/codex';
import { poolIdentity, mergeQuotaSnapshot } from '../components/codex/codexPoolCapacity';
import type { Account } from '../types/account';
import type { WorkbuddyAccount } from '../types/workbuddy';
import type { CodexLocalAccessCollection } from '../types/codexLocalAccess';
import { isCodexApiServiceAcpMember } from '../utils/codexApiServiceAccountView';
import { summarizeCodexQuotaPool } from '../utils/codexQuotaPool';
import { getWorkbuddyCredits } from '../utils/workbuddyCredits';
import {
  formatAntigravityAvailableCredits,
  getAntigravityModelQuotaDisplayItems,
  getAntigravityQuotaDisplayItems,
} from './platformAccountPresentation';

export interface AcpQuotaPool {
  platform: 'antigravity' | 'workbuddy';
  count: number;
  credits: number | null;
  reported: number;
  windows: { key: string; label: string; average: number; count: number }[];
}

export function serviceQuotaPools(
  collection: Pick<CodexLocalAccessCollection, 'accountIds' | 'pausedAccountIds' | 'officialAccountBindings'> | null,
  context: NonNullable<Parameters<typeof summarizeCodexQuotaPool>[1]>,
  _antigravity: readonly Account[],
  _workbuddy: readonly WorkbuddyAccount[],
  identityIds?: Record<string, string>,
) {
  // ACP picker rows use the API-key shape, but their balances live on the platform accounts.
  const ids = new Set(collection?.accountIds);
  const selected = new Map<string, CodexAccount>();
  const now = Date.now();
  for (const account of context.sourceAccounts) {
    if (!ids.has(account.id) || isCodexApiServiceAcpMember(account.id)) continue;
    const identity = poolIdentity(account, collection?.officialAccountBindings, identityIds);
    const previous = selected.get(identity);
    selected.set(identity, previous ? mergeQuotaSnapshot(previous, account, now) : account);
  }
  const codexMembers = [...selected.values()];
  return {
    ...summarizeCodexQuotaPool(codexMembers, context),
    codexMembers,
    // CodexDock does not expose third-party ACP providers in the Codex API service.
    platforms: [] as AcpQuotaPool[],
  };
}

export function acpQuotaPools(
  collection: Pick<CodexLocalAccessCollection, 'accountIds' | 'pausedAccountIds'> | null,
  antigravity: readonly Account[],
  workbuddy: readonly WorkbuddyAccount[],
): AcpQuotaPool[] {
  const ids = new Set(collection?.accountIds);
  for (const id of collection?.pausedAccountIds ?? []) ids.delete(id);
  const results: AcpQuotaPool[] = [];
  for (const platform of ['antigravity', 'workbuddy'] as const) {
    const prefix = platform + '-oauth:';
    const count = [...ids].filter(id => id.startsWith(prefix)).length;
    if (!count) continue;
    const credits: number[] = [];
    const windows = new Map<string, { label: string; sum: number; count: number }>();
    if (platform === 'workbuddy') {
      for (const account of workbuddy) {
        if (!ids.has(prefix + account.id) || account.quota_query_last_error) continue;
        const { left } = getWorkbuddyCredits(account);
        if (left !== null) credits.push(left);
      }
    } else {
      for (const account of antigravity) {
        if (!ids.has(prefix + account.id) || account.disabled || account.pending_oauth || account.quota?.quota_data_stale) continue;
        const amount = formatAntigravityAvailableCredits(account);
        if (amount) credits.push(Number(amount));
        const summary = getAntigravityQuotaDisplayItems(account, [], { inferLegacyWindows: false });
        for (const item of summary.length ? summary : getAntigravityModelQuotaDisplayItems(account)) {
          if (item.stale || !Number.isFinite(item.percentage)) continue;
          const value = windows.get(item.key) ?? { label: item.label, sum: 0, count: 0 };
          value.sum += item.percentage;
          value.count++;
          windows.set(item.key, value);
        }
      }
    }
    results.push({
      platform, count, reported: credits.length,
      credits: credits.length ? credits.reduce((sum, n) => sum + n, 0) : null,
      windows: [...windows].map(([key, item]) => ({
        key, label: item.label, average: Math.round(item.sum / item.count), count: item.count,
      })),
    });
  }
  return results;
}
