import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign as signData} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {generateText, wrapLanguageModel} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {decideModelRetry} from '../../src/control/loop/model-retry.ts';
import {
  ChatGptCallbackInputError,
  chatgptRefresh,
  chatgptSignIn,
  completeChatGptManualSignIn,
  startChatGptManualSignIn,
  claudeChildEnv,
  claudeCliRefresh,
  claudeCliVersionInfo,
  claudePickerModels,
  claudeSignIn,
  createChatGptFetch,
  createClaudeCodeFetch,
  discoverChatGptSubscriptionModels,
  discoverClaudeSubscriptionModels,
  parseChatGptOAuth,
  parseClaudeCliAuth,
  resolveModel,
  setUsageMeter,
  type UsageMeter,
  updateClaudeCli,
} from '../../src/index.ts';
import type {Catalog} from '../../src/intelligence/models/catalog.ts';
import type {ModelConfig} from '../../src/intelligence/models/model-config.ts';
import {
  type ChatGptOAuth,
  resetChatGptJwksCache,
  verifyChatGptIdToken,
} from '../../src/intelligence/models/subscriptions/chatgpt-oauth.ts';
import {
  meteringMiddleware,
  withUsage,
} from '../../src/intelligence/models/usage/meter.ts';

test('parseClaudeCliAuth validates stored Claude CLI subscription objects', () => {
  const valid = parseClaudeCliAuth({
    type: 'claude_cli',
    accountId: 'acc_123',
    email: 'user@example.com',
    plan: 'max',
    configDir: '/tmp/claude',
    checkedAt: 1_700_000_000_000,
  });

  assert.equal(valid.accountId, 'acc_123');
  assert.equal(valid.email, 'user@example.com');
  assert.equal(valid.plan, 'max');
  assert.equal(valid.configDir, '/tmp/claude');

  assert.throws(() => parseClaudeCliAuth('not an object'), /Reconnect/);
  assert.throws(() => parseClaudeCliAuth({type: 'other'}), /Reconnect/);
});

test('claudeChildEnv strips ANTHROPIC_API_KEY and sets CLAUDE_CONFIG_DIR', () => {
  const prev = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-should-be-stripped';

  try {
    const env = claudeChildEnv('/custom/claude-dir');
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CLAUDE_CONFIG_DIR, '/custom/claude-dir');
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prev;
  }
});

test('parseChatGptOAuth validates stored ChatGPT OAuth objects', () => {
  const valid = parseChatGptOAuth({
    type: 'chatgpt_oauth',
    access: 'eyJ.access.token',
    refresh: 'rt_refresh',
    expires: 1_900_000_000_000,
    accountId: 'acct_456',
    clientId: 'client_789',
    idToken: 'eyJ.id.token',
    email: 'chatgpt@example.com',
  });

  assert.equal(valid.accountId, 'acct_456');
  assert.equal(valid.email, 'chatgpt@example.com');

  assert.throws(() => parseChatGptOAuth(''), /Reconnect/);
  assert.throws(() => parseChatGptOAuth({type: 'chatgpt_oauth'}), /Reconnect/);
});

test('createChatGptFetch injects Bearer token, transforms Responses body, and retries once on 401', async () => {
  const requests: Array<{
    auth: string | null;
    sessionId: string | null;
    threadId: string | null;
    clientRequestId: string | null;
    legacySessionId: string | null;
    legacyConversationId: string | null;
    body: Record<string, unknown>;
  }> = [];

  let refreshCalls = 0;

  const baseFetch: typeof fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<
      string,
      unknown
    >;

    requests.push({
      auth: headers.get('authorization'),
      sessionId: headers.get('session-id'),
      threadId: headers.get('thread-id'),
      clientRequestId: headers.get('x-client-request-id'),
      legacySessionId: headers.get('session_id'),
      legacyConversationId: headers.get('conversation_id'),
      body,
    });

    if (requests.length === 1) {
      return new Response('unauthorized', {status: 401});
    }

    return new Response(
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}\n\n',
      {
        status: 200,
        headers: {'content-type': 'text/event-stream'},
      },
    );
  };

  const wrapped = createChatGptFetch({
    getAccessToken: async forceRefresh => {
      if (forceRefresh) {
        refreshCalls++;

        return 'fresh-token';
      }

      return 'stale-token';
    },
    extraBody: {custom_field: 'yes'},
    baseFetch,
  });

  const res = await wrapped('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      model: 'gpt-5',
      input: [
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<context>shared</context>',
              prompt_cache_breakpoint: {mode: 'explicit'},
            },
            {
              type: 'input_text',
              text: 'mentions prompt_cache_breakpoint in text',
            },
          ],
        },
      ],
      reasoning: {effort: 'medium'},
      max_output_tokens: 4096,
      temperature: 0.7,
      prompt_cache_key: 'workspace-key-123',
      prompt_cache_retention: '24h',
      prompt_cache_options: {foo: 1},
      prompt_cache_breakpoint: {mode: 'explicit'},
      store: true,
    }),
  });

  assert.equal(res.status, 200);
  const parsed = (await res.json()) as {id?: string; status?: string};
  assert.equal(parsed.id, 'resp_1');
  assert.equal(refreshCalls, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.auth, 'Bearer stale-token');
  assert.equal(requests[1]?.auth, 'Bearer fresh-token');
  assert.equal(requests[0]?.sessionId, 'workspace-key-123');
  assert.equal(requests[0]?.threadId, 'workspace-key-123');
  assert.equal(requests[0]?.clientRequestId, 'workspace-key-123');
  assert.equal(requests[0]?.legacySessionId, null);
  assert.equal(requests[0]?.legacyConversationId, null);
  assert.equal(requests[1]?.sessionId, 'workspace-key-123');
  assert.equal(requests[1]?.threadId, 'workspace-key-123');
  assert.equal(requests[1]?.clientRequestId, 'workspace-key-123');

  const sentBody = requests[1]?.body ?? {};
  assert.equal('max_output_tokens' in sentBody, false);
  assert.equal('temperature' in sentBody, false);
  assert.equal('prompt_cache_retention' in sentBody, false);
  assert.equal('prompt_cache_options' in sentBody, false);
  assert.equal('prompt_cache_breakpoint' in sentBody, false);
  assert.deepEqual(sentBody.input, [
    {
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '<context>shared</context>',
        },
        {
          type: 'input_text',
          text: 'mentions prompt_cache_breakpoint in text',
        },
      ],
    },
  ]);

  assert.equal(sentBody.store, false);
  assert.equal(sentBody.stream, true);
  assert.equal(sentBody.custom_field, 'yes');
  assert.deepEqual(sentBody.include, ['reasoning.encrypted_content']);
});

test('createChatGptFetch bounds long prompt_cache_key values, preserves explicit affinity headers, and omits blank keys', async () => {
  const captured: Array<{
    headers: Headers;
    body: Record<string, unknown>;
  }> = [];

  const wrapped = createChatGptFetch({
    getAccessToken: async () => 'token',
    baseFetch: async (_input, init) => {
      captured.push({
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });

      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_ok","status":"completed"}}\n\n',
        {status: 200, headers: {'content-type': 'text/event-stream'}},
      );
    },
  });

  const longKey = `workspace-${'a'.repeat(80)}`;

  await wrapped('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({model: 'gpt-5', prompt_cache_key: longKey}),
  });

  await wrapped('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'session-id': 'caller-session',
      'thread-id': 'caller-thread',
      'x-client-request-id': 'caller-req',
    },
    body: JSON.stringify({model: 'gpt-5', prompt_cache_key: longKey}),
  });

  await wrapped('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({model: 'gpt-5', prompt_cache_key: '   '}),
  });

  const firstKey = captured[0]?.body.prompt_cache_key;
  assert.equal(typeof firstKey, 'string');
  assert.ok((firstKey as string).startsWith('pck_'));
  assert.ok((firstKey as string).length <= 64);
  assert.equal(captured[0]?.headers.get('session-id'), firstKey);
  assert.equal(captured[0]?.headers.get('thread-id'), firstKey);
  assert.equal(captured[0]?.headers.get('x-client-request-id'), firstKey);

  // Deterministic across calls, and caller-provided headers are preserved.
  assert.equal(captured[1]?.body.prompt_cache_key, firstKey);
  assert.equal(captured[1]?.headers.get('session-id'), 'caller-session');
  assert.equal(captured[1]?.headers.get('thread-id'), 'caller-thread');
  assert.equal(captured[1]?.headers.get('x-client-request-id'), 'caller-req');

  // Whitespace-only prompt_cache_key is dropped and sets no affinity headers.
  assert.equal('prompt_cache_key' in (captured[2]?.body ?? {}), false);
  assert.equal(captured[2]?.headers.get('session-id'), null);
  assert.equal(captured[2]?.headers.get('thread-id'), null);
  assert.equal(captured[2]?.headers.get('x-client-request-id'), null);
});

test('chatgptRefresh updates tokens and reports terminal 401 as reconnect required', async () => {
  const existing = {
    type: 'chatgpt_oauth' as const,
    access: 'old-access',
    refresh: 'old-refresh',
    expires: 1000,
    accountId: 'acct_1',
    clientId: 'client_1',
    idToken: 'old-id',
    email: 'a@b.com',
  };

  const originalFetch = globalThis.fetch;

  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 3600,
          scope: 'openid chatgpt.tokens.use.direct',
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );

    const refreshed = await chatgptRefresh(existing);
    assert.equal(refreshed.access, 'new-access');
    assert.equal(refreshed.refresh, 'new-refresh');
    assert.ok(refreshed.expires > Date.now());
    assert.equal(refreshed.accountId, 'acct_1');

    globalThis.fetch = async () => new Response('invalid_grant', {status: 401});

    await assert.rejects(() => chatgptRefresh(existing), /reconnect/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolveModel accepts subscription credentials without an API key', () => {
  const anthropicConfig: ModelConfig = {
    id: 'anthropic/claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    source: 'catalog',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    adapter: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    contextWindow: 200_000,
    maxOutput: 16_384,
    reasoning: {levels: ['low', 'medium', 'high'], via: 'effort'},
    effort: 'medium',
  };

  const claudeResolved = resolveModel(
    anthropicConfig,
    {subscription: {kind: 'claude-cli', configDir: '/tmp/claude'}},
    {},
  );

  assert.ok(claudeResolved.model);

  const openaiConfig: ModelConfig = {
    id: 'openai/gpt-5',
    name: 'GPT-5',
    source: 'catalog',
    providerId: 'openai',
    providerName: 'OpenAI',
    adapter: 'openai',
    modelId: 'gpt-5',
    contextWindow: 400_000,
    maxOutput: 16_384,
    reasoning: {levels: ['low', 'medium', 'high'], via: 'effort'},
    effort: 'medium',
  };

  const chatgptResolved = resolveModel(
    openaiConfig,
    {
      subscription: {
        kind: 'chatgpt-oauth',
        getAccessToken: async () => 'token',
      },
    },
    {},
  );

  assert.ok(chatgptResolved.model);
});

test('createChatGptFetch rejects non-OpenAI origins, disables redirects, and propagates 401 refresh errors', async () => {
  const seenRedirects: Array<string | undefined> = [];

  const wrapped = createChatGptFetch({
    getAccessToken: async forceRefresh => {
      if (forceRefresh) {
        throw new Error(
          'Reconnect your ChatGPT subscription in Settings → Models.',
        );
      }

      return 'expired-token';
    },
    baseFetch: async (_input, init) => {
      seenRedirects.push(init?.redirect);

      return new Response('unauthorized', {status: 401});
    },
  });

  await assert.rejects(
    () => wrapped('https://evil.example/v1/responses', {method: 'POST'}),
    /https:\/\/api\.openai\.com/,
  );

  await assert.rejects(
    () => wrapped('https://api.openai.com/v1/responses', {method: 'POST'}),
    /Reconnect your ChatGPT subscription/,
  );

  assert.deepEqual(seenRedirects, ['error']);
});

test('createChatGptFetch maps SSE error events for non-streaming calls to retryable or client statuses', async () => {
  const callWithEvent = async (payload: string) => {
    const wrapped = createChatGptFetch({
      getAccessToken: async () => 'valid-token',
      baseFetch: async () =>
        new Response(`event: error\ndata: ${payload}\n\n`, {
          status: 200,
          headers: {'content-type': 'text/event-stream'},
        }),
    });

    return wrapped('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({model: 'gpt-5', input: [], stream: false}),
    });
  };

  const rateLimited = await callWithEvent(
    '{"type":"error","error":{"code":"rate_limit_exceeded","message":"Too many requests"}}',
  );

  assert.equal(rateLimited.status, 429);
  const rateBody = (await rateLimited.json()) as {
    error?: {code?: string; message?: string};
  };

  assert.equal(rateBody.error?.code, 'rate_limit_exceeded');
  assert.equal(rateBody.error?.message, 'Too many requests');

  const transient = await callWithEvent(
    '{"type":"error","code":"server_error","message":"Upstream overloaded"}',
  );

  assert.equal(transient.status, 502);
  const transientBody = (await transient.json()) as {
    error?: {code?: string; message?: string};
  };

  assert.equal(transientBody.error?.code, 'server_error');
  assert.equal(transientBody.error?.message, 'Upstream overloaded');

  const clientErr = await callWithEvent(
    '{"type":"error","code":"context_length_exceeded","message":"Too long"}',
  );

  assert.equal(clientErr.status, 400);
});

test('chatgptRefresh retains existing refresh token when omitted and accepts omitted scope', async () => {
  const existing = {
    type: 'chatgpt_oauth' as const,
    access: 'old-access',
    refresh: 'sticky-refresh',
    expires: 1000,
    accountId: 'acct_1',
    clientId: 'client_1',
    idToken: 'old-id',
  };

  const originalFetch = globalThis.fetch;

  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: 'rotated-access',
          expires_in: 3600,
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );

    const refreshed = await chatgptRefresh(existing);
    assert.equal(refreshed.access, 'rotated-access');
    assert.equal(refreshed.refresh, 'sticky-refresh');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function createSignedJwt(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = signData(
    'RSA-SHA256',
    Buffer.from(`${h}.${p}`),
    privateKey,
  ).toString('base64url');

  return `${h}.${p}.${sig}`;
}

test('verifyChatGptIdToken validates RS256 signature, nbf, exp, nonce, and JWK key usage', async () => {
  const {publicKey, privateKey} = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  const pubJwk = publicKey.export({format: 'jwk'});
  const originalFetch = globalThis.fetch;
  resetChatGptJwksCache();

  try {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          keys: [
            {...pubJwk, kid: 'enc-key', use: 'enc', alg: 'RS256'},
            {...pubJwk, kid: 'sig-key', use: 'sig', alg: 'RS256'},
          ],
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );

    const now = Math.floor(Date.now() / 1000);
    const valid = createSignedJwt(
      privateKey,
      {alg: 'RS256', kid: 'sig-key'},
      {
        iss: 'https://auth.openai.com',
        aud: 'client_1',
        sub: 'user_123',
        nonce: 'nonce_1',
        email: 'user@example.com',
        exp: now + 300,
        nbf: now - 10,
      },
    );

    const verified = await verifyChatGptIdToken(valid, 'client_1', 'nonce_1');
    assert.equal(verified.sub, 'user_123');
    assert.equal(verified.email, 'user@example.com');

    const futureNbf = createSignedJwt(
      privateKey,
      {alg: 'RS256', kid: 'sig-key'},
      {
        iss: 'https://auth.openai.com',
        aud: 'client_1',
        sub: 'user_123',
        nonce: 'nonce_1',
        exp: now + 600,
        nbf: now + 300,
      },
    );

    await assert.rejects(
      () => verifyChatGptIdToken(futureNbf, 'client_1', 'nonce_1'),
      /not yet valid/i,
    );

    const wrongUse = createSignedJwt(
      privateKey,
      {alg: 'RS256', kid: 'enc-key'},
      {
        iss: 'https://auth.openai.com',
        aud: 'client_1',
        sub: 'user_123',
        nonce: 'nonce_1',
        exp: now + 300,
      },
    );

    await assert.rejects(
      () => verifyChatGptIdToken(wrongUse, 'client_1', 'nonce_1'),
      /Unknown ID token signing key/,
    );
  } finally {
    resetChatGptJwksCache();
    globalThis.fetch = originalFetch;
  }
});

test('chatgptSignIn settles on malformed post-state callback, maps OAuth errors, and times out cleanly', async () => {
  const controller1 = new AbortController();
  const badCallback = chatgptSignIn({
    signal: controller1.signal,
    timeoutMs: 5_000,
    openUrl: async raw => {
      const authUrl = new URL(raw);
      const redirectUri = new URL(authUrl.searchParams.get('redirect_uri')!);
      redirectUri.searchParams.set('state', authUrl.searchParams.get('state')!);
      // Missing code and client_id after matching state should reject instead of hanging.
      const res = await fetch(redirectUri);
      assert.equal(res.status, 400);
    },
  });

  await assert.rejects(() => badCallback, /callback is invalid/i);

  const controller2 = new AbortController();
  const serverErr = chatgptSignIn({
    signal: controller2.signal,
    timeoutMs: 5_000,
    openUrl: async raw => {
      const authUrl = new URL(raw);
      const redirectUri = new URL(authUrl.searchParams.get('redirect_uri')!);
      redirectUri.searchParams.set('state', authUrl.searchParams.get('state')!);
      redirectUri.searchParams.set('error', 'server_error');
      const res = await fetch(redirectUri);
      assert.equal(res.status, 400);
    },
  });

  await assert.rejects(() => serverErr, /server_error/);

  const controller3 = new AbortController();
  const timedOut = chatgptSignIn({
    signal: controller3.signal,
    timeoutMs: 40,
    openUrl: async () => {},
  });

  await assert.rejects(() => timedOut, /timed out/i);
});

test('chatgptSignIn retries once with issued client_id on 400 invalid_grant and preserves scrubbed token errors', async () => {
  const {publicKey, privateKey} = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  const jwk = publicKey.export({format: 'jwk'}) as Record<string, unknown>;
  const originalFetch = globalThis.fetch;
  resetChatGptJwksCache();

  try {
    // 1) First 400 invalid_grant triggers 302 retry with retained client_id, fresh state/nonce/PKCE, no agent_name_hint.
    const tokenRequests: Array<URLSearchParams> = [];
    let activeNonce = '';

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === 'https://auth.openai.com/.well-known/jwks.json') {
        return new Response(
          JSON.stringify({
            keys: [{...jwk, kid: 'k1', use: 'sig', alg: 'RS256'}],
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      if (url === 'https://auth.openai.com/api/accounts/oauth/token') {
        const params = new URLSearchParams(String(init?.body ?? ''));
        tokenRequests.push(params);

        if (tokenRequests.length === 1) {
          return new Response(JSON.stringify({error: 'invalid_grant'}), {
            status: 400,
            headers: {'content-type': 'application/json'},
          });
        }

        const now = Math.floor(Date.now() / 1000);
        const idToken = createSignedJwt(
          privateKey,
          {alg: 'RS256', kid: 'k1'},
          {
            iss: 'https://auth.openai.com',
            aud: 'oaiapp_fixture',
            sub: 'user_retry_ok',
            email: 'retry@example.com',
            nonce: activeNonce,
            exp: now + 300,
          },
        );

        return new Response(
          JSON.stringify({
            access_token: 'access_after_retry',
            refresh_token: 'refresh_after_retry',
            id_token: idToken,
            expires_in: 3600,
            scope: 'openid chatgpt.tokens.use.direct',
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      return originalFetch(input, init);
    }) as typeof fetch;

    const result = await chatgptSignIn({
      signal: new AbortController().signal,
      timeoutMs: 5_000,
      openUrl: async raw => {
        const firstAuth = new URL(raw);
        assert.equal(
          firstAuth.searchParams.get('client_id'),
          'dynamic_agent_client',
        );

        assert.equal(firstAuth.searchParams.get('agent_name_hint'), 'Boxy');

        const firstState = firstAuth.searchParams.get('state')!;
        const firstNonce = firstAuth.searchParams.get('nonce')!;
        const firstChallenge = firstAuth.searchParams.get('code_challenge')!;
        const redirectUri = new URL(
          firstAuth.searchParams.get('redirect_uri')!,
        );

        const cb1 = new URL(redirectUri.href);
        cb1.searchParams.set('state', firstState);
        cb1.searchParams.set('code', 'code_attempt_1');
        cb1.searchParams.set('client_id', 'oaiapp_fixture');

        const res1 = await originalFetch(cb1, {redirect: 'manual'});
        assert.equal(res1.status, 302);
        assert.equal(res1.headers.get('cache-control'), 'no-store');
        assert.equal(res1.headers.get('referrer-policy'), 'no-referrer');

        const retryAuth = new URL(res1.headers.get('location')!);
        assert.equal(retryAuth.searchParams.get('client_id'), 'oaiapp_fixture');
        assert.equal(retryAuth.searchParams.has('agent_name_hint'), false);
        assert.notEqual(retryAuth.searchParams.get('state'), firstState);
        assert.notEqual(retryAuth.searchParams.get('nonce'), firstNonce);
        assert.notEqual(
          retryAuth.searchParams.get('code_challenge'),
          firstChallenge,
        );

        activeNonce = retryAuth.searchParams.get('nonce')!;

        // Stale attempt-1 state must be rejected.
        const staleRes = await originalFetch(cb1, {redirect: 'manual'});
        assert.equal(staleRes.status, 400);

        // Second callback with omitted client_id uses the retained client_id.
        const cb2 = new URL(redirectUri.href);
        cb2.searchParams.set('state', retryAuth.searchParams.get('state')!);
        cb2.searchParams.set('code', 'code_attempt_2');
        const res2 = await originalFetch(cb2, {redirect: 'manual'});
        assert.equal(res2.status, 200);
      },
    });

    assert.equal(tokenRequests.length, 2);
    assert.equal(tokenRequests[0]?.get('client_id'), 'oaiapp_fixture');
    assert.equal(tokenRequests[1]?.get('client_id'), 'oaiapp_fixture');
    assert.equal(result.clientId, 'oaiapp_fixture');
    assert.equal(result.accountId, 'user_retry_ok');
    assert.equal(result.access, 'access_after_retry');

    // 2) Second 400 invalid_grant stops after 2 attempts, preserves metadata, and scrubs code/verifier.
    let secondAttempts = 0;

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === 'https://auth.openai.com/api/accounts/oauth/token') {
        secondAttempts += 1;
        const params = new URLSearchParams(String(init?.body ?? ''));
        const leakedCode = params.get('code') ?? '';
        const leakedVerifier = params.get('code_verifier') ?? '';

        return new Response(
          JSON.stringify({
            error: 'invalid_grant',
            error_reason: 'code_expired',
            error_description: `Bad grant for ${leakedCode} and ${leakedVerifier}`,
          }),
          {
            status: 400,
            headers: {
              'content-type': 'application/json',
              'x-request-id': 'req_test_123',
            },
          },
        );
      }

      return originalFetch(input, init);
    }) as typeof fetch;

    let caught: Error | undefined;

    try {
      await chatgptSignIn({
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        openUrl: async raw => {
          const firstAuth = new URL(raw);
          const redirectUri = new URL(
            firstAuth.searchParams.get('redirect_uri')!,
          );

          const cb1 = new URL(redirectUri.href);
          cb1.searchParams.set('state', firstAuth.searchParams.get('state')!);
          cb1.searchParams.set('code', 'secret_code_1');
          cb1.searchParams.set('client_id', 'oaiapp_fail');
          const res1 = await originalFetch(cb1, {redirect: 'manual'});
          assert.equal(res1.status, 302);

          const retryAuth = new URL(res1.headers.get('location')!);
          const cb2 = new URL(redirectUri.href);
          cb2.searchParams.set('state', retryAuth.searchParams.get('state')!);
          cb2.searchParams.set('code', 'secret_code_2');
          const res2 = await originalFetch(cb2, {redirect: 'manual'});
          assert.equal(res2.status, 400);
        },
      });
    } catch (err) {
      caught = err as Error;
    }

    assert.equal(secondAttempts, 2);
    assert.ok(caught);
    assert.match(caught.message, /HTTP 400, invalid_grant, code_expired/);
    assert.doesNotMatch(caught.message, /secret_code_2/);
    assert.match(caught.message, /\[redacted\]/);
    const cause = caught.cause as {
      attempts?: number;
      requestId?: string;
      reason?: string;
    };

    assert.equal(cause.attempts, 2);
    assert.equal(cause.requestId, 'req_test_123');
    assert.equal(cause.reason, 'code_expired');
  } finally {
    resetChatGptJwksCache();
    globalThis.fetch = originalFetch;
  }
});

test('startChatGptManualSignIn and completeChatGptManualSignIn validate callbacks, retry on first invalid_grant, and enforce expiry/reconnect', async () => {
  const {publicKey, privateKey} = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  const jwk = publicKey.export({format: 'jwk'}) as Record<string, unknown>;
  const originalFetch = globalThis.fetch;
  resetChatGptJwksCache();

  try {
    const session = startChatGptManualSignIn({
      hostId: 'host_11111111-2222-4333-8444-555555555555',
      timeoutMs: 60_000,
    });

    const authUrl = new URL(session.authorizeUrl);
    assert.equal(authUrl.origin, 'https://auth.openai.com');
    assert.equal(authUrl.pathname, '/api/accounts/authorize');
    assert.equal(
      authUrl.searchParams.get('redirect_uri'),
      'http://127.0.0.1:1455/auth/callback',
    );

    assert.equal(
      authUrl.searchParams.get('ext_agent_host_id'),
      'urn:uuid:11111111-2222-4333-8444-555555555555',
    );

    // Recoverable input errors: non-URL, wrong origin, wrong state
    await assert.rejects(
      () =>
        completeChatGptManualSignIn({
          session,
          callbackUrl: 'not a url',
        }),
      err =>
        err instanceof ChatGptCallbackInputError &&
        /Paste the full callback URL/.test(err.message),
    );

    await assert.rejects(
      () =>
        completeChatGptManualSignIn({
          session,
          callbackUrl: 'https://chatgpt.com/?code=abc&state=xyz',
        }),
      err =>
        err instanceof ChatGptCallbackInputError &&
        /Paste the full callback URL/.test(err.message),
    );

    await assert.rejects(
      () =>
        completeChatGptManualSignIn({
          session,
          callbackUrl:
            'http://127.0.0.1:1455/auth/callback?code=abc&state=wrong-state',
        }),
      err =>
        err instanceof ChatGptCallbackInputError &&
        /does not match/.test(err.message),
    );

    // Expired session rejects cleanly
    const expiredSession = startChatGptManualSignIn({timeoutMs: -1});
    await assert.rejects(
      () =>
        completeChatGptManualSignIn({
          session: expiredSession,
          callbackUrl: `http://127.0.0.1:1455/auth/callback?code=abc&state=${expiredSession.state}&client_id=oaiapp_1`,
        }),
      /ChatGPT sign-in timed out/,
    );

    // First attempt returns 400 invalid_grant -> retry session with retained client_id -> second attempt succeeds
    let tokenAttempt = 0;
    let activeNonce = session.nonce;

    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === 'https://auth.openai.com/.well-known/jwks.json') {
        return new Response(
          JSON.stringify({
            keys: [{...jwk, kid: 'km1', use: 'sig', alg: 'RS256'}],
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      if (url === 'https://auth.openai.com/api/accounts/oauth/token') {
        tokenAttempt += 1;

        if (tokenAttempt === 1) {
          return new Response(JSON.stringify({error: 'invalid_grant'}), {
            status: 400,
            headers: {'content-type': 'application/json'},
          });
        }

        const now = Math.floor(Date.now() / 1000);
        const idToken = createSignedJwt(
          privateKey,
          {alg: 'RS256', kid: 'km1'},
          {
            iss: 'https://auth.openai.com',
            aud: 'oaiapp_manual',
            sub: 'user_manual_1',
            email: 'vps@example.com',
            nonce: activeNonce,
            exp: now + 300,
          },
        );

        return new Response(
          JSON.stringify({
            access_token: 'manual_access',
            refresh_token: 'manual_refresh',
            id_token: idToken,
            expires_in: 3600,
            scope: 'openid chatgpt.tokens.use.direct',
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }

      return originalFetch(input, init);
    }) as typeof fetch;

    const first = await completeChatGptManualSignIn({
      session,
      callbackUrl: `http://127.0.0.1:1455/auth/callback?code=code_1&state=${session.state}&client_id=oaiapp_manual`,
    });

    assert.equal(first.kind, 'retry');
    assert.equal(first.session.attempt, 1);
    assert.equal(first.session.retainedClientId, 'oaiapp_manual');
    assert.notEqual(first.session.state, session.state);
    activeNonce = first.session.nonce;

    const retryUrl = new URL(first.session.authorizeUrl);
    assert.equal(retryUrl.searchParams.get('client_id'), 'oaiapp_manual');
    assert.equal(retryUrl.searchParams.get('agent_name_hint'), null);

    const second = await completeChatGptManualSignIn({
      session: first.session,
      callbackUrl: `http://127.0.0.1:1455/auth/callback?code=code_2&state=${first.session.state}`,
    });

    assert.equal(second.kind, 'ok');
    assert.equal(second.auth.access, 'manual_access');
    assert.equal(second.auth.refresh, 'manual_refresh');
    assert.equal(second.auth.accountId, 'user_manual_1');
    assert.equal(second.auth.email, 'vps@example.com');
    assert.equal(second.auth.clientId, 'oaiapp_manual');
  } finally {
    resetChatGptJwksCache();
    globalThis.fetch = originalFetch;
  }
});

test('discoverChatGptSubscriptionModels matches /v1/models against catalog and returns undefined on error', async () => {
  const catalog: Catalog = {
    openai: {
      id: 'openai',
      name: 'OpenAI',
      adapter: 'openai',
      env: ['OPENAI_API_KEY'],
      models: [
        {
          id: 'gpt-6.3-astra',
          providerId: 'openai',
          name: 'GPT-6.3 Astra',
          contextWindow: 1_050_000,
          maxOutput: 128_000,
          input: ['text'],
          reasoning: {via: 'effort', levels: ['low', 'medium', 'high']},
          releaseDate: '2026-12-11',
        },
        {
          id: 'gpt-5.5',
          providerId: 'openai',
          name: 'GPT-5.5',
          contextWindow: 1_050_000,
          maxOutput: 128_000,
          input: ['text'],
          reasoning: {via: 'effort', levels: ['low', 'medium', 'high']},
          releaseDate: '2026-04-23',
        },
      ],
    },
  };

  const matched = await discoverChatGptSubscriptionModels(
    async () => 'tok_123',
    catalog,
    {
      baseFetch: (async input => {
        assert.equal(String(input), 'https://api.openai.com/v1/models');

        return new Response(
          JSON.stringify({
            data: [{id: 'gpt-6.3-astra'}, {id: 'unknown-model'}],
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }) as typeof fetch,
    },
  );

  assert.deepEqual(
    matched?.map(m => m.id),
    ['gpt-6.3-astra'],
  );

  const denied = await discoverChatGptSubscriptionModels(
    async () => 'tok_123',
    catalog,
    {
      baseFetch: (async () =>
        new Response('Forbidden', {status: 403})) as typeof fetch,
    },
  );

  assert.equal(denied, undefined);
});

/** `thinking` is what the CLI turns on by itself when the request didn't say. */
function createFakeClaudeScript(
  dir: string,
  version = '2.1.280',
  thinking?: Record<string, unknown>,
): string {
  const scriptPath = join(dir, 'claude');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('${version} (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'user@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
const baseUrl = process.env.ANTHROPIC_BASE_URL;
const fs = require('node:fs');
const settingsIdx = args.indexOf('--settings');
const settings = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], 'utf8')) : {};
const extra = JSON.parse((settings.env && settings.env.CLAUDE_CODE_EXTRA_BODY) || process.env.CLAUDE_CODE_EXTRA_BODY || '{}');
const rl = readline.createInterface({input: process.stdin});
const frames = [];
rl.on('line', line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  frames.push(frame);
  if (frame.type === 'user' && frame.shouldQuery === false) {
    process.stdout.write(JSON.stringify({type: 'result', num_turns: 0}) + '\\n');
  }
});
rl.on('close', async () => {
  try {
    const body = {
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      stream: true,
      ${thinking ? `thinking: ${JSON.stringify(thinking)},` : ''}
      ...extra,
      messages: frames
        .filter(f => f.type === 'user' || f.type === 'assistant')
        .map(f => ({role: f.message.role, content: f.message.content})),
    };
    const res = await fetch(baseUrl + '/v1/messages', {
      method: 'POST',
      headers: {'content-type': 'application/json', 'anthropic-version': '2023-06-01'},
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (res.status === 200) {
      process.stdout.write(JSON.stringify({type: 'stream_event', event: {type: 'message_stop'}}) + '\\n');
    }
    process.exit(res.status === 200 ? 0 : 1);
  } catch (err) {
    process.stderr.write(String(err));
    process.exit(1);
  }
});
`,
    'utf8',
  );

  chmodSync(scriptPath, 0o755);

  return scriptPath;
}

test('createClaudeCodeFetch returns JSON when stream is omitted, SSE when stream is true, forwards options, and surfaces truncated/dropped streams', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-sub-test-'));
  const fakeCli = createFakeClaudeScript(dir);
  let mode: 'ok' | 'truncated' | 'drop' = 'ok';
  let lastUpstreamBody: Record<string, unknown> | undefined;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    lastUpstreamBody = JSON.parse(
      Buffer.concat(chunks).toString('utf8'),
    ) as Record<string, unknown>;

    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [],
          stop_reason: null,
          usage: {input_tokens: 10, output_tokens: 1},
        },
      })}\n\n`,
    );

    res.write(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: {type: 'text', text: ''},
      })}\n\n`,
    );

    res.write(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: {type: 'text_delta', text: 'hello'},
      })}\n\n`,
    );

    if (mode === 'drop') {
      res.flushHeaders();
      setTimeout(() => res.socket?.destroy(), 25);

      return;
    }

    if (mode === 'truncated') {
      res.end();

      return;
    }

    res.write(
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: {stop_reason: 'end_turn'},
        usage: {output_tokens: 5},
      })}\n\n`,
    );

    res.write(
      `event: message_stop\ndata: ${JSON.stringify({type: 'message_stop'})}\n\n`,
    );

    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const upstream = `http://127.0.0.1:${address.port}`;

  try {
    const claudeFetch = createClaudeCodeFetch({
      command: fakeCli,
      upstream,
      startTimeoutMs: 10_000,
    });

    // 1. Omitted stream (generateText / testModelConnection) returns assembled JSON, not SSE, and forwards extra params.
    mode = 'ok';
    const jsonRes = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        temperature: 0.2,
        stop_sequences: ['STOP'],
        tool_choice: {type: 'auto'},
        messages: [{role: 'user', content: 'hi'}],
      }),
    });

    assert.equal(jsonRes.status, 200);
    assert.match(
      jsonRes.headers.get('content-type') ?? '',
      /application\/json/,
    );

    const assembled = (await jsonRes.json()) as {
      id: string;
      content: Array<{type: string; text?: string}>;
      stop_reason: string;
    };

    assert.equal(assembled.id, 'msg_test');
    assert.equal(assembled.content[0]?.text, 'hello');
    assert.equal(assembled.stop_reason, 'end_turn');
    assert.equal(lastUpstreamBody?.temperature, 0.2);
    assert.deepEqual(lastUpstreamBody?.stop_sequences, ['STOP']);
    assert.deepEqual(lastUpstreamBody?.tool_choice, {type: 'auto'});

    // 2. stream: true returns text/event-stream SSE.
    const sseRes = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        stream: true,
        messages: [{role: 'user', content: 'hi'}],
      }),
    });

    assert.equal(sseRes.status, 200);
    assert.match(
      sseRes.headers.get('content-type') ?? '',
      /text\/event-stream/,
    );

    const sseBody = await sseRes.text();
    assert.match(sseBody, /message_stop/);

    // 3. Non-streaming truncated SSE (no message_stop) throws instead of returning HTTP 200.
    mode = 'truncated';
    await assert.rejects(
      () =>
        claudeFetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            max_tokens: 64,
            messages: [{role: 'user', content: 'hi'}],
          }),
        }),
      /ended unexpectedly/i,
    );

    // 4. Streaming upstream socket reset surfaces an error to the stream consumer rather than clean EOF.
    mode = 'drop';
    const droppedRes = await claudeFetch(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 64,
          stream: true,
          messages: [{role: 'user', content: 'hi'}],
        }),
      },
    );

    await assert.rejects(() => droppedRes.text());
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, {recursive: true, force: true});
  }
});

test('createClaudeCodeFetch drops sampling settings when the CLI turns thinking on, and keeps them when it is off', async () => {
  const bodies: Array<Record<string, unknown>> = [];

  // The refusal Anthropic gives, so a setting that slips through fails the call as it does for real.
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
      string,
      unknown
    >;

    bodies.push(body);
    const type = (body.thinking as {type?: string} | undefined)?.type;

    if (type && type !== 'disabled' && body.temperature !== undefined) {
      res.writeHead(400, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message:
              '`temperature` may only be set to 1 when thinking is enabled.',
          },
        }),
      );

      return;
    }

    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.end(
      `event: message_stop\ndata: ${JSON.stringify({type: 'message_stop'})}\n\n`,
    );
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const upstream = `http://127.0.0.1:${address.port}`;

  const send = async (
    native: Record<string, unknown>,
    asked?: Record<string, unknown>,
  ) => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-claude-thinking-'));

    try {
      const res = await createClaudeCodeFetch({
        command: createFakeClaudeScript(dir, '2.1.280', native),
        upstream,
        startTimeoutMs: 10_000,
      })('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-haiku-4-5',
          max_tokens: 4000,
          stream: true,
          temperature: 0.3,
          top_p: 0.9,
          top_k: 40,
          ...(asked && {thinking: asked}),
          messages: [{role: 'user', content: 'hi'}],
        }),
      });

      await res.text();

      return {status: res.status, body: bodies.at(-1)!};
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  };

  try {
    for (const native of [
      {type: 'enabled', budget_tokens: 3999},
      {type: 'adaptive'},
    ]) {
      const {status, body} = await send(native);
      assert.equal(status, 200);
      assert.deepEqual(body.thinking, native);
      assert.equal('temperature' in body, false);
      assert.equal('top_p' in body, false);
      assert.equal('top_k' in body, false);
      assert.equal(body.max_tokens, 4000);
    }

    const off = await send({type: 'adaptive'}, {type: 'disabled'});
    assert.equal(off.status, 200);
    assert.equal(off.body.temperature, 0.3);
    assert.equal(off.body.top_p, 0.9);
    assert.equal(off.body.top_k, 40);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('meteringMiddleware prices subscription calls at API rates and marks them as plan calls', async t => {
  t.after(() => setUsageMeter(undefined));
  const recorded: Array<Parameters<UsageMeter['record']>[0]> = [];
  setUsageMeter({
    record: entry => void recorded.push(entry),
    priceOf: c => (c.price as {input: number; output: number}) ?? null,
  });

  const config: ModelConfig = {
    id: 'anthropic/claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    source: 'catalog',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    adapter: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    contextWindow: 200_000,
    maxOutput: 16_384,
    reasoning: {levels: ['low', 'medium', 'high'], via: 'effort'},
    effort: 'medium',
    price: {input: 3, output: 15},
  };

  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: {
        content: [{type: 'text', text: 'ok'}],
        finishReason: {unified: 'stop', raw: 'end_turn'},
        usage: {
          inputTokens: {total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0},
          outputTokens: {total: 50, text: 50, reasoning: 0},
        },
        warnings: [],
      },
    }),
    middleware: meteringMiddleware(config, {subscription: true}),
  });

  await generateText({model, prompt: 'hi'});

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.subscription, true);
  assert.deepEqual(recorded[0]?.price, {input: 3, output: 15});
  assert.ok(Math.abs((recorded[0]?.cost?.total ?? 0) - 0.00105) < 1e-9);
});

test('claudePickerModels and discoverClaudeSubscriptionModels filter catalog models, and claudeCliRefresh updates metadata or rejects account switches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-picker-'));
  const scriptPath = join(dir, 'fake-claude.mjs');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: process.env.FAKE_EMAIL || 'alice@example.com',
    subscriptionType: process.env.FAKE_PLAN || 'max',
  }));
  process.exit(0);
}
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  if (!buf.includes('\\n')) return;
  console.log(JSON.stringify({
    type: 'control_response',
    response: {
      response: {
        models: [
          {
            value: 'sonnet',
            resolvedModel: 'claude-sonnet-4-6',
            displayName: (process.env.DISABLE_TELEMETRY || '') + ':' + (process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || ''),
          },
          {value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku 4.5'},
        ],
      },
    },
  }));
  process.exit(0);
});
`,
    'utf8',
  );

  chmodSync(scriptPath, 0o755);

  const prevDisableTelemetry = process.env.DISABLE_TELEMETRY;
  const prevDisableTraffic =
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;

  try {
    delete process.env.DISABLE_TELEMETRY;
    delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
    const picker = await claudePickerModels(undefined, {command: scriptPath});
    assert.equal(picker?.length, 2);
    assert.equal(picker?.[0]?.resolvedModel, 'claude-sonnet-4-6');
    assert.equal(picker?.[0]?.displayName, ':');

    process.env.DISABLE_TELEMETRY = '1';
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    const optOutPicker = await claudePickerModels(undefined, {
      command: scriptPath,
    });

    assert.equal(optOutPicker?.[0]?.displayName, '1:1');

    const catalog = {
      anthropic: {
        id: 'anthropic',
        name: 'Anthropic',
        adapter: 'anthropic' as const,
        env: ['ANTHROPIC_API_KEY'],
        models: [
          {
            id: 'claude-opus-4-6',
            providerId: 'anthropic',
            name: 'Claude Opus 4.6',
            contextWindow: 200_000,
            maxOutput: 16_384,
            reasoning: {
              levels: ['low', 'medium', 'high'],
              via: 'effort' as const,
            },
            releaseDate: '2026-01-01',
            input: ['text'] as Array<'text'>,
          },
          {
            id: 'claude-sonnet-4-6',
            providerId: 'anthropic',
            name: 'Claude Sonnet 4.6',
            contextWindow: 200_000,
            maxOutput: 16_384,
            reasoning: {
              levels: ['low', 'medium', 'high'],
              via: 'effort' as const,
            },
            releaseDate: '2026-01-01',
            input: ['text'] as Array<'text'>,
          },
        ],
      },
    };

    const discovered = await discoverClaudeSubscriptionModels(
      undefined,
      catalog,
      {command: scriptPath},
    );

    assert.deepEqual(
      discovered?.map(m => m.id),
      ['claude-sonnet-4-6', 'claude-haiku-4-5'],
    );

    assert.equal(discovered?.[1]?.name, 'Claude Haiku 4.5');

    const aliceAccountId = createHash('sha256')
      .update('alice@example.com')
      .digest('hex')
      .slice(0, 32);

    const refreshed = await claudeCliRefresh(
      {
        type: 'claude_cli',
        accountId: aliceAccountId,
        email: 'alice@example.com',
        plan: 'pro',
      },
      undefined,
      scriptPath,
    );

    assert.equal(refreshed.plan, 'max');
    assert.equal(refreshed.accountId, aliceAccountId);

    await assert.rejects(
      () =>
        claudeCliRefresh(
          {
            type: 'claude_cli',
            accountId: 'bob@example.com',
            email: 'bob@example.com',
            plan: 'pro',
          },
          undefined,
          scriptPath,
        ),
      /different account/i,
    );
  } finally {
    if (prevDisableTelemetry === undefined) {
      delete process.env.DISABLE_TELEMETRY;
    } else {
      process.env.DISABLE_TELEMETRY = prevDisableTelemetry;
    }

    if (prevDisableTraffic === undefined) {
      delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
    } else {
      process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = prevDisableTraffic;
    }

    rmSync(dir, {recursive: true, force: true});
  }
});

test('createChatGptFetch maps response.failed to retryable status, strips extraBody params, and cancels 401 body', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  let canceled401 = false;

  const fakeFetch: typeof fetch = async (_input, init) => {
    capturedBodies.push(
      JSON.parse(String(init?.body)) as Record<string, unknown>,
    );

    const auth = new Headers(init?.headers).get('Authorization');

    if (auth === 'Bearer expired-token') {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          canceled401 = true;
        },
      });

      return new Response(stream, {status: 401});
    }

    const sse = [
      'event: response.failed',
      `data: ${JSON.stringify({
        type: 'response.failed',
        response: {
          id: 'resp_fail',
          status: 'failed',
          error: {
            code: 'rate_limit_exceeded',
            message: 'Too many requests',
          },
        },
      })}`,
      '',
      '',
    ].join('\n');

    return new Response(sse, {
      status: 200,
      headers: {'content-type': 'text/event-stream'},
    });
  };

  let calls = 0;

  const wrapped = createChatGptFetch({
    getAccessToken: async force => {
      calls++;

      return force ? 'fresh-token' : 'expired-token';
    },
    baseFetch: fakeFetch,
    extraBody: {
      temperature: 0.7,
      max_output_tokens: 999,
      reasoning: {effort: 'medium'},
    },
  });

  const res = await wrapped('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      model: 'gpt-5',
      input: 'hi',
    }),
  });

  assert.equal(calls, 2);
  assert.equal(canceled401, true);
  assert.equal(res.status, 429);
  assert.equal(capturedBodies[0]?.temperature, undefined);
  assert.equal(capturedBodies[0]?.max_output_tokens, undefined);
  assert.deepEqual(capturedBodies[0]?.include, ['reasoning.encrypted_content']);
});

test('createClaudeCodeFetch remaps forced tool_choice and maps Anthropic SSE errors and malformed tool JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-toolchoice-'));
  let receivedBody: Record<string, unknown> | undefined;
  let mode: 'rate_limit' | 'bad_tool_json' = 'rate_limit';

  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      receivedBody = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      ) as Record<string, unknown>;

      const sse =
        mode === 'rate_limit'
          ? [
              'event: error',
              `data: ${JSON.stringify({
                type: 'error',
                error: {
                  type: 'rate_limit_error',
                  message: 'Slow down',
                },
              })}`,
              '',
              '',
            ].join('\n')
          : [
              'event: message_start',
              `data: ${JSON.stringify({
                type: 'message_start',
                message: {
                  id: 'msg_1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude-sonnet-4-6',
                  content: [],
                  usage: {input_tokens: 1, output_tokens: 1},
                },
              })}`,
              '',
              'event: content_block_start',
              `data: ${JSON.stringify({
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'toolu_1',
                  name: 'mcp__loop__read_file',
                  input: {},
                },
              })}`,
              '',
              'event: content_block_delta',
              `data: ${JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: {
                  type: 'input_json_delta',
                  partial_json: '{"path":',
                },
              })}`,
              '',
              'event: content_block_stop',
              `data: ${JSON.stringify({type: 'content_block_stop', index: 0})}`,
              '',
              'event: message_stop',
              `data: ${JSON.stringify({type: 'message_stop'})}`,
              '',
              '',
            ].join('\n');

      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.end(sse);
    });
  });

  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as {port: number}).port;
  const scriptPath = join(dir, 'fake-claude.mjs');

  try {
    writeFileSync(
      scriptPath,
      [
        '#!/usr/bin/env node',
        'import {readFileSync} from "node:fs";',
        'const args = process.argv.slice(2);',
        'if (args[0] === "auth" && args[1] === "status") {',
        '  process.stdout.write(JSON.stringify({loggedIn: true, authMethod: "claude.ai", email: "alice@example.com", subscriptionType: "max"}));',
        '  process.exit(0);',
        '}',
        'let extra = {};',
        'const settingsIdx = args.indexOf("--settings");',
        'if (settingsIdx >= 0) {',
        '  const settings = JSON.parse(readFileSync(args[settingsIdx + 1], "utf8"));',
        '  extra = JSON.parse(settings.env.CLAUDE_CODE_EXTRA_BODY || "{}");',
        '}',
        'const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {',
        '  method: "POST",',
        '  headers: {"content-type": "application/json", "x-api-key": "test"},',
        '  body: JSON.stringify({model: "claude-sonnet-4-6", max_tokens: 64, messages: [{role: "user", content: [{type: "text", text: "hi"}]}], ...extra}),',
        '});',
        'await res.text();',
        'process.exit(0);',
      ].join('\n'),
      {mode: 0o755},
    );

    const claudeFetch = createClaudeCodeFetch({
      command: scriptPath,
      upstream: `http://127.0.0.1:${port}`,
    });

    const rateLimited = await claudeFetch(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 64,
          tools: [
            {
              name: 'read_file',
              description: 'Read a file',
              input_schema: {type: 'object', properties: {}},
            },
          ],
          tool_choice: {type: 'tool', name: 'read_file'},
          messages: [{role: 'user', content: 'hi'}],
        }),
      },
    );

    assert.equal(rateLimited.status, 429);
    assert.deepEqual(receivedBody?.tool_choice, {
      type: 'tool',
      name: 'mcp__loop__read_file',
    });

    mode = 'bad_tool_json';
    await assert.rejects(
      () =>
        claudeFetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            max_tokens: 64,
            messages: [{role: 'user', content: 'hi'}],
          }),
        }),
      /malformed tool_use input JSON/i,
    );
  } finally {
    upstream.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeSignIn cancels an in-flight interactive login and terminates the child process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-signin-cancel-'));
  const scriptPath = join(dir, 'fake-claude.mjs');
  const pidFile = join(dir, 'login.pid');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: false}));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
  setInterval(() => {}, 1000);
}
`,
    'utf8',
  );

  chmodSync(scriptPath, 0o755);

  try {
    // Pre-aborted signal rejects immediately without spawning login.
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => claudeSignIn({signal: preAborted.signal, command: scriptPath}),
      /canceled/i,
    );

    assert.equal(existsSync(pidFile), false);

    // Aborting while interactive `auth login` is running rejects and kills the child.
    const controller = new AbortController();
    const pending = claudeSignIn({
      signal: controller.signal,
      command: scriptPath,
    });

    const deadline = Date.now() + 5_000;

    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    assert.equal(existsSync(pidFile), true, 'expected auth login to spawn');
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);

    controller.abort();
    await assert.rejects(() => pending, /canceled/i);

    let alive = true;
    const killDeadline = Date.now() + 3_000;

    while (alive && Date.now() < killDeadline) {
      try {
        process.kill(childPid, 0);
        await new Promise(resolve => setTimeout(resolve, 20));
      } catch {
        alive = false;
      }
    }

    assert.equal(alive, false, 'expected canceled login child to be killed');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('createClaudeCodeFetch allows one 401 authentication_error retry and rejects further retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-auth-retry-'));
  const scriptPath = join(dir, 'claude');
  const thirdResultFile = join(dir, 'third-result.json');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('9.9.9 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'user@example.com', subscriptionType: 'max'}));
  process.exit(0);
}
const baseUrl = process.env.ANTHROPIC_BASE_URL;
const rl = readline.createInterface({input: process.stdin});
const frames = [];
rl.on('line', line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  frames.push(frame);
  if (frame.type === 'user' && frame.shouldQuery === false) {
    process.stdout.write(JSON.stringify({type: 'result', num_turns: 0}) + '\\n');
  }
});
rl.on('close', async () => {
  const payload = JSON.stringify({
    model: 'claude-sonnet-4-6',
    max_tokens: 64,
    stream: true,
    messages: [{role: 'user', content: 'hi'}],
  });
  let res = await fetch(baseUrl + '/v1/messages', {
    method: 'POST',
    headers: {'content-type': 'application/json', authorization: 'Bearer attempt-1'},
    body: payload,
  });
  await res.text();
  if (res.status === 401) {
    res = await fetch(baseUrl + '/v1/messages', {
      method: 'POST',
      headers: {'content-type': 'application/json', authorization: 'Bearer attempt-2'},
      body: payload,
    });
    await res.text();
    if (res.status === 401) {
      const third = await fetch(baseUrl + '/v1/messages', {
        method: 'POST',
        headers: {'content-type': 'application/json', authorization: 'Bearer attempt-3'},
        body: payload,
      });
      const thirdBody = await third.text();
      fs.writeFileSync(${JSON.stringify(thirdResultFile)}, JSON.stringify({status: third.status, body: thirdBody}), 'utf8');
    }
  }
  if (res.status === 200) {
    process.stdout.write(JSON.stringify({type: 'stream_event', event: {type: 'message_stop'}}) + '\\n');
  }
  process.exit(res.status === 200 ? 0 : 1);
});
`,
    'utf8',
  );

  chmodSync(scriptPath, 0o755);

  let mode: 'recover' | 'double-401' = 'recover';
  const seenAuths: Array<string | null> = [];

  const server = createServer(async (req, res) => {
    for await (const chunk of req) {
      void chunk;
    }

    const auth = req.headers.authorization ?? null;
    seenAuths.push(auth);

    if (mode === 'double-401' || auth === 'Bearer attempt-1') {
      res.writeHead(401, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          type: 'error',
          error: {type: 'authentication_error', message: 'token expired'},
        }),
      );

      return;
    }

    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_retry_ok',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [],
          stop_reason: null,
          usage: {input_tokens: 5, output_tokens: 1},
        },
      })}\n\n`,
    );

    res.write(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: {type: 'text', text: ''},
      })}\n\n`,
    );

    res.write(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: {type: 'text_delta', text: 'recovered'},
      })}\n\n`,
    );

    res.write(
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: {stop_reason: 'end_turn'},
        usage: {output_tokens: 3},
      })}\n\n`,
    );

    res.write(
      `event: message_stop\ndata: ${JSON.stringify({type: 'message_stop'})}\n\n`,
    );

    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const upstream = `http://127.0.0.1:${address.port}`;

  try {
    const claudeFetch = createClaudeCodeFetch({
      command: scriptPath,
      upstream,
      startTimeoutMs: 10_000,
    });

    // 1. Single 401 authentication_error is retried once and succeeds.
    mode = 'recover';
    const recovered = await claudeFetch(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 64,
          messages: [{role: 'user', content: 'hi'}],
        }),
      },
    );

    assert.equal(recovered.status, 200);
    const body = (await recovered.json()) as {
      id: string;
      content: Array<{text?: string}>;
    };

    assert.equal(body.id, 'msg_retry_ok');
    assert.equal(body.content[0]?.text, 'recovered');
    assert.deepEqual(seenAuths, ['Bearer attempt-1', 'Bearer attempt-2']);

    // 2. A second 401 settles the caller with 401 and blocks any 3rd attempt at the relay.
    seenAuths.length = 0;
    mode = 'double-401';
    const failed = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        messages: [{role: 'user', content: 'hi'}],
      }),
    });

    assert.equal(failed.status, 401);
    assert.deepEqual(seenAuths, ['Bearer attempt-1', 'Bearer attempt-2']);

    const deadline = Date.now() + 2_000;

    while (!existsSync(thirdResultFile) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    if (existsSync(thirdResultFile)) {
      const third = JSON.parse(readFileSync(thirdResultFile, 'utf8')) as {
        status: number;
        body: string;
      };

      assert.equal(third.status, 400);
      assert.match(third.body, /LOOP_CLAUDE_ADMISSION_CONSUMED/);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeChildEnv scrubs mixed-case secrets/denylist vars and normalizes configDir without HOME', () => {
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    Anthropic_Api_Key: process.env.Anthropic_Api_Key,
    anthropic_base_url: process.env.anthropic_base_url,
    Loop_Custom: process.env.Loop_Custom,
    claude_config_dir: process.env.claude_config_dir,
  };

  process.env.Anthropic_Api_Key = 'sk-mixed-case';
  process.env.anthropic_base_url = 'https://override.example';
  process.env.Loop_Custom = 'internal';
  process.env.claude_config_dir = '/ignored';

  try {
    const withHome = claudeChildEnv(
      process.env.HOME ? join(process.env.HOME, '.claude', '.') : undefined,
    );

    assert.equal(withHome.Anthropic_Api_Key, undefined);
    assert.equal(withHome.anthropic_base_url, undefined);
    assert.equal(withHome.Loop_Custom, undefined);
    assert.equal(withHome.claude_config_dir, undefined);
    assert.equal(withHome.CLAUDE_CONFIG_DIR, undefined);

    delete process.env.HOME;
    delete process.env.USERPROFILE;
    const withoutHome = claudeChildEnv('/custom/no-home-dir');
    assert.equal(withoutHome.CLAUDE_CONFIG_DIR, '/custom/no-home-dir');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('claudeCliRefresh and createClaudeCodeFetch enforce MINIMUM_VERSION at runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-old-'));

  try {
    const oldCli = createFakeClaudeScript(dir, '2.1.100');

    await assert.rejects(
      () =>
        claudeCliRefresh(
          {
            type: 'claude_cli',
            accountId: 'claude:user@example.com',
            email: 'user@example.com',
          },
          undefined,
          oldCli,
        ),
      /claude update/i,
    );

    const claudeFetch = createClaudeCodeFetch({
      command: oldCli,
      upstream: 'http://127.0.0.1:1',
    });

    await assert.rejects(
      () =>
        claudeFetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            messages: [{role: 'user', content: 'hi'}],
          }),
        }),
      /claude update/i,
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('discoverClaudeSubscriptionModels strips context suffixes and dated suffixes when undated catalog ID exists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-discover-'));
  const scriptPath = join(dir, 'claude-picker');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({input: process.stdin});
rl.on('line', line => {
  const row = JSON.parse(line);
  if (row.type === 'control_request') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: row.request_id,
        response: {
          models: [
            {value: 'claude-opus-4-6[1m]', displayName: 'Opus 4.6 1M'},
            {value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001'},
          ],
        },
      },
    }) + '\\n');
    process.exit(0);
  }
});
`,
    {mode: 0o755},
  );

  const catalog: Catalog = {
    anthropic: {
      id: 'anthropic',
      name: 'Anthropic',
      adapter: 'anthropic',
      env: ['ANTHROPIC_API_KEY'],
      models: [
        {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          providerId: 'anthropic',
          contextWindow: 200_000,
          maxOutput: 64_000,
          reasoning: null,
          releaseDate: '2026-01-01',
          input: ['text'],
        },
        {
          id: 'claude-haiku-4-5',
          name: 'Claude Haiku 4.5',
          providerId: 'anthropic',
          contextWindow: 200_000,
          maxOutput: 64_000,
          reasoning: null,
          releaseDate: '2025-10-01',
          input: ['text'],
        },
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          providerId: 'anthropic',
          contextWindow: 200_000,
          maxOutput: 64_000,
          reasoning: null,
          releaseDate: '2026-01-01',
          input: ['text'],
        },
      ],
    },
  };

  try {
    const discovered = await discoverClaudeSubscriptionModels(
      undefined,
      catalog,
      {command: scriptPath},
    );

    assert.deepEqual(
      discovered?.map(m => m.id),
      ['claude-opus-4-6', 'claude-haiku-4-5'],
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('discoverClaudeSubscriptionModels synthesizes future models absent from catalog and deduplicates aliases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-future-'));
  const scriptPath = join(dir, 'claude-future');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({input: process.stdin});
rl.on('line', line => {
  const row = JSON.parse(line);
  if (row.type === 'control_request') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: row.request_id,
        response: {
          models: [
            {value: 'default', resolvedModel: 'claude-opus-6-0', displayName: 'Default (recommended)', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max']},
            {value: 'opus', resolvedModel: 'claude-opus-6-0[1m]', displayName: 'Opus 6.0', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max']},
            {value: 'sonnet', resolvedModel: 'claude-sonnet-6-0', displayName: 'Sonnet 6.0', supportsAdaptiveThinking: true},
          ],
        },
      },
    }) + '\\n');
    process.exit(0);
  }
});
`,
    {mode: 0o755},
  );

  try {
    const discovered = await discoverClaudeSubscriptionModels(
      undefined,
      {},
      {command: scriptPath},
    );

    assert.deepEqual(
      discovered?.map(m => m.id),
      ['claude-opus-6-0', 'claude-sonnet-6-0'],
    );

    assert.equal(discovered?.[0]?.name, 'Claude Opus 6.0');
    assert.equal(discovered?.[0]?.contextWindow, 1_000_000);
    assert.equal(discovered?.[0]?.cliModelId, 'claude-opus-6-0[1m]');
    assert.equal(discovered?.[1]?.cliModelId, undefined);
    assert.deepEqual(discovered?.[0]?.reasoning, {
      via: 'effort',
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });

    assert.equal(discovered?.[1]?.name, 'Claude Sonnet 6.0');
    assert.equal(discovered?.[1]?.contextWindow, 200_000);
    assert.deepEqual(discovered?.[1]?.reasoning, {
      via: 'effort',
      levels: ['low', 'medium', 'high', 'max'],
    });
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('claudeCliVersionInfo compares installed vs registry version and updateClaudeCli runs claude update', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-update-'));
  const versionFile = join(dir, 'version.txt');
  const scriptPath = join(dir, 'fake-claude');
  writeFileSync(versionFile, '2.1.350', 'utf8');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const versionFile = ${JSON.stringify(versionFile)};
if (args[0] === '--version') {
  console.log(fs.readFileSync(versionFile, 'utf8').trim() + ' (Claude Code)');
  process.exit(0);
}
if (args[0] === 'update') {
  if (process.env.DISABLE_AUTOUPDATER === '1') {
    console.error('autoupdater disabled');
    process.exit(1);
  }
  if (process.env.FAKE_UPDATE_FAIL === '1') {
    console.error('Run brew upgrade claude-code instead');
    process.exit(1);
  }
  fs.writeFileSync(versionFile, '2.1.400', 'utf8');
  console.log('Updated to 2.1.400');
  process.exit(0);
}
process.exit(1);
`,
    {mode: 0o755},
  );

  const server = createServer((_req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({version: '2.1.400'}));
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const registryUrl = `http://127.0.0.1:${address.port}/latest`;

  try {
    const before = await claudeCliVersionInfo({
      command: scriptPath,
      forceRefresh: true,
      registryUrl,
    });

    assert.deepEqual(before, {
      installedVersion: '2.1.350',
      latestVersion: '2.1.400',
      updateAvailable: true,
    });

    const after = await updateClaudeCli({
      command: scriptPath,
      registryUrl,
    });

    assert.deepEqual(after, {
      installedVersion: '2.1.400',
      latestVersion: '2.1.400',
      updateAvailable: false,
    });

    process.env.FAKE_UPDATE_FAIL = '1';
    await assert.rejects(
      () => updateClaudeCli({command: scriptPath, registryUrl}),
      /brew upgrade claude-code/,
    );
  } finally {
    delete process.env.FAKE_UPDATE_FAIL;
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, {recursive: true, force: true});
  }
});

test('createClaudeCodeFetch forwards output_format/top_p/top_k, preserves strict and server tools, and buffers multi-line SSE data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-fields-'));
  let receivedBody: Record<string, unknown> | undefined;

  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      receivedBody = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      ) as Record<string, unknown>;

      // Multi-line data: block per SSE spec
      const sse = [
        'event: message_start',
        'data: {"type":"message_start",',
        'data: "message":{"id":"msg_ml","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"usage":{"input_tokens":2,"output_tokens":3}}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"multiline ok"}}',
        '',
        'event: content_block_stop',
        'data: {"type":"content_block_stop","index":0}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        '',
      ].join('\n');

      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.end(sse);
    });
  });

  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as {port: number}).port;

  try {
    const scriptPath = createFakeClaudeScript(dir);
    const claudeFetch = createClaudeCodeFetch({
      command: scriptPath,
      upstream: `http://127.0.0.1:${port}`,
    });

    const response = await claudeFetch(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 128,
          top_p: 0.9,
          top_k: 40,
          output_format: {type: 'json_schema', schema: {type: 'object'}},
          tools: [
            {
              name: 'read_file',
              description: 'Read a file',
              input_schema: {type: 'object', properties: {}},
              strict: true,
            },
            {
              type: 'web_search_20250305',
              name: 'web_search',
              max_uses: 3,
            },
          ],
          messages: [{role: 'user', content: 'hi'}],
        }),
      },
    );

    assert.equal(response.status, 200);
    const json = (await response.json()) as {content: Array<{text: string}>};
    assert.equal(json.content[0]?.text, 'multiline ok');
    assert.equal(receivedBody?.top_p, 0.9);
    assert.equal(receivedBody?.top_k, 40);
    assert.deepEqual(receivedBody?.output_format, {
      type: 'json_schema',
      schema: {type: 'object'},
    });

    const sentTools = receivedBody?.tools as Array<Record<string, unknown>>;
    assert.equal(sentTools.length, 2);
    assert.equal(sentTools[0]?.name, 'mcp__loop__read_file');
    assert.equal(sentTools[0]?.strict, true);
    assert.equal(sentTools[0]?.eager_input_streaming, true);
    assert.deepEqual(sentTools[1], {
      type: 'web_search_20250305',
      name: 'web_search',
      max_uses: 3,
    });
  } finally {
    upstream.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('createClaudeCodeFetch does not abort slow upstream stream after child emits message_stop and exits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-slow-stream-'));

  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[]}}\n\n',
    );

    setTimeout(() => {
      res.end(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"delayed"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      );
    }, 400);
  });

  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as {port: number}).port;
  const scriptPath = join(dir, 'claude-fast-exit');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.280 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'user@example.com'}));
  process.exit(0);
}
fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
  method: 'POST',
  headers: {'content-type': 'application/json'},
  body: JSON.stringify({model: 'claude-sonnet-4-6', stream: true, messages: [{role: 'user', content: [{type: 'text', text: 'hi'}]}]}),
}).then(() => {
  process.stdout.write(JSON.stringify({type: 'stream_event', event: {type: 'message_stop'}}) + '\\n');
  process.exit(0);
});
`,
    {mode: 0o755},
  );

  try {
    const claudeFetch = createClaudeCodeFetch({
      command: scriptPath,
      upstream: `http://127.0.0.1:${port}`,
    });

    const response = await claudeFetch(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          stream: true,
          messages: [{role: 'user', content: 'hi'}],
        }),
      },
    );

    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /delayed/);
    assert.match(body, /message_stop/);
  } finally {
    upstream.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('createClaudeCodeFetch keeps the network error behind a dropped upstream connection, so the call is retried', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-dropped-'));
  const upstream = createServer(req => req.socket.destroy());

  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as {port: number}).port;
  const scriptPath = join(dir, 'claude-dropped');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.280 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'user@example.com'}));
  process.exit(0);
}
fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
  method: 'POST',
  headers: {'content-type': 'application/json'},
  body: JSON.stringify({model: 'claude-sonnet-4-6', stream: true, messages: [{role: 'user', content: [{type: 'text', text: 'hi'}]}]}),
}).then(() => process.exit(1));
`,
    {mode: 0o755},
  );

  try {
    const claudeFetch = createClaudeCodeFetch({
      command: scriptPath,
      upstream: `http://127.0.0.1:${port}`,
    });

    const error: unknown = await claudeFetch(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          stream: true,
          messages: [{role: 'user', content: 'hi'}],
        }),
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    assert.ok(error instanceof Error);
    assert.match(error.message, /Claude upstream request failed/);
    assert.equal(
      decideModelRetry(error, {tries: 1, attemptMs: 100, elapsedMs: 100}).retry,
      true,
    );
  } finally {
    upstream.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('createClaudeCodeFetch times out stalled 401 refresh, clears account cache on 401, and handles empty error bodies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-401-stall-'));
  const authCountFile = join(dir, 'auth-count.txt');
  let upstreamMode: '401_stall' | 'empty_502' = '401_stall';

  const upstream = createServer((req, res) => {
    req.resume();

    if (upstreamMode === '401_stall') {
      res.writeHead(401, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          type: 'error',
          error: {type: 'authentication_error', message: 'Token expired'},
        }),
      );
    } else {
      res.writeHead(502, {'content-type': 'text/plain'});
      res.end('');
    }
  });

  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as {port: number}).port;
  const scriptPath = join(dir, 'claude-stall');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.280 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  const prev = fs.existsSync(${JSON.stringify(authCountFile)}) ? Number(fs.readFileSync(${JSON.stringify(authCountFile)}, 'utf8')) : 0;
  fs.writeFileSync(${JSON.stringify(authCountFile)}, String(prev + 1));
  console.log(JSON.stringify({loggedIn: true, authMethod: 'claude.ai', email: 'user@example.com'}));
  process.exit(0);
}
fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
  method: 'POST',
  headers: {'content-type': 'application/json'},
  body: JSON.stringify({model: 'claude-sonnet-4-6', stream: true, messages: [{role: 'user', content: [{type: 'text', text: 'hi'}]}]}),
}).then(async res => {
  await res.text();
  if (res.status === 401) {
    // Stall forever simulating hung token refresh
    setInterval(() => {}, 60_000);
    return;
  }
  process.exit(1);
});
`,
    {mode: 0o755},
  );

  try {
    const claudeFetch = createClaudeCodeFetch({
      command: scriptPath,
      upstream: `http://127.0.0.1:${port}`,
      accountId: createHash('sha256')
        .update('user@example.com')
        .digest('hex')
        .slice(0, 32),
      startTimeoutMs: 1_000,
    });

    const first = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        messages: [{role: 'user', content: 'hi'}],
      }),
    });

    assert.equal(first.status, 401);
    assert.equal(readFileSync(authCountFile, 'utf8'), '1');

    // Because terminal 401 cleared the account check cache, the next call re-checks auth status.
    upstreamMode = 'empty_502';
    const second = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        messages: [{role: 'user', content: 'hi'}],
      }),
    });

    assert.equal(second.status, 502);
    assert.equal(readFileSync(authCountFile, 'utf8'), '2');
  } finally {
    upstream.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('chatgptRefresh supports abort signal, preserves refreshed id_token, and sanitizes ZodError', async () => {
  const originalFetch = globalThis.fetch;
  const base: ChatGptOAuth = {
    type: 'chatgpt_oauth',
    access: 'old-access',
    refresh: 'old-refresh',
    expires: Date.now() - 1000,
    accountId: 'acct_1',
    clientId: 'client_1',
    idToken: 'old-id-token',
  };

  try {
    // 1. Preserves new id_token when returned
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          id_token: 'new-id-token',
          expires_in: 3600,
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      )) as typeof fetch;

    const refreshed = await chatgptRefresh(base);
    assert.equal(refreshed.idToken, 'new-id-token');

    // 2. Sanitizes ZodError on malformed token payload
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({access_token: 123}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      })) as typeof fetch;

    await assert.rejects(
      () => chatgptRefresh(base),
      (err: Error) => {
        assert.match(err.message, /unexpected sign-in response/i);
        assert.doesNotMatch(err.message, /invalid_type|ZodError/i);

        return true;
      },
    );

    // 3. Respects caller abort signal
    globalThis.fetch = ((_url, init) => {
      if (init?.signal?.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }

      return new Promise(() => {});
    }) as typeof fetch;

    await assert.rejects(
      () => chatgptRefresh(base, AbortSignal.abort()),
      /Abort/i,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('meteringMiddleware preserves defaults.subscription across nested withUsage scopes', async t => {
  t.after(() => setUsageMeter(undefined));
  const recorded: Array<Parameters<UsageMeter['record']>[0]> = [];
  setUsageMeter({
    record: entry => void recorded.push(entry),
    priceOf: () => null,
  });

  const base = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{type: 'text', text: 'ok'}],
      finishReason: {unified: 'stop', raw: 'stop'},
      usage: {
        inputTokens: {total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0},
        outputTokens: {total: 50, text: 50, reasoning: 0},
      },
      warnings: [],
    }),
  });

  const wrapped = wrapLanguageModel({
    model: base,
    middleware: meteringMiddleware(
      {
        id: 'anthropic/claude-sonnet-4-6',
        source: 'catalog',
        providerId: 'anthropic',
        providerName: 'Anthropic',
        modelId: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        adapter: 'anthropic',
        contextWindow: 200_000,
        maxOutput: 64_000,
        reasoning: null,
        effort: null,
        price: {input: 3, output: 15},
      },
      {subscription: true},
    ),
  });

  await withUsage({feature: 'connection-test', subscription: false}, () =>
    generateText({model: wrapped, prompt: 'hi'}),
  );

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.feature, 'connection-test');
  assert.equal(recorded[0]?.subscription, true);
});

test('chatgptRefresh retries transient network and 5xx failures and fails fast on 401', async () => {
  const originalFetch = globalThis.fetch;
  const base: ChatGptOAuth = {
    type: 'chatgpt_oauth',
    access: 'old-access',
    refresh: 'old-refresh',
    expires: Date.now() - 1_000,
    accountId: 'acc_retry',
    clientId: 'app_test',
    idToken: 'eyJ.id.retry',
  };

  try {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;

      if (attempts === 1) {
        const err = new TypeError('fetch failed');
        (err as {cause?: unknown}).cause = Object.assign(
          new Error('socket hang up'),
          {code: 'ECONNRESET'},
        );

        throw err;
      }

      if (attempts === 2) {
        return new Response(
          JSON.stringify({error: 'temporarily_unavailable'}),
          {
            status: 503,
            headers: {'content-type': 'application/json'},
          },
        );
      }

      return new Response(
        JSON.stringify({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 3600,
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    }) as typeof fetch;

    const refreshed = await chatgptRefresh(base);
    assert.equal(attempts, 3);
    assert.equal(refreshed.access, 'new-access');
    assert.equal(refreshed.refresh, 'new-refresh');

    let authAttempts = 0;
    globalThis.fetch = (async () => {
      authAttempts++;

      return new Response(JSON.stringify({error: 'invalid_grant'}), {
        status: 401,
        headers: {'content-type': 'application/json'},
      });
    }) as typeof fetch;

    await assert.rejects(() => chatgptRefresh(base), /reconnect/i);
    assert.equal(authAttempts, 1);

    // Permanent TLS errors must fail fast without retrying.
    let tlsAttempts = 0;
    globalThis.fetch = (async () => {
      tlsAttempts++;
      const err = new TypeError('fetch failed');
      (err as {cause?: unknown}).cause = Object.assign(
        new Error('unable to verify leaf signature'),
        {code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'},
      );

      throw err;
    }) as typeof fetch;

    await assert.rejects(() => chatgptRefresh(base), /fetch failed/i);
    assert.equal(tlsAttempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('claudeCliRefresh retries transient auth status failures and fails fast on wrong-account', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-retry-'));
  const counterFile = join(dir, 'attempts.txt');
  const script = join(dir, 'claude-stub.mjs');
  writeFileSync(
    script,
    [
      '#!/usr/bin/env node',
      "import {existsSync, readFileSync, writeFileSync} from 'node:fs';",
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("2.1.300 (Claude Code)"); process.exit(0); }',
      'if (args[0] === "auth" && args[1] === "status") {',
      `  const file = ${JSON.stringify(counterFile)};`,
      '  const n = existsSync(file) ? Number(readFileSync(file, "utf8")) + 1 : 1;',
      '  writeFileSync(file, String(n));',
      '  if (process.env.CLAUDE_TEST_MODE === "wrong-account") {',
      '    console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", email: "other@example.com", orgId: "other-org", subscriptionType: "max"}));',
      '    process.exit(0);',
      '  }',
      '  if (process.env.CLAUDE_TEST_MODE === "malformed") {',
      '    console.log("not-json-output");',
      '    process.exit(0);',
      '  }',
      '  if (process.env.CLAUDE_TEST_MODE === "json-transient") {',
      '    if (n < 2) { console.log(JSON.stringify({is_error: true, error: "temporarily unavailable 503"})); process.exit(1); }',
      '    console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", email: "user@example.com", orgId: "org-1", subscriptionType: "max"}));',
      '    process.exit(0);',
      '  }',
      '  if (process.env.CLAUDE_TEST_MODE === "json-auth-error") {',
      '    console.log(JSON.stringify({loggedIn: false, error: {type: "authentication_error", message: "invalid_grant"}}));',
      '    process.exit(1);',
      '  }',
      '  if (process.env.CLAUDE_TEST_MODE === "json-obj-transient") {',
      '    if (n < 2) { console.log(JSON.stringify({loggedIn: false, error: {type: "api_error", message: "503 temporarily unavailable"}})); process.exit(1); }',
      '    console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", email: "user@example.com", orgId: "org-1", subscriptionType: "max"}));',
      '    process.exit(0);',
      '  }',
      '  if (process.env.CLAUDE_TEST_MODE === "policy-network-error") {',
      '    console.error("network access disabled by policy");',
      '    process.exit(1);',
      '  }',
      '  if (process.env.CLAUDE_TEST_MODE === "real-timeout") {',
      '    if (n < 2) { setTimeout(() => process.exit(1), 30_000); }',
      '    else { console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", email: "user@example.com", orgId: "org-1", subscriptionType: "max"})); process.exit(0); }',
      '  } else {',
      '    if (n < 3) { console.error("ECONNRESET"); process.exit(1); }',
      '    console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", email: "user@example.com", orgId: "org-1", subscriptionType: "max"}));',
      '    process.exit(0);',
      '  }',
      '} else {',
      '  process.exit(1);',
      '}',
    ].join('\n'),
  );

  chmodSync(script, 0o755);

  try {
    const base = {
      type: 'claude_cli' as const,
      accountId: createHash('sha256')
        .update('user@example.com')
        .digest('hex')
        .slice(0, 32),
      email: 'user@example.com',
      plan: 'pro',
      configDir: dir,
      checkedAt: Date.now() - 10_000,
    };

    const refreshed = await claudeCliRefresh(base, undefined, script);
    assert.equal(refreshed.plan, 'max');
    assert.equal(Number(readFileSync(counterFile, 'utf8')), 3);

    writeFileSync(counterFile, '0');
    process.env.CLAUDE_TEST_MODE = 'wrong-account';

    try {
      await assert.rejects(
        () => claudeCliRefresh(base, undefined, script),
        /different account/i,
      );

      assert.equal(Number(readFileSync(counterFile, 'utf8')), 1);

      // Permanent malformed output on exit 0 must fail fast without retrying.
      writeFileSync(counterFile, '0');
      process.env.CLAUDE_TEST_MODE = 'malformed';
      await assert.rejects(
        () => claudeCliRefresh(base, undefined, script),
        /did not report its sign-in status/i,
      );

      assert.equal(Number(readFileSync(counterFile, 'utf8')), 1);

      // JSON error output must not be accepted as loggedIn:false; transient JSON errors retry, auth JSON errors fail fast.
      writeFileSync(counterFile, '0');
      process.env.CLAUDE_TEST_MODE = 'json-transient';
      const recovered = await claudeCliRefresh(base, undefined, script);
      assert.equal(recovered.plan, 'max');
      assert.equal(Number(readFileSync(counterFile, 'utf8')), 2);

      writeFileSync(counterFile, '0');
      process.env.CLAUDE_TEST_MODE = 'json-auth-error';
      await assert.rejects(
        () => claudeCliRefresh(base, undefined, script),
        /did not report its sign-in status/i,
      );

      assert.equal(Number(readFileSync(counterFile, 'utf8')), 1);

      // Object-valued transient JSON error retries; permanent policy text fails fast.
      writeFileSync(counterFile, '0');
      process.env.CLAUDE_TEST_MODE = 'json-obj-transient';
      const recoveredObj = await claudeCliRefresh(base, undefined, script);
      assert.equal(recoveredObj.plan, 'max');
      assert.equal(Number(readFileSync(counterFile, 'utf8')), 2);

      writeFileSync(counterFile, '0');
      process.env.CLAUDE_TEST_MODE = 'policy-network-error';
      await assert.rejects(
        () => claudeCliRefresh(base, undefined, script),
        /did not report its sign-in status/i,
      );

      assert.equal(Number(readFileSync(counterFile, 'utf8')), 1);

      // Real subprocess timeout (execFile killed) retries and succeeds on next attempt.
      writeFileSync(counterFile, '0');
      process.env.CLAUDE_TEST_MODE = 'real-timeout';
      const recoveredTimeout = await claudeCliRefresh(base, undefined, script);
      assert.equal(recoveredTimeout.plan, 'max');
      assert.equal(Number(readFileSync(counterFile, 'utf8')), 2);
    } finally {
      delete process.env.CLAUDE_TEST_MODE;
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
