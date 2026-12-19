import assert from 'node:assert/strict';
import test from 'node:test';
import { createInstance } from 'i18next';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CodexRequestTrace } from './CodexRequestTrace';
import { buildRequestTraceReport } from './codexRequestTraceReport';
import type { CodexLocalAccessRequestAttempt } from '../../types/codexLocalAccess';

type Props = ComponentProps<typeof CodexRequestTrace>;
const request: Props['event'] = {
  success: true, errorCategory: '',
  requestedModel: 'client-alias', modelId: 'gateway-name', upstreamModel: 'served-model',
  accountId: 'b', email: 'b@example.test', proxyRoute: { kind: 'node', name: 'private-node' },
  firstResponseMs: 300, upstreamRetryCount: 1,
  responseTiming: { stream: 'sse', firstTextMs: 870, initialLocalPrepareMs: 105, firstUpstreamResponseMs: 160 },
};
const failed: CodexLocalAccessRequestAttempt = {
  sequence: 1, accountId: 'a', accountEmail: 'a@example.test', modelId: 'served-model',
  transport: 'websocket', startedAtMs: 1, latencyMs: 120, status: 503, success: false,
};
const recovered: CodexLocalAccessRequestAttempt = {
  ...failed, sequence: 2, accountId: 'b', accountEmail: 'b@example.test', success: true, status: 200,
  overloadRetry: { retry: 1, waitMs: 90, recoveryMs: 320 },
};

async function render(event: Props['event'], detail: Props['detail'], privacy = false) {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: {} });
  return renderToStaticMarkup(createElement(CodexRequestTrace, {
    event, detail, t: i18n.t,
    accounts: new Map([['b', { api_provider_name: 'private-vendor' }]]),
    accountDisplayNames: new Map([['b', 'account-B']]),
    maskAccountText: value => privacy ? '***' : String(value),
  }));
}

test('trace uses the recorded mapping, proxy, ordered retries and matching first-event and text clocks', async () => {
  const html = await render(request, { attempts: [failed, recovered], truncated: false });
  assert.match(html, /client-alias.*served-model.*account-B.*当前供应商 private-vendor.*private-node/);
  assert.match(html, /#1.*a@example.test.*HTTP 503.*#2.*account-B.*成功.*重试等待 90 ms/);
  assert.match(html, /上游重试 1 次.*首响至首字.*570 ms/);
  assert.doesNotMatch(html, /gateway-name|710 ms/);
});

test('trace masks account, current provider and proxy labels, including failed attempts', async () => {
  const html = await render(request, { attempts: [failed, recovered], truncated: false }, true);
  assert.doesNotMatch(html, /example.test|private-vendor|account-B|private-node/);
  assert.match(html, /\*\*\*.*HTTP 503/);
});

test('trace keeps missing, truncated, preflight and failed stream evidence distinct', async () => {
  const historical = await render({ accountId: '', email: '', modelId: 'legacy', success: true, errorCategory: '' }, null);
  assert.match(historical, /日志模型.*legacy.*上游模型.*未记录/);
  assert.doesNotMatch(historical, /首响至首字|上游重试|button/);
  const partial = await render(request, {
    attempts: [{ ...failed, transport: 'preflight' }, { ...failed, sequence: 2, status: 200, failurePhase: 'stream_read' }],
    truncated: true, firstResponseMs: 999,
  });
  assert.match(partial, /诊断已截断.*本地预检.*失败.*失败 · .*stream_read/);
  assert.doesNotMatch(partial, /首响至首字|上游重试|HTTP 503|成功/);
});

test('trace measures actual handoffs, without treating preflight, same-account retries or missing attempts as switches', async () => {
  const second = { ...recovered, startedAtMs: 134, success: false, status: 429 };
  const third = { ...recovered, sequence: 3, startedAtMs: 254, accountId: 'c', accountEmail: 'c@example.test' };
  const html = await render(request, { attempts: [failed, second, third], truncated: false });
  assert.match(html, /HTTP 503.*account-B.*HTTP 429.*切换耗时 13 ms.*c@example.test.*成功.*切换耗时 0 ms/);
  for (const first of [
    { ...failed, transport: 'preflight' }, { ...failed, accountId: 'b' },
    { ...failed, sequence: 0 }, { ...failed, startedAtMs: 0 }, { ...failed, latencyMs: 180 },
  ]) {
    assert.doesNotMatch(await render(request, { attempts: [first, second], truncated: false }), /切换耗时/);
  }
});

test('a truncated payload keeps reliable handoffs while old and incomplete histories stay conservative', async () => {
  const attempts = [failed, { ...recovered, startedAtMs: 130 }];
  const detail = { attempts, truncated: true };
  const complete = await render(request, { ...detail, attemptsTruncated: false });
  assert.match(complete, /诊断已截断.*上游重试 1 次.*自动切号.*1 次.*切换耗时 9 ms/);
  for (const partial of [detail, { ...detail, attemptsTruncated: true }]) {
    assert.doesNotMatch(await render(request, partial), /上游重试|自动切号|切换耗时/);
  }
});

test('the next real account owns the handoff across a skipped local candidate', async () => {
  const first = { ...failed, status: 429, overloadDetected: true };
  const last = { ...recovered, sequence: 3, startedAtMs: 152 };
  for (const skipped of [
    { ...failed, sequence: 2, accountId: 'skip', transport: 'preflight' },
    { ...failed, sequence: 2, accountId: 'skip', failurePhase: 'preparation' },
    { ...failed, sequence: 2, accountId: '', failurePhase: 'routing' },
  ]) {
    const html = await render(request, { attempts: [first, skipped, last], truncated: false });
    assert.match(html, /自动切号.*1 次.*HTTP 429.*#2.*#3.*account-B.*切换耗时 31 ms/);
    const retry = await render(request, { attempts: [first, skipped, { ...last, accountId: 'a' }], truncated: false });
    assert.doesNotMatch(retry, /自动切号|切换耗时|已切号/);
  }
});

test('a failed handoff preserves per-attempt causes, codes and timing without leaking upstream text', async () => {
  const html = await render(request, {
    truncated: false,
    attempts: [
      { ...failed, status: 429, errorCategory: 'upstream_websocket_error', errorMessage: 'The usage limit has been reached' },
      { ...failed, sequence: 2, accountId: 'b', startedAtMs: 123, errorCategory: 'upstream_websocket_error',
        errorMessage: 'Our servers are currently overloaded. user@private.test' },
      { ...failed, sequence: 3, accountId: 'c', startedAtMs: 250, status: 504, errorCategory: 'websocket_send_timeout' },
    ],
  }, true);
  assert.match(html, /HTTP 429 · 额度耗尽.*HTTP 503 · 上游满载.*切换耗时 2 ms.*HTTP 504 · 写入超时.*切换耗时 7 ms/);
  assert.doesNotMatch(html, /example.test|private.test|account-B|private-node|private-vendor/);
});

test('failed requests display the final gateway decision, distinct from earlier handoffs', async () => {
  const event = { ...request, success: false, httpStatus: 503, errorCategory: 'upstream_websocket_error' };
  const last = { ...failed, sequence: 2, accountId: 'b', startedAtMs: 130, switchBlockedReason: 'unsafe_history' };
  const switched = await render(event, { attempts: [{ ...failed, overloadDetected: true }, last], truncated: false });
  assert.match(switched, /自动切号.*1 次.*上游满载.*切换耗时 9 ms.*停止切号.*上下文无法安全转给其他账号/);
  for (const [switchBlockedReason, expected] of [
    ['account_pinned', '固定账号'], ['retry_limit', '重试上限'], ['output_started', '已开始输出'],
    ['no_alternative', '没有其他可用账号'], ['pool_full', '全部满载'], ['deadline', '重试时间'],
    ['execution_uncertain', '无法确认上游是否已执行'], ['reauthorization_required', '需要重新授权'],
  ]) {
    const html = await render(event, { attempts: [{ ...failed, switchBlockedReason }], truncated: false });
    assert.match(html, /未自动切号/);
    assert.ok(html.includes(expected));
  }
});

test('availability is historical and remains visible for a rejection before any upstream attempt', async () => {
  const event = { ...request, success: false, httpStatus: 503, errorCategory: 'account_pool_blocked', upstreamRetryCount: undefined };
  const availability = { eligible: 8, quota: 2, overloaded: 2, unauthorized: 1, paused: 1, cooling: 1, attempted: 1,
    available: 0, retryAtMs: 1_800_000_000_000 };
  const attempt = { ...failed, switchBlockedReason: 'no_alternative', availability };
  const local = await render(event, { attempts: [], truncated: false, availability }, true);
  const upstream = await render(event, { attempts: [attempt], truncated: false }, true);
  for (const html of [local, upstream]) {
    assert.match(html, /当时可用 0 \/ 8 个账号.*额度不足 2.*满载 2.*待授权 1.*暂停 1.*冷却中 1.*已尝试 1.*当时预计最早可重试.*2027/);
    assert.doesNotMatch(html, /example.test|private-node/);
  }
  assert.doesNotMatch(local, /自动切号|切换耗时|停止切号/);
  assert.match(upstream, /未自动切号/);
  assert.doesNotMatch(await render(request, { attempts: [attempt, recovered], truncated: false }), /当时可用/);
  assert.doesNotMatch(await render(event, { attempts: [failed], truncated: false }), /当时可用/);
  assert.doesNotMatch(await render({ ...event, httpStatus: 499 }, { attempts: [attempt], truncated: false, availability }), /当时可用/);
  assert.doesNotMatch(await render(event, { attempts: [{ ...attempt, sequence: 2 }], truncated: false }), /当时可用/);
  assert.match(await render(event, { attempts: [attempt, { ...failed, sequence: 2, transport: 'preflight' }], truncated: false }), /当时可用/);
});

test('quota flags and exact historical WebSocket 429 errors override temporary capacity labels', async () => {
  const limited = { ...failed, status: 429, errorCategory: 'upstream_websocket_error', overloadDetected: true };
  const historical = { ...limited, overloadDetected: undefined };
  const trace = (attempt: CodexLocalAccessRequestAttempt) => render(request, { attempts: [attempt, recovered], truncated: false });
  for (const attempt of [
    { ...limited, quotaExhausted: true, errorCategory: 'queue_full' },
    { ...historical, errorMessage: 'The usage limit has been reached' },
    { ...historical, errorMessage: 'THE USAGE LIMIT HAS BEEN REACHED.' },
  ]) {
    const html = await trace(attempt);
    assert.match(html, /HTTP 429 · 额度耗尽.*成功/);
    assert.doesNotMatch(html, /上游满载|请求受限/);
  }
  for (const attempt of [
    { ...limited, errorMessage: 'The usage limit has been reached' },
    { ...limited, errorMessage: 'Too many requests' },
    { ...limited, errorMessage: 'The usage limit has been reached. Retry later.' },
    { ...limited, errorMessage: 'Not true: The usage limit has been reached' },
    { ...limited, errorMessage: 'The usage limit has been reached..' },
    { ...limited, errorMessage: 'The usage limit has been reached', errorCategory: 'rate_limit_exceeded' },
  ]) assert.match(await trace(attempt), /HTTP 429 · 请求受限/);
  assert.doesNotMatch(await trace({ ...limited, status: 503, errorMessage: 'The usage limit has been reached' }), /额度耗尽/);
});

test('trace does not infer blocked reasons from old, incomplete, canceled, preflight or successful histories', async () => {
  const event = { ...request, success: false, httpStatus: 503, errorCategory: 'upstream_websocket_error' };
  const attempt = { ...failed, switchBlockedReason: 'no_alternative' };
  for (const html of [
    await render(event, { attempts: [failed], truncated: false }),
    await render(event, { attempts: [{ ...attempt, switchBlockedReason: 'unknown-private-token' }], truncated: false }),
    await render(event, { attempts: [attempt], truncated: true }),
    await render(event, { attempts: [{ ...attempt, sequence: 2 }], truncated: false }),
    await render(event, { attempts: [{ ...attempt, transport: 'preflight' }], truncated: false }),
    await render({ ...event, httpStatus: 499 }, { attempts: [attempt], truncated: false }),
    await render(request, { attempts: [attempt, recovered], truncated: false }),
  ]) assert.doesNotMatch(html, /停止切号|未自动切号|没有其他可用账号|unknown-private-token/);
});

const original = { startedAtMs: 1_800_000_000_000, latencyMs: 53, success: false, canceled: false, httpStatus: 429 };
const resend = { startedAtMs: original.startedAtMs + 210, latencyMs: 504, firstTextMs: 94, success: true, canceled: false, httpStatus: 200, switches: 1 };

test('a confirmed resend distinguishes the selected failure from the latest result', async () => {
  const event = { ...request, success: false, httpStatus: 429 };
  const detail = { attempts: [{ ...failed, switchBlockedReason: 'full_input_requested' }], truncated: false };
  const old = await render(event, detail);
  assert.match(old, /请查看同一会话的后续请求确认是否恢复/);
  assert.doesNotMatch(old, /重发链路|已恢复/);
  for (const [latest, expected] of [
    [resend, '重发后已恢复'],
    [{ ...resend, success: false, httpStatus: 503 }, '最新重发失败'],
    [{ ...resend, success: false, canceled: true, httpStatus: 499 }, '最新重发已取消'],
  ] as const) {
    const html = await render(event, {
      ...detail, resendChain: { currentIndex: 1, entries: [original, { ...original, startedAtMs: original.startedAtMs + 88 }, latest] },
    });
    assert.ok(html.includes(expected));
    assert.match(html, /原始请求.*失败.*HTTP 429.*aria-current="step".*第 1 次重发.*本次.*第 2 次重发.*距首次 210 ms.*耗时 504 ms.*首字 94 ms.*切号 1 次/);
    assert.equal(html.match(/aria-current="step"/g)?.length, 1);
    assert.doesNotMatch(html, /请查看同一会话|切号后已恢复/);
  }
});

test('recovery needs both successful request and terminal dispatch evidence', async () => {
  const detail = { attempts: [failed, recovered], truncated: false };
  assert.match(await render(request, detail), /切号后已恢复/);
  assert.doesNotMatch(await render({ ...request, success: false }, detail), /已恢复/);
  assert.doesNotMatch(await render(request, { ...detail, attempts: [failed, { ...recovered, success: false }] }), /已恢复/);
  assert.doesNotMatch(await render(request, { ...detail, truncated: true }), /已恢复/);
});

test('copy report uses stable anonymous accounts and excludes all original strings, identities, payloads and timestamps', () => {
  const event = {
    ...request, success: false, latencyMs: 579, httpStatus: 503, apiKeyId: 'private-key', apiKeyLabel: 'private-label',
    errorMessage: 'https://private-url/', errorCategory: 'private-code', requestId: 'private-id', email: 'private-email',
  };
  const first = {
    ...failed, accountId: 'private-account', accountEmail: 'private-mail', accountQuotaNote: 'private-note',
    errorCategory: 'private-category', errorMessage: 'server overloaded private-details', upstreamSessionId: 'private-session',
    upstreamRequestId: 'private-upstream-id', transport: 'private-transport', failurePhase: 'private-phase',
  };
  const detail = {
    attempts: [
      first, { ...first, sequence: 2, startedAtMs: 125 },
      { ...recovered, accountId: 'private-alt', startedAtMs: 250, sequence: 3, success: false,
        status: 429, quotaExhausted: true, switchBlockedReason: 'full_input_requested' },
    ],
    truncated: false, clientSessionId: 'private-local-session', clientThreadId: 'private-thread',
    payloads: [{ body: 'private-body', headers: { Authorization: 'private-token' }, sha256: 'private-hash' }],
    resendChain: { currentIndex: 0, entries: [original, resend] },
  };
  const report = buildRequestTraceReport(event, detail);
  assert.match(report, /本次失败 · HTTP 503\n总耗时 579 ms · 首响 300 ms · 首字 870 ms/);
  assert.match(report, /自动切号 1 次\n#1 · 账号 A · HTTP 503 · 上游满载.*\n#2 · 账号 A.*\n#3 · 账号 B · HTTP 429 · 额度耗尽.*切换耗时 5 ms · 重试等待 90 ms/);
  assert.match(report, /重发后已恢复\n原始请求（本次） · 失败.*\n第 1 次重发 · 成功.*首字 94 ms/);
  assert.doesNotMatch(report, /private|https|client-alias|gateway-name|served-model|example\.test|1800000000000|请查看同一会话/);
});

test('copy report does not infer switches from incomplete histories or turn a preflight into an upstream response', () => {
  const event = { ...request, latencyMs: 320, errorMessage: '' };
  const local = { ...failed, transport: 'preflight', status: 401 };
  const report = buildRequestTraceReport(event, { attempts: [local, recovered], truncated: false });
  assert.match(report, /自动切号 0 次\n#1 · 本地预检 · 失败.*\n#2 · 账号 A/);
  assert.doesNotMatch(report, /HTTP 401|切换耗时|已恢复/);
  for (const detail of [{ attempts: [failed, recovered], truncated: true }, { attempts: [recovered], truncated: false }]) {
    const partial = buildRequestTraceReport(event, detail);
    assert.match(partial, /切号次数无法确认/);
    assert.doesNotMatch(partial, /自动切号|切换耗时|已恢复/);
  }
});

test('replacement dispatch clock stays separate from end-to-end time in the trace and redacted copy', async () => {
  const detail: Props['detail'] = { truncated: false, attempts: [failed, { ...recovered, firstTextMs: 0, workload: 'long_reasoning' }] };
  const html = await render(request, detail, true);
  assert.match(html, /长上下文 · 高推理/);
  assert.match(html, /本次首字 0 ms/);
  const report = buildRequestTraceReport({ ...request, latencyMs: 950, errorMessage: '' }, detail);
  assert.match(report, /首字 870 ms/);
  assert.match(report, /本次首字 0 ms/);
  assert.doesNotMatch(report, /example.test|private-node|served-model/);
});

test('trace and sanitized report distinguish an unobserved text gap from zero', async () => {
  assert.ok(request.responseTiming);
  for (const gap of [null, 0, 8250]) {
    const event = { ...request, errorMessage: '', latencyMs: 10_000, responseTiming: { ...request.responseTiming, maxTextGapMs: gap } };
    const html = await render(event, null, true);
    const report = buildRequestTraceReport(event, null);
    if (gap === null) {
      assert.doesNotMatch(html + report, /最长出字间隔/);
    } else {
      assert.ok(html.includes('最长出字间隔 <strong>' + gap + ' ms</strong>'));
      assert.ok(report.includes('最长出字间隔 ' + gap + ' ms'));
    }
    assert.doesNotMatch(report, /example.test|private-node/);
  }
});

test('full input requests preserve the verified cause in both the trace and its anonymous copy', async () => {
  const invalid = { ...failed, status: 400, errorCategory: 'upstream_request_scoped', errorMessage: 'Invalid `previous_response_id`.',
    switchBlockedReason: 'full_input_requested' };
  const limited = { ...failed, status: 429, errorCategory: 'rate_limit_exceeded', switchBlockedReason: 'full_input_requested' };
  for (const attempt of [invalid, limited, { ...limited, quotaExhausted: true }]) {
    const event = { ...request, success: false, httpStatus: attempt.status, errorCategory: attempt.errorCategory,
      errorMessage: '', latencyMs: 120 };
    for (const resendChain of [undefined, { currentIndex: 0, entries: [{ ...original, httpStatus: attempt.status }, resend] }]) {
      const detail = { attempts: [attempt], truncated: false, resendChain };
      for (const text of [await render(event, detail, true), buildRequestTraceReport(event, detail)]) {
        assert.match(text, /已请求 Codex 补发完整上下文/);
        if (attempt.status === 400) assert.match(text, /上一轮回复无法续接/);
        if ('quotaExhausted' in attempt) assert.match(text, /原账号额度已用尽/);
        else assert.doesNotMatch(text, /额度/);
        if (resendChain) assert.doesNotMatch(text, /请查看同一会话/);
        else assert.match(text, /请查看同一会话/);
        assert.doesNotMatch(text, /example\.test|private-node|previous_response_id/);
      }
    }
  }
});

test('only a verified recovery folds the attempt history', async () => {
  const detail = { attempts: [failed, recovered], truncated: false };
  const same = { ...detail, attempts: [failed, { ...recovered, accountId: 'a' }] };
  const event = { ...request, success: false, httpStatus: 429 };
  const resent = { attempts: [failed], truncated: false, resendChain: { currentIndex: 0, entries: [original, resend] } };
  for (const [html, title] of [
    [await render(request, detail), '切号后已恢复'],
    [await render({ ...request, accountId: 'a' }, same), '同号重试后已恢复'],
    [await render(event, resent), '客户端补发后已恢复'],
  ]) {
    assert.ok(html.includes(title));
    assert.match(html, /<details class="codex-trace-recovery"><summary>.*<button/);
  }
  for (const html of [
    await render(request, { ...same, truncated: true }),
    await render(event, detail),
    await render(event, { ...resent, resendChain: { currentIndex: 0, entries: [original, { ...resend, success: false, httpStatus: 503 }] } }),
    await render(event, { ...resent, resendChain: { currentIndex: 0, entries: [original, { ...resend, success: false, canceled: true, httpStatus: 499 }] } }),
  ]) assert.doesNotMatch(html, /<details|已恢复/);
});

test('WebSocket diagnostics distinguish zero, unmeasured clocks and a socket-only checkpoint', async () => {
  const event: Props['event'] & { errorMessage: string; latencyMs: number } = {
    ...request, responseTiming: { stream: 'websocket', firstTextMs: 802, initialLocalPrepareMs: 96, firstUpstreamResponseMs: 204 },
    errorMessage: 'private-body', latencyMs: 1300, outputGenerationMs: 720,
  };
  const detail: Props['detail'] = { truncated: false, attempts: [
    { ...failed, uploadMs: 0, upstreamWaitMs: 109, continuationSource: 'socket', errorMessage: 'private-body' },
    { ...recovered, firstTextMs: 630, checkpointState: 'socket_only',
      requestSize: { totalBytes: 10100, inputBytes: 9800, toolsBytes: 200, instructionsBytes: 50 } },
  ] };
  const html = await render(event, detail, true);
  const report = buildRequestTraceReport(event, detail);
  for (const text of [html, report]) {
    assert.match(text, /上传 0 ms.*等待上游 109 ms.*使用当前连接的历史重试/);
    assert.match(text, /上传 未记录.*等待上游 未记录.*本次首字 630 ms/);
    assert.match(text, /仅当前连接保留完整记录/);
    assert.doesNotMatch(text, /example\.test|private-body|private-node|已在本机保存完整记录/);
  }
  assert.match(report, /首字 802 ms · 生成 720 ms/);
  assert.match(report, /输入 9800 B/);
  const legacy = await render(event, { attempts: [failed, recovered], truncated: false });
  assert.match(legacy, /本轮续接记录 <strong>未记录/);
  assert.doesNotMatch(legacy, /缺少完整记录|仅当前连接保留|上传 0 ms|等待上游 0 ms/);
});
