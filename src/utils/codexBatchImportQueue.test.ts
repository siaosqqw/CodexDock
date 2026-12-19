import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeCodexBatchImportDefaultSelection, recoverCodexBatchImportStartFromPreview } from './codexBatchImportQueue';

test('a recovered import only selects new accounts, even if a saved preview preselected existing rows', () => {
  const preview = {
    sessionId: 'task', status: 'ready', checkQuota: false, total: 3,
    items: [
      { itemId: 'new', status: 'ready', defaultSelected: true, selectable: true },
      { itemId: 'old', status: 'existing', defaultSelected: true, selectable: true },
      { itemId: 'stale', status: 'stale', defaultSelected: false, selectable: false },
    ],
  };
  assert.deepEqual(recoverCodexBatchImportStartFromPreview('task', 'task', preview, [])?.selectedIds, ['new']);
});

test('when a newer file supersedes a selected row, remove that row but keep explicit updates', () => {
  const selection = mergeCodexBatchImportDefaultSelection(['first', 'stale', 'update'], [
    { itemId: 'first', status: 'duplicate', defaultSelected: false, selectable: false },
    { itemId: 'stale', status: 'stale', defaultSelected: false, selectable: false },
    { itemId: 'update', status: 'existing', defaultSelected: false, selectable: true },
    { itemId: 'newer', status: 'ready', defaultSelected: true, selectable: true },
  ]);
  assert.deepEqual(selection, ['update', 'newer']);
});
