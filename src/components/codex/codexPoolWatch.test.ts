import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexRoutePreview } from '../../types/codexLocalAccess';
import { parseKeyWatches, requestedModel, routeCapacity } from './codexKeyWatchModel';
import { poolTrialRate, summarizePoolHistory, type PoolEvent } from './codexOverloadHistoryModel';

function preview(...ids: string[]): CodexRoutePreview {
  return {
    randomSelection: false, speedDispatch: true, softFallback: false,
    candidates: ids.map(accountId => ({
      accountId, model: 'test', busy: accountId === 'busy', trial: accountId === 'trial',
      activeRequests: 0, concurrencyLimit: 0, slowUntilMs: null,
      speed: { samples: 0, medianMs: null, recentFailures: 0, recentSlow: 0, score: null, successRate: null, overloads: 0 },
    })),
  };
}

test('backup counts require independent idle candidates and exclude trials and temporary fallback', () => {
  const sources = new Map([['alias', 'a'], ['official', 'a']]);
  assert.deepEqual(routeCapacity(preview('a', 'alias', 'official'), sources),
    { ready: 1, backups: 0, text: '1 个可用 · 无备用账号' });
  assert.equal(routeCapacity(preview('trial', 'busy'), sources).ready, 0);
  assert.match(routeCapacity(preview('busy'), sources).text, /并发已满/);
  assert.match(routeCapacity(preview('a', 'trial'), sources).text, /待验证/);
  assert.equal(routeCapacity(preview('a', 'alias', 'b', 'trial', 'busy'), sources).backups, 1);
  assert.equal(routeCapacity(preview('a', 'b', 'c'), sources).backups, 2);
  const fallback = routeCapacity({ ...preview('a', 'b'), softFallback: true }, sources);
  assert.equal(fallback.ready, 0);
  assert.match(fallback.text, /临时冷却/);
});

test('watch lists keep key and model pairs distinct, ignore secret fields and reject malformed local data', () => {
  const watch = { keyId: 'key', model: 'model' };
  assert.deepEqual(parseKeyWatches(null), []);
  assert.deepEqual(parseKeyWatches(JSON.stringify([
    { ...watch, key: 'private-placeholder' }, { ...watch, model: ' model ' },
    { keyId: 'other', model: 'model' }, { keyId: 'key', model: 'other' },
  ])), [watch, { keyId: 'other', model: 'model' }, { keyId: 'key', model: 'other' }]);
  assert.throws(() => parseKeyWatches('{}'), /格式错误/);
  assert.throws(() => parseKeyWatches('[{"keyId":"key","model":" "}]'), /缺少/);
  assert.throws(() => parseKeyWatches('[null]'), /缺少/);
  assert.equal(requestedModel('model', 'key-prefix'), 'key-prefix/model');
  assert.equal(requestedModel('model'), 'model');
});

test('overload streaks track identities independently, split on model changes and ignore cancelled trials', () => {
  const events: PoolEvent[] = [
    { accountId: 'a', model: 'first', at: 1, kind: 'overload' },
    { accountId: 'b', model: null, at: 2, kind: 'manual' },
    { accountId: 'a', model: 'first', at: 3, kind: 'trialCancelled' },
    { accountId: 'b', model: 'first', at: 4, kind: 'trialFailed' },
    { accountId: 'a', model: 'first', at: 5, kind: 'trialOverload' },
    { accountId: 'a', model: 'other', at: 6, kind: 'trialOverload' },
    { accountId: 'a', model: 'other', at: 7, kind: 'trialSucceeded' },
    { accountId: 'a', model: 'first', at: 8, kind: 'overload' },
  ];
  const overall = summarizePoolHistory(events, false);
  assert.deepEqual(overall.total, { overloads: 4, peak: 3, manual: 1, repeated: 2, succeeded: 1, failed: 3, cancelled: 1 });
  assert.equal(poolTrialRate(overall.total), '25%');
  assert.deepEqual(overall.rows.map(row => [row.accountId, row.peak, row.failed]), [['a', 3, 2], ['b', 0, 1]]);
  const model = summarizePoolHistory(events, true);
  assert.equal(model.total.peak, 2);
  assert.deepEqual(model.rows.map(row => [row.accountId, row.model, row.peak]), [
    ['a', 'first', 2], ['a', 'other', 1], ['b', 'first', 0], ['b', null, 0],
  ]);
  assert.equal(poolTrialRate(model.rows[1]), '50%');
  assert.equal(poolTrialRate(model.rows[3]), '—');
  assert.equal(poolTrialRate(summarizePoolHistory([], false).total), '—');
});
