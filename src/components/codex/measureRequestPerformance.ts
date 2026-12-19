import type { CodexLocalAccessUsageEvent } from '../../types/codexLocalAccess';
import { aggregateOutputSpeed, type OutputSpeedSample } from '../../utils/codexOutputSpeed.ts';

type PerformanceSample = OutputSpeedSample & Pick<CodexLocalAccessUsageEvent, 'responseTiming' | 'upstreamRetryCount'>;

export function summarizeRequestPerformance(events: readonly PerformanceSample[]) {
  const times = events.flatMap(event => {
    const ms = event.responseTiming?.firstTextMs;
    return ms == null ? [] : [ms];
  }).sort((left, right) => left - right);
  const middle = Math.floor(times.length / 2);
  const retries = events.flatMap(event => event.upstreamRetryCount ?? []);
  return {
    medianFirstTextMs: !times.length ? null : times.length % 2
      ? times[middle] : (times[middle - 1] + times[middle]) / 2,
    firstTextSamples: times.length,
    speed: aggregateOutputSpeed(events),
    retries: retries.length ? retries.reduce((sum, count) => sum + count, 0) : null,
    retrySamples: retries.length,
  };
}
