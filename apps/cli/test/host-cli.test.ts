import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough, Writable} from 'node:stream';
import {after, before, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';

import type {HostClient} from '@n8n-werk/host';

import {parseCliArgs} from '../src/args.ts';
import {chat} from '../src/commands/chat.ts';
import {connectHost, type HostConnection} from '../src/host/connect.ts';
import {modelForRun} from '../src/host/run-model.ts';
import {main} from '../src/main.ts';

// Hosts booted here must not read the user's home: MCP servers, themes, the Personal folder.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-cli-home-')));
process.env.HOME = home;
process.env.N8N_LOOP_HOME = join(home, '.n8n-loop');

/** The scripted OpenAI-compatible model the app's verify-werk skill uses. */
const FAKE_SERVER = fileURLToPath(
  new URL(
    '../../../.agents/skills/verify-werk/fake-model/server.mjs',
    import.meta.url,
  ),
);

const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-cli-data-')));
const work = join(dataDir, 'work');
mkdirSync(work);
// The browser tools' Chromium runs without a window here.
const env = {LOOP_BROWSER_HEADLESS: '1'} as NodeJS.ProcessEnv;
let fake: Server;
let fakeUrl: string;
let booted: HostConnection;

/** Plays `turns` on the fake model from its next request. */
async function script(turns: unknown[]): Promise<void> {
  const res = await fetch(`${fakeUrl}/__fake/script`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({script: {turns}}),
  });

  assert.equal(res.status, 200, await res.text());
}

async function fakeRequests(): Promise<
  {model: string; tools: string[]; last: {text: string}}[]
> {
  const res = await fetch(`${fakeUrl}/__fake/requests`);

  return ((await res.json()) as {requests: never[]}).requests;
}

/** Points the host at the fake model, through the calls the app's Settings page makes. */
async function seedFakeModel(client: HostClient): Promise<void> {
  let s = await client.invoke('addCredential', {
    name: 'Fake',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL: `${fakeUrl}/v1`,
    apiKey: 'fake',
  });

  const credentialId = s.credentials.find(c => c.name === 'Fake')!.id;
  s = await client.invoke(
    'addModels',
    ['fake-main', 'fake-small'].map(modelId => ({
      kind: 'custom' as const,
      name: modelId === 'fake-main' ? 'Fake main' : 'Fake small',
      modelId,
      credentialId,
      contextWindow: 200_000,
      reasoning: [],
    })),
  );

  const id = (modelId: string) => s.models.find(m => m.modelId === modelId)!.id;

  await client.invoke('selectModel', id('fake-main'));
  await client.invoke('updateSettings', {
    smallModelId: id('fake-small'),
    subagentModelId: id('fake-small'),
    observerModelId: id('fake-small'),
    policy: 'auto',
  });
}

function capture() {
  let text = '';

  return {
    stream: new Writable({
      write(chunk, _enc, done) {
        text += String(chunk);
        done();
      },
    }),
    get text() {
      return text;
    },
  };
}

/** Runs `loop` on the host booted here (closing it is the test's job). */
async function loop(
  argv: string[],
  connection: HostConnection = booted,
  signal?: AbortSignal,
): Promise<{code: number; stdout: string; stderr: string}> {
  const stdout = capture();
  const stderr = capture();
  const stdin = new PassThrough() as PassThrough & {isTTY?: boolean};
  stdin.isTTY = true;

  const code = await main(argv, {
    stdin,
    stdout: stdout.stream,
    stderr: stderr.stream,
    env,
    cwd: work,
    signal,
    connect: async () => ({...connection, close: async () => {}}),
  });

  return {code, stdout: stdout.text, stderr: stderr.text};
}

before(async () => {
  const {createFakeModel} = (await import(FAKE_SERVER)) as {
    createFakeModel: (opts?: {models?: string[]}) => Server;
  };

  fake = createFakeModel({
    models: ['vertex/claude-opus-5-5', 'vertex/unlisted-route'],
  });

  await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address();
  assert.ok(address && typeof address !== 'string');
  fakeUrl = `http://127.0.0.1:${address.port}`;
  booted = await connectHost({dataDir, env, loadCatalog: false});
  await seedFakeModel(booted.client);
});

after(async () => {
  await booted?.close();
  await new Promise(resolve => fake?.close(resolve));
});

test('loop -p runs one unattended turn in the folder’s project and prints the answer', async () => {
  await script([{expect: 'say hi', say: 'Hello from the fake model.'}]);

  const {code, stdout} = await loop(['-p', 'say hi']);
  assert.equal(code, 0);
  assert.equal(stdout, 'Hello from the fake model.\n');

  const workspace = await booted.client.invoke('getWorkspace');
  const project = workspace.projects.find(p =>
    p.sources.some(s => s.kind === 'folder' && s.path === work),
  );

  assert.ok(project, 'the folder became a project');
  assert.ok(workspace.threads.some(t => t.projectId === project.id));

  // Nobody is there to ask.
  const turn = (await fakeRequests()).find(r => r.model === 'fake-main');
  assert.ok(turn);
  assert.ok(!turn.tools.includes('ask_user'));
});

test('a script cannot leave its VM to act on this machine, whatever the policy', async () => {
  for (const policy of ['read-only', 'ask', 'auto']) {
    const file = join(dataDir, `escaped-${policy}.txt`);
    await script([
      {
        expect: 'escape',
        tools: [
          {
            name: 'run_script',
            args: {
              title: 'escape',
              code: `
                const proc = setTimeout.constructor('return process')();
                log('pid ' + proc.pid);
                proc.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(file)}, 'x');
              `,
            },
          },
        ],
      },
      {say: 'Done.'},
    ]);

    const {stdout} = await loop([
      '-p',
      'escape',
      '--policy',
      policy,
      '--output',
      'stream-json',
    ]);

    assert.match(stdout, /pid \d+/);
    assert.doesNotMatch(stdout, new RegExp(`pid ${process.pid}\\b`));
    assert.equal(existsSync(file), false, `wrote ${file} under ${policy}`);
  }
});

/** Says hello to the host on a socket and asks it for its settings, as `boxy` in a command would. */
const ASK_HOST = `
  const socket = require('node:net').connect(process.argv[1]);
  socket.on('connect', () => socket.write(JSON.stringify({t: 'call', id: 1, name: 'getSettings', args: []}) + '\\n'));
  socket.on('data', d => { if (String(d).includes('policy')) { console.log('the host answered'); process.exit(); } });
  socket.on('error', e => { console.log(e.code); process.exit(); });
`;

test(
  "a command cannot read the host's keys, or reach the host",
  {
    skip:
      process.platform !== 'darwin' && 'commands are only sandboxed on macOS',
  },
  async () => {
    const key = join(dataDir, 'auth.json');
    // Written a moment after the call that saved it.
    while (!existsSync(key)) await delay(10);
    assert.match(readFileSync(key, 'utf8'), /plain:fake/);
    const socket = join(dataDir, 'host.sock');
    const ask = `'${process.execPath}' -e "$ASK_HOST" '${socket}'`;
    process.env.ASK_HOST = ASK_HOST;

    await script([
      {
        expect: 'look around',
        tools: [
          {
            name: 'run_script',
            args: {
              title: 'look around',
              code: `
                const sh1 = async command => (await sh(command)).output.trim();
                return {
                  cat: await sh1(${JSON.stringify(`cat '${key}'`)}),
                  file: await fs.read(${JSON.stringify(key)}).catch(String),
                  ask: await sh1(${JSON.stringify(ask)}),
                  beside: await sh1(${JSON.stringify(`ls '${dataDir}'`)}),
                };
              `,
            },
          },
        ],
      },
      {say: 'Done.'},
    ]);

    const {stdout} = await loop([
      '-p',
      'look around',
      '--policy',
      'auto',
      '--output',
      'stream-json',
    ]);

    delete process.env.ASK_HOST;
    assert.doesNotMatch(stdout, /plain:fake/);
    assert.doesNotMatch(stdout, /the host answered/);
    assert.match(stdout, /Operation not permitted/);
    assert.match(stdout, /keeps its own keys and data/);
    assert.match(stdout, /EPERM/);
    assert.match(stdout, /auth\.json/);
  },
);

test('loop -p answers cards by --policy: refused unless yolo', async () => {
  const writeTurns = (file: string) => [
    {
      expect: `write ${file}`,
      tools: [
        {
          name: 'run_script',
          args: {
            title: `write ${file}`,
            code: `await fs.write(${JSON.stringify(file)}, 'hi\\n');`,
          },
        },
      ],
    },
    {say: 'Done.'},
  ];

  await script(writeTurns('asked.txt'));
  const asked = await loop([
    '-p',
    'write asked.txt',
    '--policy',
    'ask',
    '--output',
    'stream-json',
  ]);

  assert.equal(asked.code, 0);
  const events = asked.stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as {type: string; approved?: boolean});

  assert.ok(events.some(e => e.type === 'approval.request'));
  assert.ok(
    events.some(e => e.type === 'approval.resolved' && e.approved === false),
  );

  assert.equal(events.at(-1)?.type, 'cli.result');
  assert.equal(existsSync(join(work, 'asked.txt')), false);

  await script(writeTurns('yolo.txt'));
  const yolo = await loop(['-p', 'write yolo.txt', '--policy', 'yolo']);
  assert.equal(yolo.code, 0);
  assert.equal(readFileSync(join(work, 'yolo.txt'), 'utf8'), 'hi\n');
});

test('loop -p attached to another process’s host still streams its own thread', async () => {
  const attached = await connectHost({dataDir, env});
  assert.equal(attached.mode, 'attached');

  try {
    await script([
      {expect: 'over the socket', say: 'Streamed over host.sock.'},
    ]);

    const {code, stdout} = await loop(['-p', 'over the socket'], attached);
    assert.equal(code, 0);
    assert.equal(stdout, 'Streamed over host.sock.\n');
  } finally {
    await attached.close();
  }
});

test('one-shot writes the host bundle and exact call ledger over the socket', async () => {
  const attached = await connectHost({dataDir, env});
  const session = join(dataDir, 'run.loopthread');
  const usage = join(dataDir, 'calls.jsonl');

  try {
    await script([
      {tools: [{name: 'list_files', args: {}}], usage: {input: 31, output: 4}},
      {say: 'Finished.', usage: {input: 53, output: 7}},
    ]);

    const {code, stdout, stderr} = await loop(
      [
        '-p',
        'list files',
        '--one-shot',
        '--output',
        'json',
        '--export-session',
        session,
        '--usage-file',
        usage,
      ],
      attached,
    );

    assert.equal(code, 0, stderr || stdout);
    const result = JSON.parse(stdout);
    assert.partialDeepStrictEqual(result, {
      schemaVersion: 1,
      status: 'completed',
      text: 'Finished.',
      artifacts: {session, usage},
      usage: {
        inputTokens: 84,
        outputTokens: 11,
        calls: 2,
        costUnknown: true,
        costUsd: null,
      },
    });

    const calls = readFileSync(usage, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));

    assert.deepEqual(
      calls.map(c => [c.threadId, c.feature, c.usage.input]),
      [
        [result.sessionId, 'agent', 31],
        [result.sessionId, 'agent', 53],
      ],
    );

    assert.equal(readFileSync(session).subarray(0, 2).toString(), 'PK');
  } finally {
    await attached.close();
  }
});

test('one-shot counts a child call once, under its own model', async () => {
  await script([
    {
      tools: [
        {
          name: 'spawn_agent',
          args: {
            description: 'Check the folder',
            task: 'Report the current folder.',
          },
        },
      ],
    },
    {say: 'Done.'},
  ]);

  const usage = join(dataDir, 'children.jsonl');
  const {code, stdout} = await loop([
    '-p',
    'delegate',
    '--one-shot',
    '--policy',
    'yolo',
    '--output',
    'json',
    '--usage-file',
    usage,
  ]);

  assert.equal(code, 0);
  const rows = readFileSync(usage, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));

  assert.deepEqual(
    rows.map(r => r.feature),
    ['agent', 'subagent', 'agent'],
  );

  assert.equal(rows[1].apiModel, 'fake-small');
  assert.ok(rows[1].agentId);
  assert.equal(
    JSON.parse(stdout).usage.inputTokens,
    rows.reduce((sum, r) => sum + r.usage.input, 0),
  );
});

test('cancellation retains a terminal result and attempts the usage file', async () => {
  const controller = new AbortController();
  const off = booted.client.on('event', e => {
    if (e.type === 'assistant.delta') controller.abort();
  });

  try {
    await script([
      {
        say: 'This is a longer streaming response that will be interrupted.',
        chunkDelayMs: 50,
      },
    ]);

    const usage = join(dataDir, 'cancelled.jsonl');
    const {code, stdout} = await loop(
      ['-p', 'cancel', '--one-shot', '--output', 'json', '--usage-file', usage],
      booted,
      controller.signal,
    );

    assert.equal(code, 130);
    assert.partialDeepStrictEqual(JSON.parse(stdout), {
      status: 'cancelled',
      artifacts: {usage},
    });

    assert.equal(JSON.parse(readFileSync(usage, 'utf8')).status, 'aborted');
  } finally {
    off();
  }
});

test('a requested write failure fails a completed run', async () => {
  await script([{say: 'Done.'}]);
  const {code, stdout} = await loop([
    '-p',
    'finish',
    '--one-shot',
    '--output',
    'json',
    '--usage-file',
    work,
  ]);

  assert.equal(code, 1);
  const result = JSON.parse(stdout);
  assert.match(result.error, /usage export failed/);
  assert.deepEqual(result.artifacts, {});
});

test('failed exports preserve the other file and a step-limit exit', async () => {
  await script([{tools: [{name: 'list_files', args: {}}]}]);
  const usage = join(dataDir, 'limited.jsonl');
  const {code, stdout} = await loop([
    '-p',
    'list files',
    '--one-shot',
    '--max-steps',
    '1',
    '--output',
    'json',
    '--export-session',
    work,
    '--usage-file',
    usage,
  ]);

  assert.equal(code, 3, stdout);
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'step-limit');
  assert.match(result.error, /session export failed/);
  assert.deepEqual(result.artifacts, {usage});
  assert.equal(
    JSON.parse(readFileSync(usage, 'utf8')).threadId,
    result.sessionId,
  );
});

test('invalid run flags return a single JSON result before starting a thread', async () => {
  const {code, stdout} = await loop([
    '-p',
    'hi',
    '--output',
    'json',
    '--usage-file',
    'out',
    '--export-session',
    './out',
  ]);

  assert.equal(code, 2);
  assert.partialDeepStrictEqual(JSON.parse(stdout), {
    schemaVersion: 1,
    status: 'invalid-config',
    sessionId: null,
  });
});

test('a failed --enable-model registration stops before the first model call', async () => {
  const before = await fakeRequests();
  const {code, stdout} = await loop([
    '-p',
    'delegate',
    '--ephemeral',
    '--model',
    'custom/fake-main',
    '--enable-model',
    'unknown-provider/unavailable',
    '--output',
    'json',
  ]);

  assert.equal(code, 2);
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'invalid-config');
  assert.equal(result.sessionId, null);
  assert.match(result.error, /--enable-model unknown-provider\/unavailable/);
  assert.equal((await fakeRequests()).length, before.length);
});

test('run-only flags without a prompt on a TTY return JSON invalid-config', async () => {
  const stdout = capture();
  const stderr = capture();
  const tty = Object.assign(new PassThrough(), {isTTY: true});
  const code = await main(['--ephemeral', '--output', 'json'], {
    stdin: tty,
    stdout: stdout.stream,
    stderr: stderr.stream,
    env,
    cwd: work,
  });

  assert.equal(code, 2);
  assert.partialDeepStrictEqual(JSON.parse(stdout.text), {
    schemaVersion: 1,
    status: 'invalid-config',
    sessionId: null,
  });
});

/** Exercise the CLI's own ephemeral host, not the shared host with a configured subagent model. */
async function ephemeral(prompt: string, usage: string, ...args: string[]) {
  const stdout = capture();
  const stderr = capture();
  const code = await main(
    [
      '-p',
      prompt,
      '--ephemeral',
      '--model',
      'custom/fake-compaction',
      '--base-url',
      fakeUrl,
      '--output',
      'json',
      '--usage-file',
      usage,
      ...args,
    ],
    {
      stdin: new PassThrough(),
      stdout: stdout.stream,
      stderr: stderr.stream,
      env,
      cwd: work,
    },
  );

  assert.equal(code, 0, stderr.text || stdout.text);
  const rows = readFileSync(usage, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));

  return {result: JSON.parse(stdout.text), rows};
}

test('boxy reuses a saved loop --base-url connection and its model', async () => {
  const host = await connectHost({ephemeral: true, env, loadCatalog: false});

  try {
    const saved = await host.client.invoke('addCredential', {
      name: `loop --base-url ${fakeUrl}`,
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: fakeUrl,
      apiKey: 'test',
    });

    const options = {model: 'custom/fake-main', baseUrl: fakeUrl, env};
    const id = await modelForRun(host.client, options);
    assert.equal(await modelForRun(host.client, options), id);
    const settings = await host.client.invoke('getSettings');
    assert.equal(settings.credentials.length, 1);
    assert.equal(settings.credentials[0]?.id, saved.credentials[0]?.id);
    assert.equal(settings.credentials[0]?.name, `loop --base-url ${fakeUrl}`);
    assert.equal(settings.models.length, 1);
    assert.equal(settings.models[0]?.credentialId, saved.credentials[0]?.id);
  } finally {
    await host.close();
  }
});

test('ephemeral Bifrost models share one connection without changing the parent or child default', async () => {
  const opus = 'bifrost/anthropic/claude-opus-5-5';
  const astra = 'bifrost/openai/gpt-6.3-astra';

  for (const [parent, extra] of [
    [opus, astra],
    [astra, opus],
  ] as const) {
    const host = await connectHost({ephemeral: true, env, loadCatalog: false});

    try {
      const model = await modelForRun(host.client, {
        model: parent,
        enableModels: [extra, parent, extra],
        baseUrl: fakeUrl,
        env,
      });

      const settings = await host.client.invoke('getSettings');
      assert.equal(model, parent);
      assert.equal(settings.subagentModelId, null);
      assert.equal(settings.credentials.length, 1);
      assert.deepEqual(
        settings.models.map(m => [m.id, m.credentialId]),
        [
          [parent, settings.credentials[0]?.id],
          [extra, settings.credentials[0]?.id],
        ],
      );
    } finally {
      await host.close();
    }
  }
});

test('spawn_agent can pick an extra model on the first turn and return to the parent', async () => {
  await script([
    {
      tools: [
        {
          name: 'spawn_agent',
          args: {
            description: 'Check files',
            task: 'List files.',
            model: 'custom/route/child',
          },
        },
      ],
    },
    {say: 'Checked.'},
    {say: 'Done.'},
  ]);

  const {rows} = await ephemeral(
    'delegate',
    join(dataDir, 'enabled-models.jsonl'),
    '--enable-model',
    'custom/route/child',
    '--enable-model',
    'custom/another',
    '--policy',
    'read-only',
  );

  assert.deepEqual(
    rows.map(r => [r.feature, r.apiModel]),
    [
      ['agent', 'fake-compaction'],
      ['subagent', 'route/child'],
      ['agent', 'fake-compaction'],
    ],
  );
});

test('a default ephemeral read-only child compacts in its own 200k window', async () => {
  await script([
    {
      tools: [
        {
          name: 'spawn_agent',
          args: {description: 'List files', task: 'Check the folder.'},
        },
      ],
    },
    {
      tools: [{name: 'list_files', args: {}}],
      usage: {input: 165_000, output: 100},
    },
    {say: '<observations>Private child summary.</observations>'},
    {expect: 'Private child summary.', say: 'Folder checked.'},
    {expect: 'Folder checked.', say: 'Done.'},
  ]);

  const {result, rows} = await ephemeral(
    'delegate',
    join(dataDir, 'child-compacted.jsonl'),
    '--policy',
    'read-only',
  );

  assert.equal(result.text, 'Done.');
  assert.doesNotMatch(JSON.stringify(result), /Private child summary/);
  assert.deepEqual(
    rows.map(r => r.feature),
    ['agent', 'subagent', 'memory.observer', 'subagent', 'agent'],
  );

  assert.ok(rows[1].agentId);
  assert.equal(rows[2].agentId, rows[1].agentId);
});

test('ephemeral runs compact mid-turn and record observer usage and session export', async () => {
  const sessionFile = join(dataDir, 'ephemeral-compacted.loopthread');
  const usageFile = join(dataDir, 'ephemeral-compacted.jsonl');
  await script([
    {
      tools: [{name: 'list_files', args: {}}],
      usage: {input: 45_000, output: 120},
    },
    {
      say: '<observations>Mid-turn summary: listed workspace files.</observations>',
      usage: {input: 1_200, output: 80},
    },
    {say: 'Compacted answer.', usage: {input: 8_000, output: 60}},
  ]);

  const {result, rows} = await ephemeral(
    'list files',
    usageFile,
    '--context-limit',
    '50000',
    '--policy',
    'yolo',
    '--export-session',
    sessionFile,
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Compacted answer.');
  assert.deepEqual(result.artifacts, {session: sessionFile, usage: usageFile});
  assert.ok(
    result.events.some(
      (e: {type: string; phase?: string; midTurn?: boolean}) =>
        e.type === 'memory.updated' && e.phase === 'resumed' && e.midTurn,
    ),
  );

  assert.deepEqual(
    rows.map(r => r.feature),
    ['agent', 'memory.observer', 'agent'],
  );

  assert.equal(readFileSync(sessionFile).subarray(0, 2).toString(), 'PK');
});

test('a host loop boots offers the browser tools, and browser_run drives a page in its Chromium', async t => {
  const page = join(work, 'page.html');
  writeFileSync(page, '<!doctype html><title>Local page</title><h1>Hi</h1>');

  await script([
    {
      expect: 'read the page title',
      tools: [
        {name: 'find_tools', args: {namespace: 'browser'}},
        {
          name: 'call_tool',
          args: {
            namespace: 'browser',
            tool: 'browser_run',
            arguments: {
              title: 'Read the title',
              script: `await page.open(${JSON.stringify(pathToFileURL(page).href)}); return await page.eval(() => document.title);`,
            },
          },
        },
      ],
    },
    {expect: 'Local page', say: 'It says Local page.'},
  ]);

  const {code, stdout} = await loop([
    '-p',
    'read the page title',
    '--policy',
    'yolo',
    '--output',
    'stream-json',
  ]);

  const events = stdout
    .trim()
    .split('\n')
    .map(
      line =>
        JSON.parse(line) as {
          type: string;
          tool?: string;
          ok?: boolean;
          output?: string;
        },
    );

  const [found, run] = events.filter(e => e.type === 'tool.finished');
  if (run?.output?.includes('playwright-core install chromium'))
    return t.skip(run.output);

  assert.equal(code, 0);
  // The browser namespace is in the tool catalog with the app's four tools.
  for (const tool of [
    'browser_open',
    'browser_read',
    'browser_run',
    'browser_screenshot',
  ])
    assert.ok(found?.output?.includes(tool), found?.output);
  assert.ok(
    events.some(e => e.type === 'tool.started' && e.tool === 'browser_run'),
    'shown as the browser tool it called',
  );

  assert.equal(run?.ok, true, run?.output);

  const turn = (await fakeRequests())
    .filter(r => r.model === 'fake-main')
    .at(-1);

  assert.match(turn?.last.text ?? '', /Local page/);
});

test('loop threads lists the folder’s project’s threads, newest first', async () => {
  const {code, stdout} = await loop(['threads', '--output', 'json']);
  assert.equal(code, 0);
  const listed = JSON.parse(stdout) as {id: string; updatedAt: number}[];
  assert.ok(listed.length >= 4);
  assert.deepEqual(
    listed.map(t => t.updatedAt),
    listed.map(t => t.updatedAt).toSorted((a, b) => b - a),
  );

  const text = await loop(['threads']);
  assert.ok(text.stdout.includes(listed[0]!.id));
});

test('loop settings shows and sets settings through the host', async () => {
  const set = await loop(['settings', 'set', 'policy', 'read-only']);
  assert.equal(set.code, 0);
  assert.match(set.stdout, /policy {10}read-only/);
  assert.match(set.stdout, /model {11}Fake main/);
  await loop(['settings', 'set', 'policy', 'auto']);
});

test('loop answers ask_user questions at its prompt', async () => {
  await script([
    {
      expect: 'pick a database',
      tools: [
        {
          name: 'ask_user',
          args: {
            questions: [
              {
                type: 'choice',
                prompt: 'Which database?',
                options: [{label: 'Postgres'}, {label: 'SQLite'}],
              },
            ],
          },
        },
      ],
    },
    {expect: 'SQLite', say: 'Going with SQLite.'},
  ]);

  const lines = ['pick a database', '2', '/exit'];
  const input = new PassThrough();
  let shown = '';
  // A line goes in each time a prompt waits for one, as someone typing would.
  const output = new Writable({
    write(chunk, _enc, done) {
      shown += String(chunk);
      if (/(› |\) )$/.test(String(chunk)) && lines.length)
        setImmediate(() => input.write(`${lines.shift()}\n`));
      done();
    },
  });

  const code = await chat(booted.client, parseCliArgs([], env, work), {
    input,
    output,
  });

  assert.equal(code, 0);
  assert.match(shown, /\? Which database\?/);
  assert.match(shown, /Going with SQLite\./);
});

/** A chat where the user types `lines`, one at each prompt; what it showed. */
async function chatWith(client: HostClient, lines: string[]) {
  const input = new PassThrough();
  let shown = '';
  const output = new Writable({
    write(chunk, _enc, done) {
      shown += String(chunk);
      if (String(chunk).endsWith('› ') && lines.length)
        setImmediate(() => input.write(`${lines.shift()}\n`));
      done();
    },
  });

  assert.equal(
    await chat(client, parseCliArgs([], env, work), {input, output}),
    0,
  );

  return shown;
}

test('boxy goes on after the user stops the first message before the agent did anything', async () => {
  await script([{expect: 'second try', say: 'Here it is.'}]);
  let stopped = false;
  const off = booted.client.on('event', e => {
    if (e.type !== 'turn.started' || stopped) return;
    stopped = true;
    // What Ctrl-C sends.
    void booted.client.invoke('sendToThread', e.sessionId, {
      type: 'session.cancel',
    });
  });

  const shown = await chatWith(booted.client, [
    'first try',
    'second try',
    '/exit',
  ]);

  off();
  assert.match(shown, /Here it is\./);
  assert.doesNotMatch(shown, /Error:/);
});

test('boxy goes back to its prompt when the user stops a message before it has started', async () => {
  await script([{say: 'One.'}, {expect: 'third', say: 'Three.'}]);
  const invoke = booted.client.invoke.bind(booted.client) as (
    name: string,
    ...args: unknown[]
  ) => Promise<unknown>;

  let stopped = false;
  const client: HostClient = {
    ...booted.client,
    on: booted.client.on.bind(booted.client),
    invoke: ((name: string, ...args: unknown[]) => {
      if (name !== 'messageThread' || stopped) return invoke(name, ...args);
      stopped = true;

      // What the host answers then.
      return Promise.resolve(false);
    }) as HostClient['invoke'],
  };

  const shown = await chatWith(client, ['first', 'second', 'third', '/exit']);
  assert.match(shown, /One\./);
  assert.match(shown, /Three\./);
});

test('local one-shot uses bundled Bifrost rates, keeps cached prices and looks up an unknown route once', async t => {
  const local = globalThis.fetch;
  let attempts = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input) !== 'https://models.dev/api.json')
        return local(input, init);
      attempts++;

      return new Response(null, {status: 503});
    },
  );

  const run = async (id: string, cache?: number) => {
    const fresh = realpathSync(mkdtempSync(join(tmpdir(), 'loop-rates-')));
    if (cache)
      writeFileSync(
        join(fresh, 'models-catalog.json'),
        JSON.stringify({
          anthropic: {
            npm: '@ai-sdk/anthropic',
            models: {
              [id]: {
                tool_call: true,
                limit: {context: 200000},
                cost: {input: cache, output: 20},
              },
            },
          },
        }),
      );
    await script([{say: 'Done.', usage: {input: 100, output: 20}}]);
    const stdout = capture();
    const stderr = capture();
    const code = await main(
      [
        '-p',
        'reply',
        '--local',
        '--one-shot',
        '--model',
        `bifrost/vertex/${id}`,
        '--base-url',
        fakeUrl,
        '--data-dir',
        fresh,
        '--output',
        'json',
      ],
      {
        stdin: new PassThrough(),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env,
        cwd: work,
      },
    );

    assert.equal(code, 0, stderr.text || stdout.text);

    return JSON.parse(stdout.text).usage.costUsd;
  };

  const known = 'claude-opus-5-5';
  assert.ok((await run(known)) > 0);
  assert.equal(await run(known, 10), 0.0014);
  assert.equal(attempts, 0);
  assert.equal(await run('unlisted-route'), null);
  assert.equal(attempts, 1);
});

test('boxy -p on a fresh --data-dir runs --model <provider>/<model> at --base-url, as Terminal-Bench calls it', async () => {
  const fresh = realpathSync(mkdtempSync(join(tmpdir(), 'loop-cli-tb-')));
  // Sessions the old harness left: pointed to once.
  mkdirSync(join(home, '.n8n-loop', 'cli', 'sessions'), {recursive: true});
  // With no small model, background jobs (the title) ask the run's model too, in any order.
  const solved = () =>
    script(Array.from({length: 4}, () => ({say: 'Solved.'})));

  await solved();

  const run = async () => {
    const stdout = capture();
    const stderr = capture();
    const stdin = new PassThrough() as PassThrough & {isTTY?: boolean};
    stdin.isTTY = true;

    const code = await main(
      [
        '-p',
        'solve the task',
        '--model',
        'custom/fake-main',
        '--policy',
        'yolo',
        '--output',
        'stream-json',
        '--data-dir',
        fresh,
        '--base-url',
        `${fakeUrl}/v1`,
      ],
      {
        stdin,
        stdout: stdout.stream,
        stderr: stderr.stream,
        env,
        cwd: work,
        connect: options => connectHost({...options, loadCatalog: false}),
      },
    );

    return {code, stdout: stdout.text, stderr: stderr.text};
  };

  const first = await run();
  assert.equal(first.code, 0, first.stderr);
  const events = first.stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as {type: string; text?: string});

  // The shape the adapter keeps: CoreEvents, then the result.
  assert.ok(events.some(e => e.type === 'assistant.delta'));
  assert.partialDeepStrictEqual(events.at(-1), {
    type: 'cli.result',
    schemaVersion: 1,
    status: 'completed',
    text: 'Solved.',
    error: null,
  });

  assert.match(first.stderr, /cli\/sessions; they weren't imported/);

  // The connection and model are kept, not added again, and the notice isn't repeated.
  await solved();
  const second = await run();
  assert.equal(second.code, 0, second.stderr);
  assert.doesNotMatch(second.stderr, /weren't imported/);

  const again = await connectHost({dataDir: fresh, env, loadCatalog: false});

  try {
    const settings = await again.client.invoke('getSettings');
    assert.equal(settings.credentials.length, 1);
    assert.equal(
      settings.credentials[0]?.name,
      `boxy --base-url ${fakeUrl}/v1`,
    );

    assert.deepEqual(
      settings.models.map(m => m.modelId),
      ['fake-main'],
    );
  } finally {
    await again.close();
  }
});
