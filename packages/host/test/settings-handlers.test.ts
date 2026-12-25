import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, mock, test} from 'node:test';

import {ClaudeCliError, listProviders, snapshotCatalog} from '@n8n-werk/core';

import type {AppContext} from '../src/app-context.ts';
import {testEnv} from './host-env.ts';

const dirs: string[] = [];

after(() => {
  for (const d of dirs) rmSync(d, {recursive: true, force: true});
});

const catalog = snapshotCatalog();

async function setup(credential = true, custom = false) {
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {settingsHandlers} =
    await import('../src/handlers/settings-handlers.ts');

  const dir = mkdtempSync(join(tmpdir(), 'loop-key-test-'));
  dirs.push(dir);
  const env = testEnv(dir);
  const settings = await SettingsStore.open(env);
  const credentialId = credential
    ? settings.addCredential(
        {
          name: 'Provider key',
          providerId: custom ? 'custom' : 'anthropic',
          adapter: 'anthropic',
          baseURL: 'https://provider.test/v1',
          apiKey: 'old-key',
        },
        listProviders(catalog),
      )
    : undefined;

  const [modelId] = settings.addModels(
    custom
      ? [
          {
            kind: 'custom',
            name: 'My model',
            modelId: 'my-model',
            credentialId,
            contextWindow: 8000,
            reasoning: [],
          },
        ]
      : [
          {
            kind: 'catalog',
            providerId: 'anthropic',
            modelId: 'claude-sonnet-5-5',
            credentialId,
          },
        ],
    catalog,
  );

  await settings.flush();

  const invalidateAll = mock.fn();
  const broadcastSettings = mock.fn();
  const broadcastSession = mock.fn();
  const track = mock.fn();
  // Any attempt to start a turn, emit a transcript event or touch history fails: the probe needs none of these.
  const ctx = {
    settings,
    catalog,
    threads: {invalidateAll},
    broadcastSettings,
    broadcastSession,
    telemetry: {track},
  } as unknown as AppContext;

  return {
    dir,
    settings,
    modelId: modelId!,
    credentialId,
    invalidateAll,
    broadcastSettings,
    broadcastSession,
    track,
    handler: settingsHandlers(ctx),
  };
}

function accepted() {
  return Response.json({
    id: 'probe',
    type: 'message',
    role: 'assistant',
    model: 'test-model',
    content: [{type: 'text', text: 'OK'}],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {input_tokens: 5, output_tokens: 1},
  });
}

test('Retry tests the candidate on the saved endpoint, then saves without reloading the transcript', async t => {
  const state = await setup();
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (...[url, init]: Parameters<typeof globalThis.fetch>) => {
      assert.equal(String(url), 'https://provider.test/v1/messages');
      assert.equal(
        new Headers(init?.headers).get('x-api-key'),
        'replacement-key',
      );

      assert.equal(
        state.settings.connection(state.modelId)!.keys.model,
        'old-key',
      );

      const body = JSON.parse(init?.body as string);
      assert.equal(body.model, 'claude-sonnet-5-5');
      assert.equal(body.max_tokens, 32);
      assert.deepEqual(body.messages, [
        {role: 'user', content: [{type: 'text', text: 'Reply with OK.'}]},
      ]);

      assert.ok(!body.tools?.length);

      return accepted();
    },
  );

  const result = await state.handler.testModelKey(
    state.modelId,
    'replacement-key',
  );

  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(
    state.settings.connection(state.modelId)!.keys.model,
    'replacement-key',
  );

  assert.equal(result.credentials[0]!.hasKey, true);
  assert.ok(!JSON.stringify(result).includes('replacement-key'));
  assert.equal(state.invalidateAll.mock.callCount(), 1);
  assert.equal(state.broadcastSettings.mock.callCount(), 1);
  assert.equal(state.broadcastSession.mock.callCount(), 0);
});

test('a failed Retry leaves the saved credential and transcript untouched', async t => {
  const state = await setup();
  const before = readFileSync(join(state.dir, 'settings.json'), 'utf8');
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      {
        type: 'error',
        error: {
          type: 'authentication_error',
          message: 'invalid replacement-key',
        },
      },
      {status: 401},
    ),
  );

  await assert.rejects(
    async () => state.handler.testModelKey(state.modelId, 'replacement-key'),
    /didn't accept this API key/,
  );

  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(readFileSync(join(state.dir, 'settings.json'), 'utf8'), before);
  assert.equal(state.invalidateAll.mock.callCount(), 0);
  assert.equal(state.broadcastSettings.mock.callCount(), 0);
  assert.equal(state.broadcastSession.mock.callCount(), 0);
});

test('an uncredentialed model gets a credential only after a successful test', async t => {
  const state = await setup(false);
  t.mock.method(globalThis, 'fetch', async () => {
    assert.equal(state.settings.credentials.length, 0);

    return accepted();
  });

  await state.handler.testModelKey(state.modelId, 'replacement-key');
  assert.equal(state.settings.credentials.length, 1);
  assert.ok(state.settings.model(state.modelId)!.credentialId);
  assert.equal(
    state.settings.connection(state.modelId)!.keys.model,
    'replacement-key',
  );

  assert.deepEqual(state.track.mock.calls[0]?.arguments, [
    'provider_connected',
    {provider: 'anthropic', billing: 'api', source: 'user'},
  ]);
});

test('addCredential tracks provider_connected with billing api', async () => {
  const state = await setup(false);
  state.handler.addCredential({
    name: 'Anthropic key',
    providerId: 'anthropic',
    adapter: 'anthropic',
    apiKey: 'sk-ant-test',
  });

  assert.deepEqual(state.track.mock.calls[0]?.arguments, [
    'provider_connected',
    {provider: 'anthropic', billing: 'api', source: 'user'},
  ]);
});

test('custom models keep their own credential and endpoint', async t => {
  const state = await setup(true, true);
  t.mock.method(
    globalThis,
    'fetch',
    async (...[url, init]: Parameters<typeof globalThis.fetch>) => {
      assert.equal(String(url), 'https://provider.test/v1/messages');
      assert.equal(JSON.parse(init?.body as string).model, 'my-model');

      return accepted();
    },
  );

  await state.handler.testModelKey(state.modelId, 'replacement-key');
  assert.equal(
    state.settings.model(state.modelId)!.credentialId,
    state.credentialId,
  );

  assert.equal(
    state.settings.connection(state.modelId)!.keys.model,
    'replacement-key',
  );
});

test('a connection changed during the test cannot be overwritten', async t => {
  const state = await setup();
  t.mock.method(globalThis, 'fetch', async () => {
    state.settings.updateCredential(state.credentialId!, {
      baseURL: 'https://changed.test/v1',
      apiKey: 'newer-key',
    });

    return accepted();
  });

  await assert.rejects(
    async () => state.handler.testModelKey(state.modelId, 'replacement-key'),
    /connection changed/,
  );

  assert.equal(
    state.settings.connection(state.modelId)!.keys.model,
    'newer-key',
  );

  assert.equal(state.broadcastSettings.mock.callCount(), 0);
});

test('unknown models are rejected before making a provider request', async t => {
  const state = await setup();
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected request');
  });

  await assert.rejects(
    async () => state.handler.testModelKey('missing', 'replacement-key'),
    /Model not found/,
  );

  assert.equal(fetch.mock.callCount(), 0);
});

test('getCatalog exposes each provider adapter', async () => {
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {settingsHandlers} =
    await import('../src/handlers/settings-handlers.ts');

  const dir = mkdtempSync(join(tmpdir(), 'loop-key-test-'));
  dirs.push(dir);
  const settings = await SettingsStore.open(testEnv(dir));
  const ctx = {
    settings,
    catalog,
    catalogForView: async () => {},
  } as unknown as AppContext;

  const list = await settingsHandlers(ctx).getCatalog();
  const anthropic = list.find(p => p.id === 'anthropic');
  const openai = list.find(p => p.id === 'openai');
  assert.equal(anthropic?.adapter, 'anthropic');
  assert.equal(openai?.adapter, 'openai');
});

test('updateSettings tracks voice_mode_toggled (enable/disable) and voice_model_changed', async () => {
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {settingsHandlers} =
    await import('../src/handlers/settings-handlers.ts');

  const dir = mkdtempSync(join(tmpdir(), 'loop-voice-telemetry-test-'));
  dirs.push(dir);
  const settings = await SettingsStore.open(testEnv(dir));
  const tracked: Array<{event: string; props: Record<string, unknown>}> = [];
  const ctx = {
    settings,
    catalog,
    threads: {invalidateAll: mock.fn()},
    cloudChanged: () => false,
    broadcastSession: mock.fn(),
    broadcastWorkspace: mock.fn(),
    broadcastSettings: mock.fn(),
    telemetry: {
      track: (event: string, props: Record<string, unknown>) => {
        tracked.push({event, props});
      },
      setSuperProperties: mock.fn(),
    },
  } as unknown as AppContext;

  const handler = settingsHandlers(ctx);

  // Enable voiceControl with default model
  handler.updateSettings({featureFlags: {voiceControl: true}});
  assert.deepEqual(tracked.find(e => e.event === 'voice_mode_toggled')?.props, {
    enabled: true,
    provider: 'openai',
    model: 'gpt-realtime-2.1',
    is_default_model: true,
    input_mode: 'live',
    spoken_replies: false,
  });

  // Switch voice model
  tracked.length = 0;
  handler.updateSettings({voiceModelId: 'google/gemini-live-1'});
  assert.deepEqual(tracked, [
    {
      event: 'voice_model_changed',
      props: {
        provider: 'google',
        model: 'gemini-live-1',
        previous_provider: 'openai',
        previous_model: 'gpt-realtime-2.1',
      },
    },
  ]);

  // Disable voiceControl after changing model
  tracked.length = 0;
  handler.updateSettings({featureFlags: {voiceControl: false}});
  assert.deepEqual(tracked.find(e => e.event === 'voice_mode_toggled')?.props, {
    enabled: false,
    provider: 'google',
    model: 'gemini-live-1',
    is_default_model: false,
    input_mode: 'live',
    spoken_replies: false,
  });

  await settings.flush();
});

test('addCredential skips the background live inference probe in ephemeral hosts', async () => {
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {settingsHandlers} =
    await import('../src/handlers/settings-handlers.ts');

  const dir = mkdtempSync(join(tmpdir(), 'loop-ephemeral-cred-'));
  dirs.push(dir);
  const env = {...testEnv(dir), ephemeral: true};
  const settings = await SettingsStore.open(env);
  const fetchMock = mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected network probe during ephemeral addCredential');
  });

  try {
    const ctx = {
      settings,
      catalog,
      env,
      threads: {invalidateAll: mock.fn()},
      broadcastSettings: mock.fn(),
      broadcastSession: mock.fn(),
      telemetry: {track: mock.fn()},
    } as unknown as AppContext;

    const handler = settingsHandlers(ctx);
    const view = await handler.addCredential({
      name: 'werk --base-url http://127.0.0.1:9999/v1',
      providerId: 'openai',
      baseURL: 'http://127.0.0.1:9999/v1',
      apiKey: 'none',
    });

    const added = view.credentials.find(
      c => c.name === 'werk --base-url http://127.0.0.1:9999/v1',
    );

    assert.ok(added);
    assert.equal(added.status, 'untested');
    assert.equal(fetchMock.mock.callCount(), 0);
  } finally {
    fetchMock.mock.restore();
    await settings.flush();
  }
});

for (const renewal of ['expired', 'rejected'] as const)
  test(`discovery saves a ChatGPT subscription's new models when its ${renewal} token is renewed`, async t => {
    const {SettingsStore} = await import('../src/stores/settings-store.ts');
    const {settingsHandlers} =
      await import('../src/handlers/settings-handlers.ts');

    const dir = mkdtempSync(join(tmpdir(), 'loop-chatgpt-discovery-'));
    dirs.push(dir);
    const settings = await SettingsStore.open(testEnv(dir));
    settings.setCatalog(catalog);
    const offered = catalog.openai!.models.slice(0, 2).map(m => m.id);

    const id = settings.saveSubscriptionCredential({
      providerId: 'openai',
      authKind: 'chatgpt-subscription',
      accountEmail: 'a@example.com',
      secretJson: JSON.stringify({
        type: 'chatgpt_oauth',
        access: 'old-access',
        refresh: 'old-refresh',
        expires: Date.now() + (renewal === 'expired' ? -1000 : 3_600_000),
        accountId: 'acc',
        clientId: 'client',
        idToken: 'old-id',
        email: 'a@example.com',
      }),
    });

    let renewals = 0;
    t.mock.method(
      globalThis,
      'fetch',
      async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        const request = new Request(input, init);

        if (request.url.endsWith('/oauth/token')) {
          renewals++;

          return Response.json({
            access_token: 'new-access',
            refresh_token: 'new-refresh',
            id_token: 'new-id',
            expires_in: 3600,
            token_type: 'Bearer',
          });
        }

        assert.equal(request.url, 'https://api.openai.com/v1/models');
        if (request.headers.get('authorization') !== 'Bearer new-access')
          return new Response('expired', {status: 401});

        return Response.json({data: offered.map(model => ({id: model}))});
      },
    );

    const ctx = {
      settings,
      catalog,
      env: testEnv(dir),
      refreshCatalog: async () => catalog,
      broadcastSettings: mock.fn(),
      broadcastSession: mock.fn(),
    } as unknown as AppContext;

    await settingsHandlers(ctx).discoverCredentialModels(id);
    assert.equal(renewals, 1);
    assert.deepEqual(
      [...(settings.subscriptionModelIds(id) ?? [])].sort(),
      [...offered].sort(),
    );

    await settings.flush();
  });

function fakeClaudeCli(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'loop-host-claude-'));
  dirs.push(dir);
  const path = join(dir, 'claude.mjs');
  writeFileSync(
    path,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('99.0.0 (Claude Code)');
  process.exit(0);
}
${body}
`,
    'utf8',
  );

  chmodSync(path, 0o755);

  return path;
}

test('signInSubscription does not save a credential or emit provider_connected when an expired Claude OAuth session cannot be renewed', async t => {
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {settingsHandlers} =
    await import('../src/handlers/settings-handlers.ts');

  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-expired-host-'));
  dirs.push(dir);
  const env = testEnv(dir);
  const settings = await SettingsStore.open(env);
  const track = mock.fn();
  const broadcastSettings = mock.fn();
  const broadcastSession = mock.fn();
  const invalidateAll = mock.fn();

  const cli = fakeClaudeCli(`
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'stale@example.com',
    subscriptionType: 'pro',
  }));
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 401,
    api_error_type: 'authentication_error',
    result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
  }));
  process.exit(1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.exit(0);
}
`);

  const previousCli = process.env.WERK_CLAUDE_PATH;
  process.env.WERK_CLAUDE_PATH = cli;
  t.after(() => {
    if (previousCli === undefined) delete process.env.WERK_CLAUDE_PATH;
    else process.env.WERK_CLAUDE_PATH = previousCli;
  });

  const ctx = {
    settings,
    catalog,
    env,
    threads: {invalidateAll},
    broadcastSettings,
    broadcastSession,
    telemetry: {track},
  } as unknown as AppContext;

  await assert.rejects(
    async () => settingsHandlers(ctx).signInSubscription('anthropic'),
    (err: unknown) =>
      err instanceof ClaudeCliError &&
      err.problem === 'login-failed' &&
      /OAuth session expired/.test(err.detail ?? ''),
  );

  assert.equal(settings.credentials.length, 0);
  assert.equal(track.mock.callCount(), 0);
  assert.equal(broadcastSettings.mock.callCount(), 0);
  await settings.flush();
});

test('signInSubscription re-authenticates an expired Claude OAuth session and saves the refreshed credential', async t => {
  const {SettingsStore} = await import('../src/stores/settings-store.ts');
  const {settingsHandlers} =
    await import('../src/handlers/settings-handlers.ts');

  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-renew-host-'));
  dirs.push(dir);
  const env = testEnv(dir);
  const settings = await SettingsStore.open(env);
  const marker = join(dir, 'logged-in');
  const track = mock.fn();
  const broadcastSettings = mock.fn();
  const broadcastSession = mock.fn();
  const invalidateAll = mock.fn();

  const cli = fakeClaudeCli(`
import {existsSync, writeFileSync} from 'node:fs';
const renewed = existsSync(${JSON.stringify(marker)});
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: renewed ? 'fresh@example.com' : 'stale@example.com',
    subscriptionType: renewed ? 'max' : 'pro',
  }));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  writeFileSync(${JSON.stringify(marker)}, '1', 'utf8');
  process.exit(0);
}
if (args[0] === '-p' && args.includes('json')) {
  if (!renewed) {
    console.log(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 401,
      api_error_type: 'authentication_error',
      result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
    }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'OK',
  }));
  process.exit(0);
}
process.exit(0);
`);

  const previousCli = process.env.WERK_CLAUDE_PATH;
  process.env.WERK_CLAUDE_PATH = cli;
  t.after(() => {
    if (previousCli === undefined) delete process.env.WERK_CLAUDE_PATH;
    else process.env.WERK_CLAUDE_PATH = previousCli;
  });

  const ctx = {
    settings,
    catalog,
    env,
    threads: {invalidateAll},
    broadcastSettings,
    broadcastSession,
    telemetry: {track},
  } as unknown as AppContext;

  const pub = await settingsHandlers(ctx).signInSubscription('anthropic');
  const saved = pub.credentials.find(c => c.authKind === 'claude-subscription');

  assert.ok(saved);
  assert.equal(saved.accountEmail, 'fresh@example.com');
  assert.equal(saved.accountPlan, 'max');
  assert.deepEqual(track.mock.calls[0]?.arguments, [
    'provider_connected',
    {provider: 'anthropic', billing: 'plan', source: 'user'},
  ]);

  await settings.flush();
});
