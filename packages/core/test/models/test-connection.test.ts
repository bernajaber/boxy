import assert from 'node:assert/strict';
import {test} from 'node:test';

import {APICallError} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {testModelConnection} from '../../src/index.ts';

const response = {
  content: [{type: 'text' as const, text: 'OK'}],
  finishReason: {unified: 'stop' as const, raw: 'stop'},
  usage: {
    inputTokens: {total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 1, text: 1, reasoning: 0},
  },
  warnings: [],
};

test('connection tests use one small, standalone request without history or tools', async () => {
  const model = new MockLanguageModelV4({doGenerate: async () => response});
  await testModelConnection({
    model,
    providerOptions: {openai: {reasoningEffort: 'none'}},
  });

  assert.equal(model.doGenerateCalls.length, 1);
  const call = model.doGenerateCalls[0]!;
  assert.equal(call.maxOutputTokens, 32);
  assert.deepEqual(call.prompt, [
    {
      role: 'user',
      content: [{type: 'text', text: 'Reply with OK.'}],
      providerOptions: undefined,
    },
  ]);

  assert.ok(!call.tools?.length);
  assert.deepEqual(call.providerOptions, {openai: {reasoningEffort: 'none'}});
});

test('a token-limited response still verifies that the provider accepted the request', async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      ...response,
      content: [],
      finishReason: {unified: 'length', raw: 'max_tokens'},
    }),
  });

  await testModelConnection({model});
});

for (const [statusCode, message] of [
  [401, /didn't accept this API key/],
  [403, /didn't accept this API key/],
  [404, /model isn't available/],
  [429, /rate-limiting/],
  [503, /unavailable right now/],
] as const) {
  test(`connection tests report ${statusCode} safely, without automatic retries`, async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({
          message: 'secret-key echoed by the provider',
          url: 'https://provider.test',
          requestBodyValues: {apiKey: 'secret-key'},
          statusCode,
          isRetryable: true,
        });
      },
    });

    await assert.rejects(testModelConnection({model}), (err: Error) => {
      assert.match(err.message, message);
      assert.ok(!err.message.includes('secret-key'));

      return true;
    });

    assert.equal(model.doGenerateCalls.length, 1);
  });
}

test('connection tests show timeouts on the card rather than raw abort errors', async () => {
  const model = new MockLanguageModelV4({doGenerate: async () => response});
  await assert.rejects(
    testModelConnection({model, abortSignal: AbortSignal.abort()}),
    /connection test timed out/,
  );
});

test("a caller's signal doesn't lift the deadline: a hung provider still times out", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: ({abortSignal}) =>
      new Promise((_, reject) =>
        abortSignal?.addEventListener('abort', () =>
          reject(abortSignal.reason),
        ),
      ),
  });

  await assert.rejects(
    testModelConnection({
      model,
      abortSignal: new AbortController().signal,
      timeoutMs: 20,
    }),
    /connection test timed out/,
  );
});

test("network failures and error responses aren't reported as verified", async () => {
  const network = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error('secret-key');
    },
  });

  await assert.rejects(
    testModelConnection({model: network}),
    /Couldn't complete the connection test/,
  );

  const failed = new MockLanguageModelV4({
    doGenerate: async () => ({
      ...response,
      finishReason: {unified: 'error', raw: 'error'},
    }),
  });

  await assert.rejects(
    testModelConnection({model: failed}),
    /Couldn't complete the connection test/,
  );
});

test('subscription connection tests show subscription-specific messages on 401/403/404 and preserve actionable errors', async () => {
  for (const [statusCode, pattern] of [
    [401, /subscription session wasn't accepted.*Settings → Models/i],
    [403, /subscription session wasn't accepted.*Settings → Models/i],
    [404, /not available|isn't available on your subscription plan/i],
  ] as const) {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({
          message: 'unauthorized',
          url: 'https://provider.test',
          requestBodyValues: {},
          statusCode,
          isRetryable: false,
        });
      },
    });

    await assert.rejects(
      testModelConnection({model, subscription: true}),
      (err: Error) => {
        assert.match(err.message, pattern);
        assert.doesNotMatch(err.message, /API key/i);

        return true;
      },
    );
  }

  for (const message of [
    'Claude Code 2.1.100 is too old. Run `claude update`, then connect again.',
    'Claude Code is signed in to a different account. Reconnect your Claude subscription in Settings → Models.',
    'Boxy could not find Claude Code on this computer. Install it...',
  ]) {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error(message);
      },
    });

    await assert.rejects(
      testModelConnection({model, subscription: true}),
      (err: Error) => {
        assert.equal(err.message, message);

        return true;
      },
    );
  }
});
