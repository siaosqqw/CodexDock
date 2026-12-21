import { getCodexMonthlyCreditUsage, getCodexQuotaWindows, isCodexApiKeyAccount,
  isCodexChatgptPlanAccount, isCodexPendingOAuthAccount, type CodexAccount, type CodexQuota } from '../../types/codex';
import type { CodexLocalAccessAccountHealth, CodexLocalAccessCollection, CodexLocalAccessQuotaFloors,
  CodexLocalAccessState, CodexOverloadPoolEntry } from '../../types/codexLocalAccess';
import { getCodexServiceEndpoint, getCodexServiceSourceId } from '../../utils/chatgptPlanOverview';
import { getPathValue, isRecord } from '../../utils/dataExtract';
import { isBlockingCodexAccountQuotaError } from '../../utils/codexQuotaError';
import { isCodexApiServiceAuthRejected, isCodexApiUsableReauthNotice } from '../../utils/codexSwitchAuthFailure';

type Policy = Pick<CodexLocalAccessCollection, 'pausedAccountIds' | 'officialAccountBindings' | 'officialAccountSourceIds' | 'accountQuotaFloors'>;
export interface PoolHealth extends Policy {
  healthByAccountId: ReadonlyMap<string, CodexLocalAccessAccountHealth>;
  identityIds?: Record<string, string>;
  serviceMembers?: CodexLocalAccessState['serviceMembers'];
  quotaReserveStatus?: CodexLocalAccessState['quotaReserveStatus'];
}

type CapacityState = Pick<CodexLocalAccessState, 'accountHealth' | 'serviceMembers' | 'overloadPool' | 'quotaReserveStatus'> & {
  collection: (Policy & Pick<CodexLocalAccessCollection, 'accountIds'>) | null;
};

function hasWindow(quota: CodexQuota, period: 'hourly' | 'weekly') {
  return (quota.hourly_window_present == null && quota.weekly_window_present == null)
    || quota[`${period}_window_present`] === true;
}

function isWorkspaceQuota(raw: unknown) {
  return isRecord(raw) && (raw.plan_type === 'team' || raw.plan_type === 'business');
}

function workspaceLimitReached(raw: unknown) {
  return isWorkspaceQuota(raw) && (getPathValue(raw, ['spend_control', 'reached']) === true
    || getPathValue(raw, ['credits', 'overage_limit_reached']) === true);
}

// Several updates may land in the same second. Keep the stricter current
// observation per window, with its own reset and duration, on a view-only copy.
export function mergeQuotaSnapshot(previous: CodexAccount, card: CodexAccount, now: number): CodexAccount {
  if (!card.quota) return previous;
  if (!previous.quota) return card;
  const at = card.usage_updated_at ?? null;
  const last = previous.usage_updated_at ?? null;
  if (at !== last) return at != null && (last == null || at > last) ? card : previous;
  const a = previous.quota;
  const b = card.quota;
  // Keep an explicit spending limit together with its workspace's credit evidence.
  const aLimited = workspaceLimitReached(a.raw_data);
  const bLimited = workspaceLimitReached(b.raw_data);
  const base = aLimited !== bLimited ? (aLimited ? previous : card) : previous.id < card.id ? previous : card;
  const quota = { ...(base === previous ? a : b) };
  for (const period of ['hourly', 'weekly'] as const) {
    const remaining = `${period}_percentage` as const;
    const reset = `${period}_reset_time` as const;
    const duration = `${period}_window_minutes` as const;
    const present = `${period}_window_present` as const;
    const active = (q: CodexQuota) => hasWindow(q, period) && (!q[reset] || q[reset] * 1000 > now);
    const chosen = active(a) !== active(b) ? (active(a) ? a : b)
      : hasWindow(a, period) !== hasWindow(b, period) ? (hasWindow(a, period) ? a : b)
      : a[remaining] !== b[remaining] ? (a[remaining] < b[remaining] ? a : b)
      : (a[reset] || Infinity) >= (b[reset] || Infinity) ? a : b;
    quota[remaining] = chosen[remaining];
    quota[reset] = chosen[reset];
    quota[duration] = chosen[duration];
    quota[present] = hasWindow(chosen, period);
  }
  return { ...base, quota };
}

function hasUsableCredits(quota: CodexQuota) {
  const raw = quota.raw_data;
  if (workspaceLimitReached(raw)) return false;
  const credits = isRecord(raw) && isRecord(raw.credits) ? raw.credits : undefined;
  const usage = getCodexMonthlyCreditUsage(quota);
  if (usage?.unlimited || (usage?.remaining ?? 0) > 0 || (usage?.remainingPercent ?? 0) > 0) return true;
  if (!isWorkspaceQuota(raw) || !credits || credits.balance != null || credits.remaining != null) return false;
  return credits.has_credits === true || (credits.has_credits == null
    && getPathValue(raw, ['ambient_usage', 'default', 'source', 'kind']) === 'credits');
}

export function poolIdentity(account: CodexAccount, bindings?: Policy['officialAccountBindings'], identityIds?: PoolHealth['identityIds']) {
  const id = account.id;
  if (bindings?.[id] || isCodexChatgptPlanAccount(account)) return id;
  const representative = identityIds ? identityIds[id] : account.desk_identity_id;
  return representative && !bindings?.[representative] ? representative : id;
}

// Keep endpoint-specific authorization, pauses and Key grants. Only genuinely
// shared evidence (quota, floors and overload) follows the confirmed identity.
export function poolHealthIndex(accounts: readonly CodexAccount[], entries: readonly CodexOverloadPoolEntry[],
  now: number, state?: PoolHealth) {
  const members = new Map(state?.serviceMembers?.map(member => [member.accountId, member]));
  const pausedIds = new Set(state?.pausedAccountIds);
  const identities = new Map<string, string>();
  const snapshots = new Map<string, CodexAccount>();
  const floors = new Map<string, CodexLocalAccessQuotaFloors>();
  const sizes = new Map<string, number>();
  const reserve = state?.quotaReserveStatus;
  const sharedReserveIds = new Set(reserve?.blocked ? reserve.sharedAccountIds : undefined);
  let reservedIdentity: string | undefined;
  for (const account of accounts) {
    const id = account.id;
    const member = members.get(id);
    const source = member?.sourceAccountId ?? state?.officialAccountSourceIds?.[id] ?? getCodexServiceSourceId(account);
    if (source !== id || member?.mode === 'official' || state?.officialAccountBindings?.[id] || isCodexChatgptPlanAccount(account)) {
      identities.set(id, source);
      continue;
    }
    const identity = poolIdentity(account, state?.officialAccountBindings, state?.identityIds);
    identities.set(id, identity);
    sizes.set(identity, (sizes.get(identity) ?? 0) + 1);
    if (isCodexApiKeyAccount(account)) continue;
    if (reserve?.blocked && reserve.accountId === id) reservedIdentity = identity;
    const previous = snapshots.get(identity);
    if (account.quota) snapshots.set(identity, previous ? mergeQuotaSnapshot(previous, account, now) : account);
    const configured = state?.accountQuotaFloors?.[id];
    if (!configured) continue;
    const active = floors.get(identity);
    floors.set(identity, {
      hourlyPercent: Math.max(active?.hourlyPercent ?? 0, configured.hourlyPercent ?? 0) || null,
      weeklyPercent: Math.max(active?.weeklyPercent ?? 0, configured.weeklyPercent ?? 0) || null,
    });
  }
  const identityOf = (id: string) => identities.get(id) ?? state?.identityIds?.[id] ?? members.get(id)?.sourceAccountId ?? id;
  const overloads = new Map(entries.map(entry => [identityOf(entry.accountId), entry]));
  const read = (endpoint: CodexAccount) => {
    const id = endpoint.id;
    const member = members.get(id);
    const bound = member?.mode === 'official' || Boolean(state?.officialAccountBindings?.[id]) || isCodexChatgptPlanAccount(endpoint);
    const identity = identityOf(id);
    const health = state?.healthByAccountId.get(id);
    const paused = member?.paused ?? pausedIds.has(id);
    const entry = overloads.get(identity);
    const blocked = health?.schedulerAvailable === false && health.schedulerReason === 'reauthorization_required';
    const credentials = getCodexServiceEndpoint(endpoint);
    const auth = blocked || endpoint.service_source_issue === 'auth'
      || (!bound && (isCodexPendingOAuthAccount(credentials) || isCodexApiServiceAuthRejected(credentials)
        || (credentials.requires_reauth === true && !isCodexApiUsableReauthNotice(credentials, Math.floor(now / 1000)))));
    const quotas = health?.cooldowns.filter(item => item.reason === 'quota_exhausted'
      && (item.nextRetryAt === 0 || item.nextRetryAt > now)) ?? [];
    const floor = !bound ? floors.get(identity) : undefined;
    const quota = !bound ? snapshots.get(identity)?.quota : undefined;
    const canSpend = quota && hasUsableCredits(quota);
    let reserved = !bound && (identity === reservedIdentity || sharedReserveIds.has(id));
    let exhausted = endpoint.service_source_issue === 'quota';
    let nextReset = Infinity;
    const quotaResets: Array<number | undefined> = [];
    if (quota) for (const window of getCodexQuotaWindows(quota)) {
      const short = window.id === 'primary';
      if (!hasWindow(quota, short ? 'hourly' : 'weekly')) continue;
      const remaining = short ? quota.hourly_percentage : quota.weekly_percentage;
      const minimum = short ? floor?.hourlyPercent : floor?.weeklyPercent;
      const empty = remaining === 0 && !canSpend;
      const atFloor = remaining >= 0 && minimum != null && remaining <= minimum;
      if (!empty && !atFloor) continue;
      const reset = window.resetTime && window.resetTime * 1000;
      quotaResets.push(reset);
      if (reset && reset <= now) continue;
      if (empty) exhausted = true;
      if (atFloor) reserved = true;
      if (reset) nextReset = Math.min(nextReset, reset);
    }
    // A model-specific cooldown or a missing health snapshot does not rule out a real trial.
    const quotaBlocked = reserved || exhausted || quotas.some(item => item.modelId === '*');
    const trialBlocked = Boolean(entry && !entry.testing && entry.retryAt <= now
      && (auth || quotaBlocked || endpoint.service_source_issue === 'unavailable'));
    const ready = !paused && !entry && !auth && !exhausted && !reserved && !endpoint.service_source_issue
      && (bound || !isBlockingCodexAccountQuotaError(credentials))
      && health?.available === true && health.schedulerAvailable !== false && !health.cooldowns.length;
    return { identity, endpoint, entry, health, bound, blocked, paused, auth, quotas, quota, floor, reserved, exhausted,
      quotaBlocked, trialBlocked, ready, nextReset, quotaResets,
      duplicate: !bound && (sizes.get(identity) ?? 0) > 1 };
  };
  return { read, identityOf };
}

export function defaultPoolCapacity(state: CapacityState, accounts: readonly CodexAccount[], now: number) {
  const ids = new Set(state.serviceMembers?.map(member => member.accountId) ?? state.collection?.accountIds);
  const members = accounts.filter(account => ids.has(account.id) || state.overloadPool.identityIds?.[account.id]);
  const index = poolHealthIndex(members, state.overloadPool.entries, now, {
    ...state.collection, serviceMembers: state.serviceMembers, quotaReserveStatus: state.quotaReserveStatus,
    identityIds: state.overloadPool.identityIds, healthByAccountId: new Map(state.accountHealth.map(item => [item.accountId, item])),
  });
  const priority = { paused: 0, unavailable: 1, ready: 2, pending: 3, cooling: 4 };
  const byId = new Map(members.map(account => [account.id, account]));
  const groups = new Map<string, keyof typeof priority>();
  for (const id of ids) {
    const account = byId.get(id);
    const card = account && index.read(account);
    const identity = index.identityOf(id);
    const status = card?.paused ? 'paused'
      : card?.entry && !card.trialBlocked ? card.entry.testing || card.entry.retryAt <= now ? 'pending' : 'cooling'
      : card?.ready ? 'ready' : 'unavailable';
    const previous = groups.get(identity);
    if (!previous || priority[status] > priority[previous]) groups.set(identity, status);
  }
  const counts = { cards: ids.size, total: groups.size, ready: 0, pending: 0, cooling: 0, paused: 0, unavailable: 0 };
  for (const status of groups.values()) counts[status]++;
  return counts;
}
