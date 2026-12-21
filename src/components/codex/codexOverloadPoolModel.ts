import { isCodexApiKeyAccount, isCodexChatgptPlanAccount, isCodexNewApiAccount, type CodexAccount } from '../../types/codex';
import type { CodexLocalAccessCollection, CodexLocalAccessState, CodexOverloadPoolEntry } from '../../types/codexLocalAccess';
import { resolveCodexAccountDisplayName } from '../../utils/codexAccountDisplayName';
import { isBlockingCodexAccountQuotaError } from '../../utils/codexQuotaError';
import { codexServiceDisplayRows, getCodexServiceAccountDisplay, getCodexServiceSourceId } from '../../utils/chatgptPlanOverview';
import { poolHealthIndex, type PoolHealth } from './codexPoolCapacity';
import { canChooseCodexServiceAuthorization } from '../../utils/codexAccountServiceNavigation';
import { isOfficialCodexAccount } from '../../utils/codexApiServiceAccountView';

export const poolFilters = ['all', 'normal', 'cooling', 'pending', 'quota', 'auth', 'paused', 'unavailable', 'attention'] as const;
export type OverloadFilter = typeof poolFilters[number];

type ServiceScopes = Pick<CodexLocalAccessCollection, 'apiKeys' | 'accountPools' | 'imageGenerationAccountIds'>;

// Match the gateway's overload scope without changing the default member editor or its statistics.
export function overloadServiceMembers(members: readonly CodexAccount[], accounts: readonly CodexAccount[], collection: ServiceScopes | null) {
  const sources = new Map<string, Set<string>>();
  const add = (id: string, origin: string) => {
    const labels = sources.get(id) ?? new Set<string>();
    labels.add(origin);
    sources.set(id, labels);
  };
  for (const pool of collection?.accountPools ?? []) {
    for (const id of pool.accountIds) add(id, '命名账号池');
  }
  for (const key of collection?.apiKeys ?? []) {
    for (const id of key.accountIds ?? []) add(id, '客户端 Key');
    for (const route of key.modelRouting?.routes ?? []) add(route.providerAccountId, '模型路由');
  }
  for (const id of collection?.imageGenerationAccountIds ?? []) add(id, '图片转发');
  for (const member of members) sources.delete(member.id);
  const extras = accounts.filter(account => sources.has(account.id));
  return { extras, sources };
}

// Only native OAuth credentials can be updated by a targeted Codex login.
export function poolAuthorizationHint(account: CodexAccount, bound: boolean) {
  if (bound || isCodexChatgptPlanAccount(account)) return '请在对应的官方授权中检查该账号的授权状态。';
  if (isCodexNewApiAccount(account)) return '请在「账号管理」中打开该账号的「服务面板」检查密钥。';
  if (isCodexApiKeyAccount(account)) return '请在「账号管理」中找到该账号，点击「编辑」更新 API Key。';
  if (!canChooseCodexServiceAuthorization(account)) return '请在「账号管理」中更新该账号的凭据。';
}

export function overloadPoolSnapshot(members: readonly CodexAccount[], entries: readonly CodexOverloadPoolEntry[], now: number,
  scope?: ReturnType<typeof overloadServiceMembers>, state?: PoolHealth, evidence?: readonly CodexAccount[]) {
  const officialMembers = members.filter(isOfficialCodexAccount);
  const officialEvidence = (evidence ?? members).filter(isOfficialCodexAccount);
  const officialExtras = scope?.extras.filter(isOfficialCodexAccount) ?? [];
  const accounts = officialExtras.length ? [...officialMembers, ...officialExtras] : officialMembers;
  const defaultRows = new Map(codexServiceDisplayRows(officialMembers).map(account => [getCodexServiceSourceId(account), account]));
  const byId = new Map(entries.map(entry => [entry.accountId, entry]));
  const index = poolHealthIndex(officialEvidence.length ? officialEvidence : accounts, entries, now, state);
  const endpoints = new Map<string, CodexAccount[]>();
  for (const account of accounts) {
    const source = getCodexServiceSourceId(account);
    const selected = endpoints.get(source) ?? [];
    selected.push(account);
    endpoints.set(source, selected);
  }
  const counts = { all: 0, normal: 0, cooling: 0, pending: 0, quota: 0, auth: 0, paused: 0, unavailable: 0 };
  let nextChange = Infinity;
  const readChannel = (endpoint: CodexAccount) => {
    const channel = index.read(endpoint);
    nextChange = Math.min(nextChange, channel.nextReset);
    for (const item of channel.quotas) {
      if (item.nextRetryAt > now) nextChange = Math.min(nextChange, item.nextRetryAt);
    }
    const authHint = channel.auth ? poolAuthorizationHint(endpoint, channel.bound) : undefined;
    return { ...channel, authHint };
  };
  const project = (account: CodexAccount, channels: ReturnType<typeof readChannel>[]) => {
    const origin = scope?.sources.get(account.id);
    const accountIds = channels.map(item => item.endpoint.id);
    const active = channels.filter(item => !item.paused);
    const records = accountIds.flatMap(id => byId.get(id) ?? []);
    // The gateway projects the same source-level isolation onto each selected endpoint.
    const entry = records[0] ?? channels.find(channel => channel.entry)?.entry;
    // Credential and quota issues belong to a transport, while overload belongs to its source.
    const status: Exclude<OverloadFilter, 'all' | 'attention'> = !active.length ? 'paused'
      : entry && active.some(item => !item.trialBlocked) ? entry.testing || entry.retryAt <= now ? 'pending' : 'cooling'
      : !entry && (!state || active.some(item => item.ready)) ? 'normal'
      : active.some(item => item.auth) ? 'auth'
      : active.some(item => item.exhausted || item.reserved || item.quotas.length) ? 'quota'
      : 'unavailable';
    const forcedUntil = entry?.retryAfterUntil != null && entry.retryAfterUntil > now ? entry.retryAfterUntil : null;
    if (status === 'cooling') {
      nextChange = Math.min(nextChange, entry.retryAt, forcedUntil ?? Infinity);
    }
    const displayed = channels.find(channel => channel.endpoint.id === account.id);
    const details = displayed?.duplicate && displayed.quota ? { ...account, quota: displayed.quota } : account;
    return { account, details, identity: index.identityOf(account.id), accountIds, records, entry, status, origin, forcedUntil, channels };
  };
  // Existing usage reports combine official and Codex endpoints by source.
  // The card picker must still expose each actual member and its own grants.
  const rows = codexServiceDisplayRows(accounts).map(representative => {
    const source = getCodexServiceSourceId(representative);
    const row = project(defaultRows.get(source) ?? representative, endpoints.get(source)!.map(readChannel));
    counts.all++;
    counts[row.status]++;
    return row;
  });
  const cards = rows.flatMap(row => row.channels.length === 1
    ? [row] : row.channels.map(channel => project(channel.endpoint, [channel])));
  return { rows, cards, counts, nextChange };
}

export type OverloadMember = ReturnType<typeof overloadPoolSnapshot>['rows'][number];

// A known cooldown, quota reset or manual pause does not require intervention.
export function poolAttention(row: OverloadMember) {
  const { endpoint, auth, authHint, health, bound } = row.channels[0];
  if (auth) return authHint ?? '授权失效，请重新授权。';
  if (endpoint.service_source_issue === 'unavailable') return '来源账号不可用，请检查所属平台的账号状态。';
  if (endpoint.service_source_issue === 'unconfirmed') return '来源状态未确认，请在所属平台刷新账号。';
  if (!bound && isBlockingCodexAccountQuotaError(endpoint)) return '额度查询异常，请在账号管理中刷新额度并核对错误。';
  if (row.status === 'unavailable' && !row.origin && !health) return '缺少健康记录，请检查成员是否仍在本机账号列表中。';
}

export function poolSearchText(row: OverloadMember) {
  const account = getCodexServiceAccountDisplay(row.account);
  return [resolveCodexAccountDisplayName(account), account.email, account.account_name, account.account_note,
    account.api_provider_name, ...(account.tags ?? [])].join(' ').toLowerCase();
}

export interface PoolCardGroup {
  primary: OverloadMember;
  cards: OverloadMember[];
}

// Narrow the actual cards before grouping. A healthy Key-only alias must never
// make the default pool healthy, and a search cannot select a hidden sibling.
export function poolCardGroups(cards: readonly OverloadMember[], defaultIds: ReadonlySet<string> | null,
  query: string, filter: OverloadFilter) {
  const search = query.trim().toLowerCase();
  const groups = new Map<string, PoolCardGroup>();
  const priority = { paused: 0, unavailable: 1, quota: 2, auth: 3, normal: 4, pending: 5, cooling: 6 };
  const counts = { all: 0, normal: 0, cooling: 0, pending: 0, quota: 0, auth: 0, paused: 0, unavailable: 0, attention: 0 };
  let cardCount = 0;
  for (const row of cards) {
    if (defaultIds && !defaultIds.has(row.account.id)) continue;
    if (search && !poolSearchText(row).includes(search)) continue;
    cardCount++;
    const group = groups.get(row.identity);
    if (group) {
      group.cards.push(row);
      if (priority[row.status] > priority[group.primary.status]) group.primary = row;
    } else groups.set(row.identity, { primary: row, cards: [row] });
  }
  const filtered: PoolCardGroup[] = [];
  for (const group of groups.values()) {
    counts.all++;
    counts[group.primary.status]++;
    const attention = group.cards.filter(poolAttention);
    if (attention.length) counts.attention++;
    if (filter === 'attention') {
      if (attention.length) filtered.push({ primary: attention[0], cards: attention });
    } else if (filter === 'all') filtered.push(group);
    else if (filter === group.primary.status) {
      filtered.push({ primary: group.primary, cards: group.cards.filter(row => row.status === filter) });
    }
  }
  const action: 'tryEarly' | 'move' | null = filter === 'cooling' ? 'tryEarly'
    : filter === 'all' || filter === 'normal' || filter === 'unavailable' ? 'move' : null;
  const eligible = action ? filtered.flatMap(group => {
    if (poolMemberAction(group.primary) === action) return [group.primary];
    const member = group.cards.find(card => poolMemberAction(card) === action);
    return member ? [member] : [];
  }) : [];
  const eligibleIds = new Set(eligible.map(row => row.account.id));
  return { counts, filtered, matchingCards: filtered.flatMap(group => group.cards), cardCount, action, eligible, eligibleIds };
}

export const defaultPoolFilters = ['all', 'ready', 'cooling', 'pending', 'attention', 'paused', 'unavailable'] as const;
export type DefaultPoolFilter = typeof defaultPoolFilters[number];

export function defaultPoolGroups(cards: OverloadMember[], defaultIds: ReadonlySet<string>) {
  const { filtered: groups, counts } = poolCardGroups(cards, defaultIds, '', 'all');
  return { groups, counts: {
    all: counts.all, ready: counts.normal, cooling: counts.cooling, pending: counts.pending,
    paused: counts.paused, unavailable: counts.unavailable + counts.auth + counts.quota, attention: counts.attention,
  } };
}

// One pool snapshot feeds both the API overview and the local account list.
// Additional aliases are evidence for shared limits, never extra grants.
export function servicePoolSnapshot(members: CodexAccount[], accounts: CodexAccount[], healthAccounts: CodexAccount[],
  collection: CodexLocalAccessCollection | null, state: CodexLocalAccessState | null,
  healthByAccountId: PoolHealth['healthByAccountId'], now: number) {
  const defaultIds = new Set(state?.serviceMembers?.map(member => member.accountId) ?? collection?.accountIds);
  const pool = state?.overloadPool;
  const scope = overloadServiceMembers(members, accounts, collection);
  const known = new Map(healthAccounts.map(account => [account.id, account]));
  const resolve = (account: CodexAccount) => known.get(account.id) ?? account;
  scope.extras = scope.extras.map(resolve);
  const evidence = healthAccounts.filter(account => defaultIds.has(account.id) || scope.sources.has(account.id)
    || pool?.identityIds?.[account.id]);
  const snapshot = overloadPoolSnapshot(members.map(resolve), pool?.entries ?? [], now, scope, {
    healthByAccountId, pausedAccountIds: collection?.pausedAccountIds, officialAccountBindings: collection?.officialAccountBindings,
    officialAccountSourceIds: collection?.officialAccountSourceIds, accountQuotaFloors: collection?.accountQuotaFloors,
    serviceMembers: state?.serviceMembers, quotaReserveStatus: state?.quotaReserveStatus, identityIds: pool?.identityIds,
  }, evidence);
  return { ...snapshot, defaultIds };
}

// Usage is summed by source. Keep a paired row only while both endpoints match,
// so a bulk pause or authorization check cannot include an out-of-scope endpoint.
export function poolReportRows(rows: readonly OverloadMember[], matchingCards: readonly OverloadMember[]) {
  const byId = new Map(matchingCards.map(card => [card.account.id, card]));
  return rows.flatMap(row => row.accountIds.every(id => byId.has(id))
    ? [row] : row.accountIds.flatMap(id => byId.get(id) ?? []));
}

export function poolMemberAction(row: OverloadMember) {
  // Dedicated routes may not report shared-pool health, but still support manual isolation.
  if (row.status === 'normal' || (row.status === 'unavailable' && !row.entry && row.origin
    && row.channels.some(channel => !channel.paused && !channel.health))) return 'move';
  if (row.status === 'cooling' && row.forcedUntil == null) return 'tryEarly';
}

export function poolActionIds(row: OverloadMember) {
  switch (poolMemberAction(row)) {
    case 'move': return row.accountIds;
    case 'tryEarly': return row.records.length ? row.records.map(record => record.accountId) : [row.account.id];
    default: return [];
  }
}

export function overloadCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, '0');
  return (seconds >= 3600 ? pad(Math.floor(seconds / 3600)) + ':' : '') +
    pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}
