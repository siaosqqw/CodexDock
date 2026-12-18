import type { CodexLocalAccessRequestAttempt, CodexLocalAccessUsageEvent, CodexLocalAccessUsageStats } from '../types/codexLocalAccess';

export function serviceSuccessRate(
  usage: Pick<CodexLocalAccessUsageStats, 'requestCount' | 'successCount' | 'clientCanceledCount'> | null | undefined,
): number | null {
  if (!usage) return null;
  const finished = usage.requestCount - usage.clientCanceledCount;
  return finished > 0 ? Math.round(usage.successCount / finished * 100) : null;
}

type RequestResult = Pick<CodexLocalAccessRequestAttempt, 'success' | 'errorCategory' | 'errorMessage' | 'failurePhase' | 'quotaExhausted' | 'overloadDetected' | 'availability'>
  & Partial<Pick<CodexLocalAccessUsageEvent, 'requestKind'>>
  & Pick<CodexLocalAccessUsageEvent, 'httpStatus' | 'proxyRoute'>;

export const recoveryLabels = {
  retried: '同号重试后已恢复',
  switched: '切号后已恢复',
  resent: '客户端补发后已恢复',
} satisfies Record<NonNullable<CodexLocalAccessUsageEvent['recovery']>, string>;

interface Failure {
  cause?: 'quota' | 'continuation';
  label: string;
  hint: string;
  source?: 'client' | 'transport' | 'upstream' | 'gateway';
  canceled?: true;
}

export function isClientInterruption(event: Pick<RequestResult, 'httpStatus' | 'errorCategory' | 'failurePhase'>): boolean {
  return event.httpStatus === 499 || event.errorCategory === 'client_disconnected' || event.errorCategory === 'client_interrupted'
    || event.errorCategory === 'client_canceled' || event.errorCategory === 'client_cancelled'
    || event.failurePhase === 'client_canceled' || event.failurePhase === 'client_cancelled';
}

const quotaCodes = new Set(['usage_limit_reached', 'insufficient_quota', 'quota_exceeded', 'subscription_sharing_usage_limit_exceeded']);
const overloadCodes = new Set(['queue_full', 'server_overloaded', 'server_is_overloaded', 'flex_unavailable', 'overloaded_error']);
const capacityCodes = new Set(['model_at_capacity', 'model_is_at_capacity', 'turn_rate_limit_exceeded']);

// A gateway status alone cannot distinguish a busy model, a quota limit or a transport failure.
export function requestFailure(event: RequestResult): Failure | null {
  if (event.success) return null;
  const { errorCategory: code, httpStatus: status, errorMessage: message } = event;
  if (isClientInterruption(event)) {
    if (code === 'client_disconnected') {
      return { label: '客户端断开', hint: '请求完成前，客户端连接已断开。请检查客户端是否仍在运行，以及本机连接是否中断。', source: 'client', canceled: true };
    }
    return { label: code === 'client_canceled' || code === 'client_cancelled' ? '已取消' : '客户端中断',
      hint: '请求在客户端一侧中断，无法据此判断上游是否成功。', source: 'client', canceled: true };
  }
  if (code === 'owner_quota_resend_required') {
    return { cause: 'quota', label: '原账号额度耗尽', hint: '网关在派发前确认原账号额度已用尽，已请求客户端补发完整上下文以便切号。', source: 'gateway' };
  }
  if (event.failurePhase === 'routing') {
    const pool = event.availability;
    // Older image rejections used the same 404 for an unsupported model and an exhausted pool.
    const imageQuota = code === 'image_source_unavailable' && pool && pool.eligible > 0
      && pool.quota === pool.eligible && pool.available === 0 && pool.attempted === 0;
    if (imageQuota || (code === 'usage_limit_reached'
      && (event.requestKind === 'image_generation' || event.requestKind === 'image_edit'))) {
      return { cause: 'quota', label: '生图账号额度不足', source: 'gateway',
        hint: '当前 Key 下没有额度充足的生图来源。可在「模型与能力」中补选账号、改为跟随账号池，或等待额度恢复。' };
    }
  }
  if (event.quotaExhausted || (code && quotaCodes.has(code)) ||
    (!event.overloadDetected && status === 429 && code === 'upstream_websocket_error' && message && /^The usage limit has been reached\.?$/i.test(message))) {
    return { cause: 'quota', label: '额度耗尽', hint: '上游报告额度已用尽，请查看对应账号的额度重置时间。', source: 'upstream' };
  }
  if (code === 'previous_response_not_found' || code === 'continuation_history_incomplete' ||
    (status === 400 && message && /^Invalid (?:`previous_response_id`|previous_response_id)\.?$/i.test(message.trim()))) {
    if (event.failurePhase === 'routing') {
      return { cause: 'continuation', label: '需要完整上下文', hint: '本轮未派发，请查看客户端是否已在原会话补发完整上下文。', source: 'gateway' };
    }
    return { cause: 'continuation', label: '对话续接失败', hint: '上游无法接续上一轮回复。请先核对工具执行情况，若对话仍未恢复，可在原会话发送「继续」。', source: 'upstream' };
  }
  if (status === 407) {
    return { label: '代理鉴权失败', hint: '代理要求身份验证。请检查代理凭据及节点授权。', source: 'transport' };
  }
  if (code === 'proxy_unavailable' || code === 'antigravity_acp_proxy_unavailable') {
    return { label: '代理不可用', hint: '请检查该账号使用的代理配置、本机代理进程或节点状态。', source: 'transport' };
  }
  const viaProxy = event.proxyRoute?.kind === 'proxy' || event.proxyRoute?.kind === 'node';
  if (viaProxy && (code === 'upstream_connect_timeout' || code === 'websocket_connect_timeout'
    || code === 'websocket_connect_failed' || code === 'upstream_unavailable')) {
    return { label: code.endsWith('_timeout') ? '代理链路超时' : '代理链路异常',
      hint: '请求通过代理访问上游时连接失败。请对照代理快照和错误原文排查，单凭此记录无法区分代理与上游故障。', source: 'transport' };
  }
  switch (code) {
    case 'client_websocket_send_timeout':
      return { label: '下游写入超时', hint: '网关未能在时限内通过 WebSocket 把数据发给客户端。请检查客户端是否仍在接收数据。', source: 'transport' };
    case 'websocket_send_timeout':
      return event.failurePhase === 'upstream_write'
        ? { label: '上游写入超时', hint: '网关未能在时限内通过 WebSocket 把请求发给上游。', source: 'transport' }
        : { label: '写入超时', hint: 'WebSocket 写入未在时限内完成。仅凭该错误码无法确定写入方向。', source: 'transport' };
    case 'websocket_send_failed':
      return event.failurePhase === 'upstream_write'
        ? { label: '上游写入失败', hint: '网关通过 WebSocket 向上游发送数据时出错。', source: 'transport' }
        : { label: '写入失败', hint: 'WebSocket 写入失败。仅凭该错误码无法确定写入方向。', source: 'transport' };
    case 'websocket_initial_timeout':
      return { label: '上游首帧超时', hint: '等待上游 WebSocket 的首个事件超时，尚未收到该次尝试的首帧。', source: 'transport' };
    case 'upstream_idle_timeout':
      return { label: '上游响应超时', hint: '在等待时限内没有收到上游数据。可对照下方首响和首字耗时，查看请求进展。', source: 'transport' };
    case 'account_pool_blocked':
      return { label: '当前没有可用账号', hint: '当前 Key 和模型可用的账号同时受到多种限制。请查看请求链路中的分类和最早可重试时间。', source: 'gateway' };
    case 'response_not_in_progress':
      return { label: '目标响应已结束', hint: '上游提示目标响应已不在进行中。请先查看上一轮结果和工具执行情况，再决定是否继续。', source: 'upstream' };
    case 'max_output_tokens':
      return { label: '达到输出上限', hint: '本轮已达到输出 Token 上限。可在原会话中继续，或调整输出上限。', source: 'upstream' };
    case 'content_filter':
      return { label: '内容过滤', hint: '上游因内容过滤提前结束了响应。', source: 'upstream' };
    case 'upstream_cancelled':
    case 'response.cancelled':
      return { label: '上游已取消', hint: '上游返回取消状态，未确认由本机发起。请检查本轮已有输出。', source: 'upstream' };
    case 'upstream_interrupted':
    case 'response.incomplete':
      return { label: code === 'upstream_interrupted' ? '上游中断' : '响应未完成', hint: '上游提前结束了响应。请核对已生成内容和工具执行情况，避免重复操作。', source: 'upstream' };
    case 'overload_pool_full':
      return { label: '账号全部满载', hint: '当前 Key 允许的账号均处于满载池，请按错误原文中的提示重试。', source: 'gateway' };
  }
  if (status != null && status < 500 && status !== 429) return null;
  if (code === 'upstream_request_scoped' || code === 'upstream_model_unavailable') return null;
  if ((code && capacityCodes.has(code)) || (message && /\bmodel (?:is )?(?:currently )?at capacity\b/i.test(message))) {
    return { label: '模型拥堵', hint: '上游报告该模型容量不足。可在请求链路查看后续尝试。', source: 'upstream' };
  }
  if ((code && overloadCodes.has(code)) || (message && /\b(?:overloaded|queue is full|queue_full|server_is_overloaded)\b/i.test(message))) {
    return { label: '上游满载', hint: '上游报告服务过载或队列已满。可在请求链路查看是否切换了账号。', source: 'upstream' };
  }
  if (status === 429) return { label: '请求受限', hint: '请求收到 429。请结合错误原文确认限制类型和可重试时间。' };
  if (code === 'upstream_websocket_error') {
    return { label: '上游返回错误', hint: '上游通过 WebSocket 返回错误，请结合错误原文和各次尝试排查。', source: 'upstream' };
  }
  return null;
}

export function attemptFailure(attempt: CodexLocalAccessRequestAttempt) {
  if (attempt.transport === 'preflight') return null;
  return requestFailure({ ...attempt, httpStatus: attempt.status });
}

export function requestFailureTitle(event: RequestResult, failure: Failure): string {
  return [event.httpStatus && `HTTP ${event.httpStatus}`, event.errorCategory, failure.hint].filter(Boolean).join(' · ');
}
