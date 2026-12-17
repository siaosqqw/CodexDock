import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accountImpactReasons, rankRequests, requestAlerts, requestSegments, speedTrend, waitBreakdown, summarizeInsights, summarizeSwitches, type InsightSample,
} from './codexRequestInsightsStats.ts';

const now = 1_800_000_000_000;
const responses = (ms: number): InsightSample => ({
  timestamp: now, latencyMs: ms + 2000, accountId: 'a', upstreamModel: 'model-1', success: true,
  errorCategory: '', httpStatus: 200, upstreamRetryCount: 0,
  outputTokens: 240, outputGenerationMs: 2000,
  responseTiming: { stream: 'websocket', initialLocalPrepareMs: 1, firstUpstreamResponseMs: 2, firstTextMs: ms },
});
const missing: InsightSample = {
  accountId: 'gone', upstreamModel: '', timestamp: now, latencyMs: 100, success: true, errorCategory: '',
  httpStatus: null, upstreamRetryCount: null, responseTiming: null, outputTokens: 0, outputGenerationMs: null,
};
const identities = new Map([
  ['a', { provider: 'A', account: 'same name' }],
  ['b', { provider: 'B', account: 'same name' }],
  ['c', { provider: 'A', account: 'alias' }],
]);
const failed: InsightSample = { ...responses(20), success: false, errorCategory: 'upstream_idle_timeout', httpStatus: 504, upstreamRetryCount: 2 };

test('insights use measured denominators, weighted speed, preserved zero, and nearest-rank P95', () => {
  const summary = summarizeInsights([responses(0), { ...responses(200), outputTokens: 360, outputGenerationMs: 1000 }, failed, missing]);
  assert.deepEqual(summary, {
    count: 4, p50: 20, p95: 200, speed: 200, retry: 1 / 3, success: 3 / 4,
    timingCount: 3, retryCount: 3, speedCount: 2,
  });
  const sorted = summarizeInsights(Array.from({ length: 20 }, (_, i) => responses(20 - i)));
  assert.equal(sorted.p95, 19);
  assert.equal(sorted.p50, 10.5);
  assert.equal(summarizeInsights([responses(0)]).p95, 0);
  assert.equal(summarizeInsights([missing]).retry, null);
  assert.equal(summarizeInsights([]).success, null);
});

test('insights group by provider or stable account ID, sort unknown metrics last and never infer unrecorded models', () => {
  const rows = [missing, responses(12), { ...responses(30), accountId: 'b' }, { ...responses(32), accountId: 'c' }];
  const providers = rankRequests(rows, identities, 'provider', 'p50', false);
  assert.deepEqual(providers.map(r => [r.label, r.count, r.p50]), [['A', 2, 22], ['B', 1, 30], [undefined, 1, null]]);
  assert.deepEqual(rankRequests(rows, identities, 'provider', 'p50', true).map(r => r.label), ['B', 'A', undefined]);
  assert.equal(rankRequests(rows, identities, 'account', 'count', true).length, 4);
  assert.deepEqual(rankRequests(rows, identities, 'protocol', 'count', true).map(r => r.label), ['WebSocket', undefined]);
  assert.deepEqual(rankRequests(rows, identities, 'model', 'count', true).map(r => r.label), ['model-1', undefined]);
});

test('alerts require fresh evidence, group failures per provider and clear on recovery', () => {
  const outage = [failed, { ...failed, accountId: 'c' }, failed, missing, responses(1)];
  const result = requestAlerts(outage, identities, now);
  assert.equal(result.alerts.length, 2);
  assert.deepEqual(result.failing, ['A']);
  assert.deepEqual(requestAlerts(outage, identities, now + 900_001), { alerts: [], failing: [] });
  assert.deepEqual(requestAlerts([responses(2), ...outage], identities, now).failing, []);
  assert.deepEqual(requestAlerts([failed, failed, failed], new Map(), now).failing, []);
  assert.deepEqual(requestAlerts([failed, failed, missing, missing, missing], identities, now).alerts, []);
});

test('proxy ranking separates recorded routes, direct connections and missing evidence', () => {
  const rows: InsightSample[] = [
    { ...responses(20), proxyRoute: { kind: 'proxy', name: 'west' } },
    { ...responses(40), proxyRoute: { kind: 'proxy', name: 'west' } },
    { ...responses(15), proxyRoute: { kind: 'node', name: 'west' } },
    { ...responses(0), proxyRoute: { kind: 'direct', name: '' } },
    missing,
  ];
  assert.deepEqual(rankRequests(rows, identities, 'proxy', 'p50', false)
    .map(row => [row.key, row.count, row.p50, row.speed]), [
    ['direct', 1, 0, 120], ['node:west', 1, 15, 120], ['proxy:west', 2, 30, 120], [undefined, 1, null, null],
  ]);
});

test('switch success uses completed requests while causes count individual handoffs', () => {
  const stats = {
    samples: 10, requests: 2, hops: 3, recovered: 1, delaySamples: 2, p50Ms: 10, p95Ms: 20,
    reasons: { limited: 1, overload: 2 },
  };
  assert.deepEqual(summarizeSwitches(stats), {
    success: 0.5, reasons: [{ label: '上游满载', count: 2 }, { label: '限流', count: 1 }],
  });
  assert.deepEqual(summarizeSwitches({
    samples: 0, requests: 0, hops: 0, recovered: 0, delaySamples: 0, p50Ms: null, p95Ms: null, reasons: {},
  }), { success: null, reasons: [] });
});

test('slow request segments use matching clocks only and retain measured zero milliseconds', () => {
  assert.deepEqual(requestSegments({ ...responses(530), firstResponseMs: 300 }), [
    { label: '本地准备', ms: 1 }, { label: '发出至首响', ms: 2 },
    { label: '首响至首字', ms: 230 }, { label: '首响至结束', ms: 2000 },
  ]);
  assert.deepEqual(requestSegments(missing), []);
  assert.deepEqual(requestSegments({ ...responses(0), firstResponseMs: 0 })[2], { label: '首响至首字', ms: 0 });
  for (const firstResponseMs of [null, 901]) {
    assert.ok(!requestSegments({ ...responses(900), firstResponseMs }).some(part => part.label === '首响至首字'));
  }
});

test('account impact shows measured zero and ranks reasons by failure time then attempts', () => {
  assert.deepEqual(accountImpactReasons({
    quota: { attempts: 2, latencyMs: 30 }, network: { attempts: 3, latencyMs: 30 },
    timeout: { attempts: 1, latencyMs: 50 }, limited: { attempts: 5, latencyMs: 0 },
  }), [
    { label: '超时', attempts: 1, latencyMs: 50 },
    { label: '连接异常', attempts: 3, latencyMs: 30 },
    { label: '额度耗尽', attempts: 2, latencyMs: 30 },
    { label: '限流', attempts: 5, latencyMs: 0 },
  ]);
});

test('account ranking measures the winning attempt without the rejected account wait', () => {
  const replacement = { ...responses(6000), upstreamRetryCount: 1, attemptFirstTextMs: 110 };
  const oldChain = { ...responses(6200), upstreamRetryCount: 1 };
  const account = rankRequests([replacement, oldChain, responses(150)], identities, 'account', 'count', true)[0];
  assert.deepEqual([account.p50, account.timingCount, account.count], [130, 2, 3]);
  assert.equal(rankRequests([replacement], identities, 'model', 'p50', false)[0].p50, 6000);
  assert.equal(rankRequests([oldChain], identities, 'account', 'p50', false)[0].p50, null);
});

test('workload grouping keeps unknown history separate from observed normal and reasoning calls', () => {
  const rows: InsightSample[] = [
    { ...responses(60), workload: 'normal' }, { ...responses(600), workload: 'reasoning' },
    { ...responses(800), workload: 'long' }, { ...responses(1000), workload: 'long_reasoning' }, missing,
  ];
  assert.deepEqual(rankRequests(rows, identities, 'workload', 'p50', false).map(r => r.label),
    ['普通请求', '高推理', '长上下文', '长上下文 · 高推理', undefined]);
});

test('rolling trend bins clip older and future records, preserve zero and never fill measurement gaps', () => {
  const samples = [responses(0), { ...responses(500), timestamp: now - 3_600_000 },
    { ...responses(800), timestamp: now - 3_600_001 }, { ...responses(40), timestamp: now + 1 }];
  const hour = speedTrend(samples, now, 1);
  assert.equal(hour.length, 12);
  assert.deepEqual([hour[0].p50, hour[1].p50, hour[11].p50], [500, null, 0]);
  assert.equal(hour.reduce((n, b) => n + b.count, 0), 2);
  assert.equal(speedTrend(samples, now, 24)[11].count, 3);
  assert.equal(speedTrend([], now, 1)[0].speed, null);
});

test('wait highlights do not blame an account for an unmeasured or multi-attempt delay', () => {
  const sample = { ...responses(500), upstreamRetryCount: 0, firstResponseMs: 100 };
  assert.equal(waitBreakdown(sample), '最长阶段 · 首响后等待正文');
  assert.equal(waitBreakdown({ ...sample, upstreamRetryCount: 1 }), '涉及重试，查看各次尝试');
  assert.equal(waitBreakdown({ ...sample, firstResponseMs: 750 }), null);
  assert.equal(waitBreakdown({ ...sample, upstreamRetryCount: undefined }), null);
  assert.equal(waitBreakdown({ ...sample, firstResponseMs: 498 }), null);
});
