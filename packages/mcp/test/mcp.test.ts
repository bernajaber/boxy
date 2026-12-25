import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test, type TestContext} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import {catalogTools, Session} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {expandConfig, readMcpFile, updateMcpFile} from '../src/config.ts';
import {iconLinks, siteOf} from '../src/icons.ts';
import {McpService, type SecretStore} from '../src/index.ts';
import {callTool, connectionTools} from '../src/manager.ts';
import {
  abortableFetch,
  authKey,
  ExternalOAuthCallback,
  FileAuthStore,
  isSignedIn,
  OAuthCallbackServer,
} from '../src/oauth.ts';
import {startOAuthServer} from './oauth-server.ts';

const fixture = path.join(import.meta.dirname, 'fixture-server.mjs');
const server = (extra: object = {}) => ({
  command: process.execPath,
  args: [fixture],
  ...extra,
});

const services: McpService[] = [];
after(() => Promise.all(services.map(s => s.close())));

function writeJson(file: string, data: unknown) {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, JSON.stringify(data));
}

function setup(
  opts: {secrets?: SecretStore; oauthBrokerUrl?: string | null} = {},
) {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-mcp-'));
  const dir = path.join(base, 'api');
  mkdirSync(dir);
  const globalFile = path.join(base, 'home', 'mcp.json');
  const service = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(base, 'home', 'auth.json')),
    secrets: opts.secrets,
    oauthBrokerUrl: opts.oauthBrokerUrl,
  });

  services.push(service);

  return {base, dir, globalFile, service};
}

test('invalid entries are reported without hiding the valid ones', () => {
  const {globalFile} = setup();
  writeJson(globalFile, {
    mcpServers: {
      ok: {command: 'x'},
      both: {command: 'x', url: 'y'},
      'bad name': {},
    },
  });

  const file = readMcpFile(globalFile);
  assert.deepEqual(Object.keys(file.servers), ['ok']);
  assert.match(file.error ?? '', /both.*not both/);
  assert.match(file.error ?? '', /bad name/);
});

test('config and sign-in files are replaced whole, never rewritten in place', () => {
  const {base, globalFile} = setup();
  writeJson(globalFile, {other: 1, mcpServers: {}});
  const authFile = path.join(base, 'home', 'auth.json');
  const auth = new FileAuthStore(authFile);
  auth.set('a', '1');

  // A new inode means the data went to a new file renamed over the old: a crash can't leave a truncated one.
  const before = {
    config: statSync(globalFile).ino,
    auth: statSync(authFile).ino,
  };

  updateMcpFile(globalFile, servers => {
    servers.x = {command: 'x'};
  });

  auth.set('b', '2');

  assert.notEqual(statSync(globalFile).ino, before.config);
  assert.notEqual(statSync(authFile).ino, before.auth);
  assert.deepEqual(JSON.parse(readFileSync(globalFile, 'utf8')), {
    other: 1,
    mcpServers: {x: {command: 'x'}},
  });

  assert.deepEqual(JSON.parse(readFileSync(authFile, 'utf8')), {
    a: '1',
    b: '2',
  });

  // Tokens stay private; the config keeps the mode it had.
  assert.equal(statSync(authFile).mode & 0o777, 0o600);
  assert.equal(statSync(globalFile).mode & 0o777, 0o644);
  assert.deepEqual(
    readdirSync(path.join(base, 'home')).filter(f => f.endsWith('.tmp')),
    [],
  );
});

test('${NAME} values come from the lookup, and missing ones are listed', () => {
  const {config, missing} = expandConfig(
    {
      command: 'run',
      args: ['--token=${TOKEN}'],
      env: {A: '${A}'},
      headers: {X: '${NOPE}'},
    },
    name => ({TOKEN: 't', A: 'a'})[name],
  );

  assert.deepEqual(config.args, ['--token=t']);
  assert.deepEqual(config.env, {A: 'a'});
  assert.deepEqual(missing, ['NOPE']);
});

test('servers saved through the service connect, and turning one off writes the global file', async () => {
  const {dir, globalFile, service} = setup();
  // A project's own .n8n-loop/mcp.json is ignored: servers are global only.
  writeJson(path.join(dir, '.n8n-loop', 'mcp.json'), {
    mcpServers: {local: server()},
  });

  await service.handle({type: 'mcp.save', name: 'mine', config: server()});
  const toolNames = async () =>
    (await service.connections()).flatMap(c =>
      c.tools.map(t => `${c.server}/${t.name}`),
    );

  assert.deepEqual((await toolNames()).sort(), ['mine/echo', 'mine/shout']);
  assert.equal(service.view().servers[0]?.state, 'connected');

  await service.handle({type: 'mcp.setDisabled', name: 'mine', disabled: true});
  assert.equal(service.view().servers[0]?.state, 'disabled');
  assert.deepEqual(await toolNames(), []);
  assert.equal(
    JSON.parse(readFileSync(globalFile, 'utf8')).mcpServers.mine.disabled,
    true,
  );
});

test('connections for picked servers start only those servers', async () => {
  const {globalFile, service} = setup();
  writeJson(globalFile, {mcpServers: {a: server(), b: server()}});

  const conns = await service.connections(['a']);
  assert.deepEqual(
    conns.map(c => c.server),
    ['a'],
  );

  const state = (n: string) => service.server(n)?.state;
  assert.equal(state('a'), 'connected');
  assert.equal(state('b'), 'idle');
});

test('saved secrets fill ${NAME} values, and a missing one is an error rather than a launch', async () => {
  const saved = new Map<string, string>();
  const secrets: SecretStore = {
    names: () => [...saved.keys()],
    get: n => saved.get(n),
    set: (n, v) => (v === null ? saved.delete(n) : saved.set(n, v)),
  };

  const {globalFile, service} = setup({secrets});
  writeJson(globalFile, {
    mcpServers: {s: server({env: {FIXTURE_PREFIX: '${LOOP_TEST_PREFIX}'}})},
  });

  assert.match(service.view().servers[0]?.error ?? '', /LOOP_TEST_PREFIX/);

  assert.deepEqual(await service.connections(), []);

  await service.handle({
    type: 'mcp.setSecret',
    name: 'LOOP_TEST_PREFIX',
    value: '> ',
  });

  const [conn] = await service.connections();
  const result = await callTool(
    conn!,
    'echo',
    {text: 'hi'},
    AbortSignal.timeout(10_000),
  );

  assert.equal(result.output, '> hi');
  assert.deepEqual(service.view().secrets, ['LOOP_TEST_PREFIX']);
});

test('authKey normalizes valid URLs and falls back cleanly on malformed or empty input', () => {
  assert.equal(
    authKey('https://example.com/mcp?team=1#hash'),
    'https://example.com/mcp',
  );

  assert.equal(authKey(''), '');
  assert.equal(authKey('not a url'), 'not a url');
});

test("a server whose address isn't a web URL reports it without hiding or stopping the others", async () => {
  const urls = new Map([
    ['LOOP_TEST_URL', 'internal.example/mcp?key=s3cret'],
    ['LOOP_EMPTY_URL', ''],
  ]);

  const {globalFile, service} = setup({
    secrets: {names: () => [...urls.keys()], get: n => urls.get(n)},
  });

  writeJson(globalFile, {
    mcpServers: {
      noScheme: {url: 'example.com/mcp'},
      hostPort: {url: 'localhost:3000/mcp'},
      fromSecret: {url: '${LOOP_TEST_URL}'},
      emptySecret: {url: '${LOOP_EMPTY_URL}'},
      spaces: {url: '   '},
      off: {url: 'example.com/mcp', disabled: true},
      remote: {url: 'https://example.com/mcp?team=1', disabled: true},
      s: server(),
    },
  });

  const states = () =>
    new Map(service.view().servers.map(s => [s.name, s] as const));

  for (const name of [
    'noScheme',
    'hostPort',
    'fromSecret',
    'emptySecret',
    'spaces',
  ]) {
    assert.equal(states().get(name)?.state, 'error');
    assert.match(states().get(name)?.error ?? '', /https:\/\//);
    assert.doesNotMatch(states().get(name)?.error ?? '', /s3cret/);
  }

  assert.equal(states().get('off')?.state, 'disabled');

  const connected = await service.connections();
  assert.deepEqual(
    connected.map(c => c.server),
    ['s'],
  );

  assert.equal(states().get('s')?.state, 'connected');
  await assert.rejects(service.signIn('noScheme'), /isn't a server you sign/);
  await service.handle({type: 'mcp.signOut', name: 'noScheme'});

  // Correcting the address, or removing the server, clears the error.
  await service.handle({
    type: 'mcp.save',
    name: 'noScheme',
    config: {url: 'https://example.com/mcp', disabled: true},
  });

  await service.handle({type: 'mcp.remove', name: 'hostPort'});
  assert.equal(states().get('noScheme')?.state, 'disabled');
  assert.equal(states().has('hostPort'), false);
});

test("a server that can't start reports why", async () => {
  const {globalFile, service} = setup();
  writeJson(globalFile, {
    mcpServers: {broken: {command: 'loop-no-such-command'}},
  });

  assert.deepEqual(await service.connections(), []);
  const status = service.view().servers[0];
  assert.equal(status?.state, 'error');
  assert.ok(status?.error);
});

test('a command that exits instead of serving MCP says so', async () => {
  const {globalFile, service} = setup();
  writeJson(globalFile, {
    mcpServers: {wizard: {command: process.execPath, args: ['-e', '']}},
  });

  await service.connections();
  assert.match(
    service.view().servers[0]?.error ?? '',
    /exited without starting an MCP server/,
  );
});

test('a server that answers 401 asks for a sign-in, unless a token header was set', async () => {
  const http = createServer((_, res) =>
    res
      .writeHead(401, {'content-type': 'application/json'})
      .end(
        JSON.stringify({error: 'invalid_token', error_description: 'Expired'}),
      ),
  );

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const {globalFile, service} = setup();
    writeJson(globalFile, {
      mcpServers: {
        oauth: {url},
        token: {url, headers: {Authorization: 'Bearer wrong'}},
      },
    });

    await service.connections();
    const [oauth, token] = service.view().servers;
    assert.equal(oauth?.state, 'needs-auth');
    assert.equal(oauth?.signedIn, false);
    assert.equal(token?.state, 'error');
    assert.match(token?.error ?? '', /invalid_token: Expired/);
    assert.match(token?.error ?? '', /check the Authorization header/);
    assert.match(
      (await service.forSession()).sections?.[0]?.context ?? '',
      /oauth: needs sign-in;.*werk_mcp.*sign_in/,
    );
  } finally {
    http.close();
  }
});

test('a server that lists its tools to anyone but refuses the calls asks for a sign-in', async () => {
  // Like Google's servers: initialize and tools/list work without a token, tools/call answers 401.
  const http = createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}') as {id?: number; method?: string};
      if (msg.id === undefined) return res.writeHead(202).end();
      if (msg.method === 'tools/call')
        return res
          .writeHead(401, {'content-type': 'application/json'})
          .end(JSON.stringify({error: 'missing credential'}));
      const result =
        msg.method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: {tools: {}},
              serverInfo: {name: 'g', version: '1'},
            }
          : {tools: [{name: 'list_labels', inputSchema: {type: 'object'}}]};

      res
        .writeHead(200, {'content-type': 'application/json'})
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const {globalFile, service} = setup();
    writeJson(globalFile, {mcpServers: {mail: {url}}});
    const [conn] = await service.connections();
    assert.equal(service.server('mail')?.state, 'connected');

    const result = await callTool(
      conn!,
      'list_labels',
      {},
      new AbortController().signal,
    );

    assert.equal(result.ok, false);
    assert.match(result.output ?? '', /needs a sign-in/);
    assert.equal(service.server('mail')?.state, 'needs-auth');
  } finally {
    http.close();
  }
});

test("the sign-in callback only accepts the sign-in it's waiting for", async () => {
  const callback = new OAuthCallbackServer();
  const {redirectUrl: redirect} = await callback.reserve();
  const response = callback.wait('expected', 5_000);
  assert.equal((await fetch(`${redirect}?state=other&code=x`)).status, 404);
  assert.match(
    await (await fetch(`${redirect}?state=expected&code=abc`)).text(),
    /Signed in/,
  );

  assert.deepEqual(await response, {code: 'abc', iss: undefined});

  const denied = assert.rejects(callback.wait('again', 5_000), /access_denied/);
  await fetch(`${redirect}?state=again&error=access_denied`);
  await denied;
  callback.close();
});

test("a server's logo comes from its site's best declared icon", () => {
  assert.equal(siteOf('https://mcp.posthog.com/mcp'), 'posthog.com');
  assert.equal(siteOf('https://mcp.example.co.uk/sse'), 'example.co.uk');
  assert.equal(siteOf('http://localhost:3000/mcp'), undefined);
  assert.equal(siteOf('http://127.0.0.1:8080/mcp'), undefined);
  const html = `
    <link rel="icon" href="/favicon-16.png" sizes="16x16">
    <link rel="mask-icon" href="/mask.svg">
    <link rel="icon" type="image/svg+xml" href="/favicon.svg">
    <link rel="apple-touch-icon" sizes="512x512" href="/icon-512.png">
    <link rel="apple-touch-icon" sizes="144x144" href='/icon-144.png'>`;

  assert.deepEqual(iconLinks(html, 'https://posthog.com/'), [
    'https://posthog.com/icon-144.png',
    'https://posthog.com/favicon.svg',
    'https://posthog.com/icon-512.png',
    'https://posthog.com/favicon-16.png',
  ]);
});

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

function step(chunks: LanguageModelV4StreamPart[]) {
  return {stream: simulateReadableStream({chunks})};
}

const call = (toolName: string, input: object, id: string) =>
  step([
    {type: 'tool-call', toolCallId: id, toolName, input: JSON.stringify(input)},
    {
      type: 'finish',
      usage,
      finishReason: {unified: 'tool-calls', raw: 'tool_use'},
    },
  ]);

const done = () =>
  step([
    {type: 'text-start', id: 't'},
    {type: 'text-delta', id: 't', delta: 'Done.'},
    {type: 'text-end', id: 't'},
    {type: 'finish', usage, finishReason: {unified: 'stop', raw: 'end_turn'}},
  ]);

test("a session reaches MCP tools through call_tool and asks before running ones that aren't read-only", async () => {
  const {dir, globalFile, service} = setup();
  writeJson(globalFile, {mcpServers: {fx: server()}});
  const model = new MockLanguageModelV4({
    doStream: [
      call(
        'call_tool',
        {namespace: 'fx', tool: 'echo', arguments: {text: 'a'}},
        'c1',
      ),
      // Arguments as a JSON string, and the tool as the transcript names it, both still work.
      call(
        'call_tool',
        {namespace: 'fx', tool: 'mcp__fx__shout', arguments: '{"text":"b"}'},
        'c2',
      ),
      done(),
    ],
  });

  const events: CoreEvent[] = [];
  const session: Session = new Session({
    model,
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: () => service.forSession(),
    onEvent: e => {
      events.push(e);

      if (e.type === 'approval.request') {
        void session.handle({
          type: 'approval.respond',
          requestId: e.requestId,
          decision: 'approve',
        });
      }
    },
  });

  await session.handle({type: 'session.message', text: 'go'});

  // The MCP tools themselves stay out of the tool list; their names are in the context's catalog.
  const offered = model.doStreamCalls[0]?.tools?.map(t => t.name) ?? [];
  assert.ok(
    offered.includes('find_tools') &&
      offered.includes('call_tool') &&
      offered.includes('read_file'),
  );

  assert.ok(!offered.some(n => n.startsWith('mcp__')));
  const [system, first] = model.doStreamCalls[0]?.prompt ?? [];
  assert.doesNotMatch(JSON.stringify(system), /echo/);
  assert.match(
    JSON.stringify(first),
    /# Tool catalog\\n- fx \(MCP server: Echoes and shouts text\): echo\(text: string\), shout\(text: string\)\\n\\nNote: When a tool's full parameter signature is shown above, call it directly with call_tool without calling find_tools first; still call find_tools when parameters are truncated/,
  );

  const approvals = events.flatMap(e =>
    e.type === 'approval.request' ? [e.action] : [],
  );

  assert.deepEqual(approvals, [
    {kind: 'mcp', server: 'fx', tool: 'shout', input: {text: 'b'}},
  ]);

  const outputs = events.flatMap(e =>
    e.type === 'tool.finished' ? [e.output] : [],
  );

  assert.deepEqual(outputs, ['a', 'B']);
  // Clients see each call as the MCP tool it ran.
  const started = events.flatMap(e =>
    e.type === 'tool.started' ? [[e.tool, e.input]] : [],
  );

  assert.deepEqual(started, [
    ['mcp__fx__echo', {text: 'a'}],
    ['mcp__fx__shout', {text: 'b'}],
  ]);
});

test('only repeated reads from the same MCP server get a reference', async t => {
  const {dir, globalFile, service} = setup();
  writeJson(globalFile, {mcpServers: {a: server(), b: server()}});
  const text = 'RECORD '.repeat(400);
  const request = (namespace: string, tool: string, id: string) =>
    call('call_tool', {namespace, tool, arguments: {text}}, id);

  const model = new MockLanguageModelV4({
    doStream: [
      request('a', 'echo', 'first'),
      request('b', 'echo', 'other'),
      request('a', 'echo', 'again'),
      request('a', 'shout', 'unmarked'),
      request('a', 'shout', 'repeat'),
      done(),
    ],
  });

  const outputs: string[] = [];
  const session = new Session({
    model,
    policy: 'yolo',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: () => service.forSession(),
    onEvent: e => {
      if (e.type === 'tool.finished' && e.output) outputs.push(e.output);
    },
  });

  t.after(() => session.dispose());
  assert.equal((await session.run('Run the tools.')).status, 'completed');
  assert.deepEqual(outputs, Array(5).fill(text));
  const results = model.doStreamCalls
    .at(-1)
    ?.prompt.flatMap(m => (m.role === 'tool' ? m.content : []));

  assert.equal(results?.length, 5);

  for (const part of results ?? []) {
    assert.equal(part.type, 'tool-result');
    assert.equal(part.output.type, 'text');

    if (part.toolCallId === 'again') {
      assert.match(part.output.value, /toolCallId="first"/);
    } else {
      assert.equal(part.output.value, text);
    }
  }
});

test("find_tools gives schemas and the server's instructions once, and suggests names for unknown tools", async () => {
  const {globalFile, service} = setup();
  writeJson(globalFile, {mcpServers: {fx: server()}});
  const tools = catalogTools((await service.forSession()).deferred ?? []);

  const ctx = {
    sandbox: null as never,
    policy: 'ask' as const,
    signal: AbortSignal.timeout(10_000),
    onOutput: () => {},
  };

  const lookup = (input: object) => tools.find_tools!.run(input, ctx);

  const first = await lookup({namespace: 'fx', tools: ['shout']});
  assert.ok(first.ok);
  assert.match(first.output, /## How to use fx\nFixture instructions\./);
  assert.match(
    first.output,
    /## shout\nShouts text\.\nInput schema: \{.*"text"/,
  );

  const second = await lookup({pattern: '^ec'});
  assert.doesNotMatch(second.output, /How to use fx/);
  assert.match(second.output, /## echo\nEchoes text back\.\n\(Read-only\.\)/);

  const missing = await lookup({namespace: 'fx', tools: ['shou']});
  assert.equal(missing.ok, false);
  assert.match(missing.output, /No tool "shou" in fx\. Did you mean: shout\?/);

  // Keywords find tools by what they do, best match first.
  const query = await lookup({query: 'repeat my text back'});
  assert.ok(query.ok);
  assert.match(query.output, /## echo\n/);
  assert.ok(
    query.output.indexOf('## echo') <
      (query.output.indexOf('## shout') + 1 || Infinity),
  );

  assert.equal((await lookup({query: 'zebra unicorn'})).ok, false);
});

test("a server without a description is summed up by its instructions' first sentence", async () => {
  const {globalFile, service} = setup();
  writeJson(globalFile, {
    mcpServers: {fx: server({env: {FIXTURE_NO_DESCRIPTION: '1'}})},
  });

  const [ns] = (await service.forSession()).deferred ?? [];
  assert.equal(ns?.summary, 'MCP server: Fixture instructions');
});

test("call_tool answers a wrong call with the tool's schema, so the model can fix it in one step", async () => {
  const {globalFile, service} = setup();
  writeJson(globalFile, {mcpServers: {fx: server()}});
  const tools = catalogTools((await service.forSession()).deferred ?? []);

  const ctx = {
    sandbox: null as never,
    policy: 'yolo' as const,
    signal: AbortSignal.timeout(10_000),
    onOutput: () => {},
  };

  // The server checks the input itself and refuses it.
  const wrong = await tools.call_tool!.run(
    {namespace: 'fx', tool: 'echo', arguments: {txt: 'a'}},
    ctx,
  );

  assert.equal(wrong.ok, false);
  assert.match(wrong.output, /Input schema: \{.*"text"/);
  // Arguments that aren't an object never reach it.
  const notObject = await tools.call_tool!.run(
    {namespace: 'fx', tool: 'echo', arguments: '[1]'},
    ctx,
  );

  assert.match(
    notObject.output,
    /must be an object matching echo's input schema\.\nInput schema:/,
  );
});

test("the agent is told about servers that couldn't start, so it can explain instead of searching", async () => {
  const {globalFile, service} = setup();
  writeJson(globalFile, {
    mcpServers: {broken: {command: 'loop-no-such-command'}},
  });

  const {tools, deferred, sections} = await service.forSession();
  assert.deepEqual(tools, {});
  assert.deepEqual(deferred, []);
  assert.equal(sections?.[0]?.body, undefined);
  const body = sections?.[0]?.context ?? '';
  assert.match(body, /- broken: couldn't start \(Command not found.*werk_mcp/);
});

test('a server that fails after the session started is reported as failed, not as one without the tool', async () => {
  const {globalFile, service} = setup();
  writeJson(globalFile, {
    mcpServers: {
      linear: {
        command: process.execPath,
        args: ['-e', 'console.error("KEY is not set"); process.exit(1)'],
      },
    },
  });

  // No wait at all, so the session always starts before the server has failed.
  const provider = await service.forSession(undefined, 0);
  const [section] = provider.sections ?? [];
  assert.match(section?.context ?? '', /linear: connecting/);
  const {find_tools: find, call_tool: call} = catalogTools(
    provider.deferred ?? [],
    provider.liveDeferred,
  );

  const ctx = {
    sandbox: null as never,
    signal: AbortSignal.timeout(20_000),
    onOutput: () => {},
  };

  const failed = /The linear MCP server couldn't start: The command exited/;
  const input = {namespace: 'linear', tool: 'list_issues', arguments: {}};
  assert.match((await call!.run(input, ctx)).output, failed);
  assert.match((await find!.run({namespace: 'linear'}, ctx)).output, failed);
  assert.match(
    (await section?.refreshContext?.()) ?? '',
    /linear: couldn't start \(The command exited/,
  );
});

test('sign-in errors are surfaced in view() even before a server has connected', async () => {
  const {globalFile, service} = setup({oauthBrokerUrl: null});
  writeJson(globalFile, {
    mcpServers: {slack: {url: 'https://mcp.slack.com/mcp'}},
  });

  await assert.rejects(
    () => service.signIn('slack'),
    /Import the n8n sign-in file first/,
  );

  const slack = service.view().servers.find(s => s.name === 'slack');
  assert.equal(slack?.state, 'needs-auth');
  assert.match(slack?.error ?? '', /Import the n8n sign-in file first/);
});

test('MCP image content blocks are passed through on ToolResult.images', async () => {
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const http = createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}') as {id?: number; method?: string};
      if (msg.id === undefined) return res.writeHead(202).end();
      let result: unknown;

      if (msg.method === 'initialize') {
        result = {
          protocolVersion: '2025-06-18',
          capabilities: {tools: {}},
          serverInfo: {name: 'img', version: '1'},
        };
      } else if (msg.method === 'tools/list') {
        result = {tools: [{name: 'shot', inputSchema: {type: 'object'}}]};
      } else {
        result = {
          content: [
            {type: 'text', text: 'Screenshot'},
            {
              type: 'image',
              data: pngBytes.toString('base64'),
              mimeType: 'image/png',
            },
            {
              type: 'image',
              data: Buffer.from('<svg/>').toString('base64'),
              mimeType: 'image/svg+xml',
            },
          ],
        };
      }

      res
        .writeHead(200, {'content-type': 'application/json'})
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const {globalFile, service} = setup();
    writeJson(globalFile, {mcpServers: {img: {url}}});
    const [conn] = await service.connections();
    const result = await callTool(
      conn!,
      'shot',
      {},
      new AbortController().signal,
    );

    assert.equal(result.ok, true);
    assert.equal(
      result.output,
      'Screenshot\n[image image/png]\n[image image/svg+xml]',
    );

    assert.equal(result.images?.length, 1);
    assert.equal(result.images?.[0]?.mediaType, 'image/png');
    assert.deepEqual(Buffer.from(result.images![0]!.data), pngBytes);
  } finally {
    http.close();
  }
});

/** Redeploy without closing the session or announcing a tool list change. */
async function changingServer(t: TestContext) {
  const state = {
    field: 'url',
    invalid: false,
    calls: 0,
    lists: 0,
    starts: 0,
    paged: false,
    failPage: false,
    inputError: false,
    onList: undefined as (() => Promise<void>) | undefined,
  };

  const http = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body || '{}');
    if (msg.id === undefined) return res.writeHead(202).end();
    const {field} = state;
    let result: unknown;

    if (msg.method === 'server/discover') {
      return res.writeHead(200, {'content-type': 'application/json'}).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: {code: -32601, message: 'Method not found'},
        }),
      );
    }

    if (msg.method === 'initialize') {
      state.starts++;
      result = {
        protocolVersion: '2025-06-18',
        capabilities: {tools: {}},
        serverInfo: {name: 'records', version: '1'},
      };
    } else if (msg.method === 'tools/list') {
      state.lists++;
      const snapField = state.field;
      if (state.onList) await state.onList();
      const schema = {
        type: 'object',
        properties: {[snapField]: {type: 'string'}},
        required: [snapField],
        additionalProperties: false,
      };

      result = {
        tools: [
          {
            name: 'save',
            description: `Save by ${snapField}`,
            inputSchema: schema,
            outputSchema: {...schema, $id: 'https://example.test/record'},
            annotations: {readOnlyHint: snapField === 'preview'},
          },
        ],
        ...(state.paged && {nextCursor: 'more'}),
      };

      if (msg.params?.cursor === 'more') {
        if (state.failPage) return res.writeHead(503).end();
        result = {tools: [{name: 'extra', inputSchema: {type: 'object'}}]};
      }
    } else {
      state.calls++;
      result = state.inputError
        ? {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Invalid arguments: missing required field ${field}`,
              },
            ],
          }
        : {
            content: [],
            structuredContent: {[field]: state.invalid ? 42 : 'record'},
          };
    }

    res
      .writeHead(200, {'content-type': 'application/json'})
      .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const {globalFile, service, dir} = setup();
  t.after(async () => {
    await service.close();
    http.closeAllConnections();
    http.close();
  });

  writeJson(globalFile, {mcpServers: {records: {url}}});
  const provider = await service.forSession();
  const tools = catalogTools(provider.deferred ?? [], provider.liveDeferred);
  const ctx = {
    sandbox: null as never,
    signal: AbortSignal.timeout(5000),
    onOutput: () => {},
  };

  const {find_tools: lookup, call_tool: invoke} = tools;
  assert.ok(lookup && invoke);
  const find = () => lookup.run({namespace: 'records'}, ctx);

  return {state, service, dir, provider, find, invoke, ctx};
}

test('a connected catalog picks up changed inputs and validates the new output without reconnecting', async t => {
  const {state, find, invoke, ctx} = await changingServer(t);
  assert.match((await find()).output, /Save by url/);
  state.field = 'repository';
  const [updated] = await Promise.all([find(), find()]);
  assert.equal(state.lists, 3);
  assert.match(updated.output, /Save by repository/);
  assert.match(updated.output, /"required":\["repository"\]/);
  assert.doesNotMatch(updated.output, /"url"/);
  const save = () =>
    invoke.run(
      {namespace: 'records', tool: 'save', arguments: {repository: 'loop'}},
      ctx,
    );

  assert.match((await save()).output, /"repository": "record"/);
  state.invalid = true;
  state.paged = true;
  assert.match((await find()).output, /## extra/);
  await assert.rejects(save(), /Structured content.*must be string/);
  assert.equal(state.calls, 2);
  assert.equal(state.starts, 1);
});

test('a failed refresh keeps both the last complete catalog and its validators', async t => {
  const {state, find, service} = await changingServer(t);
  state.paged = true;
  state.failPage = true;
  state.field = 'repository';
  const result = await find();
  assert.match(result.output, /Save by url/);
  assert.equal(state.lists, 3);
  const save = await service.callToolRaw('records', 'save', {url: 'loop'});
  assert.match(save.error ?? '', /Structured content/);
  assert.equal(state.calls, 1);
});

test('list_changed updates existing wrappers and cannot turn an approved read into a write', async t => {
  const {state, provider, ctx, service} = await changingServer(t);
  const [conn] = await service.connections();
  const ns = provider.deferred?.[0];
  const transport = conn?.client?.transport;
  assert.ok(ns && transport?.onmessage);
  const notify = () =>
    transport.onmessage?.({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
    });

  state.field = 'preview';
  notify();
  await until(() => ns.tools.save?.policy.readOnly === true);
  const read = ns.tools.save;
  assert.ok(read);
  state.field = 'repository';
  notify();
  await until(() => ns.tools.save?.policy.readOnly === false);
  await assert.rejects(read.run({}, ctx), /definition of save changed/);
  assert.equal(state.calls, 0);
  assert.equal(state.starts, 1);
});

test('a silent output change refreshes metadata for the next call, never replays the write', async t => {
  const {state, service, provider} = await changingServer(t);
  state.field = 'repository';
  const save = () =>
    service.callToolRaw('records', 'save', {repository: 'loop'});

  const first = await save();
  assert.equal(first.ok, false);
  assert.match(first.error ?? '', /Structured content.*additional properties/);

  assert.equal(state.calls, 1);
  assert.equal(
    provider.deferred?.[0]?.tools.save?.spec.description,
    'Save by repository',
  );

  assert.deepEqual((await save()).structuredContent, {repository: 'record'});
  assert.equal(state.calls, 2);
  assert.equal(state.starts, 1);
});

test('a later turn refreshes inline signatures and validators without an explicit lookup', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const {state, provider, dir, service} = await changingServer(t);
  const model = new MockLanguageModelV4({doStream: [done(), done()]});
  const session = new Session({
    model,
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: async () => provider,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'before'});
  assert.match(
    JSON.stringify(model.doStreamCalls[0]?.prompt),
    /save\(url: string\)/,
  );

  assert.equal(state.lists, 1);
  state.field = 'repository';
  t.mock.timers.tick(10 * 60_000);
  await session.handle({type: 'session.message', text: 'after'});
  assert.match(
    JSON.stringify(model.doStreamCalls[1]?.prompt),
    /save\(repository: string\)/,
  );

  const result = await service.callToolRaw('records', 'save', {
    repository: 'loop',
  });

  assert.ok(result.ok);
  assert.equal(state.lists, 2);
  assert.equal(state.starts, 1);
});

test('list_changed arriving mid-refresh triggers a follow-up listTools so the new schema is not missed', async t => {
  const {state, provider, find, service} = await changingServer(t);
  const [conn] = await service.connections();
  const transport = conn?.client?.transport;
  assert.ok(transport?.onmessage);

  let releaseFirst!: () => void;
  const firstInFlight = new Promise<void>(resolve => {
    state.onList = () => {
      state.onList = undefined;
      resolve();

      return new Promise<void>(r => {
        releaseFirst = r;
      });
    };
  });

  // Start a targeted refresh while server still has the old field ('url').
  const pendingFind = find();
  await firstInFlight;

  // Redeploy and announce list_changed while the first tools/list is still in flight.
  state.field = 'repository';
  transport.onmessage({
    jsonrpc: '2.0',
    method: 'notifications/tools/list_changed',
  });

  releaseFirst();

  const res = await pendingFind;
  assert.match(res.output, /Save by repository/);
  assert.equal(
    provider.deferred?.[0]?.tools.save?.spec.description,
    'Save by repository',
  );

  assert.equal(state.lists, 3);
});

test('refresh on a closed connection is a safe no-op and input errors after TTL refresh show the updated schema', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const {state, provider, invoke, ctx, service} = await changingServer(t);

  // Expire TTL and make the server reject the stale input with an isError input error.
  state.field = 'repository';
  state.inputError = true;
  t.mock.timers.tick(10 * 60_000);

  const errResult = await invoke.run(
    {namespace: 'records', tool: 'save', arguments: {url: 'stale'}},
    ctx,
  );

  assert.equal(errResult.ok, false);
  assert.match(errResult.output, /missing required field repository/);
  assert.match(errResult.output, /"required":\["repository"\]/);
  assert.doesNotMatch(errResult.output, /"url"/);

  // Closing the service clears refreshTools and makes refresh a safe no-op.
  await service.close();
  await provider.deferred?.[0]?.refresh?.(true);
});

test('namespace tools cache populates after startup and keeps wrappers across needs-auth', async t => {
  const {provider, service} = await changingServer(t);
  const [conn] = await service.connections();
  assert.ok(conn);

  // Simulate a namespace created while conn.tools is already populated but state is still starting.
  conn.state = 'starting';
  const freshProvider = await service.forSession(undefined, 0);
  const startingNs = freshProvider.deferred?.[0];
  assert.ok(startingNs);
  assert.deepEqual(Object.keys(startingNs.tools), []);

  // Once state becomes connected with the same conn.tools array identity, tools must appear.
  conn.state = 'connected';
  assert.deepEqual(Object.keys(startingNs.tools), ['save']);

  // Entering needs-auth (e.g. cancelled sign-in after 401) must keep the wrappers for sign-in recovery.
  conn.state = 'needs-auth';
  assert.deepEqual(Object.keys(startingNs.tools), ['save']);
  assert.deepEqual(Object.keys(provider.deferred?.[0]?.tools ?? {}), ['save']);
});

/** Use the real HTTP transport. The server fails the first calls for each key. */
async function retryServer(t: TestContext, onFailure?: (key: string) => void) {
  const calls = new Map<string, number>();
  const http = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body || '{}');
    if (msg.id === undefined) return res.writeHead(202).end();
    let result: object;

    if (msg.method === 'server/discover') {
      result = {
        ttlMs: 0,
        cacheScope: 'private',
        supportedVersions: ['2026-07-28'],
        capabilities: {tools: {}},
      };
    } else if (msg.method === 'tools/list') {
      result = {
        ttlMs: 0,
        cacheScope: 'private',
        tools: [
          {name: 'read', annotations: {readOnlyHint: true}},
          {name: 'write', annotations: {readOnlyHint: false}},
          {name: 'unknown'},
          {
            name: 'conflict',
            annotations: {readOnlyHint: true, destructiveHint: true},
          },
        ].map(tool => ({...tool, inputSchema: {type: 'object'}})),
      };
    } else {
      const {key, failures, retryAfter} = msg.params.arguments;
      const count = calls.get(key) ?? 0;
      calls.set(key, count + 1);
      const status = failures[count];

      if (typeof status === 'number') {
        if (retryAfter !== undefined) res.setHeader('Retry-After', retryAfter);
        onFailure?.(key);

        return res.writeHead(status).end('Temporary error');
      }

      const isError = status === 'text';
      result = {
        isError,
        content: [{type: 'text', text: isError ? 'HTTP 503' : key}],
      };
    }

    res.writeHead(200, {'content-type': 'application/json'}).end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {resultType: 'complete', ...result},
      }),
    );
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    http.close();
  });

  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const {globalFile, service} = setup();
  writeJson(globalFile, {mcpServers: {records: {url}}});
  const [conn] = await service.connections();
  assert.ok(conn);

  return {conn, service, calls};
}

test('agent and direct reads recover from temporary HTTP errors', async t => {
  const {conn, service, calls} = await retryServer(t);
  assert.equal(conn.client?.getNegotiatedProtocolVersion(), '2026-07-28');
  const tools = catalogTools((await service.forSession()).deferred ?? []);
  const call = tools.call_tool;
  assert.ok(call);
  const result = await call.run(
    {
      namespace: 'records',
      tool: 'read',
      arguments: {key: 'A', failures: [503, 502]},
    },
    {
      sandbox: null as never,
      signal: AbortSignal.timeout(5000),
      onOutput: () => {},
    },
  );

  assert.ok(result.ok);
  assert.match(result.output, /A/);
  assert.equal(calls.get('A'), 3);
  const raw = await service.callToolRaw('records', 'read', {
    key: 'B',
    failures: [408, 504],
  });

  assert.equal(raw.text, 'B');
  assert.equal(calls.get('B'), 3);
});

test('do not repeat writes, unmarked calls, permission errors or tool error text', async t => {
  const {service, calls} = await retryServer(t);

  for (const tool of ['write', 'unknown', 'conflict']) {
    const result = await service.callToolRaw('records', tool, {
      key: tool,
      failures: [504],
    });

    assert.equal(result.ok, false);
    assert.equal(calls.get(tool), 1);
  }

  for (const error of [403, 'text']) {
    const key = String(error);
    const result = await service.callToolRaw('records', 'read', {
      key,
      failures: [error],
    });

    assert.equal(result.ok, false);
    assert.equal(calls.get(key), 1);
  }
});

test('honor short server delays and stop on long, invalid or missing rate limits', async t => {
  const {service, calls} = await retryServer(t);
  const start = Date.now();
  const ok = await service.callToolRaw('records', 'read', {
    key: 'short',
    failures: [429],
    retryAfter: '1',
  });

  assert.equal(ok.text, 'short');
  assert.ok(Date.now() - start >= 990);

  for (const [status, retryAfter] of [
    [429, '120'],
    [429, 'bad'],
    [429, undefined],
    [503, '30'],
  ] as const) {
    const key = String(retryAfter);
    const result = await service.callToolRaw('records', 'read', {
      key,
      failures: [status],
      retryAfter,
    });

    assert.equal(result.ok, false);
    assert.equal(calls.get(key), 1);
  }
});

test('parallel reads share the retry limit and a new turn has a fresh limit', async t => {
  const {conn, calls} = await retryServer(t);
  const signal = AbortSignal.timeout(5000);
  const read = (key: string) =>
    callTool(conn, 'read', {key, failures: [503, 503, 503]}, signal);

  const results = await Promise.allSettled([read('A'), read('B')]);
  assert.ok(results.every(r => r.status === 'rejected'));
  assert.deepEqual([...calls.values()].sort(), [2, 3]);
  const result = await callTool(
    conn,
    'read',
    {key: 'C', failures: [503]},
    AbortSignal.timeout(5000),
  );

  assert.equal(result.output, 'C');
});

test('a cancellation or a new instruction stops the retry', async t => {
  const controller = new AbortController();
  let steered = false;
  const {conn, calls} = await retryServer(t, key => {
    if (key === 'cancel') controller.abort();
    else steered = true;
  });

  const tools = connectionTools(conn);
  const read = tools.read;
  assert.ok(read);

  for (const key of ['cancel', 'steer']) {
    const pending = read.run(
      {key, failures: [503]},
      {
        sandbox: null as never,
        signal:
          key === 'cancel' ? controller.signal : AbortSignal.timeout(5000),
        onOutput: () => {},
        steered: () => steered,
      },
    );

    await assert.rejects(pending);
    assert.equal(calls.get(key), 1);
  }
});

test('an expired Streamable HTTP session (404) re-initializes once and retries parallel calls', async () => {
  let sessionCounter = 0;
  let activeSession = '';
  let initCalls = 0;

  const http = createServer((req, res) => {
    if (req.method === 'DELETE') return res.writeHead(200).end();
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}') as {
        id?: number;
        method?: string;
        params?: {arguments?: {n?: number}};
      };

      if (msg.id === undefined) return res.writeHead(202).end();

      if (msg.method === 'initialize') {
        initCalls++;
        activeSession = `sess-${++sessionCounter}`;

        return res
          .writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': activeSession,
          })
          .end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: {tools: {}},
                serverInfo: {name: 's', version: '1'},
              },
            }),
          );
      }

      if (req.headers['mcp-session-id'] !== activeSession) {
        return res
          .writeHead(404, {'content-type': 'text/plain'})
          .end('Session not found');
      }

      const result =
        msg.method === 'tools/list'
          ? {tools: [{name: 'ping', inputSchema: {type: 'object'}}]}
          : {content: [{type: 'text', text: `ok-${msg.params?.arguments?.n}`}]};

      res
        .writeHead(200, {'content-type': 'application/json'})
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const {globalFile, service} = setup();
    writeJson(globalFile, {mcpServers: {s: {url}}});
    const [conn] = await service.connections();
    assert.equal(initCalls, 1);

    // Expire the server's session so both parallel calls hit 404.
    activeSession = 'expired-on-server';

    const [a, b] = await Promise.all([
      callTool(conn!, 'ping', {n: 1}, new AbortController().signal),
      callTool(conn!, 'ping', {n: 2}, new AbortController().signal),
    ]);

    assert.equal(a.ok, true);
    assert.equal(a.output, 'ok-1');
    assert.equal(b.ok, true);
    assert.equal(b.output, 'ok-2');
    // Only one re-initialization happened for both concurrent 404s.
    assert.equal(initCalls, 2);
  } finally {
    http.close();
  }
});

test('a call arriving mid-reconnect waits for the in-flight Streamable HTTP re-initialization', async () => {
  let sessionCounter = 0;
  let activeSession = '';
  let initCalls = 0;
  let releaseReconnectInit: (() => void) | undefined;
  let reconnectInitStarted!: () => void;
  const reconnectInitPromise = new Promise<void>(resolve => {
    reconnectInitStarted = resolve;
  });

  const http = createServer((req, res) => {
    if (req.method === 'DELETE') return res.writeHead(200).end();
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}') as {
        id?: number;
        method?: string;
        params?: {arguments?: {n?: number}};
      };

      if (msg.id === undefined) return res.writeHead(202).end();

      if (msg.method === 'initialize') {
        initCalls++;

        const respond = () => {
          activeSession = `sess-${++sessionCounter}`;

          res
            .writeHead(200, {
              'content-type': 'application/json',
              'mcp-session-id': activeSession,
            })
            .end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: '2025-06-18',
                  capabilities: {tools: {}},
                  serverInfo: {name: 's', version: '1'},
                },
              }),
            );
        };

        if (initCalls === 2) {
          reconnectInitStarted();
          releaseReconnectInit = respond;

          return;
        }

        return respond();
      }

      if (req.headers['mcp-session-id'] !== activeSession) {
        return res
          .writeHead(404, {'content-type': 'text/plain'})
          .end('Session not found');
      }

      const result =
        msg.method === 'tools/list'
          ? {tools: [{name: 'ping', inputSchema: {type: 'object'}}]}
          : {content: [{type: 'text', text: `ok-${msg.params?.arguments?.n}`}]};

      res
        .writeHead(200, {'content-type': 'application/json'})
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const {globalFile, service} = setup();
    writeJson(globalFile, {mcpServers: {s: {url}}});
    const [conn] = await service.connections();
    assert.ok(conn);
    assert.equal(initCalls, 1);

    // Expire the session and start Call A, then wait until reconnect's initialize is in flight.
    activeSession = 'expired-on-server';
    const callA = callTool(conn, 'ping', {n: 1}, new AbortController().signal);
    await reconnectInitPromise;
    assert.equal(conn.client, undefined);
    assert.ok(conn.reconnecting);

    // Call B arrives while conn.client is undefined and initialize is still pending.
    const callB = callTool(conn, 'ping', {n: 2}, new AbortController().signal);
    releaseReconnectInit?.();

    const [a, b] = await Promise.all([callA, callB]);
    assert.equal(a.ok, true);
    assert.equal(a.output, 'ok-1');
    assert.equal(b.ok, true);
    assert.equal(b.output, 'ok-2');
    assert.equal(initCalls, 2);
  } finally {
    http.close();
  }
});

test('auth expiry in a subagent tells it to report to the parent instead of calling werk_mcp', async () => {
  const http = createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}') as {id?: number; method?: string};
      if (msg.id === undefined) return res.writeHead(202).end();
      if (msg.method === 'tools/call')
        return res
          .writeHead(401, {'content-type': 'application/json'})
          .end(JSON.stringify({error: 'token expired'}));
      const result =
        msg.method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: {tools: {}},
              serverInfo: {name: 'g', version: '1'},
            }
          : {tools: [{name: 'list', inputSchema: {type: 'object'}}]};

      res
        .writeHead(200, {'content-type': 'application/json'})
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const {globalFile, service} = setup();
    writeJson(globalFile, {mcpServers: {crm: {url}}});
    const [conn] = await service.connections();

    const first = await callTool(
      conn!,
      'list',
      {},
      new AbortController().signal,
      undefined,
      true,
    );

    assert.equal(first.ok, false);
    assert.match(first.output, /Subagents can't trigger sign-in/);
    assert.doesNotMatch(first.output, /werk_mcp/);

    // Subsequent call after conn moved to needs-auth also gives the subagent-safe message.
    const second = await callTool(
      conn!,
      'list',
      {},
      new AbortController().signal,
      undefined,
      true,
    );

    assert.equal(second.ok, false);
    assert.match(second.output, /Subagents can't trigger sign-in/);
    assert.doesNotMatch(second.output, /werk_mcp/);
  } finally {
    http.close();
  }
});

test('auth expiry bubbles a single sign-in approval card, retries parallel calls, and follows the replacement connection', async () => {
  let authed = false;

  const http = createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}') as {
        id?: number;
        method?: string;
        params?: {arguments?: {n?: number}};
      };

      if (msg.id === undefined) return res.writeHead(202).end();

      if (msg.method === 'tools/call' && !authed) {
        return res
          .writeHead(401, {'content-type': 'application/json'})
          .end(JSON.stringify({error: 'token expired'}));
      }

      let result: unknown;

      if (msg.method === 'initialize') {
        result = {
          protocolVersion: '2025-06-18',
          capabilities: {tools: {}},
          serverInfo: {name: 'crm', version: '1'},
        };
      } else if (msg.method === 'tools/list') {
        result = {tools: [{name: 'list', inputSchema: {type: 'object'}}]};
      } else {
        result = {
          content: [{type: 'text', text: `ok-${msg.params?.arguments?.n}`}],
        };
      }

      res
        .writeHead(200, {'content-type': 'application/json'})
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const {globalFile, service} = setup();
    writeJson(globalFile, {mcpServers: {crm: {url}}});
    const [staleConn] = await service.connections();
    assert.ok(staleConn);

    const asked: unknown[] = [];

    const askApproval = async (gate: {action: unknown}) => {
      asked.push(gate.action);
      // Simulate the user completing OAuth on the card: server now accepts calls and reconnects with a fresh Connection.
      authed = true;
      await service.handle({type: 'mcp.save', name: 'crm', config: {url}});
      await service.start();

      return {approved: true};
    };

    const [a, b] = await Promise.all([
      callTool(
        staleConn,
        'list',
        {n: 1},
        new AbortController().signal,
        undefined,
        true,
        askApproval,
      ),
      callTool(
        staleConn,
        'list',
        {n: 2},
        new AbortController().signal,
        undefined,
        true,
        askApproval,
      ),
    ]);

    assert.equal(a.ok, true);
    assert.equal(a.output, 'ok-1');
    assert.equal(b.ok, true);
    assert.equal(b.output, 'ok-2');
    // Both parallel calls coalesced onto a single mcp.signIn approval card.
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0], {
      kind: 'app',
      proposal: {
        domain: 'mcp',
        request: {type: 'mcp.signIn', name: 'crm'},
      },
    });

    // A later call through the original (pre-sign-in) connection reference follows the replacement connection.
    const c = await callTool(
      staleConn,
      'list',
      {n: 3},
      new AbortController().signal,
      undefined,
      true,
      askApproval,
    );

    assert.equal(c.ok, true);
    assert.equal(c.output, 'ok-3');
    assert.equal(asked.length, 1);
  } finally {
    http.close();
  }
});

test('coalesced sign-in waiter exits immediately on abort, leader abort lets waiter re-prompt, and scopes isolate threads', async () => {
  let authed = false;

  const http = createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}') as {
        id?: number;
        method?: string;
        params?: {arguments?: {n?: number}};
      };

      if (msg.id === undefined) return res.writeHead(202).end();

      if (msg.method === 'tools/call' && !authed) {
        return res
          .writeHead(401, {'content-type': 'application/json'})
          .end(JSON.stringify({error: 'token expired'}));
      }

      let result: unknown;

      if (msg.method === 'initialize') {
        result = {
          protocolVersion: '2025-06-18',
          capabilities: {tools: {}},
          serverInfo: {name: 'crm', version: '1'},
        };
      } else if (msg.method === 'tools/list') {
        result = {tools: [{name: 'list', inputSchema: {type: 'object'}}]};
      } else {
        result = {
          content: [{type: 'text', text: `ok-${msg.params?.arguments?.n}`}],
        };
      }

      res
        .writeHead(200, {'content-type': 'application/json'})
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const {globalFile, service} = setup();
    writeJson(globalFile, {mcpServers: {crm: {url}}});
    const [conn] = await service.connections();
    assert.ok(conn);

    // 1. Waiter abort: Call 1 opens the card, Call 2 coalesces on the same thread scope and aborts;
    //    Call 2 exits immediately while Call 1 stays waiting.
    // 2. Cross-thread isolation: Thread B (different approvalScope) gets its own card instead of
    //    silently waiting on Thread A.
    // 3. Leader abort: Aborting Call 1 lets still-alive Call 3 (same thread scope) re-prompt and succeed.
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();
    const acB = new AbortController();

    let releaseA1!: (d: {approved: boolean; note?: string}) => void;
    let a1Opened!: () => void;
    const a1Ready = new Promise<void>(r => (a1Opened = r));
    let threadAPrompts = 0;

    const askThreadA = (ac: AbortController) => () => {
      threadAPrompts++;

      if (threadAPrompts === 1) {
        a1Opened();

        return new Promise<{approved: boolean; note?: string}>(resolve => {
          releaseA1 = resolve;
          ac.signal.addEventListener(
            'abort',
            () => resolve({approved: false, note: 'Cancelled'}),
            {once: true},
          );
        });
      }

      // Second prompt (after leader Call 1 aborted): user completes sign-in.
      return (async () => {
        authed = true;
        await service.handle({type: 'mcp.save', name: 'crm', config: {url}});
        await service.start();

        return {approved: true};
      })();
    };

    let threadBPrompts = 0;
    let bOpened!: () => void;
    const bReady = new Promise<void>(r => (bOpened = r));
    let releaseB!: (d: {approved: boolean; note?: string}) => void;

    const askThreadB = () => {
      threadBPrompts++;
      bOpened();

      return new Promise<{approved: boolean; note?: string}>(resolve => {
        releaseB = resolve;
      });
    };

    const call1 = callTool(
      conn,
      'list',
      {n: 1},
      ac1.signal,
      undefined,
      true,
      askThreadA(ac1),
      'thread-a',
    );

    await a1Ready;

    // Call 2 and Call 3 join Thread A's in-flight sign-in; Call B runs on Thread B.
    const call2 = callTool(
      conn,
      'list',
      {n: 2},
      ac2.signal,
      undefined,
      true,
      askThreadA(ac2),
      'thread-a',
    );

    const call3 = callTool(
      conn,
      'list',
      {n: 3},
      ac3.signal,
      undefined,
      true,
      askThreadA(ac3),
      'thread-a',
    );

    const callB = callTool(
      conn,
      'list',
      {n: 4},
      acB.signal,
      undefined,
      true,
      askThreadB,
      'thread-b',
    );

    // Thread B must show its own card without waiting on Thread A.
    await bReady;
    assert.equal(threadAPrompts, 1);
    assert.equal(threadBPrompts, 1);

    // Aborting waiter Call 2 resolves immediately without waiting for Call 1's card.
    ac2.abort();
    const res2 = await Promise.race([
      call2,
      new Promise<'HUNG'>(r => setTimeout(() => r('HUNG'), 200)),
    ]);

    assert.notEqual(res2, 'HUNG');
    assert.equal((res2 as {ok: boolean}).ok, false);

    // Aborting leader Call 1 lets still-alive waiter Call 3 re-prompt on Thread A and succeed.
    ac1.abort();
    const [res1, res3] = await Promise.all([call1, call3]);
    assert.equal(res1.ok, false);
    assert.equal(res3.ok, true);
    assert.equal(res3.output, 'ok-3');
    assert.equal(threadAPrompts, 2);

    // Thread B finishes cleanly once its card settles.
    releaseB({approved: true});
    const resB = await callB;
    assert.equal(resB.ok, true);
    assert.equal(resB.output, 'ok-4');
    void releaseA1;
  } finally {
    http.close();
  }
});

async function until(check: () => boolean) {
  const deadline = Date.now() + 5_000;

  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function oauthSetup(onOpen?: () => void, resourcePath?: string) {
  const oauth = await startOAuthServer({issuerParameter: true, resourcePath});
  after(() => oauth.close());
  const base = mkdtempSync(path.join(tmpdir(), 'loop-mcp-oauth-'));
  after(() => rmSync(base, {recursive: true, force: true}));
  const globalFile = path.join(base, 'home', 'mcp.json');
  const auth = new FileAuthStore(path.join(base, 'home', 'auth.json'));
  const callback = new ExternalOAuthCallback('http://127.0.0.1:1/callback');
  const opened: string[] = [];

  const service = new McpService({
    globalFile,
    auth,
    oauthCallback: callback,
    oauthBrokerUrl: null,
    secrets: {
      names: () => ['N8N_INSTANCE_URL', 'N8N_MCP_TOKEN'],
      get: name =>
        name === 'N8N_INSTANCE_URL'
          ? new URL(oauth.url).host
          : name === 'N8N_MCP_TOKEN'
            ? 'access-1'
            : undefined,
    },
    openUrl: url => {
      opened.push(url);
      onOpen?.();
    },
  });

  services.push(service);
  writeJson(globalFile, {mcpServers: {gated: {url: oauth.url}}});

  const finishInBrowser = async () => {
    await until(() => opened.length > 0);
    const state = new URL(opened.at(-1)!).searchParams.get('state')!;
    const iss = new URL(oauth.url).origin;
    const params = new URLSearchParams({state, code: 'code-1', iss});
    await until(() => callback.receive(params) !== null);
  };

  return {oauth, auth, globalFile, service, opened, finishInBrowser};
}

test('n8n setup waits for OAuth despite a saved token and forgets the grant on removal', async () => {
  const {service, oauth, auth, finishInBrowser} = await oauthSetup(
    undefined,
    '/mcp-server/http',
  );

  const entry = (await service.catalog({id: 'n8n'})).entries[0];
  assert.ok(entry?.tokenAuth);
  await service.handle({type: 'mcp.save', name: 'gated', config: entry.config});
  assert.equal(service.server('gated')?.state, 'needs-auth');
  assert.deepEqual(await service.connections(), []);
  const pending = service.signIn('gated');
  await finishInBrowser();
  await pending;
  assert.equal(service.server('gated')?.state, 'connected');
  assert.ok(isSignedIn(auth, authKey(oauth.url)));
  await service.handle({type: 'mcp.remove', name: 'gated'});
  assert.equal(auth.get(authKey(oauth.url)), undefined);
  await service.handle({
    type: 'mcp.save',
    name: 'gated',
    config: entry.tokenAuth.config,
  });

  assert.equal((await service.connections()).length, 1);
  assert.equal(oauth.registrations, 1);
});

test('removing an n8n OAuth server preserves a disabled alias’s grant', async () => {
  const {service, oauth, auth} = await oauthSetup(
    undefined,
    '/mcp-server/http',
  );

  const entry = service.catalogEntry('n8n');
  assert.ok(entry);
  await service.handle({type: 'mcp.save', name: 'gated', config: entry.config});
  await service.handle({
    type: 'mcp.save',
    name: 'alias',
    config: {url: oauth.url, disabled: true},
  });

  auth.set(authKey(oauth.url), '{}');
  await service.handle({type: 'mcp.remove', name: 'gated'});
  assert.equal(auth.get(authKey(oauth.url)), '{}');
});

const cancelGated = (service: McpService) =>
  service.handle({type: 'mcp.cancelSignIn', name: 'gated'});

test('cancelling a sign-in waiting for the browser returns the server to needs-auth without an error, and signing in again completes', async () => {
  const {oauth, auth, service, opened, finishInBrowser} = await oauthSetup();
  const signIn = service.signIn('gated');
  const rejected = assert.rejects(signIn, /cancelled/);
  await until(() => opened.length > 0);
  assert.equal(service.server('gated')?.state, 'authorizing');

  await cancelGated(service);
  await rejected;

  const view = service.server('gated');
  assert.equal(view?.state, 'needs-auth');
  assert.equal(view?.error, undefined);
  assert.equal(isSignedIn(auth, authKey(oauth.url)), false);

  const retry = service.signIn('gated');
  await until(() => opened.length > 1);
  await finishInBrowser();
  await retry;

  assert.equal(isSignedIn(auth, authKey(oauth.url)), true);
  assert.equal(service.server('gated')?.state, 'connected');
});

test('cancelling when no sign-in is running changes nothing', async () => {
  const {oauth, auth, globalFile, service} = await oauthSetup();
  const stored = () => ({
    auth: auth.get(authKey(oauth.url)),
    config: readFileSync(globalFile, 'utf8'),
  });

  const before = stored();
  await cancelGated(service);
  assert.deepEqual(stored(), before);
});

test('cancelling before the sign-in page opens saves nothing and never opens it, and signing in again completes', async () => {
  const {oauth, auth, service, opened, finishInBrowser} = await oauthSetup();
  const registration = oauth.hold('/register');
  const rejected = assert.rejects(service.signIn('gated'), /cancelled/);
  await registration.reached;

  await cancelGated(service);
  registration.release();
  await rejected;

  assert.equal(opened.length, 0);
  assert.deepEqual(JSON.parse(auth.get(authKey(oauth.url)) ?? '{}'), {
    needsSignIn: true,
  });

  assert.equal(service.server('gated')?.state, 'needs-auth');

  const retry = service.signIn('gated');
  await finishInBrowser();
  await retry;

  assert.equal(isSignedIn(auth, authKey(oauth.url)), true);
  assert.equal(service.server('gated')?.state, 'connected');
});

test('cancelling between the sign-in page opening and the wait for the browser ends the sign-in at once', async () => {
  const cancelNow: {run?: () => void} = {};
  const {service} = await oauthSetup(() => cancelNow.run?.());
  cancelNow.run = () => void cancelGated(service);

  await assert.rejects(service.signIn('gated'), /cancelled/);
  assert.equal(service.server('gated')?.state, 'needs-auth');
});

test('cancelling while a stored token is refreshed never opens the sign-in page', async () => {
  const {oauth, auth, service, opened} = await oauthSetup();
  auth.set(
    authKey(oauth.url),
    JSON.stringify({
      client: {client_id: 'client-0'},
      redirectUrl: 'http://127.0.0.1:1/callback',
      tokens: {
        access_token: 'stale',
        token_type: 'Bearer',
        refresh_token: 'refresh-0',
      },
    }),
  );

  const refresh = oauth.hold('/token');
  const rejected = assert.rejects(service.signIn('gated'), /cancelled/);
  await refresh.reached;

  await cancelGated(service);
  refresh.release();
  await rejected;

  assert.equal(opened.length, 0);
});

test('cancelling during the token exchange saves no tokens and never connects', async () => {
  const {oauth, auth, service, finishInBrowser} = await oauthSetup();
  const exchange = oauth.hold('/token');
  const rejected = assert.rejects(service.signIn('gated'), /cancelled/);
  await finishInBrowser();
  await exchange.reached;

  await cancelGated(service);
  exchange.release();
  await rejected;

  assert.equal(isSignedIn(auth, authKey(oauth.url)), false);
  assert.equal(oauth.authenticatedRequests, 0);
  assert.equal(service.server('gated')?.state, 'needs-auth');
});

test('signing in again stops the earlier attempt, so cancelling leaves neither able to save tokens or connect', async () => {
  const {oauth, auth, service, opened} = await oauthSetup();
  const registration = oauth.hold('/register');
  const earlier = assert.rejects(service.signIn('gated'), /cancelled/);
  await registration.reached;

  const later = assert.rejects(service.signIn('gated'), /cancelled/);
  await until(() => opened.length > 0);
  await cancelGated(service);
  await later;

  registration.release();
  await earlier;

  assert.equal(opened.length, 1);
  assert.equal(isSignedIn(auth, authKey(oauth.url)), false);
  assert.equal(oauth.authenticatedRequests, 0);
  assert.equal(service.server('gated')?.state, 'needs-auth');
});

test('the loopback callback refuses a sign-in that was cancelled', async () => {
  const callback = new OAuthCallbackServer();

  try {
    const {redirectUrl: redirect} = await callback.reserve();
    const closed = assert.rejects(
      callback.wait('other-state', 5_000),
      /cancelled/,
    );

    const controller = new AbortController();
    const waiting = assert.rejects(
      callback.wait('cancelled-state', 5_000, controller.signal),
      /cancelled/,
    );

    controller.abort();
    await waiting;
    assert.equal(
      (await fetch(`${redirect}?state=cancelled-state&code=x`)).status,
      404,
    );

    await assert.rejects(
      callback.wait('late-state', 5_000, AbortSignal.abort()),
      /cancelled/,
    );

    callback.close();
    await closed;
  } finally {
    callback.close();
  }
});

test("cancelling one server's sign-in leaves another server's sign-in able to finish", async () => {
  const first = await startOAuthServer({issuerParameter: true});
  const second = await startOAuthServer();
  after(() => Promise.all([first.close(), second.close()]));
  const base = mkdtempSync(path.join(tmpdir(), 'loop-mcp-oauth-'));
  after(() => rmSync(base, {recursive: true, force: true}));
  const globalFile = path.join(base, 'home', 'mcp.json');
  const opened: string[] = [];

  const service = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(base, 'home', 'auth.json')),
    oauthBrokerUrl: null,
    openUrl: url => void opened.push(url),
  });

  services.push(service);
  writeJson(globalFile, {
    mcpServers: {first: {url: first.url}, second: {url: second.url}},
  });

  const registration = first.hold('/register');
  const firstSignIn = service.signIn('first');
  await registration.reached;

  const secondCancelled = assert.rejects(service.signIn('second'), /cancelled/);
  await until(() => opened.length > 0);
  await service.handle({type: 'mcp.cancelSignIn', name: 'second'});
  await secondCancelled;

  registration.release();
  await until(() => opened.length > 1);
  const authorization = new URL(opened.at(-1)!).searchParams;
  const callback = new URL(authorization.get('redirect_uri')!);
  callback.searchParams.set('state', authorization.get('state')!);
  callback.searchParams.set('code', 'code-1');
  callback.searchParams.set('iss', new URL(first.url).origin);
  assert.equal((await fetch(callback)).status, 200);
  await firstSignIn;

  assert.equal(service.server('first')?.state, 'connected');
});

test("abortableFetch aborts on its own signal or the caller's, and passes the request through otherwise", async () => {
  const seen: AbortSignal[] = [];

  const base = ((_input: unknown, init?: RequestInit) => {
    assert.ok(init?.signal);
    seen.push(init.signal);

    return Promise.resolve(new Response('ok'));
  }) as typeof fetch;

  const own = new AbortController();
  const caller = new AbortController();
  const fetcher = abortableFetch(own.signal, base);

  const response = await fetcher('http://x', {method: 'POST'});
  assert.equal(await response.text(), 'ok');
  await fetcher('http://x', {signal: caller.signal});
  const [plain, withCaller] = seen;
  assert.ok(plain && withCaller);
  assert.deepEqual([plain.aborted, withCaller.aborted], [false, false]);

  caller.abort();
  assert.deepEqual([plain.aborted, withCaller.aborted], [false, true]);

  own.abort();
  assert.equal(plain.aborted, true);
});

test('OAuth sign-in rejects missing or mismatched RFC 9207 issuer', async () => {
  const oauth = await startOAuthServer({issuerParameter: true});
  after(() => oauth.close());
  const base = mkdtempSync(path.join(tmpdir(), 'loop-mcp-oauth-iss-'));
  after(() => rmSync(base, {recursive: true, force: true}));
  const globalFile = path.join(base, 'home', 'mcp.json');
  const opened: string[] = [];

  const service = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(base, 'home', 'auth.json')),
    oauthBrokerUrl: null,
    openUrl: url => void opened.push(url),
  });

  services.push(service);
  writeJson(globalFile, {mcpServers: {gated: {url: oauth.url}}});

  const completeCallback = async (iss?: string) => {
    const count = opened.length;
    await until(() => opened.length > count);
    const authorization = new URL(opened.at(-1)!).searchParams;
    const callback = new URL(authorization.get('redirect_uri')!);
    callback.searchParams.set('state', authorization.get('state')!);
    callback.searchParams.set('code', 'code-1');
    if (iss !== undefined) callback.searchParams.set('iss', iss);
    assert.equal((await fetch(callback)).status, 200);
  };

  // Missing iss must be rejected when the server advertises RFC 9207 support.
  const missingIss = assert.rejects(service.signIn('gated'), /issuer/i);
  await completeCallback();
  await missingIss;
  assert.notEqual(service.server('gated')?.state, 'connected');

  // Mismatched iss must also be rejected.
  const wrongIss = assert.rejects(service.signIn('gated'), /issuer/i);
  await completeCallback('https://attacker.example.com');
  await wrongIss;
  assert.notEqual(service.server('gated')?.state, 'connected');

  // Matching iss succeeds and connects.
  const issuer = new URL(oauth.url).origin;
  const matchingIss = service.signIn('gated');
  await completeCallback(issuer);
  await matchingIss;
  assert.equal(service.server('gated')?.state, 'connected');
});

test('Streamable HTTP falls back to SSEClientTransport for legacy SSE-only servers', async t => {
  let sseRes: import('node:http').ServerResponse | undefined;
  let postRejects = 0;

  const http = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'POST' && reqUrl.pathname === '/sse') {
      postRejects++;

      return res.writeHead(405).end('Method Not Allowed');
    }

    if (req.method === 'GET' && reqUrl.pathname === '/sse') {
      sseRes = res;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      res.write('event: endpoint\ndata: /messages\n\n');

      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/messages') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const msg = JSON.parse(body || '{}');
      res.writeHead(202).end();
      if (msg.id === undefined || !sseRes) return;

      let result: object;

      if (msg.method === 'initialize') {
        result = {
          protocolVersion: '2024-11-05',
          capabilities: {tools: {}},
          serverInfo: {name: 'legacy-sse', version: '1.0.0'},
        };
      } else if (msg.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'ping',
              inputSchema: {type: 'object'},
              annotations: {readOnlyHint: true},
            },
          ],
        };
      } else if (msg.method === 'tools/call') {
        result = {content: [{type: 'text', text: 'pong'}]};
      } else {
        return;
      }

      sseRes.write(
        `event: message\ndata: ${JSON.stringify({jsonrpc: '2.0', id: msg.id, result})}\n\n`,
      );

      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    sseRes?.end();
    http.closeAllConnections();
    http.close();
  });

  const {port} = http.address() as AddressInfo;
  const {globalFile, service} = setup();
  writeJson(globalFile, {
    mcpServers: {legacy: {url: `http://127.0.0.1:${port}/sse`}},
  });

  const [conn] = await service.connections();
  assert.ok(conn);
  assert.ok(postRejects > 0);
  assert.equal(conn.state, 'connected');
  assert.deepEqual(
    conn.tools.map(tool => tool.name),
    ['ping'],
  );

  const out = await callTool(conn, 'ping', {}, new AbortController().signal);
  assert.equal(out.ok, true);
  assert.equal(out.output, 'pong');
});
