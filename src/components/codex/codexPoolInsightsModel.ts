import { day } from '../../desk/workspaceMetrics';
import { isCodexApiServiceAcpMember } from '../../utils/codexApiServiceAccountView';
import type { CodexLocalAccessAccountHealth, CodexLocalAccessApiKey, CodexLocalAccessCollection } from '../../types/codexLocalAccess';
import type { OverloadMember } from './codexOverloadPoolModel';

type Policy = Pick<CodexLocalAccessCollection, 'accountIds' | 'apiKeys' | 'accountPools' | 'pausedAccountIds'
  | 'manualPausedAccountIds' | 'accountModelRules' | 'excludedModels' | 'imageGenerationAccountIds'
  | 'imageGenerationAccountModels' | 'customRoutingRules'>;

export function poolGrade(performance: CodexLocalAccessAccountHealth['performance']) {
  if (!performance || performance.score == null || performance.samples < 3) return '样本不足';
  if (performance.score < 60) return '异常';
  if (performance.medianMs != null && performance.medianMs >= 8000) return '较慢';
  return performance.score >= 90 ? '优秀' : '正常';
}

function inheritsDefault(key: CodexLocalAccessApiKey | null) {
  return !key || (!key.providerGateway && !key.workbuddyDelegate && !key.accountPoolId
    && (key.inheritAccountPool ?? !key.accountIds?.length));
}

function grantedIds(policy: Policy, key: CodexLocalAccessApiKey | null) {
  if (!key) return policy.accountIds;
  if (key.workbuddyDelegate) return [key.workbuddyDelegate.providerAccountId];
  if (key.accountPoolId) return policy.accountPools?.find(pool => pool.id === key.accountPoolId)?.accountIds ?? [];
  return inheritsDefault(key) ? policy.accountIds : key.accountIds ?? [];
}

export function poolKeyScopes(policy: Policy) {
  const keys = policy.apiKeys.length ? policy.apiKeys : [null];
  return keys.map(key => ({
    key, ids: grantedIds(policy, key), routes: key?.modelRouting?.routes ?? [],
    independent: Boolean(key?.workbuddyDelegate && isCodexApiServiceAcpMember(key.workbuddyDelegate.providerAccountId)),
  }));
}

export type PoolChange =
  | { action: 'remove'; draftIds: string[]; poolId?: string }
  | { action: 'pause' | 'resume'; draftIds?: never; poolId?: never };

export function poolImpact(policy: Policy, targets: string[], { action, draftIds, poolId }: PoolChange) {
  const selected = new Set(targets);
  const paused = new Set(policy.pausedAccountIds);
  const affected = (id: string) => selected.has(id);
  const keys = poolKeyScopes(policy).flatMap(({ key, ids, routes, independent }) => {
    if (poolId && key?.accountPoolId !== poolId) return [];
    const scoped = ids.filter(affected);
    const direct = poolId ? [] : routes.filter(route => affected(route.providerAccountId));
    if (!scoped.length && !direct.length) return [];
    const models = new Set<string>();
    if (scoped.length) {
      for (const model of key?.allowedModels.length ? key.allowedModels : ['全部允许的模型']) models.add(model);
    }
    for (const route of direct) models.add(route.namespace ? route.namespace + '/*' : '专用模型路由');
    const namedRetained = action === 'remove' && !poolId && Boolean(key?.accountPoolId);
    const directRetained = action === 'remove' && direct.length > 0;
    // A named pool or an inherited Key receives the edited membership. A
    // separately scoped Key can lose a member, but never gains a replacement.
    const changedPool = action === 'remove' && (poolId || inheritsDefault(key));
    const available = changedPool ? draftIds.some(id => !paused.has(id))
      : ids.some(id => action === 'resume' ? affected(id) || !paused.has(id) : !affected(id) && !paused.has(id));
    const exclusions = [...new Set([...policy.excludedModels, ...(key?.excludedModels ?? [])])];
    return [{
      id: key?.id ?? 'native:primary', label: key?.label ?? '默认 Key', enabled: key?.enabled ?? true,
      prefix: key?.modelPrefix, models: [...models], exclusions, independent, namedRetained, directRetained,
      empty: !independent && !namedRetained && scoped.length > 0 && !available,
    }];
  });
  const imageModels = poolId ? [] : (policy.imageGenerationAccountIds ?? []).filter(affected)
    .map(id => policy.imageGenerationAccountModels?.[id] ?? '默认图片模型');
  const memberLimits = [...new Set(policy.accountModelRules.filter(rule => affected(rule.accountId)).flatMap(rule => rule.excludedModels))];
  return { keys, imageModels: [...new Set(imageModels)], memberLimits };
}

export function poolActivity(policy: Policy, records: ReadonlyMap<string, number>, since: number, now: number) {
  const granted = new Set<string>();
  const shared = new Set([...policy.accountIds, ...(policy.accountPools ?? []).flatMap(pool => pool.accountIds)]);
  for (const { key, ids, routes, independent } of poolKeyScopes(policy)) {
    if (!independent) {
      for (const id of ids) shared.add(id);
      for (const route of routes) shared.add(route.providerAccountId);
    }
    if (key && !key.enabled) continue;
    for (const id of ids) granted.add(id);
    for (const route of routes) granted.add(route.providerAccountId);
  }
  const backup = new Set(policy.customRoutingRules.filter(rule => rule.isBackup).map(rule => rule.accountId));
  const defaults = new Set(policy.accountIds);
  const manual = new Set(policy.manualPausedAccountIds);
  const paused = new Set(policy.pausedAccountIds);
  return (row: OverloadMember) => {
    const auth = row.channels.some(channel => channel.auth);
    const exhausted = row.channels.some(channel => channel.exhausted || (!channel.reserved && channel.quotas.length > 0));
    const endpoint = row.channels.find(channel => channel.endpoint.id === row.account.id);
    const last = Math.max(row.entry && row.entry.reason !== 'manual' ? row.entry.enteredAt : 0,
      ...row.channels.map(channel => Math.max(records.get(channel.endpoint.id) ?? 0,
      channel.health?.lastSuccessAt ?? 0, channel.health?.lastFailureAt ?? 0)));
    const observedSince = Math.max(since, row.account.created_at * 1000, last);
    const idle = since > 0 && now - observedSince >= 7 * day && !row.channels.some(channel => channel.health?.performance?.samples);
    const reason = row.status === 'paused' ? row.accountIds.some(id => manual.has(id)) ? '手动暂停' : '授权保护暂停'
      : row.status === 'cooling' ? row.entry?.trialTimedOut ? '验证超时，冷却中' : '满载冷却中'
      : row.status === 'pending' ? row.entry?.testing ? '验证中' : '等待真实请求验证'
      : auth ? '授权异常' : exhausted ? '额度耗尽' : row.channels.some(channel => channel.reserved) ? '额度预留'
      : !row.accountIds.some(id => granted.has(id)) ? row.accountIds.some(id => policy.imageGenerationAccountIds?.includes(id))
        ? '仅图片转发' : '无已启用 Key 授权'
      : row.accountIds.every(id => backup.has(id)) ? '备用账号'
      : row.status === 'unavailable' ? '当前不可用' : undefined;
    const actionable = row.accountIds.filter(id => !id.startsWith('chatgpt_plan_'));
    const pauseIds = actionable.filter(id => defaults.has(id) && !paused.has(id));
    const resumeIds = actionable.filter(id => shared.has(id) && paused.has(id) && manual.has(id));
    return { auth, exhausted, idle, last, reason, pauseIds, resumeIds, grade: poolGrade(endpoint?.health?.performance) };
  };
}

export function poolPreviewKey(collection: Pick<CodexLocalAccessCollection,
  'updatedAt' | 'chatgptPlanServiceRevision' | 'accountPoolRevision'>, ids: string[]) {
  return JSON.stringify([collection.chatgptPlanServiceRevision, collection.accountPoolRevision, collection.updatedAt, ids]);
}
