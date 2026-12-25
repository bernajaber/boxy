import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {createServer, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';

import {McpService} from '../src/index.ts';
import {callTool} from '../src/manager.ts';
import {FileAuthStore} from '../src/oauth.ts';

interface Answer {
  res: ServerResponse;
  id: number;
}

/** A server with sessions whose `create` runs at once but answers only when the test says so. */
async function sessions(t: TestContext) {
  let session = 0;
  let waiting: ((answer: Answer) => void)[] = [];
  const state = {
    /** The status it refuses calls on the current session with. */
    refuse: undefined as 401 | 404 | undefined,
    created: 0,
    /** Resolves with the next `create` or `peek_slowly` that reached the server. */
    arrival: () => new Promise<Answer>(resolve => waiting.push(resolve)),
    reply({res, id}: Answer, text: string) {
      json(res, id, {content: [{type: 'text', text}]});
    },
  };

  const json = (
    res: ServerResponse,
    id: number,
    result: unknown,
    headers: Record<string, string> = {},
  ) =>
    res
      .writeHead(200, {'content-type': 'application/json', ...headers})
      .end(JSON.stringify({jsonrpc: '2.0', id, result}));

  const http = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const {id, method, params} = JSON.parse(body);
    if (id === undefined) return res.writeHead(202).end();

    if (method === 'initialize') {
      if (state.refuse === 404) state.refuse = undefined;

      return json(
        res,
        id,
        {
          protocolVersion: '2025-06-18',
          capabilities: {tools: {}},
          serverInfo: {name: 'tracker', version: '1'},
        },
        {'mcp-session-id': `s${++session}`},
      );
    }

    if (method === 'tools/list')
      return json(res, id, {
        tools: [
          {name: 'create', inputSchema: {type: 'object'}},
          {
            name: 'peek',
            inputSchema: {type: 'object'},
            annotations: {readOnlyHint: true},
          },
          {
            name: 'peek_slowly',
            inputSchema: {type: 'object'},
            annotations: {readOnlyHint: true},
          },
        ],
      });

    if (method !== 'tools/call') return res.writeHead(400).end();
    if (state.refuse) return res.writeHead(state.refuse).end('refused');
    if (params.name === 'peek') return state.reply({res, id}, 'peeked');
    if (params.name === 'create') state.created++;
    const next = waiting.shift();
    assert.ok(next, `unexpected ${params.name}`);
    next({res, id});
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const home = mkdtempSync(path.join(tmpdir(), 'loop-lost-answers-'));
  mkdirSync(home, {recursive: true});
  const globalFile = path.join(home, 'mcp.json');
  writeFileSync(globalFile, JSON.stringify({mcpServers: {tracker: {url}}}));
  const service = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(home, 'auth.json')),
    oauthBrokerUrl: null,
  });

  t.after(async () => {
    await service.close();
    http.closeAllConnections();
    http.close();
    waiting = [];
  });

  const [conn] = await service.connections();
  assert.ok(conn);

  const call = (
    tool: string,
    askApproval?: Parameters<typeof callTool>[6],
    signal = new AbortController().signal,
  ) =>
    callTool(conn, tool, {}, signal, undefined, undefined, askApproval).catch(
      (err: Error) => ({ok: false, output: err.message}),
    );

  return {state, service, conn, call};
}

const limit = {timeout: 20_000};

test(
  'a write waiting for its answer is not sent again when a parallel call gets a new session',
  limit,
  async t => {
    const {state, conn, call} = await sessions(t);
    const arrived = state.arrival();
    const write = call('create');
    const sent = await arrived;
    const first = conn.client;

    state.refuse = 404;
    assert.equal((await call('peek')).output, 'peeked');
    assert.notEqual(conn.client, first);

    state.reply(sent, 'issue 1');
    assert.deepEqual(
      {output: (await write).output, created: state.created},
      {output: 'issue 1', created: 1},
    );
  },
);

test('the same holds for calls the host makes itself', limit, async t => {
  const {state, service} = await sessions(t);
  const arrived = state.arrival();
  const write = service.callToolRaw('tracker', 'create', {});
  const sent = await arrived;

  state.refuse = 404;
  assert.equal(
    (await service.callToolRaw('tracker', 'peek', {})).text,
    'peeked',
  );

  state.reply(sent, 'issue 1');
  assert.deepEqual(
    {text: (await write).text, created: state.created},
    {text: 'issue 1', created: 1},
  );
});

test(
  'a write waiting for its answer is not sent again when a parallel call loses the sign-in',
  limit,
  async t => {
    const {state, service, call} = await sessions(t);
    const arrived = state.arrival();
    let asked = 0;

    const signIn = async () => {
      asked++;
      state.refuse = undefined;
      await service.handle({type: 'mcp.restart', name: 'tracker'});
      await service.start();

      return {approved: true};
    };

    const write = call('create', signIn);
    const sent = await arrived;

    state.refuse = 401;
    assert.equal((await call('peek', signIn)).output, 'peeked');

    state.reply(sent, 'issue 1');
    assert.deepEqual(
      {output: (await write).output, created: state.created, asked},
      {output: 'issue 1', created: 1, asked: 1},
    );
  },
);

for (const raw of [false, true])
  test(
    `a write that failed by itself is not sent again on a session a parallel call opened (${raw ? 'host' : 'agent'})`,
    limit,
    async t => {
      const {state, service, call} = await sessions(t);
      const arrived = state.arrival();
      const write = raw
        ? service.callToolRaw('tracker', 'create', {})
        : call('create');

      const sent = await arrived;

      state.refuse = 404;
      await call('peek');
      sent.res.writeHead(500).end('broke after saving');

      assert.equal((await write).ok, false);
      assert.equal(state.created, 1);
    },
  );

test(
  'a read that failed by itself is sent again on the new session',
  limit,
  async t => {
    const {state, call} = await sessions(t);
    const arrived = state.arrival();
    const read = call('peek_slowly');
    const sent = await arrived;

    state.refuse = 404;
    await call('peek');
    const again = state.arrival();
    sent.res.writeHead(500).end('broke');
    state.reply(await again, 'slow peek');
    assert.equal((await read).output, 'slow peek');
  },
);

test(
  'a replaced client closes once its calls are answered, and at once when the service closes',
  limit,
  async t => {
    const {state, service, conn, call} = await sessions(t);
    const first = conn.client!;
    let arrived = state.arrival();
    const write = call('create');
    const sent = await arrived;
    state.refuse = 404;
    await call('peek');
    assert.ok(first.transport, 'open while its write runs');

    const closed = new Promise<void>(resolve => (first.onclose = resolve));
    state.reply(sent, 'issue 1');
    await write;
    await closed;

    arrived = state.arrival();
    const cut = call('create');
    await arrived;
    state.refuse = 404;
    await call('peek');
    await service.close();
    assert.match((await cut).output, /may have run/);
  },
);

test(
  "a call says the answer is lost when the server's stream breaks before it",
  limit,
  async t => {
    const {state, conn, call} = await sessions(t);

    for (const end of ['destroy', 'end'] as const) {
      const arrived = state.arrival();
      const write = call('create');
      const {res} = await arrived;
      res.writeHead(200, {'content-type': 'text/event-stream'});
      await new Promise(flushed => res.write(': working\n\n', flushed));
      if (end === 'destroy') res.socket?.destroy();
      else res.end();

      const result = await write;
      assert.equal(result.ok, false);
      assert.match(result.output, /may have run/);
    }

    assert.equal(state.created, 2);
    assert.equal(conn.state, 'connected');
  },
);

test(
  'an answer on a stream still arrives, also when progress comes first',
  limit,
  async t => {
    const {state, call} = await sessions(t);
    const arrived = state.arrival();
    const write = call('create');
    const {res, id} = await arrived;
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write(': working\n\n');
    res.end(
      `data: ${JSON.stringify({jsonrpc: '2.0', id, result: {content: [{type: 'text', text: 'streamed'}]}})}\n\n`,
    );

    assert.equal((await write).output, 'streamed');
  },
);
