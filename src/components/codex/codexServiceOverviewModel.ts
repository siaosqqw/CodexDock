import { hour } from '../../desk/workspaceMetrics';
import type { CodexLocalAccessApiKey, CodexLocalAccessCollection, CodexRoutePreview } from '../../types/codexLocalAccess';
import { budgetCurrentUsed } from '../../utils/codexKeyBudget';
import { poolAuthorizationHint, type OverloadMember } from './codexOverloadPoolModel';

type Channel = OverloadMember['channels'][number];

function quotaReset(channel: Channel, now: number) {
  const { quotas, quotaResets } = channel;
  const times = channel.entry ? quotaResets.filter(time => !time || time > now) : [...quotaResets];
  times.push(...quotas.filter(item => item.modelId === '*').map(item => item.nextRetryAt));
  if (!times.length) return channel.entry && channel.quotaBlocked ? 'unknown' : null;
  let latest = 0;
  for (const time of times) {
    if (!time || time <= now) return 'unknown';
    latest = Math.max(time, latest);
  }
  return latest;
}

export function poolMaintenance(rows: OverloadMember[], now: number) {
  const windows = [1, 6, 24].map(hours => ({ hours, quota: 0, trial: 0 }));
  const refreshIds: string[] = [];
  const checkIds: string[] = [];
  const issues: Channel[] = [];
  let unknown = 0;
  let modelOnly = 0;
  const groups = new Map<string, OverloadMember[]>();
  for (const row of rows) {
    const group = groups.get(row.identity);
    if (group) group.push(row);
    else groups.set(row.identity, [row]);
  }
  for (const members of groups.values()) {
    const row = members[0];
    let firstReset = Infinity;
    let available = false;
    let uncertain = false;
    let limitedModel = false;
    let active = false;
    for (const channel of members.flatMap(member => member.channels)) {
      if (channel.auth) issues.push(channel);
      if (channel.paused || channel.auth || (row.entry && channel.endpoint.service_source_issue === 'unavailable')) continue;
      active = true;
      if (row.entry && !channel.quotaBlocked) {
        available = true;
        continue;
      }
      const reset = quotaReset(channel, now);
      if (reset === 'unknown') uncertain = true;
      if (typeof reset === 'number') firstReset = Math.min(firstReset, reset);
      if (reset === null) {
        if (channel.quotas.length) limitedModel = true;
        else available = true;
      }
      if ((row.entry && !channel.trialBlocked) || poolAuthorizationHint(channel.endpoint, channel.bound)) continue;
      checkIds.push(channel.endpoint.id);
      if (typeof reset === 'number' && reset <= now + hour) refreshIds.push(channel.endpoint.id);
    }
    // Count each identity once, at the later of cooldown and its earliest usable quota reset.
    if (row.entry) {
      if (!active || row.entry.testing) continue;
      if (available || row.entry.retryAt >= firstReset) {
        if (row.entry.retryAt > now) {
          for (const window of windows) if (row.entry.retryAt <= now + window.hours * hour) window.trial++;
        }
        continue;
      }
    }
    if (!active || available) continue;
    if (limitedModel) modelOnly++;
    else if (Number.isFinite(firstReset)) {
      for (const window of windows) if (firstReset <= now + window.hours * hour) window.quota++;
    } else if (uncertain) unknown++;
  }
  return { windows, refreshIds, checkIds, issues, unknown, modelOnly };
}

function keyRestriction(key: CodexLocalAccessApiKey, now: number) {
  if (!key.enabled) return '已停用';
  if (key.tokenLimit != null && key.tokenUsed >= key.tokenLimit) return 'Token 已用尽';
  const { budget, budgetUsage } = key;
  if (budget?.limitMicrousd != null && budgetCurrentUsed(budget, budgetUsage, now) >= budget.limitMicrousd) return '预算已用尽';
  if (budget?.dailyLimitMicrousd != null &&
    budgetCurrentUsed({ ...budget, period: 'daily' }, budgetUsage, now) >= budget.dailyLimitMicrousd) return '今日预算已用尽';
}

export function keyAvailability(collection: Pick<CodexLocalAccessCollection, 'apiKeys' | 'accountIds' | 'accountPools'>,
  rows: OverloadMember[], now: number, inherits: (key: CodexLocalAccessApiKey) => boolean) {
  const sources = new Map<string, string>();
  const healthy = new Set<string>();
  for (const row of rows) {
    for (const channel of row.channels) {
      sources.set(channel.endpoint.id, channel.identity);
      if (channel.ready) healthy.add(channel.endpoint.id);
    }
  }
  const keys = collection.apiKeys.length ? collection.apiKeys : [null];
  const estimates = keys.map(key => {
    const named = key?.accountPoolId;
    const linked = named ? collection.accountPools?.find(pool => pool.id === named) : undefined;
    const inherited = !key || (!named && inherits(key));
    const ids = inherited ? collection.accountIds : named ? linked?.accountIds ?? [] : key.accountIds ?? [];
    const delegated = key && (key.providerGateway || key.workbuddyDelegate || key.modelRouting?.routes.length);
    const scope = delegated ? '专用路由' : inherited ? '默认池' : named ? linked?.label ?? '账号池缺失' : '独立范围';
    const blocked = key ? keyRestriction(key, now) : undefined;
    const total = new Set(ids.map(id => sources.get(id) ?? id)).size;
    const ready = new Set(ids.filter(id => healthy.has(id)).map(id => sources.get(id))).size;
    return {
      id: key?.id ?? 'native:primary', label: key?.label ?? '默认 Key', scope, named: !!linked && !delegated, blocked,
      prefix: key?.modelPrefix?.replace(/\/+$/, ''), enabled: key?.enabled ?? true,
      modelLimits: key ? { allowed: key.allowedModels.length, excluded: key.excludedModels.length } : null,
      estimate: delegated ? null : { total, ready: blocked ? 0 : ready },
    };
  });
  return { sources, estimates };
}

export function previewAvailability(preview: CodexRoutePreview, sources: Map<string, string>) {
  const available = new Set<string>();
  for (const candidate of preview.candidates) {
    if (!candidate.busy && !candidate.trial && !preview.softFallback) {
      available.add(sources.get(candidate.accountId) ?? candidate.accountId);
    }
  }
  return available.size;
}
