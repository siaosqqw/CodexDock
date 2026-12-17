import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopEvidence, formatLiveDuration, stageLabels, summarizeLiveRequests } from './codexLiveRequestsModel';

test('live request stage labels and bounded duration are stable', () => {
  assert.equal(stageLabels.waiting, '等待上游');
  assert.equal(formatLiveDuration(0), '0.0 秒');
  assert.equal(formatLiveDuration(12_345), '12.3 秒');
  assert.equal(formatLiveDuration(61_001), '1 分 1 秒');
});

test('desktop evidence only accepts a fresh matching receipt', () => {
  const receipt = { receivedAt: 100, source: 'desktop' as const, transport: 'websocket' as const, model: 'gpt' };
  assert.equal(desktopEvidence(null, null), 'unseen');
  assert.equal(desktopEvidence(receipt, 100), 'unseen');
  assert.equal(desktopEvidence(receipt, 99), 'desktop');
  assert.equal(desktopEvidence({ ...receipt, source: 'codex' }, 99), 'codex');
  assert.equal(desktopEvidence({ ...receipt, source: 'unknown' }, null), 'unknown');
});

test('live waiting excludes ongoing output and retries count each turn once', () => {
  assert.deepEqual(summarizeLiveRequests([
    { stage: 'events', elapsedMs: 710, attempts: 1 },
    { stage: 'retrying', elapsedMs: 1300, attempts: 1 },
    { stage: 'output', elapsedMs: 18000, attempts: 3 },
    { stage: 'preparing', elapsedMs: 10, attempts: 0 },
  ]), { waiting: 3, retried: 2, longestWaitMs: 1300 });
});
