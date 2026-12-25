import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';

import {catalogTools, type ToolProvider} from '@n8n-werk/core';

import {McpService} from '../src/index.ts';
import {FileAuthStore} from '../src/oauth.ts';
import {FileTrustStore} from '../src/trust.ts';

/** A wait no test sits out: a session that waits for a hung server runs into the test's own limit instead. */
const FOREVER_MS = 2 ** 31 - 1;
const LIMIT = {timeout: 20_000};

/** A remote server with one tool, `echo`, that holds back its answers until told how to give them. */
async function hungServer(t: TestContext) {
  const held: (() => void)[] = [];
  let mode: 'hang' | 'ok' | 'refuse' = 'hang';

  let asked = () => {};

  const http = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const reply = () => {
        if (mode === 'refuse') return res.writeHead(500).end('broken');
        if (req.method !== 'POST') return res.writeHead(405).end();
        const {id, method} = JSON.parse(body);
        if (id === undefined) return res.writeHead(202).end();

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

        const result = results[method];
        res.writeHead(200, {'content-type': 'application/json'}).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            ...(result
              ? {result}
              : {error: {code: -32601, message: 'Method not found'}}),
          }),
        );
      };

      if (mode !== 'hang') return reply();
      held.push(reply);
      asked();
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));

  t.after(() => {
    http.closeAllConnections();
    http.close();
  });

  const base = mkdtempSync(path.join(tmpdir(), 'loop-slow-mcp-'));
  const globalFile = path.join(base, 'mcp.json');
  const {port} = http.address() as AddressInfo;
  const configure = (disabled: boolean) =>
    writeFileSync(
      globalFile,
      JSON.stringify({
        mcpServers: {slow: {url: `http://127.0.0.1:${port}/mcp`, disabled}},
      }),
    );

  configure(false);

  const service = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(base, 'auth.json')),
    trust: new FileTrustStore(path.join(base, 'trusted.json')),
    oauthBrokerUrl: null,
  });

  t.after(() => service.close());

  return {
    service,
    configure,
    /** Resolves once a request hangs. */
    hanging: () =>
      held.length
        ? Promise.resolve()
        : new Promise<void>(resolve => (asked = resolve)),
    become(next: typeof mode) {
      mode = next;
      if (next !== 'hang') for (const reply of held.splice(0)) reply();
    },
  };
}

const told = (session: ToolProvider) => session.sections?.[0]?.context ?? '';

test('only the first session waits for a server that hangs', LIMIT, async t => {
  const {service} = await hungServer(t);
  assert.match(
    told(await service.forSession(undefined, 1)),
    /slow: connecting/,
  );

  assert.match(
    told(await service.forSession(undefined, FOREVER_MS)),
    /slow: connecting/,
  );
});

test(
  'a session that waits for nothing leaves the next one its wait',
  LIMIT,
  async t => {
    const {service, hanging, become} = await hungServer(t);
    await service.forSession(undefined, 0);
    const session = service.forSession(undefined, FOREVER_MS);
    await hanging();
    become('ok');
    assert.match(told(await session), /slow: connected/);
  },
);

test(
  'a server that hung is waited for again once it has connected',
  LIMIT,
  async t => {
    const {service, configure, hanging, become} = await hungServer(t);
    await service.forSession(undefined, 1);
    become('ok');
    await service.connections();
    assert.match(told(await service.forSession()), /slow: connected/);

    // A new connection of the same launch, without a request from the user.
    configure(true);
    await service.forSession();
    become('hang');
    configure(false);
    const session = service.forSession(undefined, FOREVER_MS);
    await hanging();
    become('ok');
    assert.match(told(await session), /slow: connected/);
  },
);

test('a server the user restarts is waited for again', LIMIT, async t => {
  const {service, become} = await hungServer(t);
  await service.forSession(undefined, 1);
  become('ok');
  await service.handle({type: 'mcp.restart', name: 'slow'});
  assert.match(
    told(await service.forSession(undefined, FOREVER_MS)),
    /slow: connected/,
  );
});

test(
  'a restart while a session waits does not count as a hung server',
  LIMIT,
  async t => {
    const {service, hanging, become} = await hungServer(t);
    const waiting = service.forSession(undefined, FOREVER_MS);
    await hanging();
    await service.handle({type: 'mcp.restart', name: 'slow'});
    become('ok');
    await waiting;
    assert.match(
      told(await service.forSession(undefined, FOREVER_MS)),
      /slow: connected/,
    );
  },
);

test(
  'a server repaired after it hung and failed works in the next session',
  LIMIT,
  async t => {
    const {service, become} = await hungServer(t);
    await service.forSession(undefined, 1);
    become('refuse');
    await service.connections();
    assert.equal(service.server('slow')?.state, 'error');

    become('ok');
    const session = await service.forSession(undefined, FOREVER_MS);
    assert.doesNotMatch(told(session), /couldn't start/);
    const {call_tool: call} = catalogTools(
      session.deferred ?? [],
      session.liveDeferred,
    );

    const {output} = await call!.run(
      {namespace: 'slow', tool: 'echo', arguments: {}},
      {
        sandbox: null as never,
        signal: AbortSignal.timeout(20_000),
        onOutput: () => {},
      },
    );

    assert.match(output, /done/);
  },
);
