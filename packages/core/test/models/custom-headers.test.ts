import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {discoverBifrostModels} from '../../src/intelligence/models/bifrost.ts';
import {
  mergeHeaders,
  validateCustomHeaders,
} from '../../src/intelligence/models/custom-headers.ts';
import {discoverOpenAICompatibleModels} from '../../src/intelligence/models/openai-compatible-discovery.ts';

describe('validateCustomHeaders', () => {
  it('trims valid header names and values', () => {
    assert.deepEqual(
      validateCustomHeaders({
        '  CF-Access-Client-Id ': '  abc-123  ',
        'x-litellm-api-key': 'sk-proxy-secret',
      }),
      {
        'CF-Access-Client-Id': 'abc-123',
        'x-litellm-api-key': 'sk-proxy-secret',
      },
    );
  });

  it('rejects empty, invalid, forbidden, duplicate, or control-char headers', () => {
    assert.throws(() => validateCustomHeaders({'': 'val'}), /cannot be empty/);
    assert.throws(
      () => validateCustomHeaders({'Bad Header': 'val'}),
      /Invalid header name/,
    );

    assert.throws(
      () => validateCustomHeaders({'X-Bad:Name': 'val'}),
      /Invalid header name/,
    );

    assert.throws(
      () => validateCustomHeaders({Host: 'evil.com'}),
      /cannot be customized/,
    );

    assert.throws(
      () => validateCustomHeaders({'X-Foo': '1', 'x-foo': '2'}),
      /Duplicate header/,
    );

    assert.throws(
      () => validateCustomHeaders({'X-Foo': 'line1\r\nX-Injected: yes'}),
      /line breaks or control characters/,
    );
  });

  it('rejects more than 32 custom headers', () => {
    const tooMany: Record<string, string> = {};
    for (let i = 0; i < 33; i += 1) tooMany[`X-Header-${i}`] = 'v';
    assert.throws(() => validateCustomHeaders(tooMany), /At most 32/);
  });
});

describe('mergeHeaders', () => {
  it('merges case-insensitively with later layers overriding earlier ones', () => {
    const merged = mergeHeaders(
      {Accept: 'application/json', 'user-agent': 'n8n-werk/1.0'},
      {'User-Agent': 'custom-agent/2.0', 'CF-Access-Client-Id': 'id-1'},
    );

    assert.deepEqual(merged, {
      Accept: 'application/json',
      'User-Agent': 'custom-agent/2.0',
      'CF-Access-Client-Id': 'id-1',
    });
  });
});

describe('discovery custom headers', () => {
  it('sends custom headers to OpenAI-compatible /models and /model/info', async () => {
    const seen: Array<{url: string; headers: Record<string, string>}> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      seen.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });

      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({data: [{id: 'gpt-5-mini'}]}), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        });
      }

      return new Response(JSON.stringify({data: []}), {
        status: 200,
        headers: {'Content-Type': 'application/json'},
      });
    };

    const models = await discoverOpenAICompatibleModels(
      'https://litellm.internal/v1',
      'sk-test',
      'custom',
      {},
      {
        fetch: mockFetch,
        headers: {
          'CF-Access-Client-Id': 'cf-id',
          'CF-Access-Client-Secret': 'cf-secret',
        },
      },
    );

    assert.equal(models?.length, 1);
    assert.ok(seen.length >= 2);

    for (const req of seen) {
      assert.equal(req.headers['CF-Access-Client-Id'], 'cf-id');
      assert.equal(req.headers['CF-Access-Client-Secret'], 'cf-secret');
      assert.equal(req.headers.Authorization, 'Bearer sk-test');
    }
  });

  it('rejects header values with non-ByteString characters above U+00FF', () => {
    assert.throws(
      () => validateCustomHeaders({'X-Note': 'hello — world'}),
      /U\+00FF/,
    );

    assert.throws(() => validateCustomHeaders({'X-Emoji': '🚀'}), /U\+00FF/);
  });

  it('sends custom headers to Bifrost /openai/v1/models', async () => {
    let seenHeaders: Record<string, string> | undefined;

    const mockFetch: typeof fetch = async (_input, init) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;

      return new Response(
        JSON.stringify({data: [{id: 'anthropic/claude-sonnet-4-5'}]}),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      );
    };

    const models = await discoverBifrostModels(
      'https://bifrost.internal',
      'sk-bf-123',
      {},
      {
        fetch: mockFetch,
        headers: {'X-Org-Id': 'org-42'},
      },
    );

    assert.equal(models.length, 1);
    assert.equal(seenHeaders?.['X-Org-Id'], 'org-42');
    assert.equal(seenHeaders?.['x-bf-vk'], 'sk-bf-123');
  });
});
