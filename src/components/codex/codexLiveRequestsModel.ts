export interface LiveReceipt {
  receivedAt: number;
  source: 'desktop' | 'codex' | 'unknown';
  transport: 'websocket' | 'http';
  model: string;
}

export interface LiveRequest extends LiveReceipt {
  id: number;
  stage: 'preparing' | 'waiting' | 'retrying' | 'events' | 'output';
  attempts: number;
  elapsedMs: number;
  textIdleMs: number | null;
  charsPerSecond: number | null;
}

export interface LiveSnapshot {
  activeCount: number;
  requests: LiveRequest[];
  recent: LiveReceipt | null;
}

export const stageLabels: Record<LiveRequest['stage'], string> = {
  preparing: '准备请求',
  waiting: '等待上游',
  retrying: '准备重试',
  events: '已收到事件，等待正文',
  output: '正在输出',
};

export function formatLiveDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return (ms / 1000).toFixed(1) + ' 秒';
  return Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
}

export function desktopEvidence(recent: LiveReceipt | null, since: number | null) {
  if (!recent || (since !== null && recent.receivedAt <= since)) return 'unseen';
  return recent.source;
}

export function summarizeLiveRequests(rows: Pick<LiveRequest, 'stage' | 'elapsedMs' | 'attempts'>[]) {
  let waiting = 0;
  let retried = 0;
  let longestWaitMs = 0;
  for (const row of rows) {
    if (row.stage !== 'output') {
      waiting++;
      longestWaitMs = Math.max(longestWaitMs, row.elapsedMs);
    }
    if (row.stage === 'retrying' || row.attempts > 1) retried++;
  }
  return { waiting, retried, longestWaitMs };
}
