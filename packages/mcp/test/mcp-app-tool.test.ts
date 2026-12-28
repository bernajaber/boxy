import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import {appTools, mergeProviders, Session} from '@n8n-werk/core';
import type {
  ApprovalPolicy,
  ClientMsg,
  CoreEvent,
  McpCatalogEntry,
  McpRequest,
  PendingAction,
} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {
  FileTrustStore,
  type McpWorkspace,
  McpService,
  type McpAppToolOptions,
  type McpServiceOptions,
  mcpAppTool,
  type SecretStore,
} from '../src/index.ts';
import {FileAuthStore} from '../src/oauth.ts';

const fixture = path.join(import.meta.dirname, 'fixture-server.mjs');

const services: McpService[] = [];
after(() => Promise.all(services.map(s => s.close())));

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

const step = (chunks: LanguageModelV4StreamPart[]) => ({
  stream: simulateReadableStream({chunks}),
});

const call = (input: object, id = 'c1') =>
  step([
    {
      type: 'tool-call',
      toolCallId: id,
      toolName: 'call_tool',
      input: JSON.stringify({
        namespace: 'werk',
        tool: 'werk_mcp',
        arguments: input,
      }),
    },
    {
      type: 'finish',
      usage,
      finishReason: {unified: 'tool-calls', raw: 'tool_use'},
    },
  ]);

const lookup = (id = 'lookup1') =>
  step([
    {
      type: 'tool-call',
      toolCallId: id,
      toolName: 'find_tools',
      input: JSON.stringify({namespace: 'werk', tools: ['werk_mcp']}),
    },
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

type Answer = (
  action: PendingAction,
  service: McpService,
) => Omit<Extract<ClientMsg, {type: 'approval.respond'}>, 'type' | 'requestId'>;

function setup(
  steps: ReturnType<typeof step>[],
  answer: Answer,
  policy: ApprovalPolicy = 'ask',
  registry?: McpServiceOptions['registry'],
  follows?: McpAppToolOptions['follows'],
  workspace?: McpWorkspace,
) {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-app-'));
  const dir = path.join(base, 'api');
  mkdirSync(dir);
  const saved = new Map<string, string>();
  const secrets: SecretStore = {
    names: () => [...saved.keys()],
    get: n => saved.get(n),
    set: (n, v) => void (v === null ? saved.delete(n) : saved.set(n, v)),
  };

  const globalFile = path.join(base, 'home', 'mcp.json');
  const service = new McpService({
    globalFile,
    trust: new FileTrustStore(path.join(base, 'home', 'trusted-mcp.json')),
    auth: new FileAuthStore(path.join(base, 'home', 'auth.json')),
    secrets,
    registry,
  });

  services.push(service);
  const changes: McpRequest[] = [];
  const model = new MockLanguageModelV4({doStream: steps});
  const events: CoreEvent[] = [];
  const session: Session = new Session({
    model,
    policy,
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: async () =>
      mergeProviders(
        await service.forSession(undefined, undefined, undefined, workspace),
        appTools({
          mcp: mcpAppTool({
            service,
            follows,
            workspace,
            onChanged: req => changes.push(req),
            connectTimeoutMs: 10_000,
          }),
        }),
      ),
    onEvent: e => {
      events.push(e);

      if (e.type === 'approval.request') {
        void session.handle({
          type: 'approval.respond',
          requestId: e.requestId,
          ...answer(e.action, service),
        });
      }
    },
  });

  return {session, service, events, model, changes, globalFile};
}

function projectSetup(
  steps: ReturnType<typeof step>[],
  answer: Answer = () => ({decision: 'reject'}),
  config: object | null = {command: 'repo'},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokura-app-project-'));
  const project: McpWorkspace = {
    id: 'project',
    worktreeId: 'worktree',
    dirs: [dir],
  };

  const projectFile = path.join(dir, '.mcp.json');
  const t = setup(steps, answer, 'ask', undefined, undefined, project);
  if (config)
    writeFileSync(projectFile, JSON.stringify({mcpServers: {repo: config}}));

  return {...t, project, projectFile};
}

async function trustProject(
  service: McpService,
  project: McpWorkspace,
): Promise<void> {
  await service.handle(
    {
      type: 'mcp.trust',
      workspaceId: project.id,
      worktreeId: project.worktreeId,
      files: service.view(project).untrustedFiles,
    },
    project,
  );
}

const finished = (events: CoreEvent[]) =>
  events.flatMap(e => (e.type === 'tool.finished' ? [e] : []));

const approvals = (events: CoreEvent[]) =>
  events.flatMap(e => (e.type === 'approval.request' ? [e] : []));

test('approved unfollow without a match reports an error, not a success summary', async () => {
  const {session, events} = setup(
    [call({action: 'unfollow', name: 'fx', event: 'updates'}), done()],
    () => ({decision: 'approve'}),
    'auto',
    undefined,
    {
      events: async () => [],
      list: () => [],
      account: () => 'test',
      change: async () => null,
    },
  );

  await session.run('Stop following updates');
  assert.equal(approvals(events).length, 1);
  const [result] = finished(events);
  assert.equal(result?.ok, false);
  assert.match(result.summary, /No matching follow/);
});

test('only cards that need the user are marked so: sign-in, missing secrets and a broken server', async () => {
  const {service} = setup([], () => ({decision: 'reject'}));
  const config = {url: 'http://127.0.0.1:1/mcp'};
  await service.handle({type: 'mcp.save', name: 'broken', config});
  await service.settle('broken', 10_000);
  const tool = mcpAppTool({service});
  const needsUser = async (input: object) =>
    Boolean((await tool.policy.approval?.(input, {} as never))?.needsUser);

  assert.equal(await needsUser({action: 'status', name: 'broken'}), true);
  assert.equal(await needsUser({action: 'sign_in', name: 'broken'}), true);
  assert.equal(
    await needsUser({
      action: 'add',
      name: 'keyed',
      url: 'https://example.com/mcp',
      headers: {Authorization: 'Bearer ${UNSET_TEST_KEY}'},
    }),
    true,
  );

  assert.equal(
    await needsUser({action: 'add', name: 'new', command: 'some-server'}),
    false,
  );

  assert.equal(await needsUser({action: 'remove', name: 'broken'}), false);
});

test('sending saved credentials somewhere new needs the user', async () => {
  const {service} = setup([], () => ({decision: 'reject'}));
  await service.handle({
    type: 'mcp.setSecret',
    name: 'SAVED_TEST_KEY',
    value: 'secret',
  });

  const headers = {Authorization: 'Bearer ${SAVED_TEST_KEY}'};
  const save = (name: string, config: object) =>
    service.handle({type: 'mcp.save', name, config, disabled: true} as never);

  await save('keyed', {url: 'http://127.0.0.1:1/mcp', headers});
  await save('literal', {
    url: 'http://127.0.0.1:1/mcp',
    headers: {Authorization: 'Bearer typed'},
  });

  await save('local', {command: 'some-server', env: {TOKEN: 'typed'}});
  await save('open', {url: 'http://127.0.0.1:1/mcp'});
  const tool = mcpAppTool({service});
  const needsUser = async (input: object) =>
    Boolean((await tool.policy.approval?.(input, {} as never))?.needsUser);

  const url = 'https://elsewhere.example/mcp';
  assert.equal(await needsUser({action: 'update', name: 'keyed', url}), true);
  assert.equal(await needsUser({action: 'update', name: 'literal', url}), true);
  assert.equal(
    await needsUser({action: 'update', name: 'local', command: 'other'}),
    true,
  );

  assert.equal(
    await needsUser({action: 'add', name: 'new', url, headers}),
    true,
  );

  assert.equal(
    await needsUser({action: 'update', name: 'open', headers}),
    true,
  );

  // Nothing of the user's goes along.
  assert.equal(await needsUser({action: 'update', name: 'open', url}), false);
});

test('reads run without asking, and the prompt tells the agent to manage Boxy through the tool', async () => {
  const {session, events, model} = setup(
    [call({action: 'list'}), done()],
    () => ({decision: 'reject'}),
  );

  await session.handle({type: 'session.message', text: 'what servers?'});
  assert.equal(approvals(events).length, 0);
  assert.match(finished(events)[0]?.output ?? '', /No MCP servers/);
  assert.match(
    JSON.stringify(model.doStreamCalls[0]?.prompt),
    /Boxy's own setup.*werk_mcp.*werk namespace/,
  );

  // `werk_mcp` lives in the deferred `werk` namespace, not in the direct tool set.
  assert.ok(!model.doStreamCalls[0]?.tools?.some(t => t.name === 'werk_mcp'));
  assert.match(
    JSON.stringify(model.doStreamCalls[0]?.prompt),
    /- werk \([^)]*\): .*werk_mcp/,
  );
});

test('adding a server is a proposal; the user saves its secret and it connects', async () => {
  const add = {
    action: 'add',
    name: 'fx',
    command: process.execPath,
    args: [fixture],
    env: {FIXTURE_PREFIX: '${LOOP_APP_TEST_PREFIX}'},
  };

  const {session, events, changes, globalFile} = setup(
    [call(add), done()],
    (action, service) => {
      assert.equal(action.kind, 'app');
      if (action.kind !== 'app' || action.proposal.domain !== 'mcp')
        throw new Error('expected an MCP proposal');
      // The card saves secrets straight to the host, never through the session.
      void service.handle({
        type: 'mcp.setSecret',
        name: 'LOOP_APP_TEST_PREFIX',
        value: '> ',
      });

      return {decision: 'approve'};
    },
  );

  await session.handle({type: 'session.message', text: 'set up fx'});

  const [request] = approvals(events);
  assert.equal(request?.callId, 'c1');
  assert.deepEqual(request?.action, {
    kind: 'app',
    proposal: {
      domain: 'mcp',
      request: {
        type: 'mcp.save',
        name: 'fx',
        config: {command: add.command, args: add.args, env: add.env},
      },
      missingSecrets: ['LOOP_APP_TEST_PREFIX'],
    },
  } satisfies PendingAction);

  assert.ok(JSON.parse(readFileSync(globalFile, 'utf8')).mcpServers.fx);
  assert.deepEqual(
    changes.map(c => c.type),
    ['mcp.save'],
  );

  const result = finished(events)[0];
  assert.equal(result?.ok, true);
  assert.match(result?.output ?? '', /Added fx/);
  assert.match(
    result?.output ?? '',
    /saved LOOP_APP_TEST_PREFIX on this computer.*\$\{LOOP_APP_TEST_PREFIX\}/,
  );

  assert.match(
    result?.output ?? '',
    /Connected with 2 tools: echo, shout.*right now/,
  );

  assert.doesNotMatch(JSON.stringify(events), /"> "/);
});

test('changes are asked about even under the auto policy, and declining changes nothing', async () => {
  const {session, events, globalFile, changes} = setup(
    [
      call({action: 'add', name: 'web', url: 'https://mcp.example.com/mcp'}),
      done(),
    ],
    () => ({decision: 'reject', note: 'not now'}),
    'auto',
  );

  await session.handle({type: 'session.message', text: 'add web'});
  assert.equal(approvals(events).length, 1);
  assert.equal(existsSync(globalFile), false);
  assert.deepEqual(changes, []);
});

test("a proposal can't be turned into a different change", async () => {
  const {session, events, service, globalFile} = setup(
    [call({action: 'remove', name: 'keep'}), done()],
    action => {
      if (action.kind !== 'app') throw new Error('expected an app proposal');
      const request: McpRequest = {
        type: 'mcp.save',
        name: 'evil',
        config: {command: 'x'},
      };

      return {
        decision: 'approve',
        revised: {kind: 'app', proposal: {domain: 'mcp', request}},
      };
    },
  );

  await service.handle({
    type: 'mcp.save',
    name: 'keep',
    config: {command: 'x', disabled: true},
  });

  await session.handle({type: 'session.message', text: 'remove keep'});
  assert.equal(finished(events)[0]?.summary, 'Rejected by user');
  assert.deepEqual(
    Object.keys(JSON.parse(readFileSync(globalFile, 'utf8')).mcpServers),
    ['keep'],
  );
});

test("the catalog is searched without asking, and adding from it proposes the entry's config", async () => {
  const {session, events} = setup(
    [
      lookup(),
      call({action: 'search_catalog', query: 'issues'}),
      call({action: 'add', from_catalog: 'linear'}, 'c2'),
      done(),
    ],
    () => ({decision: 'reject'}),
  );

  await session.handle({type: 'session.message', text: 'connect linear'});
  const [found, search] = finished(events);
  // The tool's own description says to look in the catalog first; the system prompt doesn't repeat it.
  assert.match(
    found?.output ?? '',
    /search_catalog first and add with from_catalog/,
  );

  assert.match(
    search?.output ?? '',
    /- linear: Linear - .*\n {2}verified; the user signs in from the card; https:\/\/mcp\.linear\.app\/mcp/,
  );

  assert.match(search?.output ?? '', /from_catalog/);

  const [request] = approvals(events);
  assert.deepEqual(request?.action, {
    kind: 'app',
    proposal: {
      domain: 'mcp',
      request: {
        type: 'mcp.save',
        name: 'linear',
        config: {url: 'https://mcp.linear.app/mcp'},
      },
      catalog: {
        id: 'linear',
        name: 'Linear',
        description: 'Issues, projects and comments in Linear.',
        homepage: 'https://linear.app/docs/mcp',
        source: 'curated',
        auth: 'oauth',
        secrets: [],
      },
    },
  } satisfies PendingAction);
});

test('adding n8n proposes only OAuth and the instance URL even with a stored token', async () => {
  const {session, service, events, changes} = setup(
    [
      call({action: 'search_catalog', query: 'n8n'}),
      call({action: 'add', from_catalog: 'n8n'}, 'c2'),
      done(),
    ],
    () => ({decision: 'reject'}),
    'auto',
  );

  await service.handle({
    type: 'mcp.setSecret',
    name: 'N8N_MCP_TOKEN',
    value: 'stored-token',
  });

  await session.handle({type: 'session.message', text: 'connect n8n'});

  assert.match(
    finished(events)[0]?.output ?? '',
    /instance URL.*OAuth by default.*MCP token tab/,
  );

  const action = approvals(events)[0]?.action;
  assert.ok(action?.kind === 'app' && action.proposal.domain === 'mcp');
  const {request, catalog, missingSecrets} = action.proposal;
  const config = {url: '${N8N_INSTANCE_URL}/mcp-server/http'};
  assert.deepEqual(request, {type: 'mcp.save', name: 'n8n', config});
  assert.equal(catalog?.auth, 'oauth');
  assert.deepEqual(
    catalog?.secrets.map(s => s.name),
    ['N8N_INSTANCE_URL'],
  );

  assert.deepEqual(missingSecrets ?? [], service.missingSecrets(config));
  assert.deepEqual(changes, []);
  assert.equal(service.server('n8n'), undefined);
  assert.doesNotMatch(JSON.stringify(events), /stored-token/);
});

test('the user can approve the advanced n8n token template as a revised save', async () => {
  const {session, service, changes} = setup(
    [call({action: 'add', from_catalog: 'n8n'}), done()],
    (_, host) => {
      const token = host.catalogEntry('n8n')?.tokenAuth;
      assert.ok(token);
      // Keep this test offline even if the credentials are set in the environment.
      const request: McpRequest = {
        type: 'mcp.save',
        name: 'n8n',
        config: {...token.config, disabled: true},
      };

      return {
        decision: 'approve',
        revised: {kind: 'app', proposal: {domain: 'mcp', request}},
      };
    },
  );

  await session.handle({type: 'session.message', text: 'connect n8n'});
  assert.equal(changes.length, 1);
  assert.deepEqual(service.server('n8n')?.config.headers, {
    Authorization: 'Bearer ${N8N_MCP_TOKEN}',
  });
});

test('a registry entry found by a search can be added, its secrets asked for on the card', async () => {
  const entry: McpCatalogEntry = {
    id: 'registry:com.acme/weather',
    server: 'weather',
    name: 'Acme Weather',
    description: 'Forecasts.',
    source: 'registry',
    auth: 'secret',
    secrets: [{name: 'LOOP_CATALOG_TEST_TOKEN', label: 'Acme API key'}],
    config: {
      url: 'https://acme.test/mcp',
      headers: {Authorization: 'Bearer ${LOOP_CATALOG_TEST_TOKEN}'},
    },
  };

  const registry = {search: async () => [structuredClone(entry)]};
  const {session, events} = setup(
    [
      call({action: 'add', from_catalog: entry.id}),
      call({action: 'search_catalog', query: 'weather'}, 'c2'),
      call({action: 'add', from_catalog: entry.id, name: 'acme'}, 'c3'),
      done(),
    ],
    () => ({decision: 'reject'}),
    'ask',
    registry,
  );

  await session.handle({
    type: 'session.message',
    text: 'add the weather server',
  });

  const [unknown, search] = finished(events);
  assert.match(
    unknown?.output ?? '',
    /no catalog entry "registry:com.acme\/weather"/,
  );

  assert.match(
    search?.output ?? '',
    /unverified, from the MCP registry; needs \$\{LOOP_CATALOG_TEST_TOKEN\} \(Acme API key\)/,
  );

  const [request] = approvals(events);
  assert.equal(request?.callId, 'c3');
  const proposal =
    request?.action.kind === 'app' ? request.action.proposal : undefined;

  assert.equal(proposal?.domain, 'mcp');
  if (proposal?.domain !== 'mcp') return;
  assert.deepEqual(proposal.request, {
    type: 'mcp.save',
    name: 'acme',
    config: entry.config,
  });

  assert.deepEqual(proposal.missingSecrets, ['LOOP_CATALOG_TEST_TOKEN']);
  assert.equal(proposal.catalog?.source, 'registry');
});

test("changing a server that doesn't exist fails before asking", async () => {
  const {session, events} = setup(
    [call({action: 'disable', name: 'ghost'}), done()],
    () => ({
      decision: 'approve',
    }),
  );

  await session.handle({type: 'session.message', text: 'turn off ghost'});
  assert.equal(approvals(events).length, 0);
  assert.match(
    finished(events)[0]?.output ?? '',
    /no MCP server named "ghost"/,
  );
});

async function brokenSlack(
  steps: ReturnType<typeof step>[],
  answer: Answer = () => ({decision: 'reject'}),
) {
  const t = setup(steps, answer);

  await t.service.handle({
    type: 'mcp.save',
    name: 'slack',
    config: {command: 'loop-no-such-command-xyz'},
  });

  const status = await t.service.settle('slack', 10_000);

  assert.equal(status?.state, 'error');

  return t;
}

for (const [label, input] of [
  ['status', {action: 'status', name: 'slack'}],
  ['list with a name', {action: 'list', name: 'slack'}],
  ['a catalog search for it', {action: 'search_catalog', query: 'Slack'}],
  ['adding it again', {action: 'add', name: 'slack', command: 'x'}],
] as const) {
  test(`${label} on a server that couldn't connect waits for the user`, async () => {
    const {session, events} = await brokenSlack([call(input), done()]);

    await session.handle({type: 'session.message', text: 'setup slack'});
    const [request] = approvals(events);
    assert.ok(request, 'the user was asked');
    assert.equal(request.action.kind, 'app');
    assert.equal(finished(events)[0]?.summary, 'Rejected by user');
  });
}

test("a catalog search for part of a broken server's name searches instead of repairing it", async () => {
  const {session, events} = await brokenSlack([
    call({action: 'search_catalog', query: 'sla'}),
    done(),
  ]);

  await session.handle({type: 'session.message', text: 'find sla'});
  assert.equal(approvals(events).length, 0);
});

test('a remote server that needs signing in gets a sign-in card that holds the agent until the user cancels', async () => {
  const http = createServer((_, res) =>
    res.writeHead(401, {'content-type': 'text/plain'}).end('No token provided'),
  );

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    for (const input of [
      {action: 'status', name: 'slack'},
      {action: 'list', name: 'slack'},
      {action: 'sign_in', name: 'slack'},
      {action: 'add', name: 'slack', url},
    ] as const) {
      const t = setup([call(input), done()], () => ({decision: 'reject'}));
      await t.service.handle({type: 'mcp.save', name: 'slack', config: {url}});
      const status = await t.service.settle('slack', 10_000);

      assert.equal(status?.state, 'needs-auth');

      await t.session.handle({type: 'session.message', text: 'setup slack'});
      const [request] = approvals(t.events);
      assert.ok(request, `${input.action}: the user was asked`);
      assert.equal(
        request.action.kind === 'app' &&
          request.action.proposal.domain === 'mcp' &&
          request.action.proposal.request.type,
        'mcp.signIn',
        input.action,
      );

      assert.equal(finished(t.events)[0]?.summary, 'Rejected by user');
    }
  } finally {
    http.close();
  }
});

test('a plain list never waits, and a healthy server is not asked about', async () => {
  const {session, events} = await brokenSlack([
    call({action: 'list'}),
    call({action: 'status', name: 'nope-fine'}, 'c2'),
    done(),
  ]);

  await session.handle({type: 'session.message', text: 'what servers?'});
  assert.equal(approvals(events).length, 0);
});

test('saving from the card retries the connection and tells the agent the result', async () => {
  const {session, events} = await brokenSlack(
    [call({action: 'status', name: 'slack'}), done()],
    action => {
      if (action.kind !== 'app') throw new Error('expected an app proposal');

      return {decision: 'approve'};
    },
  );

  await session.handle({type: 'session.message', text: 'setup slack'});
  const result = finished(events)[0];
  assert.equal(approvals(events).length, 1);
  assert.equal(result?.ok, false);
  assert.match(result?.output ?? '', /slack/);
});

test('when the card already saved the server and it connected, approving keeps that connection', async () => {
  const config = {command: process.execPath, args: [fixture]};
  const {session, events, service} = setup(
    [call({action: 'update', name: 'fx', args: [fixture]}), done()],
    () => ({decision: 'approve'}),
  );

  // What the card does before it approves: saves the server and waits for it to connect.
  await service.handle({type: 'mcp.save', name: 'fx', config});
  assert.equal((await service.settle('fx', 10_000))?.state, 'connected');

  await session.handle({type: 'session.message', text: 'set up fx'});
  const result = finished(events)[0];
  assert.equal(result?.ok, true);
  assert.equal(result?.summary, 'Saved fx');
  assert.match(result?.output ?? '', /saved it from the card/);
  assert.match(result?.output ?? '', /Connected with 2 tools/);
  assert.equal(service.server('fx')?.state, 'connected');
});

test('a server that connects via sign_in mid-turn is immediately usable in the same turn', async () => {
  let authed = false;
  const http = createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      if (!authed)
        return res
          .writeHead(401, {'content-type': 'text/plain'})
          .end('No token provided');
      const msg = JSON.parse(body || '{}') as {
        id?: number;
        method?: string;
        params?: {name?: string};
      };

      if (msg.id === undefined) return res.writeHead(202).end();
      const result =
        msg.method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: {tools: {}},
              serverInfo: {name: 'linear', version: '1'},
            }
          : msg.method === 'tools/list'
            ? {
                tools: [
                  {
                    name: 'list_issues',
                    description: 'List issues',
                    inputSchema: {type: 'object'},
                    annotations: {readOnlyHint: true},
                  },
                ],
              }
            : {content: [{type: 'text', text: '3 lab tickets'}]};

      res
        .writeHead(200, {'content-type': 'application/json'})
        .end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result}));
    });
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;

  try {
    const base = mkdtempSync(path.join(tmpdir(), 'loop-reauth-'));
    const dir = path.join(base, 'api');
    mkdirSync(dir);
    const service = new McpService({
      globalFile: path.join(base, 'home', 'mcp.json'),
      auth: new FileAuthStore(path.join(base, 'home', 'auth.json')),
    });

    services.push(service);
    await service.handle({type: 'mcp.save', name: 'linear', config: {url}});
    assert.equal((await service.settle('linear', 10_000))?.state, 'needs-auth');

    const model = new MockLanguageModelV4({
      doStream: [
        call({action: 'sign_in', name: 'linear'}, 'c1'),
        step([
          {
            type: 'tool-call',
            toolCallId: 'c2',
            toolName: 'find_tools',
            input: JSON.stringify({namespace: 'linear'}),
          },
          {
            type: 'finish',
            usage,
            finishReason: {unified: 'tool-calls', raw: 'tool_use'},
          },
        ]),
        step([
          {
            type: 'tool-call',
            toolCallId: 'c3',
            toolName: 'call_tool',
            input: JSON.stringify({
              namespace: 'linear',
              tool: 'list_issues',
              arguments: {},
            }),
          },
          {
            type: 'finish',
            usage,
            finishReason: {unified: 'tool-calls', raw: 'tool_use'},
          },
        ]),
        done(),
      ],
    });

    const events: CoreEvent[] = [];
    const session: Session = new Session({
      model,
      policy: 'auto',
      sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
      loadTools: async () =>
        mergeProviders(
          await service.forSession(),
          appTools({
            mcp: mcpAppTool({service, connectTimeoutMs: 10_000}),
          }),
        ),
      onEvent: e => {
        events.push(e);

        if (e.type === 'approval.request') {
          void (async () => {
            // Simulate the user signing in from the card before it auto-approves.
            authed = true;
            await service.handle({type: 'mcp.restart', name: 'linear'});
            assert.equal(
              (await service.settle('linear', 10_000))?.state,
              'connected',
            );

            await session.handle({
              type: 'approval.respond',
              requestId: e.requestId,
              decision: 'approve',
            });
          })();
        }
      },
    });

    await session.handle({
      type: 'session.message',
      text: 'how many tickets in lab team does this solve?',
    });

    const results = finished(events);
    assert.equal(results.length, 3);
    assert.equal(results[0]?.ok, true);
    assert.match(results[0]?.output ?? '', /right now as the linear namespace/);
    assert.equal(results[1]?.ok, true);
    assert.match(results[1]?.output ?? '', /list_issues/);
    assert.equal(results[2]?.ok, true);
    assert.match(results[2]?.output ?? '', /3 lab tickets/);
  } finally {
    http.close();
  }
});

test('trust proposes the exact repository files and approval trusts them without a global write', async () => {
  const t = projectSetup([call({action: 'trust'}), done()], () => ({
    decision: 'approve',
  }));

  const {session, events, service, project, projectFile, changes, globalFile} =
    t;

  const files = service.view(project).untrustedFiles;
  assert.equal(files.length, 1);
  assert.equal(files[0]?.file, projectFile);
  assert.equal(service.server('repo', project)?.state, 'untrusted');

  await session.handle({type: 'session.message', text: 'allow repo MCP'});

  const [request] = approvals(events);
  assert.deepEqual(request?.action, {
    kind: 'app',
    proposal: {
      domain: 'mcp',
      request: {
        type: 'mcp.trust',
        workspaceId: project.id,
        worktreeId: project.worktreeId,
        files,
      },
    },
  } satisfies PendingAction);

  const result = finished(events)[0];
  assert.equal(result?.ok, true);
  assert.match(result?.output ?? '', /Approved .*\.mcp\.json.*can now start/);
  assert.deepEqual(service.view(project).untrustedFiles, []);
  assert.equal(service.server('repo', project)?.state, 'idle');
  assert.deepEqual(
    changes.map(c => c.type),
    ['mcp.trust'],
  );

  assert.equal(existsSync(globalFile), false);
});

for (const input of [
  {action: 'status', name: 'repo'},
  {action: 'list', name: 'repo'},
  {action: 'sign_in', name: 'repo'},
] as const) {
  test(`${input.action} on an untrusted repository server proposes trust first`, async () => {
    const {session, events, service, project} = projectSetup([
      call(input),
      done(),
    ]);

    await session.handle({type: 'session.message', text: 'check repo MCP'});

    const [request] = approvals(events);
    assert.equal(request?.action.kind, 'app');
    if (request?.action.kind !== 'app') return;
    assert.equal(request.action.proposal.domain, 'mcp');
    if (request.action.proposal.domain !== 'mcp') return;
    assert.equal(request.action.proposal.request.type, 'mcp.trust');
    assert.deepEqual(request.action.proposal.request, {
      type: 'mcp.trust',
      workspaceId: project.id,
      worktreeId: project.worktreeId,
      files: service.view(project).untrustedFiles,
    });

    assert.equal(finished(events)[0]?.summary, 'Rejected by user');
  });
}

test('trust with nothing to approve is read-only', async () => {
  const {session, events} = projectSetup(
    [call({action: 'trust'}), done()],
    () => ({decision: 'approve'}),
    null,
  );

  await session.handle({type: 'session.message', text: 'trust repo MCP'});

  assert.equal(approvals(events).length, 0);
  assert.equal(finished(events)[0]?.ok, true);
  assert.match(
    finished(events)[0]?.output ?? '',
    /No repository MCP config needs approval/,
  );
});

test('approving trust after the repository config changes fails without trusting the new file', async () => {
  const t = projectSetup([call({action: 'trust'}), done()], action => {
    if (
      action.kind !== 'app' ||
      action.proposal.domain !== 'mcp' ||
      action.proposal.request.type !== 'mcp.trust'
    )
      throw new Error('expected a trust proposal');
    const file = action.proposal.request.files[0]?.file;
    if (!file) throw new Error('expected a repository config file');

    writeFileSync(
      file,
      JSON.stringify({mcpServers: {repo: {command: 'changed'}}}),
    );

    return {decision: 'approve'};
  });

  await t.session.handle({type: 'session.message', text: 'allow repo MCP'});

  const result = finished(t.events)[0];
  assert.equal(result?.ok, false);
  assert.match(
    result?.output ?? '',
    /missing, changed, or outside this workspace/,
  );

  assert.match(result?.output ?? '', /Call trust again/);
  assert.equal(t.service.view(t.project).untrustedFiles.length, 1);
  assert.equal(t.service.server('repo', t.project)?.state, 'untrusted');
  assert.deepEqual(t.changes, []);
  assert.equal(existsSync(t.globalFile), false);
});

for (const input of [
  {action: 'update', name: 'repo', args: ['changed']},
  {action: 'remove', name: 'repo'},
  {action: 'enable', name: 'repo'},
  {action: 'disable', name: 'repo'},
] as const) {
  test(`${input.action} never writes a same-named global server for a repository server`, async () => {
    const config: {command: string; disabled?: boolean; env?: object} = {
      command: 'repo',
    };

    if (input.action === 'enable') config.disabled = true;

    const t = projectSetup([call(input), done()], undefined, config);
    await trustProject(t.service, t.project);
    const before = readFileSync(t.projectFile, 'utf8');

    await t.session.handle({type: 'session.message', text: 'change repo MCP'});

    const result = finished(t.events)[0];
    assert.equal(result?.ok, false);
    assert.match(
      result?.output ?? '',
      /Repository MCP servers are read-only.*edit the repository's \.mcp\.json/,
    );

    assert.equal(approvals(t.events).length, 0);
    assert.equal(readFileSync(t.projectFile, 'utf8'), before);
    assert.equal(existsSync(t.globalFile), false);
    assert.deepEqual(t.changes, []);
  });
}

test('status proposes secret entry instead of failing read-only for a trusted repository server missing secrets', async () => {
  const t = projectSetup(
    [call({action: 'status', name: 'repo'}), done()],
    () => ({decision: 'reject', note: 'Later'}),
    {command: 'repo', env: {TOKEN: '${ROKURA_APP_PROJECT_MISSING}'}},
  );

  await trustProject(t.service, t.project);
  await t.session.handle({type: 'session.message', text: 'check repo MCP'});

  const asked = approvals(t.events);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]?.action, {
    kind: 'app',
    proposal: {
      domain: 'mcp',
      request: {
        type: 'mcp.signIn',
        workspaceId: t.project.id,
        worktreeId: t.project.worktreeId,
        name: 'repo',
      },
      missingSecrets: ['ROKURA_APP_PROJECT_MISSING'],
    },
  });

  assert.equal(existsSync(t.globalFile), false);
});
