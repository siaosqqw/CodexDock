import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeRequestPerformance } from './measureRequestPerformance.ts';

const measured = {
  responseTiming: { stream: 'websocket' as const, firstTextMs: 0, initialLocalPrepareMs: 0, firstUpstreamResponseMs: 0 },
  success: true, errorCategory: '', outputGenerationMs: 2000, outputTokens: 240, upstreamRetryCount: 0,
};
const legacy = { success: true, errorCategory: '', outputTokens: 0, firstResponseMs: 111, latencyMs: 1200 };

test('performance preserves 0 ms and zero retries, excludes unavailable fields, and weights measured speed', () => {
  assert.deepEqual(summarizeRequestPerformance([
    measured,
    { ...measured, responseTiming: { ...measured.responseTiming, firstTextMs: 401 }, outputGenerationMs: 1000,
      outputTokens: 360, upstreamRetryCount: 2 },
    { ...legacy, success: false, errorCategory: 'client_canceled', upstreamRetryCount: 1 },
    legacy,
  ]), {
    firstTextSamples: 2, medianFirstTextMs: 200.5,
    speed: { samples: 2, tokensPerSecond: 200 },
    retrySamples: 3, retries: 3,
  });
});

test('legacy, failed and tool-only events never synthesize text timings or retry counts', () => {
  assert.deepEqual(summarizeRequestPerformance([
    legacy, { ...legacy, success: false, errorCategory: 'timeout' },
    { ...legacy, responseTiming: { ...measured.responseTiming, firstTextMs: null } },
  ]), {
    firstTextSamples: 0, medianFirstTextMs: null,
    speed: { samples: 0, tokensPerSecond: null },
    retrySamples: 0, retries: null,
  });
});

test('performance median is independent of request order and single sends count as zero retries', () => {
  const data = [640, 30, 105].map(firstTextMs => ({
    ...measured, responseTiming: { ...measured.responseTiming, firstTextMs },
  }));
  const summary = summarizeRequestPerformance(data);
  assert.equal(summary.medianFirstTextMs, 105);
  assert.equal(summary.retries, 0);
  assert.equal(summary.retrySamples, 3);
  assert.deepEqual(data.map(event => event.responseTiming.firstTextMs), [640, 30, 105]);
});
