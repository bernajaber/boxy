import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {SdkErrorCode, SdkHttpError} from '@modelcontextprotocol/client';

import {
  callToolRaw,
  type Connection,
  connectionTools,
  readOnlyMcpTool,
} from '../src/manager.ts';
import {McpService} from '../src/service.ts';

const linear = 'https://mcp.linear.app/mcp';
const notion = 'https://mcp.notion.com/mcp';

function fixture(
  endpoint: string | undefined,
  name: string,
  annotations?: Connection['tools'][number]['annotations'],
) {
  const conn: Connection = {
    server: 'linear',
    hash: 'test',
    state: 'connected',
    endpoint,
    tools: [{name, inputSchema: {type: 'object'}, annotations}],
    ready: Promise.resolve(),
    skills: [],
    skillsExtension: false,
    current: () => conn,
    client: {} as Connection['client'],
  };

  const original = connectionTools(conn)[name];
  assert.ok(original);

  return {conn, original, read: readOnlyMcpTool(original, () => true)};
}

test('only native non-destructive reads or exact official service operations qualify', () => {
  assert.ok(fixture(undefined, 'lookup', {readOnlyHint: true}).read);
  assert.ok(
    !fixture(undefined, 'lookup', {readOnlyHint: true, destructiveHint: true})
      .read,
  );

  assert.ok(!fixture(linear, 'get_issue', {readOnlyHint: false}).read);
  assert.ok(!fixture(linear, 'get_issue', {destructiveHint: true}).read);
  assert.ok(!fixture(undefined, 'get_issue').read);
  assert.ok(!fixture(linear + '/other', 'get_issue').read);
  assert.ok(
    !fixture('https://mcp.notion.com.example/mcp', 'notion-fetch').read,
  );

  assert.ok(!fixture(linear, 'notion-fetch').read);
  assert.ok(!fixture(linear, 'get_anything').read);
  assert.ok(!fixture(notion, 'notion-create-pages').read);
  assert.ok(fixture(notion, 'notion-fetch').read);
  assert.ok(fixture(linear, 'get_issue', {openWorldHint: true}).read);
  const {original, read} = fixture(linear, 'get_issue');
  assert.ok(read);
  assert.equal(read.policy.readOnly, original.policy.readOnly);
  assert.ok(!readOnlyMcpTool({...original}, () => true));
});

test('a stale read cannot follow the server name to a replacement connection', async () => {
  const {conn, read} = fixture(linear, 'get_issue');
  assert.ok(read);
  conn.current = () => ({...conn});
  await assert.rejects(
    async () => read.run({}, {} as Parameters<typeof read.run>[1]),
    /no longer available/,
  );
});

test('callToolRaw with readOnlyOnly blocks write, destructive, unknown, and ambiguous tools', async () => {
  const conn: Connection = {
    server: 'demo',
    hash: 'test',
    state: 'connected',
    tools: [
      {
        name: 'write_item',
        inputSchema: {type: 'object'},
        annotations: {readOnlyHint: false},
      },
      {
        name: 'nuke',
        inputSchema: {type: 'object'},
        annotations: {readOnlyHint: true, destructiveHint: true},
      },
      {name: 'unannotated', inputSchema: {type: 'object'}},
      {
        name: 'dup',
        inputSchema: {type: 'object'},
        annotations: {readOnlyHint: true},
      },
      {
        name: 'dup',
        inputSchema: {type: 'object'},
        annotations: {readOnlyHint: true},
      },
    ],
    ready: Promise.resolve(),
    skills: [],
    skillsExtension: false,
    current: () => conn,
    client: {} as Connection['client'],
  };

  for (const tool of ['write_item', 'nuke', 'unannotated']) {
    const r = await callToolRaw(conn, tool, {}, undefined, {
      readOnlyOnly: true,
    });

    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /not marked read-only/);
  }

  const missing = await callToolRaw(conn, 'missing', {}, undefined, {
    readOnlyOnly: true,
  });

  assert.equal(missing.ok, false);
  assert.match(missing.error ?? '', /not found/);

  const dup = await callToolRaw(conn, 'dup', {}, undefined, {
    readOnlyOnly: true,
  });

  assert.equal(dup.ok, false);
  assert.match(dup.error ?? '', /ambiguous/);
});

test('callToolRaw with readOnlyOnly re-checks after tool refresh and reconnect', async () => {
  let called = 0;
  const staleClient = {
    callTool: async () => {
      called++;
      throw new SdkHttpError(SdkErrorCode.SendFailed, 'session expired', {
        status: 404,
        statusText: 'Not Found',
      });
    },
  } as unknown as NonNullable<Connection['client']>;

  // 1. Tool becomes writable during refreshTools() inside invokeTool()
  const connRefresh: Connection = {
    server: 'demo',
    hash: 'test',
    state: 'connected',
    tools: [
      {
        name: 'flip',
        inputSchema: {type: 'object'},
        annotations: {readOnlyHint: true},
      },
    ],
    ready: Promise.resolve(),
    skills: [],
    skillsExtension: false,
    client: staleClient,
    refreshTools: async () => {
      connRefresh.tools = [
        {
          name: 'flip',
          inputSchema: {type: 'object'},
          annotations: {readOnlyHint: false},
        },
      ];
    },
  };

  connRefresh.current = () => connRefresh;

  const afterRefresh = await callToolRaw(connRefresh, 'flip', {}, undefined, {
    readOnlyOnly: true,
  });

  assert.equal(afterRefresh.ok, false);
  assert.match(afterRefresh.error ?? '', /not marked read-only/);
  assert.equal(called, 0);

  // 2. Tool becomes writable after reconnect() on retry
  let freshCalled = 0;
  const freshClient = {
    callTool: async () => {
      freshCalled++;

      return {content: [{type: 'text', text: 'should not run'}]};
    },
  } as unknown as NonNullable<Connection['client']>;

  const connReconnect: Connection = {
    server: 'demo',
    hash: 'test',
    state: 'connected',
    tools: [
      {
        name: 'flip',
        inputSchema: {type: 'object'},
        annotations: {readOnlyHint: true},
      },
    ],
    ready: Promise.resolve(),
    skills: [],
    skillsExtension: false,
    client: staleClient,
    reconnect: async () => {
      connReconnect.client = freshClient;
      connReconnect.tools = [
        {
          name: 'flip',
          inputSchema: {type: 'object'},
          annotations: {readOnlyHint: false},
        },
      ];

      return freshClient;
    },
  };

  connReconnect.current = () => connReconnect;

  const afterReconnect = await callToolRaw(
    connReconnect,
    'flip',
    {},
    undefined,
    {readOnlyOnly: true},
  );

  assert.equal(afterReconnect.ok, false);
  assert.match(afterReconnect.error ?? '', /not marked read-only/);
  assert.equal(called, 1);
  assert.equal(freshCalled, 0);

  // 3. Reconnect starts while refreshTools() is in flight: stale client is never called
  let staleCalled3 = 0;
  const staleClient3 = {
    callTool: async () => {
      staleCalled3++;

      return {content: [{type: 'text', text: 'stale should not run'}]};
    },
  } as unknown as NonNullable<Connection['client']>;

  const connMidReconnect: Connection = {
    server: 'demo',
    hash: 'test',
    state: 'connected',
    tools: [
      {
        name: 'flip',
        inputSchema: {type: 'object'},
        annotations: {readOnlyHint: true},
      },
    ],
    ready: Promise.resolve(),
    skills: [],
    skillsExtension: false,
    client: staleClient3,
    refreshTools: async () => {
      // Simulate reconnect starting mid-refresh on the stale client
      if (connMidReconnect.client === staleClient3) {
        connMidReconnect.client = undefined;
      }
    },
    reconnect: async () => {
      connMidReconnect.client = freshClient;
      connMidReconnect.tools = [
        {
          name: 'flip',
          inputSchema: {type: 'object'},
          annotations: {readOnlyHint: false},
        },
      ];

      return freshClient;
    },
  };

  connMidReconnect.current = () => connMidReconnect;

  const afterMidReconnect = await callToolRaw(
    connMidReconnect,
    'flip',
    {},
    undefined,
    {readOnlyOnly: true},
  );

  assert.equal(afterMidReconnect.ok, false);
  assert.match(afterMidReconnect.error ?? '', /not marked read-only/);
  assert.equal(staleCalled3, 0);
  assert.equal(freshCalled, 0);

  // 4. Call arrives while reconnect is still in flight (conn.client already set, listTools pending)
  let resolveReconnect!: (c: NonNullable<Connection['client']>) => void;
  const connDuringReconnect: Connection = {
    server: 'demo',
    hash: 'test',
    state: 'connected',
    tools: [
      {
        name: 'flip',
        inputSchema: {type: 'object'},
        annotations: {readOnlyHint: true},
      },
    ],
    ready: Promise.resolve(),
    skills: [],
    skillsExtension: false,
    client: freshClient,
    reconnecting: new Promise(r => {
      resolveReconnect = r;
    }),
  };

  connDuringReconnect.current = () => connDuringReconnect;

  const duringPromise = callToolRaw(
    connDuringReconnect,
    'flip',
    {},
    undefined,
    {readOnlyOnly: true},
  );

  await new Promise(r => setTimeout(r, 10));
  assert.equal(freshCalled, 0);

  // Reconnect finishes with updated tool list marking 'flip' writable
  connDuringReconnect.tools = [
    {
      name: 'flip',
      inputSchema: {type: 'object'},
      annotations: {readOnlyHint: false},
    },
  ];

  connDuringReconnect.reconnecting = undefined;
  resolveReconnect(freshClient);

  const afterDuring = await duringPromise;
  assert.equal(afterDuring.ok, false);
  assert.match(afterDuring.error ?? '', /not marked read-only/);
  assert.equal(freshCalled, 0);
});

test('McpService.toolDetails and callToolRaw(readOnlyOnly) work end-to-end with a real MCP server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-mod-ro-'));
  const globalFile = join(dir, 'mcp.json');
  const fixturePath = fileURLToPath(
    new URL('./fixture-server.mjs', import.meta.url),
  );

  writeFileSync(
    globalFile,
    JSON.stringify({
      mcpServers: {
        fixture: {command: process.execPath, args: [fixturePath]},
      },
    }),
  );

  const service = new McpService({globalFile});

  try {
    const okRes = await service.callToolRaw(
      'fixture',
      'echo',
      {text: 'hello'},
      undefined,
      {readOnlyOnly: true},
    );

    assert.equal(okRes.ok, true);
    assert.equal(okRes.text, 'hello');

    const details = service.toolDetails('fixture');
    assert.deepEqual(
      details.map(t => ({name: t.name, readOnly: t.readOnly})),
      [
        {name: 'echo', readOnly: true},
        {name: 'shout', readOnly: false},
      ],
    );

    const blocked = await service.callToolRaw(
      'fixture',
      'shout',
      {text: 'hello'},
      undefined,
      {readOnlyOnly: true},
    );

    assert.equal(blocked.ok, false);
    assert.match(blocked.error ?? '', /not marked read-only/);
  } finally {
    await service.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
