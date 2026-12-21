import { getCodexEffectiveQuotaPercentages, type CodexAccount } from '../types/codex';
import type {
  CodexLocalAccessCollection, CodexLocalAccessState, CodexOverloadPoolEntry,
} from '../types/codexLocalAccess';
import { defaultPoolGroups, overloadServiceMembers, poolAttention, type DefaultPoolFilter, type OverloadMember } from '../components/codex/codexOverloadPoolModel';
import { acpSource } from '../services/acpCodexService';
import { chatGptPlanOverviewId, getCodexServiceSourceId } from '../utils/chatgptPlanOverview';
import { isCodexOverviewAccountAbnormal } from '../utils/codexAccountOverview';

export const serviceStatusLabels = {
  available: '可用', cooling: '满载', pending: '待验证', paused: '已暂停',
  limited: '受限', joined: '已加入', stopped: '服务已停', outside: '未加入',
};
export type ServiceStatus = keyof typeof serviceStatusLabels;
export type ServiceFilter = ServiceStatus | 'all';

export interface AccountServiceRow {
  accountId: string;
  status: ServiceStatus;
  reason?: string;
  defaultMember: boolean;
  endpoints: string[];
  activeEndpoints: string[];
  scopes: string[];
  entry?: CodexOverloadPoolEntry;
  forcedUntil?: number;
  lastSuccess?: number;
  lastFailure?: number;
  lastFailureStatus?: number;
}

type Scope = Pick<CodexLocalAccessCollection, 'accountIds' | 'pausedAccountIds' | 'apiKeys'
  | 'accountPools' | 'imageGenerationAccountIds' | 'officialAccountSourceIds'>;
type ServiceSnapshot = Pick<CodexLocalAccessState, 'running' | 'overloadPool' | 'serviceMembers' | 'accountHealth'>
  & { collection: Scope | null };

// Default membership, including paused historical transports, is also used by removal actions.
// Client Key and model-only endpoints are never eligible for default-pool removal.
export function buildAccountServiceMembership(accounts: readonly CodexAccount[],
  state: Pick<ServiceSnapshot, 'collection' | 'serviceMembers'> | null, verifiedSources?: ReadonlyMap<string, string>) {
  const collection = state?.collection ?? null;
  const defaults = new Set(collection?.accountIds);
  const { sources } = overloadServiceMembers([], [], collection);
  const paused = new Set(collection?.pausedAccountIds);
  const owners = new Map(accounts.map(account => [account.id, getCodexServiceSourceId(account)]));
  verifiedSources?.forEach((source, grant) => owners.set(chatGptPlanOverviewId(grant), source));
  for (const member of state?.serviceMembers ?? []) {
    if (member.accountId !== member.sourceAccountId) owners.set(member.accountId, member.sourceAccountId);
    if (member.paused) paused.add(member.accountId);
  }
  const bySource = new Map<string, string[]>();
  const defaultBySource = new Map<string, string[]>();
  for (const id of new Set([...defaults, ...sources.keys()])) {
    const source = collection?.officialAccountSourceIds?.[id] ?? owners.get(id) ?? id;
    const ids = bySource.get(source) ?? [];
    ids.push(id);
    bySource.set(source, ids);
    if (defaults.has(id)) {
      const defaultIds = defaultBySource.get(source) ?? [];
      defaultIds.push(id);
      defaultBySource.set(source, defaultIds);
    }
  }
  return { bySource, defaultBySource, paused, sources };
}

export type AccountServiceMembership = ReturnType<typeof buildAccountServiceMembership>;

export function defaultServiceRemovalIds(membership: AccountServiceMembership, sourceId: string) {
  const ids = membership.defaultBySource.get(sourceId);
  if (!ids?.length) throw new Error('此账号已不在默认账号池，请刷新后重试。');
  return ids;
}

export function buildAccountServiceRows(accounts: readonly CodexAccount[], state: ServiceSnapshot, now: number,
  membership = buildAccountServiceMembership(accounts, state), members?: ReadonlyMap<string, OverloadMember>,
  allowed?: ReadonlySet<string>) {
  const { accountHealth, overloadPool, running } = state;
  const { bySource, defaultBySource, paused, sources } = membership;
  const health = new Map(accountHealth.map(item => [item.accountId, item]));
  const entries = new Map(overloadPool.entries.map(entry => [entry.accountId, entry]));
  const rows = new Map<string, AccountServiceRow>();
  let nextChange = Infinity;
  for (const account of accounts) {
    const id = accountServiceSourceId(account);
    const allEndpoints = bySource.get(id) ?? [];
    const endpoints = allowed ? allEndpoints.filter(endpoint => allowed.has(endpoint)) : allEndpoints;
    const activeEndpoints = endpoints.filter(endpoint => !paused.has(endpoint));
    const scopes = new Set<string>();
    const defaultMember = defaultBySource.has(id);
    if (defaultMember) scopes.add('默认账号池');
    let entry: CodexOverloadPoolEntry | undefined;
    let lastSuccess: number | undefined;
    let lastFailure: number | undefined;
    let lastFailureStatus: number | undefined;
    for (const endpoint of endpoints) {
      for (const label of sources.get(endpoint) ?? []) scopes.add(label);
      entry ??= members?.get(endpoint)?.entry ?? entries.get(endpoint);
      const item = health.get(endpoint);
      if (item?.lastSuccessAt != null && (lastSuccess == null || item.lastSuccessAt > lastSuccess)) {
        lastSuccess = item.lastSuccessAt;
      }
      if (item?.lastFailureAt != null && (lastFailure == null || item.lastFailureAt > lastFailure)) {
        lastFailure = item.lastFailureAt;
        lastFailureStatus = item.lastFailureStatus ?? undefined;
      }
    }
    const ready = activeEndpoints.some(endpoint => {
      const member = members?.get(endpoint);
      if (member) return member.status === 'normal';
      const item = health.get(endpoint);
      return item?.available && item.schedulerAvailable !== false && !item.cooldowns.length;
    });
    const status: ServiceStatus = !endpoints.length ? 'outside'
      : !activeEndpoints.length ? 'paused'
      : entry && activeEndpoints.every(endpoint => members?.get(endpoint)?.channels.every(channel => channel.trialBlocked)) ? 'limited'
      : entry ? entry.testing || entry.retryAt <= now ? 'pending' : 'cooling'
      : !running ? 'stopped'
      : ready ? 'available'
      : activeEndpoints.every(endpoint => health.has(endpoint)) ? 'limited' : 'joined';
    const forcedUntil = entry?.retryAfterUntil != null && entry.retryAfterUntil > now ? entry.retryAfterUntil : undefined;
    if (status === 'cooling' && entry) {
      nextChange = Math.min(nextChange, entry.retryAt, forcedUntil ?? Infinity);
    }
    let reason: string | undefined;
    if (status === 'cooling' && entry?.trialTimedOut) reason = '验证超时';
    if (status === 'limited' && members) {
      const channels = activeEndpoints.flatMap(endpoint => members.get(endpoint)?.channels ?? []);
      if (channels.some(channel => channel.auth)) reason = '授权异常';
      else if (channels.some(channel => channel.reserved)) reason = '额度预留';
      else if (channels.some(channel => channel.exhausted || channel.quotas.length)) reason = '额度耗尽';
    }
    rows.set(account.id, { accountId: account.id, status, reason, defaultMember, endpoints, activeEndpoints, scopes: [...scopes],
      entry, forcedUntil, lastSuccess, lastFailure, lastFailureStatus });
  }
  return { rows, nextChange };
}

const statusPriority: Record<ServiceStatus, number> = {
  available: 0, joined: 1, outside: 2, stopped: 2, pending: 3, cooling: 4, limited: 5, paused: 6,
};

export function smartAccountOrder(accounts: CodexAccount[], rows: ReadonlyMap<string, AccountServiceRow>) {
  const ranked = accounts.map(account => {
    const row = rows.get(account.id)!;
    const quota = getCodexEffectiveQuotaPercentages(account.quota);
    const remaining = quota.hourly == null ? quota.weekly : quota.weekly == null
      ? quota.hourly : Math.min(quota.hourly, quota.weekly);
    const priority = isCodexOverviewAccountAbnormal(account) ? 8 : remaining === 0 ? 7
      : statusPriority[row.status];
    return { account, priority, remaining };
  });
  // The current user-chosen order breaks ties. No routing or saved order is modified.
  ranked.sort((a, b) => a.priority - b.priority || (b.remaining ?? -1) - (a.remaining ?? -1));
  return ranked.map(item => item.account);
}

export function accountPoolAction(row: AccountServiceRow) {
  if (!row.activeEndpoints.length) return;
  if (!row.entry) return 'move';
  if (row.status === 'cooling' && !row.forcedUntil) return 'tryEarly';
}

export function selectedPoolActions(visible: readonly CodexAccount[], selected: ReadonlySet<string>,
  rows: ReadonlyMap<string, AccountServiceRow>) {
  const result: Record<'move' | 'tryEarly', AccountServiceRow[]> = { move: [], tryEarly: [] };
  for (const account of visible) {
    if (!selected.has(account.id)) continue;
    const row = rows.get(account.id);
    if (!row) continue;
    const action = accountPoolAction(row);
    if (action) result[action].push(row);
  }
  return result;
}

export function accountServiceSourceId(account: CodexAccount) {
  const acp = acpSource(account);
  return acp ? acp.platform + '-oauth:' + acp.sourceId : account.id;
}

function poolStatus(member: OverloadMember) {
  if (member.status === 'normal') return 'ready';
  if (member.status === 'auth' || member.status === 'quota') return 'unavailable';
  return member.status;
}

// In the default pool, filter endpoints before grouping identities. A matching
// dedicated Key or a hidden duplicate must never expand a batch operation.
export function projectDefaultAccounts(accounts: CodexAccount[], rows: ReadonlyMap<string, AccountServiceRow>,
  cards: OverloadMember[], defaultIds: ReadonlySet<string>, filter: DefaultPoolFilter) {
  const owners = new Map<string, CodexAccount>();
  for (const account of accounts) {
    for (const id of rows.get(account.id)!.endpoints) owners.set(id, account);
  }
  const { groups, counts } = defaultPoolGroups(cards.filter(card => owners.has(card.account.id)), defaultIds);
  const included = new Set<string>();
  const allowed = new Set<string>();
  const related = new Map<string, CodexAccount[]>();
  for (const group of groups) {
    if (filter !== 'all' && filter !== 'attention' && poolStatus(group.primary) !== filter) continue;
    const matches = filter === 'all' ? group.cards : group.cards.filter(card =>
      filter === 'attention' ? poolAttention(card) : poolStatus(card) === filter);
    if (!matches.length) continue;
    const primary = filter === 'attention' ? matches[0] : group.primary;
    included.add(owners.get(primary.account.id)!.id);
    const aliases = new Set<CodexAccount>();
    for (const card of matches) {
      allowed.add(card.account.id);
      aliases.add(owners.get(card.account.id)!);
    }
    if (aliases.size > 1) {
      for (const account of aliases) related.set(account.id, [...aliases].filter(item => item.id !== account.id));
    }
  }
  return { counts, allowed, related, accounts: accounts.filter(account => included.has(account.id)) };
}

export function visibleSelection(selected: Set<string>, filteredIds: readonly string[]) {
  const next = new Set(filteredIds.filter(id => selected.has(id)));
  return next.size === selected.size ? selected : next;
}


// Some service entries (Grok, historical grants and ACP) have no switchable
// local account. Keep them out of local login, export and deletion actions.
export function includeServiceOnlyAccounts(local: CodexAccount[], endpoints: CodexAccount[], membership: AccountServiceMembership) {
  const sources = new Set(local.map(accountServiceSourceId));
  const available = new Map(endpoints.map(account => [account.id, account]));
  const serviceOnly = new Map<string, CodexAccount>();
  const bySource = new Map(membership.bySource);
  const defaultBySource = new Map(membership.defaultBySource);
  for (const [source, ids] of membership.bySource) {
    if (sources.has(source)) continue;
    const defaults = membership.defaultBySource.get(source);
    for (const id of ids) {
      const endpoint = available.get(id);
      if (!endpoint) continue;
      serviceOnly.set(id, endpoint);
      bySource.set(id, [id]);
      if (defaults?.includes(id)) defaultBySource.set(id, [id]);
    }
  }
  return { display: [...local, ...serviceOnly.values()], serviceOnly, membership: { ...membership, bySource, defaultBySource } };
}
