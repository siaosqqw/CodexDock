import assert from 'node:assert/strict';
import test from 'node:test';
import { canEditPriority, planPriorityEdit, planTagEdit, saveTagEdit, splitBatchTags } from './codexAccountBatchEditModel';

test('标签按输入顺序去重，增删保留已有标签，超限不截断', () => {
  const members = new Map([
    ['a', { tags: ['Keep', 'known'] }],
    ['b', { tags: Array.from({ length: 10 }, (_, i) => String(i)) }],
  ]);
  const tags = splitBatchTags(' Known,新，known\n新 , ');
  assert.deepEqual(tags, ['known', '新']);
  assert.deepEqual(planTagEdit(['a', 'b', 'c'], members, tags, false), [
    { id: 'a', status: '待更新', tags: ['Keep', 'known', '新'] },
    { id: 'b', status: '超过 10 个标签' },
    { id: 'c', status: '账号已移除' },
  ]);
  assert.deepEqual(planTagEdit(['a', 'b'], members, ['keep'], true), [
    { id: 'a', status: '待更新', tags: ['known'] },
    { id: 'b', status: '无需修改' },
  ]);
});

test('批量标签逐项记录结果，失败后继续，重试只写失败项', async () => {
  const members = new Map([['a', {}], ['b', { tags: ['x'] }], ['c', { tags: ['x'] }]]);
  const writes: string[] = [];
  const result = await saveTagEdit(planTagEdit(['a', 'b', 'c'], members, ['x'], true), async (id, tags) => {
    writes.push(id);
    assert.deepEqual(tags, []);
    if (id === 'b') throw new Error('fixture');
    members.set(id, { tags });
  });
  assert.deepEqual(writes, ['b', 'c']);
  assert.deepEqual(result.map(row => row.status), ['无需修改', '写入失败', '已更新']);
  await saveTagEdit(planTagEdit(['a', 'b', 'c'], members, ['x'], true), async id => writes.push(id));
  assert.deepEqual(writes, ['b', 'c', 'b']);
});

test('优先级仅调整自定义 Key 授权范围，保留选择顺序，固定和继承 Key 均不可编辑', () => {
  const collection = { accountIds: ['a', 'b', 'c'] };
  const key = { id: 'k', accountIds: ['a', 'b'], priorityAccountIds: ['b'] };
  assert.equal(canEditPriority(key, collection), true);
  assert.equal(canEditPriority({ ...key, inheritAccountPool: true }, collection), false);
  assert.equal(canEditPriority({ ...key, providerGateway: {} }, collection), false);
  assert.equal(canEditPriority({ id: 'provider_gateway_a', accountIds: ['a'] },
    { accountIds: [], boundOauthAccountId: 'a' }), false);
  assert.equal(canEditPriority({ id: 'k' }, collection), false);
  const rows = planPriorityEdit(['b', 'c', 'a'], key, false);
  assert.deepEqual(rows.filter(item => item.status === '待更新').map(item => item.id), ['b', 'a']);
  assert.deepEqual(planPriorityEdit(['b', 'c', 'a'], key, true).map(item => item.status),
    ['待更新', '未授权', '无需修改']);
});
