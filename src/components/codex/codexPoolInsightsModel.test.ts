import test from 'node:test';
import assert from 'node:assert/strict';
import { day } from '../../desk/workspaceMetrics';
import type { CodexAccount } from '../../types/codex';
import type { CodexLocalAccessApiKey } from '../../types/codexLocalAccess';
import { overloadPoolSnapshot, overloadServiceMembers } from './codexOverloadPoolModel';
import { poolActivity, poolGrade, poolImpact, poolPreviewKey } from './codexPoolInsightsModel';

function key(id: string, extra: Partial<CodexLocalAccessApiKey> = {}): CodexLocalAccessApiKey {
  return { id, key: 'secret-fixture', label: id, enabled: true, createdAt: 1, updatedAt: 1,
    allowedModels: [], excludedModels: [], tokenUsed: 0, ...extra };
}

function policy() {
  return {
    accountIds: ['active', 'protected', 'manual', 'backup'],
    pausedAccountIds: ['protected', 'manual'], manualPausedAccountIds: ['manual'],
    apiKeys: [
      key('main'), key('explicit-empty', { inheritAccountPool: false, accountIds: [] }),
      key('named', { accountPoolId: 'pool', accountIds: ['other'] }),
      key('fixed', { accountIds: ['active'], allowedModels: ['example'], modelPrefix: 'local' }),
      key('archived', { enabled: false, accountIds: ['other'] }),
      key('model', { accountIds: ['other'], modelRouting: { routes: [{ providerAccountId: 'active', namespace: 'private' }] } }),
    ],
    accountPools: [{ id: 'pool', label: 'one', accountIds: ['active'] }],
    customRoutingRules: [{ accountId: 'backup', priority: 1, weight: 1, isBackup: true, isPreferred: false }],
    imageGenerationAccountIds: ['active'], imageGenerationAccountModels: { active: 'image' },
    accountModelRules: [{ accountId: 'active', excludedModels: ['excluded'] }], excludedModels: ['old-*'],
  };
}

function account(id: string): CodexAccount {
  return { id, email: id + '@example.test', tokens: { id_token: 'fixture', access_token: 'fixture' }, created_at: 1, last_used: 1 };
}

test('等级遵守最低样本数，低成功率优先于慢速，缺测速并不推断慢速', () => {
  const initial = { score: 95, samples: 3, medianMs: null, overloads: 0, successRate: 100, slow: 0 };
  assert.equal(poolGrade(undefined), '样本不足');
  assert.equal(poolGrade({ ...initial, samples: 2 }), '样本不足');
  assert.equal(poolGrade({ ...initial, score: null }), '样本不足');
  assert.equal(poolGrade(initial), '优秀');
  assert.equal(poolGrade({ ...initial, score: 89 }), '正常');
  assert.equal(poolGrade({ ...initial, medianMs: 8000, score: 60 }), '较慢');
  assert.equal(poolGrade({ ...initial, medianMs: 8000, score: 59 }), '异常');
});

test('批量预览包含继承、命名池、固定范围、模型命名空间和图片，排除空授权与其他账号', () => {
  const scope = policy();
  const pause = poolImpact(scope, ['active'], { action: 'pause' });
  assert.deepEqual(pause.keys.map(item => item.id), ['main', 'named', 'fixed', 'model']);
  assert.deepEqual(pause.keys.filter(item => item.empty).map(item => item.id), ['named', 'fixed']);
  assert.deepEqual(pause.keys[2].models, ['example']);
  assert.deepEqual(pause.keys[3].models, ['private/*']);
  assert.deepEqual(pause.imageModels, ['image']);
  assert.deepEqual(pause.memberLimits, ['excluded']);
  assert.deepEqual(pause.keys[2].exclusions, ['old-*']);
  assert.equal(JSON.stringify(pause).includes('secret-fixture'), false);
  assert.deepEqual(poolImpact(scope, ['active'], { action: 'remove', draftIds: ['backup'] }).keys.filter(item => item.namedRetained || item.directRetained).map(item => item.id), ['named', 'model']);
  const named = poolImpact(scope, ['active'], { action: 'remove', poolId: 'pool', draftIds: [] });
  assert.deepEqual(named.keys.map(item => item.id), ['named']);
  assert.deepEqual(named.imageModels, []);
  assert.equal(named.keys[0].empty, true);
  assert.equal(poolImpact({ ...scope, apiKeys: [] }, ['active', 'backup'], { action: 'pause' }).keys[0].empty, true);
});

test('空闲判断要求一周记录，排除新账号、近期活跃账号，授权保护暂停不可批量恢复', () => {
  const at = 40 * day;
  const scope = policy();
  const rows = overloadPoolSnapshot([...scope.accountIds.map(account), account('elsewhere'),
    { ...account('new'), created_at: (at - day) / 1000 }], [], at, undefined,
    { healthByAccountId: new Map(), pausedAccountIds: scope.pausedAccountIds }).rows;
  const activity = poolActivity(scope, new Map([['active', at - day]]), at - 8 * day, at);
  const [active, protectedMember, manual, backup, other, recent] = rows.map(activity);
  assert.equal(active.idle, false);
  assert.deepEqual(active.pauseIds, ['active']);
  assert.equal(protectedMember.reason, '授权保护暂停');
  assert.deepEqual(protectedMember.resumeIds, []);
  assert.deepEqual(manual.resumeIds, ['manual']);
  assert.equal(backup.reason, '备用账号');
  assert.equal(backup.idle, true);
  assert.equal(other.reason, '无已启用 Key 授权');
  assert.deepEqual(other.pauseIds, []);
  assert.equal(recent.idle, false);
  assert.equal(poolActivity(scope, new Map(), 0, at)(rows[0]).idle, false);
  assert.equal(poolActivity(scope, new Map(), at - day, at)(rows[0]).idle, false);
});

test('预览与成员、路由更新时间、授权和命名池变更绑定', () => {
  const revision = { chatgptPlanServiceRevision: 2, accountPoolRevision: 1, updatedAt: 10 };
  const before = poolPreviewKey(revision, ['a']);
  assert.notEqual(before, poolPreviewKey(revision, ['b']));
  for (const key of Object.keys(revision)) {
    assert.notEqual(before, poolPreviewKey({ ...revision, [key]: 11 }, ['a']));
  }
});


test('替换默认池或命名池时按最终草稿判断空池，独立 Key 不会获得替换账号', () => {
  const scope = { ...policy(), accountIds: ['active'] };
  const replacement = poolImpact(scope, ['active'], { action: 'remove', draftIds: ['new'] });
  assert.deepEqual(replacement.keys.filter(item => item.empty).map(item => item.id), ['fixed']);
  const named = poolImpact(scope, ['active'], { action: 'remove', poolId: 'pool', draftIds: ['new'] });
  assert.deepEqual(named.keys.map(item => item.id), ['named']);
  assert.equal(named.keys[0].empty, false);
  const paused = poolImpact(scope, ['active'], { action: 'remove', poolId: 'pool', draftIds: ['manual'] });
  assert.equal(paused.keys[0].empty, true);
  const fallback = poolImpact({ ...scope, apiKeys: [] }, ['active'], { action: 'remove', draftIds: ['new'] });
  assert.equal(fallback.keys[0].empty, false);
});

test('专用模型路由保留与普通范围清空可同时发生，独立 ACP 启动配置不受共享暂停影响', () => {
  const source = 'workbuddy-oauth:demo';
  const mixed = key('mixed', { accountIds: ['active'], modelRouting: { routes: [{ namespace: 'model', providerAccountId: 'active' }] } });
  const delegate = (id: string) => key('delegate', { accountIds: [id], allowedModels: ['wb/one', 'wb/two'],
    workbuddyDelegate: { providerAccountId: id, publicModel: 'wb/one', modelId: 'one', reasoningEffort: 'medium' } });
  const scope = { ...policy(), apiKeys: [mixed, delegate(source)] };
  const removal = poolImpact(scope, ['active'], { action: 'remove', draftIds: ['other'] });
  assert.equal(removal.keys[0].directRetained, true);
  assert.equal(removal.keys[0].empty, true);
  const pause = poolImpact(scope, [source], { action: 'pause' });
  assert.equal(pause.keys[0].independent, true);
  assert.equal(pause.keys[0].empty, false);
  assert.deepEqual(pause.keys[0].models, ['wb/one', 'wb/two']);
  const legacy = poolImpact({ ...scope, apiKeys: [delegate('active')] }, ['active'], { action: 'pause' });
  assert.equal(legacy.keys[0].independent, false);
  assert.equal(legacy.keys[0].empty, true);
});

test('移出默认池后，独立范围和专用路由的手动暂停仍可恢复，独立 ACP 不纳入共享调度', () => {
  const acp = 'workbuddy-oauth:demo';
  const paused = ['direct', 'explicit', 'disabled', 'protected', acp, 'stale'];
  const scope = {
    ...policy(), accountPools: [], accountIds: [], pausedAccountIds: paused,
    manualPausedAccountIds: paused.filter(id => id !== 'protected'),
    apiKeys: [
      key('direct', { inheritAccountPool: true, modelRouting: { routes: [{ providerAccountId: 'direct', namespace: 'studio' }] } }),
      key('detached', { accountIds: ['explicit', 'protected'], inheritAccountPool: false }),
      key('disabled', { accountIds: ['disabled'], enabled: false }),
      key('inherited', { accountIds: ['stale'], inheritAccountPool: true }),
      key('launch', { accountIds: [acp], workbuddyDelegate: {
        providerAccountId: acp, publicModel: 'wb/one', modelId: 'one', reasoningEffort: 'medium',
      } }),
    ],
  };
  const extra = overloadServiceMembers([], paused.map(account), scope);
  const rows = overloadPoolSnapshot([], [], 100, extra, {
    healthByAccountId: new Map(), pausedAccountIds: paused,
  }).rows;
  const result = rows.map(poolActivity(scope, new Map(), 0, 100));
  assert.deepEqual(result.flatMap(item => item.resumeIds), ['direct', 'explicit', 'disabled']);
  assert.deepEqual(result.flatMap(item => item.pauseIds), []);
});
