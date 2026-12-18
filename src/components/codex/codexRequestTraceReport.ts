import type { CodexLocalAccessRequestAttempt, CodexLocalAccessRequestDetail, CodexLocalAccessUsageEvent } from '../../types/codexLocalAccess';
import { attemptFailure, isClientInterruption, recoveryLabels, requestFailure } from '../../utils/codexRequestOutcome';

export type TraceEvent = Pick<CodexLocalAccessUsageEvent,
  'requestedModel' | 'modelId' | 'upstreamModel' | 'accountId' | 'email' | 'proxyRoute' |
  'authorizationRoute' | 'upstreamRetryCount' | 'responseTiming' | 'firstResponseMs' | 'outputGenerationMs' |
  'success' | 'httpStatus' | 'errorCategory' | 'failurePhase'>;

export type TraceDetail = Pick<CodexLocalAccessRequestDetail,
  'firstResponseMs' | 'failurePhase' | 'attempts' | 'truncated' | 'attemptsTruncated' | 'availability' | 'resendChain'>;

const switchBlockMessages = new Map([
  ['account_pinned', '这次请求已固定账号。请检查 Key 绑定和路由策略。'],
  ['retry_limit', '已达到重试上限。请查看前面各次尝试的结果。'],
  ['unsafe_history', '当前会话上下文无法安全转给其他账号。可新建对话再试。'],
  ['output_started', '已开始输出内容，自动重发可能造成重复。请先核对已收到的回复。'],
  ['execution_uncertain', '无法确认上游是否已执行。请先核对回复和工具执行结果，避免重复操作。'],
  ['no_alternative', '没有其他可用账号。请检查当前 Key 的授权范围和账号状态。'],
  ['pool_full', '当前 Key 可用的账号全部满载。请在满载池查看最早可试用时间。'],
  ['deadline', '已用完本次请求的重试时间。请核对上游耗时和超时设置。'],
  ['reauthorization_required', '账号需要重新授权。请在账号管理中更新授权。'],
]);

export const continuationLabels = {
  durable: '使用本机保存的历史重试',
  socket: '使用当前连接的历史重试',
  original: '使用客户端原始完整输入重试',
  full_input_requested: '已请求客户端补发完整上下文',
  missing: '缺少可核实的完整历史',
} satisfies Record<NonNullable<CodexLocalAccessRequestAttempt['continuationSource']>, string>;

export const checkpointLabels = {
  durable: '已在本机保存完整记录',
  socket_only: '仅当前连接保留完整记录，断开后可能需要客户端补发',
  unavailable: '缺少完整记录，后续可能需要客户端补发',
} satisfies Record<NonNullable<CodexLocalAccessRequestAttempt['checkpointState']>, string>;

function resendReason(attempt: CodexLocalAccessRequestAttempt, hasChain: boolean) {
  const cause = attemptFailure(attempt)?.cause;
  const prefix = cause === 'quota' ? '原账号额度已用尽，'
    : cause === 'continuation' || attempt.continuationSource === 'full_input_requested'
      ? '上一轮回复无法续接，' : '';
  return prefix + '已请求 Codex 补发完整上下文。' + (hasChain ? '' : '请查看同一会话的后续请求确认是否恢复。');
}

function isDispatch(attempt: CodexLocalAccessRequestAttempt) {
  return attempt.transport !== 'preflight' && attempt.failurePhase !== 'routing' && attempt.failurePhase !== 'identity'
    && attempt.failurePhase !== 'validation' && attempt.failurePhase !== 'preparation';
}

function handoff(previous: CodexLocalAccessRequestAttempt | undefined, current: CodexLocalAccessRequestAttempt) {
  if (!previous || previous.accountId === current.accountId) return null;
  const delay = current.startedAtMs - previous.startedAtMs - previous.latencyMs;
  return { delay: previous.startedAtMs > 0 && delay >= 0 ? delay : null };
}

export function analyzeHandoffs(event: TraceEvent, detail: TraceDetail | null) {
  if (!detail || (detail.attemptsTruncated ?? detail.truncated) || !detail.attempts.length) return null;
  const { attempts } = detail;
  if (attempts.some((attempt, index) => attempt.sequence !== index + 1 || !attempt.transport ||
    (isDispatch(attempt) && !attempt.accountId))) return null;
  let last: CodexLocalAccessRequestAttempt | undefined;
  const transfers: Array<ReturnType<typeof handoff>> = [];
  for (const attempt of attempts) {
    const sent = isDispatch(attempt);
    transfers.push(sent ? handoff(last, attempt) : null);
    if (sent) last = attempt;
  }
  const blocked = !event.success && !isClientInterruption(event) && last && !last.success
    ? last.switchBlockedReason : undefined;
  const reason = blocked === 'full_input_requested' && last
    ? resendReason(last, Boolean(detail.resendChain))
    : blocked ? switchBlockMessages.get(blocked) : undefined;
  const count = transfers.filter(Boolean).length;
  const dispatched = attempts.filter(isDispatch);
  const recovered = event.success && last?.success && dispatched.length > 1
    && dispatched.slice(0, -1).every(attempt => !attempt.success);
  const recovery = recovered ? (count > 0 ? recoveryLabels.switched : recoveryLabels.retried) : undefined;
  return { count, transfers, reason, recovery, availability: last?.availability };
}

export function duration(ms?: number | null) {
  return ms != null && Number.isSafeInteger(ms) && ms >= 0 ? ms + ' ms' : '未记录';
}

function statusCode(status?: number | null) {
  return status != null && Number.isInteger(status) && status >= 100 && status <= 599 ? 'HTTP ' + status : null;
}

export function describeResends(chain: TraceDetail['resendChain']) {
  if (!chain) return null;
  const { entries, currentIndex } = chain;
  const latest = entries[entries.length - 1];
  const summary = latest.canceled ? '最新重发已取消' : latest.success ? '重发后已恢复' : '最新重发失败';
  const rows = entries.map((entry, index) => ({
    label: index === 0 ? '原始请求' : '第 ' + index + ' 次重发',
    current: index === currentIndex,
    outcome: entry.canceled ? '已取消' : entry.success ? '成功' : '失败',
    metrics: [
      statusCode(entry.httpStatus),
      index > 0 && '距首次 ' + duration(entry.startedAtMs - entries[0].startedAtMs),
      '耗时 ' + duration(entry.latencyMs),
      entry.firstTextMs != null && '首字 ' + duration(entry.firstTextMs),
      entry.switches != null && Number.isSafeInteger(entry.switches) && '切号 ' + entry.switches + ' 次',
    ].filter(Boolean).join(' · '),
  }));
  return { summary, rows, latest };
}

// Only fixed labels and measured numbers leave the dialog. Never copy display names or raw diagnostics.
export function buildRequestTraceReport(event: TraceEvent & Pick<CodexLocalAccessUsageEvent, 'latencyMs' | 'errorMessage'>, detail: TraceDetail | null) {
  const switches = analyzeHandoffs(event, detail);
  const failure = requestFailure({ ...event, failurePhase: detail?.failurePhase ?? event.failurePhase, availability: detail?.availability });
  const outcome = event.success ? '本次成功' : failure?.canceled ? '本次已中断' : '本次失败';
  const lines = [
    'CodexDock 请求诊断（已脱敏）',
    [outcome, statusCode(event.httpStatus), failure?.label, switches?.recovery].filter(Boolean).join(' · '),
    ['总耗时 ' + duration(event.latencyMs), '首响 ' + duration(detail?.firstResponseMs ?? event.firstResponseMs),
      '首字 ' + duration(event.responseTiming?.firstTextMs), '生成 ' + duration(event.outputGenerationMs),
      event.responseTiming?.maxTextGapMs != null && '最长出字间隔 ' + duration(event.responseTiming.maxTextGapMs),
    ].filter(Boolean).join(' · '),
  ];
  if (detail?.truncated) lines.push(detail.attemptsTruncated ? '尝试记录已截断' : '诊断已截断');
  if (switches) lines.push('自动切号 ' + switches.count + ' 次');
  else if (detail?.attempts.length) lines.push('切号次数无法确认');
  else lines.push(detail ? '无尝试记录' : '无请求详情');
  const names = new Map<string, string>();
  for (const [index, attempt] of (detail?.attempts ?? []).entries()) {
    const accountId = attempt.accountId;
    let label = '本地预检';
    if (attempt.transport !== 'preflight') {
      if (accountId && !names.has(accountId)) {
        const n = names.size;
        names.set(accountId, String.fromCharCode(65 + n % 26) + (n < 26 ? '' : Math.floor(n / 26) + 1));
      }
      label = accountId ? '账号 ' + names.get(accountId) : '账号未记录';
    }
    const transfer = switches?.transfers[index];
    const cause = attemptFailure(attempt)?.label ?? (attempt.overloadDetected ? '上游满载' : '失败');
    lines.push([
      '#' + (Number.isSafeInteger(attempt.sequence) ? attempt.sequence : '?'), label,
      attempt.transport !== 'preflight' && statusCode(attempt.status),
      attempt.success ? '成功' : cause, '耗时 ' + duration(attempt.latencyMs),
      attempt.transport === 'websocket' && '上传 ' + duration(attempt.uploadMs),
      attempt.transport === 'websocket' && '等待上游 ' + duration(attempt.upstreamWaitMs),
      attempt.firstTextMs != null && '本次首字 ' + duration(attempt.firstTextMs),
      attempt.requestSize && '输入 ' + attempt.requestSize.inputBytes + ' B',
      attempt.continuationSource && continuationLabels[attempt.continuationSource],
      attempt.checkpointState && '续接记录 · ' + checkpointLabels[attempt.checkpointState],
      transfer && '切换耗时 ' + duration(transfer.delay),
      attempt.overloadRetry && '重试等待 ' + duration(attempt.overloadRetry.waitMs),
    ].filter(Boolean).join(' · '));
  }
  if (switches?.reason) lines.push((switches.count ? '停止切号 · ' : '未自动切号 · ') + switches.reason);
  const resends = describeResends(detail?.resendChain);
  if (resends) {
    lines.push('重发链路 · 客户端' + resends.summary);
    for (const row of resends.rows) lines.push(row.label + (row.current ? '（本次）' : '') + ' · ' + row.outcome + ' · ' + row.metrics);
  }
  return lines.join('\n');
}
