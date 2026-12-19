import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accountColumns, canApplyAccountFilter, decodeAccountView, defaultAccountView, moveAccountColumn,
  type AccountFilters,
} from './codexAccountViewSettings';

const filter: AccountFilters = {
  activeGroupId: 'ops', groupFilter: ['ops'], filterTypes: ['PLUS'], tagFilter: ['review'],
  service: 'pending', groupByTag: true,
};

test('account view keeps column order, optional columns and named filter across reload', () => {
  assert.deepEqual(decodeAccountView(null), { columns: ['plan', 'quota'], saved: [] });
  assert.deepEqual(decodeAccountView(JSON.stringify({ columns: accountColumns, saved: [] })).columns, accountColumns);
  const columns = moveAccountColumn([...accountColumns], 2, -1);
  assert.deepEqual(columns, ['plan', 'quota', 'expiry']);
  assert.deepEqual(moveAccountColumn(columns, 1, 1), accountColumns);
  const saved = [{ ...filter, name: '待验证' }];
  for (const selected of [columns, ['quota', 'plan'], []]) {
    const view = { columns: selected, saved };
    assert.deepEqual(decodeAccountView(JSON.stringify(view)), view);
  }
});

test('account view rejects malformed local data, invalid columns and filters', () => {
  const valid = { ...filter, name: '审核' };
  assert.throws(() => decodeAccountView('{'));
  for (const invalid of [
    { columns: ['plan', 'plan'] }, { columns: ['account'] }, { saved: [valid, valid] },
    { saved: [{ ...valid, service: 'toString' }] }, { saved: [{ ...valid, tagFilter: [42] }] },
  ]) assert.throws(() => decodeAccountView(JSON.stringify({ ...defaultAccountView, ...invalid })));
});

test('deleted groups and unavailable API snapshots cannot silently widen a saved filter', () => {
  const groups = new Set(['ops']);
  assert.equal(canApplyAccountFilter(filter, groups, true), undefined);
  assert.ok(canApplyAccountFilter(filter, groups, false));
  assert.ok(canApplyAccountFilter({ ...filter, activeGroupId: 'removed' }, groups, true));
  assert.ok(canApplyAccountFilter({ ...filter, groupFilter: ['removed'] }, groups, true));
  assert.equal(canApplyAccountFilter({ ...filter, service: 'all' }, groups, false), undefined);
});

test('saved default-pool filters keep the exact scope and do not silently widen when service state is missing', () => {
  const saved = { ...filter, name: '满载', service: 'all' as const, pool: 'cooling' as const };
  const roundtrip = decodeAccountView(JSON.stringify({ ...defaultAccountView, saved: [saved] }));
  assert.deepEqual(roundtrip.saved, [saved]);
  assert.ok(canApplyAccountFilter(saved, new Set(['ops']), false));
  for (const invalid of [{ ...saved, pool: 'invalid' }, { ...saved, service: 'limited' }]) {
    assert.throws(() => decodeAccountView(JSON.stringify({ ...defaultAccountView, saved: [invalid] })));
  }
});
