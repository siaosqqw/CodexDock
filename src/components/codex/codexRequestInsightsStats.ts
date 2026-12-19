import type { CodexAttemptWorkload, CodexLocalAccessUsageEvent } from '../../types/codexLocalAccess';
import { summarizeRequestPerformance } from './measureRequestPerformance.ts';

export interface InsightSample extends Pick<CodexLocalAccessUsageEvent,
  'accountId' | 'timestamp' | 'latencyMs' | 'proxyRoute' | 'success' | 'errorCategory' | 'outputTokens' | 'outputGenerationMs' | 'responseTiming'> {
  upstreamModel: string;
  workload?: CodexAttemptWorkload | null;
  attemptFirstTextMs?: number | null;
  httpStatus: number | null;
  upstreamRetryCount: number | null;
}

export interface InsightSnapshot {
  checkedAt: number;
  limited: boolean;
  overload: { requests: number; attempts: number; recovered: number; failed: number; cancelled: number; pending: number };
  switches: {
    recent: {
      timestamp: number;
      fromAccountId: string;
      toAccountId: string;
      reason: typeof switchReasons[number][0];
      delayMs: number | null;
      success: boolean;
    } | null;
    samples: number;
    requests: number;
    hops: number;
    recovered: number;
    delaySamples: number;
    p50Ms: number | null;
    p95Ms: number | null;
    reasons: Partial<Record<typeof switchReasons[number][0], number>>;
  };
  samples: InsightSample[];
  slowest: CodexLocalAccessUsageEvent[];
  failedWithoutTextCount: number;
  failedWithoutText: CodexLocalAccessUsageEvent[];
}

const switchReasons = [
  ['overload', '上游满载'], ['limited', '限流'], ['quota', '额度耗尽'], ['authorization', '授权失败'],
  ['timeout', '超时'], ['network', '连接异常'], ['upstream', '上游错误'], ['other', '其他'],
] as const;

export const turnOutcomes = {
  switched: '切号恢复', resent: '补发恢复', retried: '同号恢复', failed: '未恢复', canceled: '补发取消',
} as const;
export const workloadLabels = {
  normal: '普通请求', long: '长上下文', reasoning: '高推理', long_reasoning: '长上下文 · 高推理',
} satisfies Record<CodexAttemptWorkload, string>;
export const impactLabels = new Map<string, string>(switchReasons);

export interface AccountImpactSnapshot {
  turns: Record<keyof typeof turnOutcomes, number>;
  checkedAt: number;
  samples: number;
  missing: number;
  truncated: number;
  incomplete: number;
  accounts: {
    accountId: string;
    requests: number;
    attempts: number;
    recovered: number;
    recent: {
      timestamp: number;
      reason: typeof switchReasons[number][0];
      status: number | null;
      latencyMs: number;
      outcome: keyof typeof turnOutcomes;
    }[];
    latencyMs: number;
    reasons: Partial<Record<typeof switchReasons[number][0], { attempts: number; latencyMs: number }>>;
  }[];
}

export function accountImpactReasons(reasons: AccountImpactSnapshot['accounts'][number]['reasons']) {
  return switchReasons.flatMap(([key, label]) => {
    const reason = reasons[key];
    return reason ? [{ label, ...reason }] : [];
  }).sort((a, b) => b.latencyMs - a.latencyMs || b.attempts - a.attempts);
}

export function summarizeSwitches(stats: Omit<InsightSnapshot['switches'], 'recent'>) {
  return {
    success: stats.requests ? stats.recovered / stats.requests : null,
    reasons: switchReasons.flatMap(([key, label]) => {
      const count = stats.reasons[key];
      return count ? [{ label, count }] : [];
    }).sort((a, b) => b.count - a.count),
  };
}

export function requestSegments(row: Pick<CodexLocalAccessUsageEvent, 'responseTiming' | 'firstResponseMs' | 'outputGenerationMs'>) {
  const timing = row.responseTiming;
  const first = row.firstResponseMs;
  const text = timing?.firstTextMs;
  // Only the first event and first visible text share the request start clock.
  const wait = first != null && text != null && text >= first ? text - first : null;
  return [
    { label: '本地准备', ms: timing?.initialLocalPrepareMs },
    { label: '发出至首响', ms: timing?.firstUpstreamResponseMs },
    { label: '首响至首字', ms: wait },
    { label: '首响至结束', ms: row.outputGenerationMs },
    { label: '最长出字间隔', ms: timing?.maxTextGapMs },
  ].filter(segment => segment.ms != null);
}

export const dimensions = { provider: '供应商', model: '实际模型', account: '账号', proxy: '请求代理', protocol: '客户端协议', workload: '请求类型' };
export type Dimension = keyof typeof dimensions;
export const metrics = { count: '请求数', p50: '首字 P50', p95: '首字 P95', speed: '生成速度', retry: '重试率', success: '成功率' };
export type Metric = keyof typeof metrics;
export type Identity = { provider?: string; account?: string };

export function summarizeInsights(rows: InsightSample[]) {
  const events = rows.map(row => ({ ...row, upstreamRetryCount: row.upstreamRetryCount ?? undefined }));
  const stats = summarizeRequestPerformance(events);
  const times = rows.flatMap(row => row.responseTiming?.firstTextMs ?? []).sort((a, b) => a - b);
  const retried = rows.filter(row => row.upstreamRetryCount != null && row.upstreamRetryCount > 0).length;
  return {
    count: rows.length, p50: stats.medianFirstTextMs,
    p95: times.length ? times[Math.ceil(times.length * 0.95) - 1] : null,
    speed: stats.speed.tokensPerSecond,
    retry: stats.retrySamples ? retried / stats.retrySamples : null,
    success: rows.length ? rows.filter(row => row.success).length / rows.length : null,
    timingCount: times.length, retryCount: stats.retrySamples, speedCount: stats.speed.samples,
  };
}

export function rankRequests(samples: InsightSample[], identities: Map<string, Identity>, dimension: Dimension,
  sort: Metric, descending: boolean) {
  const groups = new Map<string | undefined, InsightSample[]>();
  for (const row of samples) {
    const key = dimension === 'model' ? row.upstreamModel.trim() || undefined
      : dimension === 'provider' ? identities.get(row.accountId)?.provider
      : dimension === 'account' ? row.accountId || undefined
      : dimension === 'workload' ? row.workload ?? undefined
      : dimension === 'proxy' ? proxyGroup(row.proxyRoute)
      : row.responseTiming?.stream;
    const current = groups.get(key);
    if (current) current.push(row);
    else groups.set(key, [row]);
  }
  return [...groups].map(([key, rows]) => {
    const label = dimension === 'account' && key ? identities.get(key)?.account
      : dimension === 'proxy' && key ? key === 'direct' ? '直连' : key.slice(key.indexOf(':') + 1)
      : dimension === 'workload' && rows[0].workload ? workloadLabels[rows[0].workload]
      : dimension === 'protocol' ? key === 'sse' ? 'HTTP SSE' : key === 'websocket' ? 'WebSocket' : undefined
      : key;
    const timed = dimension === 'account' ? rows.map(row => {
      if (!row.responseTiming) return row;
      // A historical multi-attempt total is not a sample for the last account.
      const firstTextMs = row.attemptFirstTextMs ?? (row.upstreamRetryCount === 0 ? row.responseTiming.firstTextMs : null);
      return { ...row, responseTiming: { ...row.responseTiming, firstTextMs } };
    }) : rows;
    return { key, label, ...summarizeInsights(timed) };
  }).sort((a, b) => {
    const x = a[sort], y = b[sort];
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    return (descending ? y - x : x - y) || b.count - a.count;
  });
}

function proxyGroup(route: InsightSample['proxyRoute']) {
  if (route?.kind === 'direct') return 'direct';
  if ((route?.kind === 'node' || route?.kind === 'proxy') && route.name.trim()) {
    return route.kind + ':' + route.name.trim();
  }
}

const timeoutCategories = new Set(['upstream_timeout', 'upstream_connect_timeout', 'upstream_total_timeout',
  'upstream_idle_timeout', 'upstream_first_byte_timeout', 'timeout']);

// Samples are newest first. Never combine unrelated unknown providers into a failure streak.
export function requestAlerts(samples: InsightSample[], identities: Map<string, Identity>, now: number) {
  const recent = samples.filter(row => row.timestamp >= now - 15 * 60_000);
  const alerts: string[] = [];
  if (recent.length >= 3 && recent.slice(0, 3).every(row => !row.success &&
    (row.httpStatus === 504 || timeoutCategories.has(row.errorCategory)))) {
    alerts.push('最近 3 次请求连续超时');
  }
  if (recent.length >= 5) {
    const retried = recent.slice(0, 5).filter(row => row.upstreamRetryCount != null && row.upstreamRetryCount > 0).length;
    if (retried >= 3) alerts.push('最近 5 次请求中有 ' + retried + ' 次发生重试');
  }
  const streaks = new Map<string, number>();
  for (const row of recent) {
    const provider = identities.get(row.accountId)?.provider;
    if (!provider) continue;
    const previous = streaks.get(provider) ?? 0;
    if (previous < 0 || previous >= 3) continue;
    streaks.set(provider, row.success ? -1 : previous + 1);
  }
  const failing = [...streaks].filter(([, streak]) => streak === 3).map(([name]) => name);
  return { alerts, failing };
}

export function speedTrend(samples: InsightSample[], checkedAt: number, hours: 1 | 24) {
  const step = hours * 3_600_000 / 12;
  const start = checkedAt - 12 * step;
  const buckets = Array.from({ length: 12 }, () => new Array<InsightSample>());
  for (const sample of samples) {
    if (sample.timestamp < start || sample.timestamp > checkedAt) continue;
    const index = Math.min(11, Math.floor((sample.timestamp - start) / step));
    buckets[index].push(sample);
  }
  return buckets.map((rows, i) => ({
    start: start + i * step, end: start + (i + 1) * step, ...summarizeInsights(rows),
  }));
}

export function waitBreakdown(row: Pick<CodexLocalAccessUsageEvent,
  'responseTiming' | 'firstResponseMs' | 'upstreamRetryCount'>) {
  const timing = row.responseTiming;
  const first = row.firstResponseMs;
  const text = timing?.firstTextMs;
  if (text == null || first == null || text < first) return null;
  // A retry can include several upstream waits. Never attribute it all to one stage.
  if (row.upstreamRetryCount && row.upstreamRetryCount > 0) return '涉及重试，查看各次尝试';
  if (row.upstreamRetryCount == null || timing?.initialLocalPrepareMs == null || timing.firstUpstreamResponseMs == null) return null;
  const phases = [
    { name: '本地准备', ms: timing.initialLocalPrepareMs },
    { name: '等待上游首响', ms: timing.firstUpstreamResponseMs },
    { name: '首响后等待正文', ms: text - first },
  ].sort((a,b) => b.ms - a.ms);
  return phases[0].ms > phases[1].ms ? '最长阶段 · ' + phases[0].name : null;
}
