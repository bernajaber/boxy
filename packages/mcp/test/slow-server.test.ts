import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {createServer, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {setFlagsFromString} from 'node:v8';
import {runInNewContext} from 'node:vm';

import {
  catalogTools,
  mergeProviders,
  Session,
  type ToolProvider,
} from '@n8n-werk/core';
import type {McpServerConfig} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {McpService} from '../src/index.ts';
import {FileAuthStore} from '../src/oauth.ts';
import {FileTrustStore} from '../src/trust.ts';

const BUDGET_MS = 1_234;
/** Longer than a quick failure, shorter than the budget. */
const SLOW_MS = 700;
/** A hang where the code should not wait, or the other way around, never ends by itself. */
const LIMIT = {timeout: 60_000};

type Mode = 'ok' | 'hang' | 'refuse' | 'sign-in';

/** A remote MCP server with one tool, `echo`, that can be told to hang or fail. */
async function remote(t: TestContext, mode: Mode = 'ok') {
  const held: (() => void)[] = [];
  const self = {
    mode,
    url: '',
    /** Requests it left hanging. */
    held,
    /** Changes how it answers, and answers so everything it left hanging. */
    become(next: Mode) {
      self.mode = next;
      for (const reply of held.splice(0)) reply();
    },
  };

  const answer = (
    body: string,
    method: string | undefined,
    res: ServerResponse,
  ) => {
    const msg = JSON.parse(body || '{}') as {id?: number; method?: string};
    if (method !== 'POST') return res.writeHead(405).end();
    if (msg.id === undefined) return res.writeHead(202).end();
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: '2025-06-18',
        capabilities: {tools: {}},
        serverInfo: {name: 'fake', version: '1'},
      },
      'tools/list': {
        tools: [{name: 'echo', inputSchema: {type: 'object'}}],
      },
      'tools/call': {content: [{type: 'text', text: 'done'}]},
    };

    const result = results[msg.method ?? ''];
    res.writeHead(200, {'content-type': 'application/json'}).end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        ...(result
          ? {result}
          : {error: {code: -32601, message: 'Method not found'}}),
      }),
    );
  };

  const http = createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const reply = () => {
        if (self.mode === 'hang') held.push(reply);
        else if (self.mode === 'refuse') res.writeHead(500).end('broken');
        else if (self.mode === 'sign-in') res.writeHead(401).end();
        else answer(body, req.method, res);
      };

      reply();
    });
  });

  await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
  t.after(() => {
    http.closeAllConnections();
    http.close();
  });

  self.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  return self;
}

/** Waits for work outside the clock (requests, processes), however long this machine takes over it. */
async function until(what: string, ok: () => boolean) {
  const end = Date.now() + 30_000;

  while (!ok()) {
    if (Date.now() > end) assert.fail(`Timed out waiting until ${what}`);
    await new Promise(r => setImmediate(r));
  }
}

/** Time that only moves when told to, so no result depends on how fast the machine is. */
function fakeClock(t: TestContext) {
  interface Timer {
    at: number;
    ms: number;
    fire: () => void;
    ref: () => Timer;
    unref: () => Timer;
  }

  let now = 0;
  const timers = new Set<Timer>();
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fire: () => void, ms = 0) => {
    const timer: Timer = {
      at: now + ms,
      ms,
      fire,
      ref: () => timer,
      unref: () => timer,
    };

    timers.add(timer);

    return timer;
  });

  t.mock.method(globalThis, 'clearTimeout', (timer: Timer) =>
    timers.delete(timer),
  );

  return {
    /** Something is waiting this long. */
    waits: (ms: number) => [...timers].some(timer => timer.ms === ms),
    pass(ms: number) {
      now += ms;

      for (const timer of timers) {
        if (timer.at > now) continue;
        timers.delete(timer);
        timer.fire();
      }
    },
  };
}

function setup(
  t: TestContext,
  servers: Record<string, McpServerConfig>,
  connectBudgetMs = BUDGET_MS,
) {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-slow-mcp-'));
  const globalFile = path.join(base, 'mcp.json');
  writeFileSync(globalFile, JSON.stringify({mcpServers: servers}));
  const service = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(base, 'auth.json')),
    trust: new FileTrustStore(path.join(base, 'trusted.json')),
    oauthBrokerUrl: null,
    connectBudgetMs,
  });

  t.after(() => service.close());

  return {base, service};
}

/** With a fake clock: sessions that must start without time passing, and ones that must use up their wait. */
function sessions(t: TestContext, service: McpService) {
  const clock = fakeClock(t);
  type Args = Parameters<McpService['forSession']>;

  return {
    clock,
    atOnce: (...args: Args) => service.forSession(...args),
    async afterWaiting(...args: Args) {
      const session = service.forSession(...args);
      await until('the session waits', () => clock.waits(BUDGET_MS));
      clock.pass(BUDGET_MS);

      return session;
    },
    /** Starts every server, `slow` ones failing after longer than a quick failure takes. */
    async failSlowly(slow: Awaited<ReturnType<typeof remote>>) {
      const connected = service.connections();
      await until('it is asked to connect', () => slow.held.length > 0);
      clock.pass(SLOW_MS);
      slow.become('refuse');
      await connected;
    },
  };
}

const toolsOf = (session: ToolProvider) =>
  Object.fromEntries(
    (session.liveDeferred?.() ?? []).map(ns => [
      ns.name,
      Object.keys(ns.tools),
    ]),
  );

const told = (session: ToolProvider) => session.sections?.[0]?.context ?? '';

const ctx = {
  sandbox: null as never,
  policy: 'yolo' as const,
  signal: new AbortController().signal,
  onOutput: () => {},
};

test(
  'hung servers get one wait, together, and healthy ones beside them keep their tools',
  LIMIT,
  async t => {
    const [good, a, b, c] = await Promise.all([
      remote(t),
      remote(t, 'hang'),
      remote(t, 'hang'),
      remote(t, 'hang'),
    ]);

    const {service} = setup(t, {
      good: {url: good.url},
      a: {url: a.url},
      b: {url: b.url},
      c: {url: c.url},
    });

    const {atOnce, afterWaiting} = sessions(t, service);
    await service.connections(['good']);
    assert.deepEqual(toolsOf(await afterWaiting()).good, ['echo']);

    for (const session of [await atOnce(), await atOnce(['a'])])
      assert.match(told(session), /- a: connecting/);

    const later = await atOnce();
    assert.deepEqual(toolsOf(later).good, ['echo']);
    assert.match(told(later), /- good: connected/);
  },
);

test(
  'a preview that waits for nothing leaves the first session its wait',
  LIMIT,
  async t => {
    const a = await remote(t, 'hang');
    const {service} = setup(t, {a: {url: a.url}});
    const {atOnce, afterWaiting} = sessions(t, service);
    await atOnce(undefined, 0);
    await afterWaiting();
  },
);

test(
  'a server that recovers mid-thread is reachable at once and listed from the next message',
  LIMIT,
  async t => {
    const a = await remote(t, 'hang');
    const {service} = setup(t, {a: {url: a.url}});
    const {atOnce, afterWaiting} = sessions(t, service);
    await afterWaiting();
    const session = await atOnce();
    let changes = 0;
    const stop = session.onChange?.(() => changes++);
    const listed = told(session);

    a.become('ok');
    await until('the session hears of it', () => changes === 1);
    assert.deepEqual(toolsOf(session), {a: ['echo']});
    // What the turn's prompt is built from doesn't move under it.
    assert.equal(told(session), listed);
    assert.equal(await session.sections?.[0]?.refreshContext?.(), listed);
    stop?.();

    const next = await atOnce();
    assert.match(told(next), /- a: connected/);
    assert.deepEqual(toolsOf(next), {a: ['echo']});
  },
);

test(
  'a server that failed slowly is retried in the background, and says it failed meanwhile',
  LIMIT,
  async t => {
    const a = await remote(t, 'hang');
    const {service} = setup(t, {a: {url: a.url}});
    const {clock, atOnce, failSlowly} = sessions(t, service);
    await failSlowly(a);

    // The new session tries again, and doesn't wait for that.
    a.mode = 'hang';
    const session = await atOnce();
    await until('it is tried again', () => a.held.length > 0);
    assert.equal(service.server('a')?.state, 'error');
    assert.match(told(session), /- a: couldn't start \(.*werk_mcp/);
    assert.deepEqual(toolsOf(session), {});
    let changes = 0;
    const stop = session.onChange?.(() => changes++);

    // That fails too, and no other session starts: only the background retry can find it working.
    a.become('refuse');
    await until('the next try is planned', () => clock.waits(2_000));
    assert.equal(changes, 0);
    a.mode = 'ok';
    clock.pass(2_000);
    await until(
      'it connects',
      () => service.server('a')?.state === 'connected',
    );

    assert.equal(service.server('a')?.error, undefined);
    assert.equal(changes, 1);
    stop?.();

    const tools = catalogTools(session.deferred ?? [], session.liveDeferred);
    const call = {namespace: 'a', tool: 'echo', arguments: {}};
    assert.match((await tools.call_tool!.run(call, ctx)).output, /done/);
  },
);

test(
  'a lookup across every server does not wait for one being retried',
  LIMIT,
  async t => {
    const [good, a] = await Promise.all([remote(t), remote(t, 'hang')]);
    const {service} = setup(t, {good: {url: good.url}, a: {url: a.url}});
    const {atOnce, failSlowly} = sessions(t, service);
    await failSlowly(a);
    a.mode = 'hang';
    const session = await atOnce();
    await until('it is tried again', () => a.held.length > 0);
    const tools = catalogTools(session.deferred ?? [], session.liveDeferred);
    const found = await tools.find_tools!.run({query: 'echo'}, ctx);
    assert.match(found.output, /echo/);
  },
);

test(
  'a server that was only offline is waited for, so its tools are in the first message',
  LIMIT,
  async t => {
    const a = await remote(t, 'refuse');
    const {service} = setup(t, {a: {url: a.url}});
    // No time passes, so it fails quickly.
    const {atOnce} = sessions(t, service);
    assert.match(told(await atOnce()), /- a: couldn't start/);
    a.mode = 'ok';
    assert.deepEqual(toolsOf(await atOnce()), {a: ['echo']});
  },
);

test(
  'a connected server that stops is started again and waited for',
  LIMIT,
  async t => {
    const fixture = path.join(import.meta.dirname, 'fixture-server.mjs');
    const {service} = setup(t, {
      fx: {command: process.execPath, args: [fixture]},
    });

    const {atOnce} = sessions(t, service);
    const [conn] = await service.connections();
    const {pid} = conn!.client!.transport as {pid?: number};
    process.kill(pid!, 'SIGKILL');
    await until('it stops', () => service.server('fx')?.state === 'error');
    assert.deepEqual(toolsOf(await atOnce()), {fx: ['echo', 'shout']});
  },
);

test(
  'after a reconnect by hand or a changed config, the server is waited for again',
  LIMIT,
  async t => {
    const a = await remote(t, 'hang');
    const {service} = setup(t, {a: {url: a.url}});
    const {atOnce, afterWaiting} = sessions(t, service);

    const change = async (apply: () => Promise<void> | void) => {
      await afterWaiting();
      await atOnce();
      await apply();
    };

    const save = (config: McpServerConfig) =>
      service.handle({type: 'mcp.save', name: 'a', config});

    await change(() => service.handle({type: 'mcp.restart', name: 'a'}));
    await change(() => save({url: a.url}));
    await change(() => save({url: a.url, headers: {'X-Key': 'new'}}));
    await change(async () => {
      await service.handle({
        type: 'mcp.setDisabled',
        name: 'a',
        disabled: true,
      });

      await service.handle({
        type: 'mcp.setDisabled',
        name: 'a',
        disabled: false,
      });
    });

    // Edited outside the app: nothing tells the service, but it's a different launch.
    await change(() =>
      writeFileSync(
        service.globalFile,
        JSON.stringify({mcpServers: {a: {url: `${a.url}?v=2`}}}),
      ),
    );

    await afterWaiting();
    await service.handle({type: 'mcp.restart', name: 'a'});
    a.mode = 'ok';
    assert.deepEqual(toolsOf(await atOnce()), {a: ['echo']});
  },
);

test(
  'a server that wants a sign-in is not retried and still says so',
  LIMIT,
  async t => {
    const a = await remote(t, 'sign-in');
    const {service} = setup(t, {a: {url: a.url}});
    const {clock, atOnce} = sessions(t, service);
    assert.match(told(await atOnce()), /- a: needs sign-in/);
    assert.equal(service.server('a')?.state, 'needs-auth');
    assert.equal(clock.waits(1_000), false);
  },
);

test(
  'a server slow to start in one worktree does not hold up the next, until it starts in time',
  LIMIT,
  async t => {
    const a = await remote(t, 'hang');
    const {base, service} = setup(t, {});
    const {atOnce, afterWaiting} = sessions(t, service);

    const checkout = async (id: string) => {
      const dir = path.join(base, id);
      mkdirSync(dir);
      writeFileSync(
        path.join(dir, '.mcp.json'),
        JSON.stringify({mcpServers: {a: {url: a.url}}}),
      );

      const project = {id: 'p', dirs: [dir], worktreeId: id};
      const files = service
        .view(project)
        .untrustedFiles.map(({file, hash}) => ({file, hash}));

      await service.handle(
        {type: 'mcp.trust', projectId: 'p', worktreeId: id, files},
        project,
      );

      return [undefined, undefined, undefined, project] as const;
    };

    // Approve all first: approving is the user's change, which gives servers their wait back.
    const one = await checkout('1');
    const two = await checkout('2');
    const three = await checkout('3');

    await afterWaiting(...one);
    assert.match(told(await atOnce(...two)), /- a: connecting/);

    // It starts in time in the second, so the third is worth waiting for.
    await service.closeWorktree('p', '2');
    a.mode = 'ok';
    assert.equal((await service.connections(undefined, two[3])).length, 1);
    a.mode = 'hang';
    await afterWaiting(...three);
  },
);

/** Collects everything unreachable, now. */
async function collect() {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;

  // What was looked at through a WeakRef stays until the current job is over.
  for (let i = 0; i < 5; i++) {
    await new Promise(r => setImmediate(r));
    gc();
  }
}

/** A thread that had its first turn while the server hung, the way hosts put sessions together. */
async function thread(service: McpService, root: string) {
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          {type: 'stream-start' as const, warnings: []},
          {type: 'text-start' as const, id: 't'},
          {type: 'text-delta' as const, id: 't', delta: 'ok'},
          {type: 'text-end' as const, id: 't'},
          {
            type: 'finish' as const,
            finishReason: {unified: 'stop' as const, raw: undefined},
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: {total: 1, text: 1, reasoning: 0},
            },
          },
        ],
      }),
    }),
  });

  const session = new Session({
    model,
    sandbox: new LocalSandbox({root, isolation: 'none'}),
    loadTools: async () =>
      mergeProviders(await service.forSession(), {tools: {}}),
    onEvent: () => {},
  });

  assert.equal((await session.run('one')).status, 'completed');
  const prompt = () => JSON.stringify(model.doStreamCalls.at(-1)?.prompt);
  assert.match(prompt(), /- a: connecting/);

  return {session, prompt};
}

test(
  'an open thread still hears of a recovery after garbage collection',
  LIMIT,
  async t => {
    const a = await remote(t, 'hang');
    const {base, service} = setup(t, {a: {url: a.url}}, 1);
    const {session, prompt} = await thread(service, base);
    await collect();
    a.become('ok');
    await until(
      'it connects',
      () => service.server('a')?.state === 'connected',
    );

    assert.equal((await session.run('two')).status, 'completed');
    assert.match(prompt(), /- a: connected/);
  },
);

test(
  'a thread dropped without unsubscribing is not kept by a server that never recovers',
  LIMIT,
  async t => {
    const a = await remote(t, 'hang');
    const {base, service} = setup(t, {a: {url: a.url}}, 1);
    const dropped = new WeakRef((await thread(service, base)).session);
    await collect();
    assert.equal(service.server('a')?.state, 'starting');
    assert.equal(dropped.deref(), undefined);
  },
);
