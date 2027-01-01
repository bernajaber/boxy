import assert from 'node:assert/strict';
import {afterEach, describe, it} from 'node:test';

import {
  APICallError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
} from '@ai-sdk/provider';
import {wrapLanguageModel} from 'ai';

import {
  clearUnsupportedTemperatureCache,
  isUnsupportedTemperatureError,
  temperatureFallbackMiddleware,
} from '../../src/intelligence/models/adapters/temperature-fallback.ts';

function apiError(
  statusCode: number,
  message: string,
  responseBody?: string,
): APICallError {
  return new APICallError({
    message,
    url: 'https://proxy.example.com/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    responseBody,
    isRetryable: false,
  });
}

function fakeModel(opts: {
  onGenerate?: (params: LanguageModelV4CallOptions) => Promise<{
    content: [];
    finishReason: {unified: 'stop'; raw: 'stop'};
    usage: {
      inputTokens: {
        total: number;
        noCache: undefined;
        cacheRead: undefined;
        cacheWrite: undefined;
      };
      outputTokens: {total: number; text: undefined; reasoning: undefined};
    };
    warnings: [];
  }>;
  onStream?: (
    params: LanguageModelV4CallOptions,
  ) => Promise<{stream: ReadableStream}>;
}): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'test-model',
    supportedUrls: {},
    doGenerate:
      opts.onGenerate ??
      (async () => ({
        content: [],
        finishReason: {unified: 'stop', raw: 'stop'},
        usage: {
          inputTokens: {
            total: 1,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {total: 1, text: undefined, reasoning: undefined},
        },
        warnings: [],
      })),
    doStream:
      opts.onStream ??
      (async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
      })),
  };
}

describe('isUnsupportedTemperatureError', () => {
  it('detects LiteLLM UnsupportedParamsError for temperature', () => {
    const err = apiError(
      400,
      "litellm.UnsupportedParamsError: model doesn't support parameters: {'temperature': 0.3}. To drop unsupported openai params from the call, set litellm.drop_params = True",
    );

    assert.equal(isUnsupportedTemperatureError(err), true);
  });

  it('detects temperature rejection messages containing decimal values', () => {
    const afterDecimal = apiError(
      400,
      'temperature 0.3 is not supported for this model',
    );

    const beforeDecimal = apiError(
      400,
      'Unsupported value 0.3 for temperature',
    );

    assert.equal(isUnsupportedTemperatureError(afterDecimal), true);
    assert.equal(isUnsupportedTemperatureError(beforeDecimal), true);
  });

  it('detects OpenAI reasoning model unsupported temperature', () => {
    const err = apiError(
      400,
      "Unsupported value: 'temperature' does not support 0.3 with this model. Only the default (1) value is supported.",
    );

    assert.equal(isUnsupportedTemperatureError(err), true);
  });

  it('detects Anthropic thinking temperature constraint in responseBody', () => {
    const err = apiError(
      400,
      'invalid_request_error',
      JSON.stringify({
        error: {
          type: 'invalid_request_error',
          message:
            "'temperature' may only be set to 1 when thinking is enabled",
        },
      }),
    );

    assert.equal(isUnsupportedTemperatureError(err), true);
  });

  it('ignores non-400/422 status codes even if text mentions temperature', () => {
    assert.equal(
      isUnsupportedTemperatureError(
        apiError(401, 'Unauthorized: temperature is not supported'),
      ),
      false,
    );

    assert.equal(
      isUnsupportedTemperatureError(
        apiError(500, 'Internal error: unsupported temperature'),
      ),
      false,
    );
  });

  it('ignores 400 errors unrelated to temperature', () => {
    assert.equal(
      isUnsupportedTemperatureError(
        apiError(400, 'Invalid model id: unknown model'),
      ),
      false,
    );
  });
});

describe('temperatureFallbackMiddleware', () => {
  afterEach(() => {
    clearUnsupportedTemperatureCache();
  });

  it('retries doGenerate without temperature and caches for subsequent calls', async () => {
    const seenTemperatures: Array<number | undefined> = [];

    const inner = fakeModel({
      onGenerate: async params => {
        seenTemperatures.push(params.temperature);

        if (params.temperature !== undefined) {
          throw apiError(
            400,
            "Unsupported value: 'temperature' does not support 0.3 with this model.",
          );
        }

        return {
          content: [],
          finishReason: {unified: 'stop', raw: 'stop'},
          usage: {
            inputTokens: {
              total: 1,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: {total: 1, text: undefined, reasoning: undefined},
          },
          warnings: [],
        };
      },
    });

    const wrapped = wrapLanguageModel({
      model: inner,
      middleware: temperatureFallbackMiddleware(
        'custom\0https://litellm\0gpt-5',
      ),
    });

    await wrapped.doGenerate({prompt: [], temperature: 0.3});
    assert.deepEqual(seenTemperatures, [0.3, undefined]);

    // Second call skips the failing temperature attempt proactively.
    await wrapped.doGenerate({prompt: [], temperature: 0.2});
    assert.deepEqual(seenTemperatures, [0.3, undefined, undefined]);
  });

  it('retries doStream without temperature when rejected', async () => {
    const seenTemperatures: Array<number | undefined> = [];

    const inner = fakeModel({
      onStream: async params => {
        seenTemperatures.push(params.temperature);

        if (params.temperature !== undefined) {
          throw apiError(422, 'temperature is not supported for this model');
        }

        return {
          stream: new ReadableStream({
            start(c) {
              c.close();
            },
          }),
        };
      },
    });

    const wrapped = wrapLanguageModel({
      model: inner,
      middleware: temperatureFallbackMiddleware('custom\0https://litellm\0o3'),
    });

    await wrapped.doStream({prompt: [], temperature: 0.5});
    assert.deepEqual(seenTemperatures, [0.5, undefined]);
  });

  it('does not retry unrelated errors or when temperature was omitted', async () => {
    let calls = 0;
    const inner = fakeModel({
      onGenerate: async () => {
        calls += 1;
        throw apiError(400, 'invalid_request_error: bad prompt');
      },
    });

    const wrapped = wrapLanguageModel({
      model: inner,
      middleware: temperatureFallbackMiddleware('custom\0https://litellm\0bad'),
    });

    await assert.rejects(
      async () => wrapped.doGenerate({prompt: [], temperature: 0.3}),
      /bad prompt/,
    );

    assert.equal(calls, 1);
  });

  it('does not misclassify unrelated 422 errors that echo temperature in request body', () => {
    const err = apiError(
      422,
      JSON.stringify({
        error: 'Invalid messages: role must be user or assistant',
        request: {model: 'gpt-4o', temperature: 0.3},
      }),
    );

    assert.equal(isUnsupportedTemperatureError(err), false);
  });

  it('does not cache unsupported temperature when the retry also fails (generate and stream)', async () => {
    const genSeen: (number | undefined)[] = [];
    let genAttempt = 0;
    const genModel = fakeModel({
      onGenerate: async opts => {
        genSeen.push(opts.temperature);
        genAttempt += 1;

        if (genAttempt <= 2) {
          throw apiError(422, 'Unsupported parameter: temperature');
        }

        return {
          content: [],
          finishReason: {unified: 'stop', raw: 'stop'},
          usage: {
            inputTokens: {
              total: 1,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: {total: 1, text: undefined, reasoning: undefined},
          },
          warnings: [],
        };
      },
    });

    const wrappedGen = wrapLanguageModel({
      model: genModel,
      middleware: temperatureFallbackMiddleware(
        'custom\0https://litellm\0retry-fail-gen',
      ),
    });

    await assert.rejects(
      async () => wrappedGen.doGenerate({prompt: [], temperature: 0.3}),
      /temperature/,
    );

    // Next valid call should still send temperature because retry did not succeed.
    await wrappedGen.doGenerate({prompt: [], temperature: 0.3});
    assert.deepEqual(genSeen, [0.3, undefined, 0.3]);

    const streamSeen: (number | undefined)[] = [];
    let streamAttempt = 0;
    const streamModel = fakeModel({
      onStream: async opts => {
        streamSeen.push(opts.temperature);
        streamAttempt += 1;

        if (streamAttempt <= 2) {
          throw apiError(422, 'Unsupported parameter: temperature');
        }

        return {
          stream: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
        };
      },
    });

    const wrappedStream = wrapLanguageModel({
      model: streamModel,
      middleware: temperatureFallbackMiddleware(
        'custom\0https://litellm\0retry-fail-stream',
      ),
    });

    await assert.rejects(
      async () => wrappedStream.doStream({prompt: [], temperature: 0.5}),
      /temperature/,
    );

    await wrappedStream.doStream({prompt: [], temperature: 0.5});
    assert.deepEqual(streamSeen, [0.5, undefined, 0.5]);
  });

  it('does not retry when abortSignal is already aborted', async () => {
    let calls = 0;
    const controller = new AbortController();
    const inner = fakeModel({
      onGenerate: async () => {
        calls += 1;
        controller.abort();
        throw apiError(400, 'temperature is not supported');
      },
    });

    const wrapped = wrapLanguageModel({
      model: inner,
      middleware: temperatureFallbackMiddleware(
        'custom\0https://litellm\0aborted',
      ),
    });

    await assert.rejects(
      async () =>
        wrapped.doGenerate({
          prompt: [],
          temperature: 0.3,
          abortSignal: controller.signal,
        }),
      /temperature/,
    );

    assert.equal(calls, 1);
  });
});
