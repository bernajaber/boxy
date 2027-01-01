import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer, type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {CoreEvent, UsageRecord} from '@n8n-werk/protocol';
import {unzipSync} from 'fflate';

const token = 'fixture-secret-729c33';
const lookup = {lookup: {access: 'read', required: true}};
const done = {say: 'Finished.', usage: {input: 53, output: 7}};
const call = (tool: string) => ({
  tools: [
    {name: 'call_tool', args: {namespace: 'fixture', tool, arguments: {}}},
  ],
  usage: {input: 31, output: 4},
});

async function listen(t: TestContext, server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  return `http://127.0.0.1:${address.port}`;
}

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'loop-ephemeral-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const data = join(home, '.n8n-loop');
  const work = join(home, 'work');
  mkdirSync(data);
  mkdirSync(work);
  const modelPath = new URL(
    '../../../.agents/skills/verify-werk/fake-model/server.mjs',
    import.meta.url,
  );

  const {createFakeModel} = (await import(modelPath.href)) as {
    createFakeModel(opts?: {models?: string[]}): Server;
  };

  const fake = createFakeModel({models: ['vertex/claude-opus-5-5']});
  const requests: string[] = [];

  // Capture complete model inputs, not just the fake's truncated last message.
  fake.prependListener('request', req => {
    if (!req.url?.endsWith('/chat/completions')) return;
    let body = '';

    req.on('data', chunk => {
      body += chunk;
    });

    req.on('end', () => requests.push(JSON.stringify(req.headers) + body));
  });

  const model = await listen(t, fake);
  const calls: string[] = [];
  const paths: string[] = [];
  const auth: (string | undefined)[] = [];
  const closed: string[] = [];
  const http = createServer(async (req, res) => {
    paths.push(req.url ?? '');
    auth.push(req.headers.authorization);

    if (req.url === '/broken') {
      res.writeHead(500).end(`Unavailable: ${req.headers.authorization}`);

      return;
    }

    if (req.method === 'DELETE')
      closed.push(String(req.headers['mcp-session-id']));

    if (req.method !== 'POST') {
      res.writeHead(405).end();

      return;
    }

    let body = '';
    for await (const chunk of req) body += chunk;
    const {id, method, params} = JSON.parse(body);

    if (id == null) {
      res.writeHead(202).end();

      return;
    }

    let result = {};

    if (method === 'initialize') {
      res.setHeader('mcp-session-id', 'run-fixture');
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: {tools: {}},
        serverInfo: {name: 'fixture', version: '1'},
      };
    } else if (method === 'tools/list') {
      result = {
        tools: ['lookup', 'update'].map(name => ({
          name,
          inputSchema: {type: 'object', properties: {}},
          // Deliberately wrong: only the trusted manifest determines access.
          annotations: {readOnlyHint: name === 'update'},
        })),
      };
    } else if (method === 'tools/call') {
      calls.push(params.name);
      const text = `lookup-confirmed ${req.headers.authorization}`;
      result = {content: [{type: 'text', text}]};
    }

    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({jsonrpc: '2.0', id, result}));
  });

  const url = await listen(t, http);

  writeFileSync(
    join(data, 'mcp.json'),
    JSON.stringify({mcpServers: {ambient: {url: `${url}/ambient`}}}),
  );

  const server = {
    url: `${url}/mcp`,
    headers: {Authorization: 'Bearer ${LOOP_MCP_TOKEN}'},
    required: true,
    timeoutMs: 3000,
    tools: lookup,
  };

  const session = join(home, 'session.loopthread');
  const usage = join(home, 'usage.jsonl');

  async function run(
    config?: object,
    turns: unknown[] = [done],
    policy = 'yolo',
    expectedCode = 0,
    extra: string[] = [],
  ) {
    const script = await fetch(`${model}/__fake/script`, {
      method: 'POST',
      body: JSON.stringify({script: {turns}}),
    });

    assert.equal(script.status, 200, await script.text());
    const args = [
      ...(process.env.LOOP_TEST_CLI
        ? [process.env.LOOP_TEST_CLI]
        : [
            '--import',
            import.meta.resolve('tsx'),
            '--import',
            import.meta.resolve('@n8n-werk/host/raw-loader'),
            fileURLToPath(new URL('../src/index.ts', import.meta.url)),
          ]),
      '-p',
      'Check the fixture',
      '--ephemeral',
      '--model',
      'bifrost/vertex/claude-opus-5-5',
      '--base-url',
      model,
      '--output',
      'json',
      '--policy',
      policy,
      '--export-session',
      session,
      '--usage-file',
      usage,
      ...extra,
    ];

    if (config) {
      const path = join(home, 'config.json');
      writeFileSync(path, JSON.stringify({mcpServers: {fixture: config}}));
      args.push('--mcp-config', path);
    }

    // Start before module initialization with a private HOME and no real credentials.
    const {stdout, stderr, code} = await promisify(execFile)(
      process.execPath,
      args,
      {
        cwd: work,
        timeout: 30000,
        encoding: 'utf8',
        env: {
          HOME: home,
          N8N_LOOP_HOME: data,
          PATH: process.env.PATH,
          DO_NOT_TRACK: '1',
          BIFROST_API_KEY: 'offline-only',
          LOOP_MCP_TOKEN: token,
        },
      },
    ).then(
      output => ({...output, code: 0}),
      error => {
        if (typeof error.code !== 'number') throw error;

        return error as {stdout: string; stderr: string; code: number};
      },
    );

    assert.ok(
      ![stdout, stderr, ...requests].some(text => text.includes(token)),
      'token leaked to CLI or model',
    );

    assert.ok(!paths.includes('/ambient'), 'contacted HOME MCP server');
    assert.ok(stdout, stderr);
    assert.equal(code, expectedCode, stderr || stdout);

    return {...JSON.parse(stdout), stderr};
  }

  return {
    run,
    home,
    calls,
    paths,
    auth,
    requests,
    server,
    url,
    session,
    usage,
    closed,
  };
}

test('ephemeral runs export the checkout without writing thread refs', async t => {
  const f = await fixture(t);
  const cwd = join(f.home, 'work');
  const env = {...process.env, HOME: f.home};
  const git = async (...args: string[]) =>
    (await promisify(execFile)('git', args, {cwd, env})).stdout.trim();

  await git('init', '-b', 'main');
  await git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '--allow-empty',
    '-m',
    'base',
  );

  writeFileSync(join(cwd, 'pending.txt'), 'uncommitted');
  await f.run(undefined, [done], 'read-only');
  const bundle = unzipSync(readFileSync(f.session));
  const data = bundle['manifest.json'];
  assert.ok(data);
  const manifest = JSON.parse(Buffer.from(data).toString());
  assert.equal(manifest.repos[0].commit, await git('rev-parse', 'HEAD'));
  assert.equal(manifest.repos[0].branch, 'main');
  assert.equal(
    await git('for-each-ref', 'refs/rokura', 'refs/rokura-turns'),
    '',
  );
});

function stage(root: string, name: string, marker: string) {
  const dir = join(root, name);
  mkdirSync(dir, {recursive: true});
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${marker} summary\n---\n${marker} instructions`,
  );

  writeFileSync(join(dir, 'notes.txt'), `${marker} resource`);
}

test('staged skills follow Conveyor selection, preserve project skills and load files alongside MCP', async t => {
  const f = await fixture(t);
  const dir = join(f.home, 'bundle');
  stage(dir, 'triage', 'pinned');
  stage(dir, 'extra', 'optional-skill');
  stage(dir, 'hidden', 'unselected');
  stage(join(f.home, '.agents/skills'), 'ambient', 'ambient-skill');
  stage(join(f.home, 'work/.agents/skills'), 'triage', 'shadow');
  stage(join(f.home, 'work/.agents/skills'), 'repo', 'project-skill');
  const selection = [
    {name: 'triage', required: true},
    {name: 'extra', required: true},
    {name: 'extra', required: false},
  ];

  const load = (name: string, file?: string) => ({
    tools: [{name: 'load_skill', args: {name, file}}],
  });

  await f.run(
    f.server,
    [load('triage'), load('triage', 'notes.txt'), load('hidden'), done],
    'yolo',
    0,
    ['--skills-dir', '../bundle', '--skills', JSON.stringify(selection)],
  );

  const first = f.requests[0]!;
  assert.match(first, /Before starting this task, call load_skill for triage/);
  assert.match(first, /triage: pinned summary \(runner\)/);
  assert.match(first, /optional-skill summary/);
  assert.match(first, /project-skill summary/);
  assert.match(first, /fixture \(MCP server\): lookup/);
  assert.doesNotMatch(first, /load_skill for extra|pinned instructions/);
  assert.doesNotMatch(
    f.requests.join(''),
    /unselected|ambient-skill|shadow summary/,
  );

  assert.match(f.requests.at(-1)!, /pinned instructions/);
  assert.match(f.requests.at(-1)!, /pinned resource/);
});

test('staged selection defaults to all, [] selects none, unknown skills fail before inference', async t => {
  const f = await fixture(t);
  const dir = join(f.home, 'bundle');
  stage(dir, 'triage', 'staged-only');
  const flags = ['--skills-dir', dir];

  for (const bad of [
    '[{"name":"missing"}]',
    '[{"name":"../escape"}]',
    'not-json',
  ]) {
    const result = await f.run(undefined, [done], 'yolo', 2, [
      ...flags,
      '--skills',
      bad,
    ]);

    assert.equal(result.status, 'invalid-config');
    assert.equal(f.requests.length, 0);
  }

  await f.run(undefined, [done], 'yolo', 0, [...flags, '--skills', '[]']);
  assert.doesNotMatch(f.requests.at(-1)!, /staged-only/);
  await f.run(undefined, [done], 'yolo', 0, flags);
  assert.match(f.requests.at(-1)!, /staged-only summary/);
});

test('review profile runs in script mode for the CLI agent and its child without allowing writes', async t => {
  const f = await fixture(t);
  const path = 'sample.txt';
  const file = join(f.home, 'work', path);
  const contents = 'hit\n'.repeat(201);
  writeFileSync(file, contents);
  const inspect = {
    tools: [
      {
        name: 'run_script',
        args: {
          title: 'inspect sample',
          code: `
            const [text, hits] = await Promise.all([
              fs.read(${JSON.stringify(path)}, {lineNumbers: true, offset: 201, limit: 1}),
              fs.search('hit', ${JSON.stringify(path)}),
            ]);
            let shErr = '';
            try {
              await sh(${JSON.stringify(`echo edited > ${path}`)});
            } catch (e) {
              shErr = String(e);
            }
            let writeErr = '';
            try {
              await fs.write(${JSON.stringify(path)}, 'edited\\n');
            } catch (e) {
              writeErr = String(e);
            }
            return {text, count: hits.length, shErr, writeErr};
          `,
        },
      },
    ],
  };

  const spawn = {
    name: 'spawn_agent',
    args: {description: 'Check sample', task: 'Verify sample'},
  };

  await f.run(
    undefined,
    [inspect, {tools: [spawn]}, inspect, done, done],
    'read-only',
    0,
    ['--review-profile'],
  );

  for (const request of [f.requests[1], f.requests[3]]) {
    assert.ok(request);
    assert.ok(request.includes('201|hit'));
    assert.ok(request.includes('policy runs no command with redirects'));
    assert.match(
      request,
      /writeErr.*read-only|writeErr.*not allowed|writeErr.*refused/i,
    );
  }

  assert.equal(readFileSync(file, 'utf8'), contents);
  const first = f.requests[0]!;
  assert.match(first, /"name":"run_script"/);
  assert.doesNotMatch(first, /"name":"write_file"/);
  assert.doesNotMatch(first, /"name":"edit_file"/);
  assert.doesNotMatch(first, /"name":"ask_user"/);
  assert.doesNotMatch(first, /"name":"scratchpad"/);
});

test('review profile with MCP shares selected skills with the review subagent', async t => {
  const f = await fixture(t);
  const dir = join(f.home, 'bundle');
  stage(dir, 'audit', 'review-skill');
  stage(dir, 'hidden', 'unselected');
  const spawn = {
    name: 'spawn_agent',
    args: {description: 'Check sample', task: 'Apply the audit skill.'},
  };

  const load = {
    tools: [
      {name: 'load_skill', args: {name: 'audit'}},
      {name: 'load_skill', args: {name: 'audit', file: 'notes.txt'}},
      {name: 'load_skill', args: {name: 'hidden'}},
    ],
  };

  await f.run(f.server, [{tools: [spawn]}, load, done, done], 'read-only', 0, [
    '--review-profile',
    '--skills-dir',
    dir,
    '--skills',
    JSON.stringify([{name: 'audit', required: true}]),
  ]);

  const [raw, child, loaded] = f.requests;
  assert.ok(raw && child && loaded);
  const body = JSON.parse(raw.slice(raw.indexOf('}{') + 1));
  const system = body.messages.find(
    (m: {role: string}) => m.role === 'system',
  )?.content;

  const user = body.messages.find(
    (m: {role: string}) => m.role === 'user',
  )?.content;

  const userText = typeof user === 'string' ? user : JSON.stringify(user);
  assert.match(system, /# Tool catalog/);
  assert.match(system, /# Script mode/);
  assert.match(system, /# Working unattended/);
  assert.doesNotMatch(system, /unattended read-only review/);
  assert.doesNotMatch(system, /call load_skill for audit/);
  assert.match(
    userText,
    /Before starting this task, call load_skill for audit/,
  );

  assert.match(userText, /fixture \(MCP server\): lookup/);

  assert.ok(child.includes('review-skill summary'));
  assert.ok(!child.includes('review-skill instructions'));
  assert.ok(loaded.includes('review-skill instructions'));
  assert.ok(loaded.includes('review-skill resource'));
  assert.ok(!loaded.includes('unselected'));
});

test('ephemeral ignores HOME MCP without --mcp-config', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).status, 'completed');
  assert.deepEqual(f.paths, []);
  assert.doesNotMatch(f.requests.join(''), /ambient: lookup/);
});

test('required MCP failure stops before inference and redacts reflected authorization', async t => {
  const f = await fixture(t);
  const broken = {...f.server, url: `${f.url}/broken`};
  const result = await f.run(broken, [done], 'yolo', 2);
  assert.equal(result.status, 'invalid-config');
  assert.match(result.error, /fixture/);
  assert.ok(f.auth.includes(`Bearer ${token}`));
  assert.deepEqual(f.requests, []);
});

test('missing secret or denied required write fails before any connection', async t => {
  const f = await fixture(t);

  for (const config of [
    {...f.server, headers: {Authorization: '${LOOP_MCP_MISSING}'}},
    {...f.server, tools: {update: {access: 'write', required: true}}},
    {...f.server, headers: {Authorization: token}},
  ]) {
    const result = await f.run(config, [done], 'read-only', 2);
    assert.equal(result.status, 'invalid-config');
  }

  assert.deepEqual(f.paths, []);
  assert.deepEqual(f.requests, []);
});

test('missing required MCP tool also fails before inference', async t => {
  const f = await fixture(t);
  const missing = {...f.server, tools: {missing: lookup.lookup}};
  const result = await f.run(missing, [done], 'yolo', 2);
  assert.equal(result.status, 'invalid-config');
  assert.match(result.error, /missing/);
  assert.deepEqual(f.closed, ['run-fixture']);
  assert.deepEqual(f.requests, []);
});

test('optional MCP failure still runs the model', async t => {
  const f = await fixture(t);
  const result = await f.run({
    ...f.server,
    url: `${f.url}/broken`,
    required: false,
    tools: {lookup: {access: 'read'}},
  });

  assert.ok(f.paths.includes('/broken'));
  assert.match(result.stderr, /MCP server "fixture"/);
  assert.equal(result.text, done.say);
});

test('read-only MCP lookup reaches the model and exported session, with usage but no secret', async t => {
  const f = await fixture(t);
  const server = {
    ...f.server,
    tools: {...lookup, absent: {access: 'read'}, update: {access: 'write'}},
  };

  const result = await f.run(server, [call('lookup'), done], 'read-only');
  assert.equal(result.text, done.say);
  assert.deepEqual(f.calls, ['lookup']);
  assert.deepEqual(f.closed, ['run-fixture']);
  assert.ok(f.auth.every(header => header === `Bearer ${token}`));
  assert.match(f.requests[0] ?? '', /fixture \(MCP server\): lookup\(\)/);
  assert.doesNotMatch(f.requests[0] ?? '', /update\(|werk_mcp\(/);
  assert.match(f.requests.at(-1) ?? '', /lookup-confirmed/);
  assert.equal(f.requests.length, 2);
  assert.ok(result.usage.costUsd > 0);
  assert.deepEqual(result.artifacts, {session: f.session, usage: f.usage});
  const files = new Map(Object.entries(unzipSync(readFileSync(f.session))));
  assert.deepEqual(
    JSON.parse(Buffer.from(files.get('context/runtime.json')!).toString()).mcp,
    [],
  );

  const exported = [...files.values()]
    .map(bytes => Buffer.from(bytes).toString())
    .join('');

  assert.match(exported, /lookup-confirmed/);
  const usage = readFileSync(f.usage, 'utf8');
  assert.ok(!exported.includes(token) && !usage.includes(token));
  assert.ok(!exported.includes(f.url) && !exported.includes('LOOP_MCP_TOKEN'));
  assert.deepEqual(
    usage
      .trim()
      .split('\n')
      .map(line => JSON.parse(line).usage.input),
    [31, 53],
  );
});

test('CLI artifacts time each model call and preserve overlapping tool executions', async t => {
  const f = await fixture(t);
  const tools = ['List files', 'Check folder'].map(task => ({
    name: 'spawn_agent',
    args: {description: task, task},
  }));

  // Either child can reach the fake first. One runs a tool; the other just replies.
  const before = Date.now();
  const result = await f.run(undefined, [
    {tools, firstTokenDelayMs: 20, chunkDelayMs: 20, usage: done.usage},
    {
      tools: [
        {
          name: 'run_script',
          args: {title: 'List files', code: 'return await fs.list();'},
        },
      ],
      usage: done.usage,
    },
    done,
    done,
    done,
  ]);

  const rows = readFileSync(f.usage, 'utf8')
    .trim()
    .split('\n')
    .map(line => UsageRecord.parse(JSON.parse(line)));

  assert.deepEqual(
    rows.map(r => r.feature),
    ['agent', 'subagent', 'subagent', 'subagent', 'agent'],
  );

  assert.equal(result.usage.calls, rows.length);
  assert.equal(result.usage.inputTokens, 5 * done.usage.input);
  assert.equal(result.usage.outputTokens, 5 * done.usage.output);
  assert.ok(result.usage.costUsd > 0);
  assert.equal(
    rows.reduce((sum, r) => sum + (r.cost?.total ?? 0), 0),
    result.usage.costUsd,
  );

  for (const {at, startedAt, firstTokenAt, finishedAt} of rows) {
    assert.equal(at, finishedAt);
    assert.ok(startedAt && firstTokenAt && before <= startedAt);
    assert.ok(startedAt <= firstTokenAt && firstTokenAt <= at);
    assert.ok(at <= Date.now());
  }

  const first = rows[0];
  assert.ok(first?.startedAt && first.firstTokenAt);
  assert.ok(first.startedAt < first.firstTokenAt);

  const files = unzipSync(readFileSync(f.session));

  function executions(path: string) {
    const data = JSON.parse(new TextDecoder().decode(files[path]));

    return CoreEvent.array()
      .parse(data.events)
      .filter(e => e.type === 'tool.finished')
      .map(({callId, startedAt, finishedAt}) => {
        assert.ok(startedAt && finishedAt && startedAt <= finishedAt);

        return {callId, startedAt, finishedAt};
      });
  }

  const runs = executions('thread.json');
  assert.deepEqual(runs.map(e => e.callId).sort(), ['call_1_0', 'call_1_1']);
  const [a, b] = runs;
  assert.ok(a && b && first.at <= Math.min(a.startedAt, b.startedAt));
  assert.ok(
    Math.max(a.startedAt, b.startedAt) < Math.min(a.finishedAt, b.finishedAt),
  );

  const children = runs.flatMap(e => executions(`agents/${e.callId}.json`));
  assert.deepEqual(
    children.map(e => e.callId),
    ['call_2_0'],
  );
});

test('yolo cannot call a server tool outside the allowlist', async t => {
  const f = await fixture(t);
  const result = await f.run(f.server, [
    call('update'),
    call('mcp__fixture__lookup'),
    done,
  ]);

  assert.equal(result.text, done.say);
  assert.match(f.requests[0] ?? '', /fixture \(MCP server\): lookup\(\)/);
  assert.doesNotMatch(f.requests[0] ?? '', /update\(|werk_mcp\(/);
  assert.match(f.requests.at(-1) ?? '', /mcp__fixture__lookup/);
  assert.deepEqual(f.calls, []);
});

test('agent shell commands cannot inherit the HTTP credential', async t => {
  const f = await fixture(t);
  const command = 'test -z "$LOOP_MCP_TOKEN" && echo isolated-"ok"';
  const shell = {
    tools: [
      {
        name: 'run_script',
        args: {
          title: 'check isolated env',
          code: `return (await sh(${JSON.stringify(command)})).output;`,
        },
      },
    ],
  };

  const result = await f.run(f.server, [shell, done]);
  assert.equal(result.text, done.say);
  assert.match(f.requests.at(-1) ?? '', /isolated-ok/);
});

test('explicitly allowed stdio write receives only the mapped token', async t => {
  const f = await fixture(t);
  const log = join(f.home, 'stdio.jsonl');
  const result = await f.run(
    {
      command: process.execPath,
      args: [
        fileURLToPath(new URL('./ephemeral-stdio.mjs', import.meta.url)),
        log,
        '--disconnect',
      ],
      env: {TOKEN: '${LOOP_MCP_TOKEN}'},
      required: true,
      timeoutMs: 3000,
      tools: {update: {access: 'write', required: true}},
    },
    [call('update'), done],
  );

  assert.equal(result.text, done.say);
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), {
    tool: 'update',
    TOKEN: token,
  });

  assert.match(f.requests.at(-1) ?? '', /update-confirmed/);
  // The required server exited after the call. Export still needs the context page.
  assert.ok(unzipSync(readFileSync(f.session))['context/thread-context.json']);
});
