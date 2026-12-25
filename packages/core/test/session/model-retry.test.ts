import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import type {CoreEvent} from '@n8n-werk/protocol';
import {APICallError, simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  defineTool,
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {
  decideModelRetry,
  FAST_FAILURE_MS,
  MAX_MODEL_TRIES,
  MAX_STALL_RETRIES,
  MAX_TIMEOUT_RETRIES,
  shortRetryReason,
} from '../../src/control/loop/model-retry.ts';
import {Session} from '../../src/index.ts';
import {tempSandbox} from '../helpers.ts';

function apiError(
  statusCode: number,
  message: string,
  responseHeaders?: Record<string, string>,
): APICallError {
  return new APICallError({
    message,
    url: 'https://example.test/v1/messages',
    requestBodyValues: {},
    statusCode,
    responseHeaders,
    isRetryable: statusCode === 429 || statusCode >= 500,
  });
}

test('decideModelRetry retries quick 503s with bounded backoff', () => {
  const err = apiError(503, 'Service Unavailable');
  const d1 = decideModelRetry(err, {
    tries: 1,
    attemptMs: 1_500,
    elapsedMs: 1_500,
  });

  assert.deepEqual(d1, {retry: true, delayMs: 2_000, reason: '503 overloaded'});

  const d2 = decideModelRetry(err, {
    tries: 2,
    attemptMs: 2_000,
    elapsedMs: 5_500,
  });

  assert.deepEqual(d2, {retry: true, delayMs: 4_000, reason: '503 overloaded'});

  const d3 = decideModelRetry(err, {
    tries: MAX_MODEL_TRIES,
    attemptMs: 500,
    elapsedMs: 10_000,
  });

  assert.deepEqual(d3, {retry: false, delayMs: 0});
});

test('decideModelRetry does not retry slow failures that already waited > FAST_FAILURE_MS', () => {
  const err = apiError(
    503,
    'This model is currently experiencing high demand.',
  );

  const d = decideModelRetry(err, {
    tries: 1,
    attemptMs: FAST_FAILURE_MS + 1,
    elapsedMs: FAST_FAILURE_MS + 1,
  });

  assert.deepEqual(d, {retry: false, delayMs: 0});
});

test('decideModelRetry respects retry-after header when short and falls back when >= 60s', () => {
  const shortWait = apiError(429, 'Rate limit', {'retry-after': '5'});
  assert.deepEqual(
    decideModelRetry(shortWait, {tries: 1, attemptMs: 500, elapsedMs: 500}),
    {retry: true, delayMs: 5_000, reason: '429 rate limited'},
  );

  // When retry-after is >= 60s, retryDelay ignores it and falls back to backoff;
  // when elapsed + delay would exceed RETRY_WINDOW_MS (60s), decideModelRetry refuses.
  const late = apiError(503, 'Overloaded');
  assert.deepEqual(
    decideModelRetry(late, {tries: 1, attemptMs: 500, elapsedMs: 59_000}),
    {retry: false, delayMs: 0},
  );
});

test('decideModelRetry does not retry non-transient 400/401 errors', () => {
  const badKey = apiError(401, 'Invalid API key');
  assert.deepEqual(
    decideModelRetry(badKey, {tries: 1, attemptMs: 200, elapsedMs: 200}),
    {retry: false, delayMs: 0},
  );
});

test('shortRetryReason summarizes status codes concisely', () => {
  assert.equal(
    shortRetryReason(apiError(503, 'High demand')),
    '503 overloaded',
  );

  assert.equal(shortRetryReason(apiError(429, 'Too many')), '429 rate limited');
  assert.equal(
    shortRetryReason(apiError(502, 'Bad gateway')),
    '502 server error',
  );

  assert.equal(
    shortRetryReason(
      new APICallError({
        message: 'Cannot connect',
        url: 'https://example.test',
        requestBodyValues: {},
        isRetryable: true,
      }),
    ),
    'Connection error',
  );
});

test('Session retries a quick 503, emits model.status events, and recovers', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;

      if (calls === 1) {
        throw apiError(503, 'Service Unavailable', {'retry-after-ms': '20'});
      }

      return {
        stream: simulateReadableStream({
          chunks: [
            {type: 'text-start', id: 't1'},
            {type: 'text-delta', id: 't1', delta: 'Recovered!'},
            {type: 'text-end', id: 't1'},
            {
              type: 'finish',
              finishReason: {unified: 'stop', raw: undefined},
              usage: {
                inputTokens: {
                  total: 10,
                  noCache: 10,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 5, text: 5, reasoning: 0},
              },
            },
          ],
        }),
      };
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    sandbox,
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'hello'});
  const done = events.find(e => e.type === 'turn.finished');
  assert.equal(done?.type === 'turn.finished' && done.status, 'completed');
  assert.equal(calls, 2);

  const statuses = events.filter(
    (e): e is Extract<CoreEvent, {type: 'model.status'}> =>
      e.type === 'model.status',
  );

  assert.deepEqual(
    statuses.map(s => ({
      phase: s.phase,
      attempt: s.attempt,
      maxAttempts: s.maxAttempts,
      reason: s.reason,
    })),
    [
      {
        phase: 'retrying',
        attempt: 2,
        maxAttempts: 3,
        reason: '503 overloaded',
      },
      {
        phase: 'waiting',
        attempt: 2,
        maxAttempts: 3,
        reason: '503 overloaded',
      },
    ],
  );
});

test('Session retries a hanging model call once after firstResponseTimeoutMs and stops if it hangs again', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: ({abortSignal}) => {
      calls++;

      return new Promise((_resolve, reject) => {
        abortSignal?.addEventListener('abort', () => {
          reject(abortSignal.reason ?? new Error('aborted'));
        });
      });
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    sandbox,
    firstResponseTimeoutMs: 60,
    retryBackoffMs: [0, 0],
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'hello'});
  const done = events.find(e => e.type === 'turn.finished');
  assert.equal(done?.type === 'turn.finished' && done.status, 'failed');
  assert.equal(calls, MAX_TIMEOUT_RETRIES + 1);
  assert.match(
    done?.type === 'turn.finished' ? (done.error ?? '') : '',
    /The model provider did not respond within .* \(tried 2 times\)/,
  );
});

test('Session recovers on retry when attempt 1 hits firstResponseTimeoutMs', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: ({abortSignal}) => {
      calls++;

      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => {
            reject(abortSignal.reason ?? new Error('aborted'));
          });
        });
      }

      return Promise.resolve({
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {type: 'text-start', id: 't1'},
            {type: 'text-delta', id: 't1', delta: 'Back online'},
            {type: 'text-end', id: 't1'},
            stopFinish(),
          ],
        }),
      });
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    sandbox,
    firstResponseTimeoutMs: 60,
    retryBackoffMs: [10, 10],
    onEvent: e => events.push(e),
  });

  const result = await session.run('hello');
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Back online');
  assert.equal(calls, 2);

  const retrying = events.find(
    (e): e is Extract<CoreEvent, {type: 'model.status'}> =>
      e.type === 'model.status' && e.phase === 'retrying',
  );

  assert.equal(retrying?.reason, 'Response timed out');
  assert.equal(retrying?.attempt, 2);
  assert.equal(retrying?.maxAttempts, MAX_TIMEOUT_RETRIES + 1);
});

test('Session preserves quietMs when SDK flushes reasoning-end right before a stream error', async () => {
  const {sandbox} = tempSandbox();
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;

  try {
    const model = new MockLanguageModelV4({
      doStream: async () => {
        let phase = 0;

        return {
          stream: new ReadableStream({
            async pull(controller) {
              if (phase === 0) {
                phase = 1;
                controller.enqueue({type: 'reasoning-start', id: 'r1'});
                controller.enqueue({
                  type: 'reasoning-delta',
                  id: 'r1',
                  delta: 'thinking...',
                });

                return;
              }

              // Let the consumer read reasoning-delta before advancing the clock.
              await new Promise(r => setTimeout(r, 10));
              // Simulate a 65s stall before the upstream closes the stream and the SDK flushes reasoning-end.
              now += 65_000;
              controller.enqueue({type: 'reasoning-end', id: 'r1'});
              controller.enqueue({
                type: 'error',
                error: Object.assign(new Error('terminated'), {
                  code: 'UND_ERR_SOCKET',
                }),
              });

              controller.close();
            },
          }),
        };
      },
    });

    const events: CoreEvent[] = [];
    const session = new Session({
      model,
      sandbox,
      retryBackoffMs: [0, 0],
      onEvent: e => events.push(e),
    });

    await session.handle({type: 'session.message', text: 'hello'});
    const done = events.find(e => e.type === 'turn.finished');
    assert.equal(done?.type === 'turn.finished' && done.status, 'failed');
    const errorText = done?.type === 'turn.finished' ? (done.error ?? '') : '';
    assert.match(errorText, /nothing had arrived for the last 1m 5s/);
    assert.doesNotMatch(errorText, /mid-reply/);
  } finally {
    Date.now = realNow;
  }
});

const TEST_USAGE = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

function stopFinish(): LanguageModelV4StreamPart {
  return {
    type: 'finish',
    finishReason: {unified: 'stop', raw: undefined},
    usage: TEST_USAGE,
  };
}

function socketResetError(): Error {
  return Object.assign(new Error('terminated'), {code: 'ECONNRESET'});
}

test('decideModelRetry handles mid-stream socket errors, bypasses fast-failure cap once received, and caps stall retries', () => {
  const sockErr = socketResetError();

  // Mid-stream socket reset after 45s (> FAST_FAILURE_MS) still retries.
  assert.deepEqual(
    decideModelRetry(sockErr, {
      tries: 1,
      attemptMs: 45_000,
      elapsedMs: 45_000,
      received: true,
    }),
    {retry: true, delayMs: 2_000, reason: 'Connection reset'},
  );

  // Headers timeout is not retried.
  const headersTimeout = Object.assign(new Error('Headers Timeout Error'), {
    code: 'UND_ERR_HEADERS_TIMEOUT',
  });

  assert.deepEqual(
    decideModelRetry(headersTimeout, {
      tries: 1,
      attemptMs: 500,
      elapsedMs: 500,
    }),
    {retry: false, delayMs: 0},
  );

  // First-response timeout retries once (MAX_TIMEOUT_RETRIES) and stops after.
  assert.deepEqual(
    decideModelRetry(new Error('First response timed out'), {
      tries: 1,
      attemptMs: 90_000,
      elapsedMs: 90_000,
      timedOut: true,
    }),
    {
      retry: true,
      delayMs: 2_000,
      reason: 'Response timed out',
      maxAttempts: MAX_TIMEOUT_RETRIES + 1,
    },
  );

  assert.deepEqual(
    decideModelRetry(new Error('First response timed out'), {
      tries: MAX_TIMEOUT_RETRIES + 1,
      attemptMs: 90_000,
      elapsedMs: 180_000,
      timedOut: true,
    }),
    {retry: false, delayMs: 0},
  );

  // Slow pre-output socket read timeout (e.g. macOS `read ETIMEDOUT` at ~70s) gets one bounded retry.
  const readTimeout = Object.assign(new Error('read ETIMEDOUT'), {
    code: 'ETIMEDOUT',
    syscall: 'read',
  });

  assert.deepEqual(
    decideModelRetry(readTimeout, {
      tries: 1,
      attemptMs: 70_000,
      elapsedMs: 70_000,
    }),
    {
      retry: true,
      delayMs: 2_000,
      reason: 'Connection timed out',
      maxAttempts: MAX_TIMEOUT_RETRIES + 1,
    },
  );

  assert.deepEqual(
    decideModelRetry(readTimeout, {
      tries: MAX_TIMEOUT_RETRIES + 1,
      attemptMs: 70_000,
      elapsedMs: 142_000,
    }),
    {retry: false, delayMs: 0},
  );

  // Slow HTTP 503 whose message happens to mention a closed stream must NOT bypass FAST_FAILURE_MS or Retry-After.
  const slowHttpStreamErr = apiError(503, 'upstream stream closed', {
    'retry-after': '30',
  });

  assert.deepEqual(
    decideModelRetry(slowHttpStreamErr, {
      tries: 1,
      attemptMs: 70_000,
      elapsedMs: 70_000,
    }),
    {retry: false, delayMs: 0},
  );

  // Once a timeout/socket retry lowers maxAttempts to 2, a subsequent fast 503 on attempt 2 must not advance to 3/3.
  assert.deepEqual(
    decideModelRetry(apiError(503, 'Service Unavailable'), {
      tries: 2,
      attemptMs: 500,
      elapsedMs: 36_000,
      maxAttempts: 2,
    }),
    {retry: false, delayMs: 0},
  );

  // Mid-stream stall retries once (MAX_STALL_RETRIES) and stops after.
  assert.deepEqual(
    decideModelRetry(new Error('Stream stalled mid-response'), {
      tries: 1,
      attemptMs: 120_000,
      elapsedMs: 120_000,
      received: true,
      stalled: true,
    }),
    {
      retry: true,
      delayMs: 2_000,
      reason: 'Stream stalled',
      maxAttempts: MAX_STALL_RETRIES + 1,
    },
  );

  assert.deepEqual(
    decideModelRetry(new Error('Stream stalled mid-response'), {
      tries: MAX_STALL_RETRIES + 1,
      attemptMs: 120_000,
      elapsedMs: 240_000,
      received: true,
      stalled: true,
    }),
    {retry: false, delayMs: 0},
  );
});

test('Session recovers from mid-stream drop during reasoning-only without adding partial assistant text', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  const seenPrompts: unknown[] = [];

  const model = new MockLanguageModelV4({
    doStream: async opts => {
      calls++;
      seenPrompts.push(opts.prompt);

      if (calls === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              {type: 'reasoning-start', id: 'r1'},
              {type: 'reasoning-delta', id: 'r1', delta: 'thinking hard...'},
              {type: 'error', error: socketResetError()},
            ],
          }),
        };
      }

      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {type: 'text-start', id: 't1'},
            {type: 'text-delta', id: 't1', delta: 'All good!'},
            {type: 'text-end', id: 't1'},
            stopFinish(),
          ],
        }),
      };
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    sandbox,
    retryBackoffMs: [0, 0],
    onEvent: e => events.push(e),
  });

  const result = await session.run('hello');
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'All good!');
  assert.equal(calls, 2);

  // Retry prompt should not include any partial assistant message since only hidden reasoning arrived.
  const retryPrompt = seenPrompts[1] as Array<{role: string}>;
  assert.equal(retryPrompt.filter(m => m.role === 'assistant').length, 0);
});

test('Session recovers from mid-stream drop after partial text and merges into one assistant message', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  const seenPrompts: unknown[] = [];

  const model = new MockLanguageModelV4({
    doStream: async opts => {
      calls++;
      seenPrompts.push(opts.prompt);

      if (calls === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              {type: 'text-start', id: 't1'},
              {type: 'text-delta', id: 't1', delta: 'Part one, '},
              {type: 'error', error: socketResetError()},
            ],
          }),
        };
      }

      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {type: 'text-start', id: 't2'},
            {type: 'text-delta', id: 't2', delta: 'part two.'},
            {type: 'text-end', id: 't2'},
            stopFinish(),
          ],
        }),
      };
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    sandbox,
    retryBackoffMs: [0, 0],
    onEvent: e => events.push(e),
  });

  const result = await session.run('explain');
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Part one, part two.');
  assert.equal(calls, 2);

  // Retry prompt includes the partial assistant text followed by a continuation reminder.
  const retryPrompt = seenPrompts[1] as Array<{role: string; content: unknown}>;
  const assistantMsgs = retryPrompt.filter(m => m.role === 'assistant');
  assert.equal(assistantMsgs.length, 1);

  // Saved history must have a single merged assistant message (no consecutive assistant messages).
  const savedAssistant = session.history.filter(m => m.role === 'assistant');
  assert.equal(savedAssistant.length, 1);
  const content = savedAssistant[0]!.content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((p): p is {type: 'text'; text: string} => p.type === 'text')
            .map(p => p.text)
            .join('')
        : '';

  assert.equal(text, 'Part one, part two.');
});

test('Session recovers from mid-stream drop during tool-call streaming without executing the tool twice', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  let toolRuns = 0;

  const pingTool = toolFromDef(
    defineTool({
      description: 'ping',
      schema: z.object({value: z.string()}),
      async run({value}) {
        toolRuns++;

        return ok(`pong:${value}`, `pong:${value}`);
      },
    }),
  );

  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;

      if (calls === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              {type: 'text-start', id: 't1'},
              {type: 'text-delta', id: 't1', delta: 'Running ping. '},
              {type: 'tool-input-start', id: 'c1', toolName: 'ping'},
              {type: 'tool-input-delta', id: 'c1', delta: '{"val'},
              {type: 'error', error: socketResetError()},
            ],
          }),
        };
      }

      if (calls === 2) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              {type: 'tool-input-start', id: 'c2', toolName: 'ping'},
              {type: 'tool-input-delta', id: 'c2', delta: '{"value":"ok"}'},
              {type: 'tool-input-end', id: 'c2'},
              {
                type: 'tool-call',
                toolCallId: 'c2',
                toolName: 'ping',
                input: '{"value":"ok"}',
              },
              {
                type: 'finish',
                finishReason: {unified: 'tool-calls', raw: undefined},
                usage: TEST_USAGE,
              },
            ],
          }),
        };
      }

      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {type: 'text-start', id: 't3'},
            {type: 'text-delta', id: 't3', delta: 'Done.'},
            {type: 'text-end', id: 't3'},
            stopFinish(),
          ],
        }),
      };
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    sandbox,
    tools: {ping: pingTool},
    policy: 'auto',
    retryBackoffMs: [0, 0],
    onEvent: e => events.push(e),
  });

  const result = await session.run('run ping');
  assert.equal(result.status, 'completed');
  assert.equal(toolRuns, 1);

  // Dangling tool.started c1 must have a matching tool.finished(ok: false).
  const c1Finished = events.find(
    e => e.type === 'tool.finished' && e.callId === 'c1',
  );

  assert.ok(c1Finished && c1Finished.type === 'tool.finished');
  assert.equal(c1Finished.ok, false);
});

test('Session preserves completed tool results when step 2 drops mid-reply and does not rerun step 1 tool', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  let toolRuns = 0;

  const sideEffectTool = toolFromDef(
    defineTool({
      description: 'mutate',
      schema: z.object({id: z.string()}),
      async run({id}) {
        toolRuns++;

        return ok(`mutated:${id}`, `mutated:${id}`);
      },
    }),
  );

  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;

      if (calls === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              {type: 'tool-input-start', id: 'c1', toolName: 'mutate'},
              {type: 'tool-input-delta', id: 'c1', delta: '{"id":"42"}'},
              {type: 'tool-input-end', id: 'c1'},
              {
                type: 'tool-call',
                toolCallId: 'c1',
                toolName: 'mutate',
                input: '{"id":"42"}',
              },
              {
                type: 'finish',
                finishReason: {unified: 'tool-calls', raw: undefined},
                usage: TEST_USAGE,
              },
            ],
          }),
        };
      }

      if (calls === 2) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              {type: 'text-start', id: 't1'},
              {type: 'text-delta', id: 't1', delta: 'Updated '},
              {type: 'error', error: socketResetError()},
            ],
          }),
        };
      }

      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {type: 'text-start', id: 't2'},
            {type: 'text-delta', id: 't2', delta: 'item 42.'},
            {type: 'text-end', id: 't2'},
            stopFinish(),
          ],
        }),
      };
    },
  });

  const session = new Session({
    model,
    sandbox,
    tools: {mutate: sideEffectTool},
    policy: 'auto',
    retryBackoffMs: [0, 0],
    onEvent: () => {},
  });

  const result = await session.run('mutate 42');
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Updated item 42.');
  assert.equal(toolRuns, 1);
  assert.equal(calls, 3);
});

test('Session recovers from non-throwing finishReason error mid-reply', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;

  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;

      if (calls === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              {type: 'text-start', id: 't1'},
              {type: 'text-delta', id: 't1', delta: 'Hello '},
              {type: 'text-end', id: 't1'},
              {
                type: 'finish',
                finishReason: {unified: 'error', raw: 'error'},
                usage: TEST_USAGE,
              },
            ],
          }),
        };
      }

      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {type: 'text-start', id: 't2'},
            {type: 'text-delta', id: 't2', delta: 'world!'},
            {type: 'text-end', id: 't2'},
            stopFinish(),
          ],
        }),
      };
    },
  });

  const session = new Session({
    model,
    sandbox,
    retryBackoffMs: [0, 0],
    onEvent: () => {},
  });

  const result = await session.run('greet');
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Hello world!');
  assert.equal(calls, 2);
});

test('Session aborts a mid-stream stall, retries once, and recovers', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;

  const model = new MockLanguageModelV4({
    doStream: async ({abortSignal}) => {
      calls++;

      if (calls === 1) {
        let sent = false;

        return {
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue({type: 'text-start', id: 't1'});
                controller.enqueue({
                  type: 'text-delta',
                  id: 't1',
                  delta: 'Before stall, ',
                });

                return;
              }

              return new Promise((_resolve, reject) => {
                abortSignal?.addEventListener('abort', () => {
                  reject(abortSignal.reason ?? new Error('aborted'));
                });
              });
            },
          }),
        };
      }

      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {type: 'text-start', id: 't2'},
            {type: 'text-delta', id: 't2', delta: 'after stall.'},
            {type: 'text-end', id: 't2'},
            stopFinish(),
          ],
        }),
      };
    },
  });

  const session = new Session({
    model,
    sandbox,
    streamStallTimeoutMs: 50,
    retryBackoffMs: [0, 0],
    onEvent: () => {},
  });

  const result = await session.run('stream');
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Before stall, after stall.');
  assert.equal(calls, 2);
});

test('Session bounds repeated mid-stream drops to MAX_MODEL_TRIES and preserves partial text in history', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;

  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;

      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {type: 'text-start', id: `t${calls}`},
            {type: 'text-delta', id: `t${calls}`, delta: `chunk${calls} `},
            {type: 'error', error: socketResetError()},
          ],
        }),
      };
    },
  });

  const session = new Session({
    model,
    sandbox,
    retryBackoffMs: [0, 0],
    onEvent: () => {},
  });

  const result = await session.run('keep dropping');
  assert.equal(result.status, 'failed');
  assert.equal(calls, MAX_MODEL_TRIES);

  const savedAssistant = session.history.filter(m => m.role === 'assistant');
  assert.equal(savedAssistant.length, 1);
  assert.equal(savedAssistant[0]!.content, 'chunk1 chunk2 chunk3 ');
});
