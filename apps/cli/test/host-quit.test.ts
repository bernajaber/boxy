import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, realpathSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough, Writable} from 'node:stream';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {parseCliArgs} from '../src/args.ts';
import {chat} from '../src/commands/chat.ts';
import {mcp} from '../src/commands/info.ts';
import {connectHost} from '../src/host/connect.ts';
import {modelForRun} from '../src/host/run-model.ts';
import {main} from '../src/main.ts';

// The host booted here must not read the user's home.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-quit-home-')));
process.env.HOME = home;
process.env.N8N_LOOP_HOME = join(home, '.n8n-loop');

const FAKE_SERVER = fileURLToPath(
  new URL(
    '../../../.agents/skills/verify-werk/fake-model/server.mjs',
    import.meta.url,
  ),
);

const env = {LOOP_BROWSER_HEADLESS: '1'} as NodeJS.ProcessEnv;
let fake: Server;
let fakeUrl: string;

before(async () => {
  const {createFakeModel} = (await import(FAKE_SERVER)) as {
    createFakeModel: () => Server;
  };

  fake = createFakeModel();
  await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address();
  assert.ok(address && typeof address !== 'string');
  fakeUrl = `http://127.0.0.1:${address.port}`;
});

after(() => {
  fake.closeAllConnections();
  fake.close();
});

/** Collects what is written, and says when it first ends with `end`. */
function capture(end = '') {
  let text = '';

  let seen = () => {};

  const ended = new Promise<void>(resolve => (seen = resolve));

  return {
    stream: new Writable({
      write(chunk, _enc, done) {
        text += String(chunk);
        if (text.endsWith(end)) seen();
        done();
      },
    }),
    ended,
    get text() {
      return text;
    },
  };
}

/** The app's host with a model whose answer never ends, and a `boxy` attached to it over host.sock. */
async function attach() {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'boxy-quit-')));
  const dataDir = join(work, 'data');
  mkdirSync(dataDir);
  const host = await connectHost({dataDir, env, loadCatalog: false});
  const model = await modelForRun(host.client, {
    model: 'custom/fake-main',
    baseUrl: `${fakeUrl}/v1`,
    env,
  });

  await host.client.invoke('selectModel', model!);
  await fetch(`${fakeUrl}/__fake/script`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({script: {turns: [{say: 'Never ends.', hang: true}]}}),
  });

  const attached = await connectHost({dataDir, env});
  assert.equal(attached.mode, 'attached');
  const started = new Promise<void>(resolve => {
    attached.client.on('event', event => {
      if (event.type === 'turn.started') resolve();
    });
  });

  return {work, host, attached, started};
}

test(
  'boxy -p fails and keeps the usage file when the host quits during the run',
  {timeout: 30_000},
  async () => {
    const {work, host, attached, started} = await attach();
    const usage = join(work, 'usage.jsonl');
    const stdout = capture();
    const run = main(
      ['-p', 'hello', '--output', 'json', '--usage-file', usage],
      {
        stdin: new PassThrough(),
        stdout: stdout.stream,
        stderr: capture().stream,
        env,
        cwd: work,
        connect: async () => attached,
      },
    );

    await started;
    await host.close();
    assert.equal(await run, 1);
    assert.partialDeepStrictEqual(JSON.parse(stdout.text), {
      status: 'failed',
      error: 'Lost the connection to the Boxy host.',
      artifacts: {usage},
    });

    assert.ok(existsSync(usage));
  },
);

for (const when of [
  'idle',
  'running',
  'running after its input ended',
] as const)
  test(
    `chat ends with an error when the host quits while ${when}`,
    {timeout: 30_000},
    async () => {
      const {work, host, attached, started} = await attach();
      const input = new PassThrough();
      const output = capture('› ');
      const code = chat(attached.client, parseCliArgs([], env, work), {
        input,
        output: output.stream,
        env,
      });

      await output.ended;

      if (when !== 'idle') {
        input.write('hello\n');
        await started;
        if (when !== 'running') input.end();
      }

      await host.close();
      assert.equal(await code, 1);
      assert.deepEqual(output.text.match(/Error: .*/g), [
        'Error: Lost the connection to the Boxy host.',
      ]);
    },
  );

test(
  'mcp sign-in fails when the host quits before it is done',
  {timeout: 10_000},
  async t => {
    const {work, host, attached} = await attach();
    // Takes the connection and never answers, so the sign-in stays open.
    const silent = createServer(() => {});
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      silent.closeAllConnections();
      silent.close();
    });

    const asked = new Promise(resolve => silent.once('request', resolve));
    const {port} = silent.address() as AddressInfo;
    await attached.client.invoke('mcp', {
      type: 'mcp.save',
      name: 'silent',
      config: {url: `http://127.0.0.1:${port}/mcp`},
    });

    const code = mcp(
      attached.client,
      parseCliArgs(['mcp', 'sign-in', 'silent'], env, work),
      () => {},
      env,
    );

    const failed = assert.rejects(code, /Lost the connection to the Boxy host/);
    await asked;
    // Answered after the sign-in's own call, so that one is over and only the wait is left.
    await attached.client.invoke('mcp', {type: 'mcp.list'});
    await host.close();
    await failed;
  },
);
