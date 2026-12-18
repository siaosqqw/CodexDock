import assert from 'node:assert/strict';
import test from 'node:test';
import { outputSpeedUnavailableReason } from './codexOutputSpeed';
import { requestDiagnosticPhaseLabel, requestTimeoutDiagnostic } from './codexRequestDiagnostics';
import { requestFailure, requestFailureTitle, serviceSuccessRate } from './codexRequestOutcome';

const busy = {
  success: false, httpStatus: 503, errorCategory: 'upstream_websocket_error',
  errorMessage: 'Our servers are currently overloaded. Please try again later.',
};

test('an explicit upstream capacity error, an exhausted quota and a generic failure remain distinct', () => {
  const failure = requestFailure(busy);
  assert.ok(failure);
  assert.equal(failure.label, '上游满载');
  assert.equal(requestFailure({ ...busy, success: true }), null);
  assert.equal(requestFailure({ ...busy, errorMessage: 'Service unavailable' })?.label, '上游返回错误');
  assert.equal(requestFailure({ ...busy, errorMessage: 'Bad gateway', errorCategory: 'upstream_error' }), null);
  assert.equal(requestFailure({ ...busy, errorCategory: 'model_at_capacity' })?.label, '模型拥堵');
  assert.equal(requestFailure({ ...busy, errorCategory: 'overload_pool_full' })?.label, '账号全部满载');
  assert.equal(requestFailure({ ...busy, httpStatus: 429, errorMessage: 'The usage limit has been reached' })?.label, '额度耗尽');
  assert.equal(requestFailure({ ...busy, httpStatus: 429, errorMessage: 'Too many requests' })?.label, '请求受限');
  assert.equal(requestFailure({ ...busy, httpStatus: 401 }), null);
  assert.equal(requestFailure({ ...busy, errorCategory: 'upstream_request_scoped' }), null);
  assert.equal(requestFailure({ ...busy, errorCategory: 'insufficient_quota' })?.label, '额度耗尽');
  const title = requestFailureTitle({ ...busy, errorMessage: 'sensitive@example.test' }, failure);
  assert.match(title, /HTTP 503.*upstream_websocket_error/);
  assert.doesNotMatch(title, /sensitive/);
});

test('image routing quota is distinct from upstream limits and genuine model mismatches', () => {
  const local = { success: false, httpStatus: 429, errorCategory: 'usage_limit_reached', failurePhase: 'routing' };
  for (const requestKind of ['image_generation', 'image_edit'] as const) {
    const failure = requestFailure({ ...local, requestKind });
    assert.ok(failure);
    assert.equal(failure.source, 'gateway');
    assert.equal(failure.cause, 'quota');
    assert.match(failure.hint, /跟随账号池/);
    assert.equal(requestFailure({ ...local, requestKind, failurePhase: 'upstream' })?.source, 'upstream');
  }
  const old = { ...local, httpStatus: 404, errorCategory: 'image_source_unavailable' };
  const availability = { eligible: 1, quota: 1, paused: 0, overloaded: 0, cooling: 0, unauthorized: 0, attempted: 0, available: 0 };
  assert.equal(requestFailure({ ...old, availability })?.label, '生图账号额度不足');
  assert.equal(requestFailure(old), null);
  assert.equal(requestFailure({ ...old, availability: { ...availability, eligible: 0, quota: 0 } }), null);
  assert.equal(requestFailure({ ...old, availability: { ...availability, eligible: 2, paused: 1 } }), null);
});

test('WebSocket write direction and the first frame are only identified with corresponding evidence', () => {
  const result = (errorCategory: string) => requestFailure({ success: false, httpStatus: 504, errorCategory });
  assert.equal(result('client_websocket_send_timeout')?.label, '下游写入超时');
  assert.equal(result('websocket_send_timeout')?.label, '写入超时');
  assert.equal(requestFailure({ success: false, errorCategory: 'websocket_send_timeout', failurePhase: 'upstream_write' })?.label, '上游写入超时');
  assert.equal(requestFailure({ success: false, errorCategory: 'websocket_send_failed', failurePhase: 'upstream_write' })?.label, '上游写入失败');
  assert.equal(requestDiagnosticPhaseLabel('upstream', String, 'websocket_send_timeout'), 'WebSocket 写入');
  assert.equal(requestDiagnosticPhaseLabel('stream_open', String), '等待上游首帧');
  assert.equal(requestDiagnosticPhaseLabel('upstream_write', String), '向上游写入');
  assert.match(requestDiagnosticPhaseLabel('downstream', String), /downstream_delivery/);
  assert.equal(result('websocket_initial_timeout')?.label, '上游首帧超时');
  assert.equal(result('upstream_idle_timeout')?.label, '上游响应超时');
  assert.doesNotMatch(result('upstream_idle_timeout')!.hint, /流已建立/);
  assert.equal(result('unknown'), null);
});

test('client disconnection is not a gateway failure or proof of an intentional cancellation', () => {
  const event = { success: false, errorCategory: 'client_disconnected', outputTokens: 0, outputGenerationMs: null };
  assert.equal(requestFailure(event)?.label, '客户端断开');
  for (const interrupted of [event, { ...event, errorCategory: 'client_interrupted' }, { ...event, errorCategory: 'client_canceled' },
    { ...event, errorCategory: 'client_cancelled' }, { ...event, errorCategory: '', httpStatus: 499 }]) {
    assert.equal(requestFailure(interrupted)?.canceled, true);
    assert.equal(outputSpeedUnavailableReason(interrupted), 'canceled');
    assert.equal(requestTimeoutDiagnostic(interrupted)?.kind, 'canceled');
  }
  assert.equal(requestFailure({ success: false, failurePhase: 'client_cancelled' })?.canceled, true);
  assert.equal(outputSpeedUnavailableReason({ ...event, errorCategory: 'client_websocket_send_timeout' }), 'failed');
});

test('service success rate excludes client interruptions and distinguishes no result from failure', () => {
  assert.equal(serviceSuccessRate({ requestCount: 5, successCount: 3, clientCanceledCount: 1 }), 75);
  assert.equal(serviceSuccessRate({ requestCount: 1, successCount: 0, clientCanceledCount: 0 }), 0);
  assert.equal(serviceSuccessRate({ requestCount: 1, successCount: 0, clientCanceledCount: 1 }), null);
  assert.equal(serviceSuccessRate(undefined), null);
});

test('proxy diagnostics distinguish explicit errors and connection failures from upstream responses', () => {
  const proxyRoute = { kind: 'node' as const, name: 'private-test-node' };
  const event = { success: false, proxyRoute, errorCategory: 'websocket_connect_failed', httpStatus: 502 };
  assert.equal(requestFailure(event)?.label, '代理链路异常');
  assert.doesNotMatch(requestFailure(event)!.hint, /private-test-node/);
  assert.equal(requestFailure({ ...event, errorCategory: 'upstream_connect_timeout' })?.label, '代理链路超时');
  assert.equal(requestFailure({ ...event, proxyRoute: { kind: 'direct', name: '' } }), null);
  assert.equal(requestFailure({ ...event, errorCategory: 'queue_full', httpStatus: 503 })?.label, '上游满载');
  assert.equal(requestFailure({ ...event, errorCategory: 'rate_limit', httpStatus: 429 })?.label, '请求受限');
  assert.equal(requestFailure({ success: false, errorCategory: 'proxy_unavailable' })?.label, '代理不可用');
  assert.equal(requestFailure({ success: false, httpStatus: 407 })?.label, '代理鉴权失败');
});

test('区分响应终止原因、客户端停止和混合阻塞', () => {
  for (const [errorCategory, label] of Object.entries({
    response_not_in_progress: '目标响应已结束',
    'response.incomplete': '响应未完成',
    upstream_cancelled: '上游已取消',
    upstream_interrupted: '上游中断',
    max_output_tokens: '达到输出上限',
    content_filter: '内容过滤',
    account_pool_blocked: '当前没有可用账号',
  })) {
    const result = requestFailure({ success: false, httpStatus: errorCategory === 'account_pool_blocked' ? 503 : 200, errorCategory });
    assert.equal(result?.label, label);
    assert.equal(result?.canceled, undefined);
  }
  assert.equal(requestFailure({ success: false, httpStatus: 499, errorCategory: 'client_interrupted' })?.canceled, true);
});

test('rejected previous response is distinct from overload and unrelated parameter errors', () => {
  const rejected = { success: false, errorCategory: 'upstream_request_scoped', httpStatus: 400 };
  for (const errorMessage of ['Invalid `previous_response_id`.', 'Invalid previous_response_id']) {
    assert.equal(requestFailure({ ...rejected, errorMessage })?.label, '对话续接失败');
  }
  const note = requestFailure({ ...rejected, errorCategory: 'previous_response_not_found' });
  assert.ok(note);
  assert.match(note.hint, /原会话/);
  assert.equal(requestFailure({ ...rejected, errorMessage: 'Invalid previous_response_id format' }), null);
  assert.equal(requestFailure({ ...rejected, success: true, errorCategory: 'previous_response_not_found' }), null);
});

test('local owner quota evidence remains separate from a rejected upstream anchor', () => {
  const local = { success: false, failurePhase: 'routing', httpStatus: 400 };
  const quota = requestFailure({ ...local, errorCategory: 'owner_quota_resend_required' });
  assert.equal(quota?.cause, 'quota');
  assert.equal(quota?.source, 'gateway');
  const legacy = requestFailure({ ...local, errorCategory: 'previous_response_not_found' });
  assert.equal(legacy?.label, '需要完整上下文');
  assert.equal(legacy?.source, 'gateway');
});
