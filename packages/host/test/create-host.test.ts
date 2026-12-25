import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {
  bootHost,
  connectInMemory,
  createHost,
  HOST_FLAG_DEFAULTS,
} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test('bootHost serves the portable contract through the memory transport, with no Electron', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-create-host-'));
  const project = join(dataDir, 'project');
  mkdirSync(project);

  const host = await bootHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: 'files',
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
    {remote: true},
  );

  const settings = await client.invoke('getSettings');
  assert.ok(settings);

  await client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: project}],
  });

  const workspace = await client.invoke('getWorkspace');
  assert.ok(workspace.projects.some(p => p.name === 'demo'));

  client.close();
  await host.dispose(100);
});

test('bootHost starts on the host flag defaults, which the shell can override', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-boot-host-flags-'));
  const host = await bootHost({
    env: {...testEnv(dataDir), featureFlags: {board: true}},
    loadCatalog: false,
  });

  for (const [id, on] of Object.entries(HOST_FLAG_DEFAULTS))
    assert.equal(
      host.context.settings.featureFlag(id as keyof typeof HOST_FLAG_DEFAULTS),
      id === 'board' ? true : on,
    );

  assert.equal(host.context.settings.featureFlag('scriptMode'), true);
  await host.context.settings.update({featureFlags: {scriptMode: false}});
  assert.equal(host.context.settings.featureFlag('scriptMode'), false);

  await host.dispose(100);
});

test('disposing the host cancels its pending MCP startup timer', async t => {
  const schedule = t.mock.method(globalThis, 'setTimeout');
  const cancel = t.mock.method(globalThis, 'clearTimeout');
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-boot-host-mcp-'));
  const host = await bootHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    startMcpAfterMs: 60_123,
  });

  const timer = schedule.mock.calls.find(
    call => call.arguments[1] === 60_123,
  )?.result;

  assert.ok(timer);
  t.after(() => clearTimeout(timer));
  await host.dispose(100);
  assert.ok(cancel.mock.calls.some(call => call.arguments[0] === timer));
});

test('createHost dispose always closes storage even when MCP teardown hangs', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-create-host-dispose-'));
  let storageClosed = false;

  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: {
      close: async () => {
        storageClosed = true;
      },
    },
  });

  // Simulate a hung MCP server close that never resolves.
  host.context.mcp.close = () => new Promise<void>(() => {});

  const started = Date.now();
  await host.dispose(50);
  const elapsed = Date.now() - started;

  assert.equal(storageClosed, true);
  assert.ok(elapsed < 1_500, `dispose took too long: ${elapsed}ms`);
});

test('createHost refreshes the model catalog periodically in the background and clears the timer on dispose', async t => {
  let fetches = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input) === 'https://models.dev/api.json') {
      fetches++;

      return new Response(
        JSON.stringify({
          anthropic: {
            id: 'anthropic',
            name: 'Anthropic',
            npm: '@ai-sdk/anthropic',
            env: ['ANTHROPIC_API_KEY'],
            models: {
              [`claude-test-${fetches}`]: {
                id: `claude-test-${fetches}`,
                name: `Claude Test ${fetches}`,
                tool_call: true,
                limit: {context: 200_000, output: 8_192},
              },
            },
          },
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    }

    return new Response('not found', {status: 404});
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const schedule = t.mock.method(globalThis, 'setInterval');
  const cancel = t.mock.method(globalThis, 'clearInterval');
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-catalog-refresh-'));

  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: 'background',
    catalogRefreshIntervalMs: 123_456,
  });

  const call = schedule.mock.calls.find(c => c.arguments[1] === 123_456);
  assert.ok(call, 'expected background catalog refresh interval');
  const timer = call.result;
  t.after(() => clearInterval(timer));

  // Wait for the initial boot refresh to settle.
  await host.context.refreshCatalog();
  assert.equal(fetches, 1);
  assert.ok(
    host.context.catalog.anthropic?.models.some(m => m.id === 'claude-test-1'),
  );

  // Trigger the periodic tick and verify it bypasses the fresh cache and broadcasts updated settings.
  let settingsPushes = 0;
  const off = host.events.subscribe(name => {
    if (name === 'settingsChanged') settingsPushes++;
  });

  t.after(off);

  const tick = call.arguments[0] as () => void;
  tick();

  // Wait for the forced refresh triggered by the tick.
  for (let i = 0; i < 50 && fetches < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  await host.context.refreshCatalog();

  assert.equal(fetches, 2);
  assert.ok(
    host.context.catalog.anthropic?.models.some(m => m.id === 'claude-test-2'),
  );

  assert.ok(settingsPushes >= 1, 'expected settingsChanged broadcast');

  await host.dispose(100);
  assert.ok(cancel.mock.calls.some(c => c.arguments[0] === timer));
});

test("coming back to the app after the refresh interval finds new models, a subscription's included", async t => {
  let released = ['gpt-5.4'];
  let downloads = 0;
  let offline = false;

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url === 'https://models.dev/api.json') {
      downloads++;
      if (offline) throw new Error('offline');

      return Response.json({
        openai: {
          id: 'openai',
          name: 'OpenAI',
          npm: '@ai-sdk/openai',
          env: ['OPENAI_API_KEY'],
          models: Object.fromEntries(
            released.map(id => [
              id,
              {
                id,
                name: id,
                tool_call: true,
                limit: {context: 400_000, output: 8_192},
              },
            ]),
          ),
        },
      });
    }

    if (url === 'https://api.openai.com/v1/models')
      return Response.json({data: released.map(id => ({id}))});

    return new Response('not found', {status: 404});
  });

  const host = await createHost({
    env: testEnv(mkdtempSync(join(tmpdir(), 'loop-models-return-'))),
    loadCatalog: 'background',
  });

  t.after(async () => host.dispose(100));
  const {context} = host;
  const {settings} = context;

  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(done());
    // Lets the refresh that got here finish.
    await new Promise(resolve => setTimeout(resolve, 50));
  };

  await until(() => Boolean(context.catalog.openai?.models.length === 1));
  const id = settings.saveSubscriptionCredential({
    providerId: 'openai',
    authKind: 'chatgpt-subscription',
    accountEmail: 'a@example.com',
    secretJson: JSON.stringify({
      type: 'chatgpt_oauth',
      access: 'access',
      refresh: 'refresh',
      expires: Date.now() + 7 * 24 * 60 * 60 * 1000,
      accountId: 'acc',
      clientId: 'client',
      idToken: 'id',
      email: 'a@example.com',
    }),
  });

  await host.handlers.discoverCredentialModels(id);
  assert.deepEqual(settings.subscriptionModelIds(id), ['gpt-5.4']);

  released = ['gpt-5.4', 'gpt-5.5'];
  const realNow = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => realNow() + ahead);
  const before = downloads;

  ahead = 5 * 60 * 60 * 1000;
  context.windowFocus(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(downloads, before);

  ahead = 6.5 * 60 * 60 * 1000;
  offline = true;
  context.windowFocus(true);
  await until(() => downloads === before + 1);
  context.windowFocus(true);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(
    downloads,
    before + 1,
    'a failed refresh is not retried at once',
  );

  offline = false;
  ahead += 6 * 60 * 1000;
  context.resume();
  await until(() => settings.subscriptionModelIds(id)?.length === 2);
  // Not counted exactly: the cache file has the real time, so it looks old to the clock set ahead here.
  assert.ok(downloads > before + 1);
  assert.ok(settings.models.some(m => m.modelId === 'gpt-5.5'));
});

test("launching finds a Claude subscription's new models, even when the cached catalog is fresh", async t => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-launch-'));
  const offered = join(dir, 'offered.json');
  const cli = join(dir, 'fake-claude.mjs');
  writeFileSync(offered, JSON.stringify([{value: 'claude-opus-5-5'}]));
  writeFileSync(
    cli,
    `#!${process.execPath}
import {readFileSync} from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('99.0.0 (Claude Code)');
} else if (args[0] === 'auth') {
  console.log(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'a@example.com',
    subscriptionType: 'max',
  }));
} else {
  process.stdin.once('data', () => {
    const models = JSON.parse(readFileSync(${JSON.stringify(offered)}, 'utf8'));
    console.log(JSON.stringify({type: 'control_response', response: {response: {models}}}));
  });
}
`,
  );

  chmodSync(cli, 0o755);

  const previousCli = process.env.WERK_CLAUDE_PATH;
  process.env.WERK_CLAUDE_PATH = cli;
  t.after(() => {
    if (previousCli === undefined) delete process.env.WERK_CLAUDE_PATH;
    else process.env.WERK_CLAUDE_PATH = previousCli;
  });

  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== 'https://models.dev/api.json')
      return new Response('not found', {status: 404});
    downloads++;

    return Response.json({
      anthropic: {
        id: 'anthropic',
        name: 'Anthropic',
        npm: '@ai-sdk/anthropic',
        env: ['ANTHROPIC_API_KEY'],
        models: Object.fromEntries(
          ['claude-opus-5-5', 'claude-opus-5-6'].map(id => [
            id,
            {
              id,
              name: id,
              tool_call: true,
              limit: {context: 1_000_000, output: 8_192},
            },
          ]),
        ),
      },
    });
  });

  const launch = async () =>
    createHost({env: testEnv(join(dir, 'data')), loadCatalog: 'background'});

  const first = await launch();
  await first.context.refreshCatalog();
  const id = first.context.settings.saveSubscriptionCredential({
    providerId: 'anthropic',
    authKind: 'claude-subscription',
    accountEmail: 'a@example.com',
    accountPlan: 'max',
    secretJson: JSON.stringify({
      type: 'claude_cli',
      accountId: createHash('sha256')
        .update('a@example.com')
        .digest('hex')
        .slice(0, 32),
      email: 'a@example.com',
      plan: 'max',
    }),
  });

  await first.handlers.discoverCredentialModels(id);
  assert.deepEqual(first.context.settings.subscriptionModelIds(id), [
    'claude-opus-5-5',
  ]);

  await first.dispose(500);

  writeFileSync(
    offered,
    JSON.stringify([{value: 'claude-opus-5-5'}, {value: 'claude-opus-5-6'}]),
  );

  const before = downloads;
  const second = await launch();
  t.after(async () => second.dispose(100));
  const {settings} = second.context;

  for (
    let i = 0;
    i < 500 && settings.subscriptionModelIds(id)?.length !== 2;
    i++
  )
    await new Promise(resolve => setTimeout(resolve, 10));

  assert.ok(
    settings.models.some(m => m.id === 'claude-subscription/claude-opus-5-6'),
  );

  assert.equal(downloads, before, 'the cached catalog was still fresh');
});

/** A models.dev file with these providers, each with one model of `context` tokens. */
const modelsDev = (ids: string[], context = 100_000) =>
  Object.fromEntries(
    ids.map(id => [
      id,
      {
        id,
        name: id,
        npm: '@ai-sdk/openai-compatible',
        api: `https://${id}.invalid/v1`,
        env: [`${id.toUpperCase()}_KEY`],
        models: {
          chat: {
            id: 'chat',
            name: 'Chat',
            tool_call: true,
            limit: {context, output: 8_192},
          },
        },
      },
    ]),
  );

/** Boots a host whose cached catalog is 7 hours old and whose models.dev answers as `answer` says. */
async function staleHost(
  t: TestContext,
  answer: () => Promise<Response>,
  cached: string[] | null = ['oldlab'],
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'loop-catalog-view-'));

  if (cached) {
    const file = join(dataDir, 'models-catalog.json');
    writeFileSync(file, JSON.stringify(modelsDev(cached)));
    const old = Date.now() / 1000 - 7 * 60 * 60;
    utimesSync(file, old, old);
  }

  const requests = {count: 0};
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) !== 'https://models.dev/api.json')
      return new Response('not found', {status: 404});
    requests.count++;

    return answer();
  });

  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: 'background',
  });

  t.after(async () => host.dispose(100));

  const providers = async () => {
    const list = await Promise.race([
      host.handlers.getProviders(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('waited for models.dev')), 2_000),
      ),
    ]);

    return list.map(p => p.id);
  };

  return {host, requests, providers};
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test('provider and model lists show what the device has while models.dev hangs, and clients hear when it answers', async t => {
  let answer!: (res: Response) => void;
  const hanging = new Promise<Response>(resolve => {
    answer = resolve;
  });

  const {host, providers} = await staleHost(t, () => hanging);
  let changes = 0;
  t.after(
    host.events.subscribe(name => {
      if (name === 'catalogChanged') changes++;
    }),
  );

  // The old cache, not the few bundled providers, though models.dev was asked at launch and hasn't answered.
  assert.ok((await providers()).includes('oldlab'));
  await host.handlers.getCatalog();
  assert.equal(changes, 0);

  // What's saved from the catalog waits for the new one: a model's limits are kept as they were when it was added.
  let ready = false;
  const waited = Promise.resolve(host.handlers.waitForCatalog()).then(() => {
    ready = true;
  });

  const adding = host.handlers.addModels([
    {kind: 'catalog', providerId: 'oldlab', modelId: 'chat'},
  ]);

  await settle();
  assert.equal(ready, false);
  answer(Response.json(modelsDev(['oldlab', 'newlab'], 900_000)));
  await waited;
  const added = (await adding).models.find(m => m.providerId === 'oldlab');
  assert.equal(added?.contextWindow, 900_000);
  assert.equal(changes, 1);
  assert.ok((await providers()).includes('newlab'));
});

test('with no cached catalog, the bundled providers show while models.dev hangs', async t => {
  let answer!: (res: Response) => void;
  const hanging = new Promise<Response>(resolve => {
    answer = resolve;
  });

  const {providers} = await staleHost(t, () => hanging, null);
  assert.ok((await providers()).includes('anthropic'));
  answer(new Response(null, {status: 503}));
});

test('opening a provider list after a failed refresh asks models.dev again soon, not on every open', async t => {
  let online = false;
  const {host, requests, providers} = await staleHost(t, async () => {
    if (!online) throw new Error('offline');

    return Response.json(modelsDev(['newlab']));
  });

  await host.handlers.waitForCatalog();
  await settle();
  assert.equal(requests.count, 1);

  const realTimeout = globalThis.setTimeout;
  const retries: (() => void)[] = [];
  t.mock.method(globalThis, 'setTimeout', ((
    run: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (!ms || ms < 20_000 || ms > 30_000)
      return realTimeout(run, ms, ...(args as []));
    retries.push(run);

    return realTimeout(() => {}, 0);
  }) as typeof setTimeout);

  for (let i = 0; i < 5; i++) assert.ok((await providers()).includes('oldlab'));
  await settle();
  assert.equal(requests.count, 1);
  assert.equal(retries.length, 1, 'one retry waits, however often it opens');

  // One that fails again changes nothing on screen, or an open list that reloads with the settings would keep asking.
  const realNow = Date.now;
  let ahead = 31_000;
  t.mock.method(Date, 'now', () => realNow() + ahead);
  let settingsPushes = 0;
  t.after(
    host.events.subscribe(name => {
      if (name === 'settingsChanged') settingsPushes++;
    }),
  );

  retries.shift()!();
  await settle();
  assert.equal(requests.count, 2);
  assert.equal(settingsPushes, 0);
  await providers();
  assert.equal(retries.length, 1);

  // Back online: the waiting retry gets the new catalog and tells the open list, with nothing opened again.
  online = true;
  const landed = new Promise<void>(resolve => {
    t.after(
      host.events.subscribe(name => {
        if (name === 'catalogChanged') resolve();
      }),
    );
  });

  ahead += 31_000;
  retries.shift()!();
  await landed;
  await settle();
  assert.ok(settingsPushes > 0);
  assert.deepEqual(
    (await providers()).filter(id => id.endsWith('lab')),
    ['newlab'],
  );

  await settle();
  await providers();
  assert.equal(requests.count, 3);
});
