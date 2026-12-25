import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';

import {McpService} from '../src/index.ts';
import {callTool, runWithConnectionClient} from '../src/manager.ts';
import {FileAuthStore} from '../src/oauth.ts';

/** A connection to a server that lost its session and never answers when it's asked for a new one. */
async function lostConnection(t: TestContext) {
  let connects = 0;
  let calls = 0;
  let reconnecting!: () => void;
  const reconnect = new Promise<void>(r => (reconnecting = r));
  const http = createServer((req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body) as {id?: number; method?: string};
      if (msg.id === undefined) return res.writeHead(202).end();

      if (msg.method === 'initialize' && ++connects === 2)
        return reconnecting();

      if (msg.method === 'tools/call') {
        calls++;

        return res.writeHead(404).end('Session not found');
      }

      const result =
        msg.method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: {tools: {}},
              serverInfo: {name: 's', version: '1'},
            }
          : {tools: [{name: 'ping', inputSchema: {type: 'object'}}]};

      res
        .writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': 'first',
        })
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-stop-'));
  const globalFile = path.join(dir, 'mcp.json');
  const {port} = http.address() as AddressInfo;
  writeFileSync(
    globalFile,
    JSON.stringify({mcpServers: {s: {url: `http://127.0.0.1:${port}/mcp`}}}),
  );

  const service = new McpService({
    globalFile,
    auth: new FileAuthStore(path.join(dir, 'auth.json')),
    oauthBrokerUrl: null,
  });

  t.after(async () => {
    http.closeAllConnections();
    http.close();
    await service.close();
    rmSync(dir, {recursive: true, force: true});
  });

  const [conn] = await service.connections();
  assert.ok(conn);

  return {conn, reconnect, calls: () => calls};
}

type Lost = Awaited<ReturnType<typeof lostConnection>>['conn'];

const REQUESTS = {
  'a tool call': (conn: Lost, signal: AbortSignal) =>
    callTool(conn, 'ping', {}, signal),
  'a skill request': (conn: Lost, signal: AbortSignal) =>
    runWithConnectionClient(conn, {signal}, client =>
      client.callTool({name: 'ping', arguments: {}}, {signal}),
    ),
};

for (const [what, request] of Object.entries(REQUESTS))
  test(`Stop ends ${what} that waits for a lost server to reconnect, also one another call started`, async t => {
    const {conn, reconnect, calls} = await lostConnection(t);
    const first = new AbortController();
    const second = new AbortController();
    const starts = request(conn, first.signal);
    await reconnect;
    const joins = request(conn, second.signal);

    second.abort(new Error('stopped'));
    await assert.rejects(joins, /stopped/);
    assert.ok(conn.reconnecting, 'the reconnect goes on for other calls');
    first.abort(new Error('stopped'));
    await assert.rejects(starts, /stopped/);
    assert.equal(calls(), 1);
  });
