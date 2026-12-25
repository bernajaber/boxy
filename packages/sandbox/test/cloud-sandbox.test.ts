import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  type CloudProgress,
  CloudProviderRegistry,
  CloudSandbox,
  daytona,
  daytonaProvider,
  httpsRemote,
  isDaytonaBoxStoppedError,
  localBoxes,
  SandboxError,
} from '../src/index.ts';

function originRepo(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-origin-')));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8'}).trim();

  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'first');

  return dir;
}

test('a cloud sandbox makes its box on first use, clones and works on the thread branch', async () => {
  const origin = originRepo();
  const provider = localBoxes(
    realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-box-'))),
  );

  const saved: string[] = [];
  const progress: (CloudProgress | null)[] = [];
  const sandbox = new CloudSandbox({
    provider,
    repos: [{name: 'app', origin: async () => ({url: origin})}],
    branch: 'loop/t1',
    onBox: id => saved.push(id),
    onProgress: p => progress.push(p),
  });

  assert.equal(provider.boxes.size, 0, 'nothing made before first use');
  assert.equal(sandbox.resolve('a.txt'), `${provider.workdir}/app/a.txt`);
  assert.throws(() => sandbox.resolve('../x'), /outside the workspace/);

  // read, edit, exec, git
  assert.equal(await sandbox.readFile('a.txt'), 'one\n');
  await sandbox.writeFile('src/b.txt', 'two\n');
  const ls = await sandbox.exec('ls src && cat a.txt');
  assert.equal(ls.exitCode, 0);
  assert.match(ls.output, /b\.txt/);
  const dir = sandbox.mounts[0]!.path;
  assert.equal(
    await sandbox.git.git(dir, ['branch', '--show-current']),
    'loop/t1',
  );

  await sandbox.git.git(dir, ['add', '-A']);
  await sandbox.git.git(dir, ['commit', '-qm', 'agent']);
  assert.equal(
    await sandbox.git.git(dir, ['log', '--format=%s', '-1']),
    'agent',
  );

  await assert.rejects(sandbox.git.git(dir, ['nope']), /git nope failed/);

  assert.equal(saved.length, 1);
  assert.deepEqual(
    progress.map(p => (p ? `${p.stage}:${p.message}` : null)),
    ['creating:Starting cloud sandbox…', 'cloning:Cloning app…', null],
  );

  assert.equal(
    (await sandbox.run('git', ['status', '--short'], {cwd: dir})).exitCode,
    0,
  );

  await assert.rejects(
    sandbox.run('no-such-program-xyz', [], {cwd: dir}),
    (err: {code?: string}) => err.code === 'ENOENT',
  );

  // A second sandbox for the same thread reuses the box and the clone.
  await sandbox.stop();
  const again = new CloudSandbox({
    provider,
    repos: [{name: 'app', origin: async () => ({url: origin})}],
    branch: 'loop/t1',
    boxId: saved[0],
  });

  assert.equal(await again.readFile('src/b.txt'), 'two\n');
  assert.equal(provider.boxes.get(saved[0]!), 'running');

  await again.destroy();
  assert.equal(provider.boxes.size, 0);
});

test('git in the box reads its input, however long, from the machine and from a worktree on it', async () => {
  const inner = localBoxes(
    realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-box-'))),
  );

  const calls: string[] = [];
  const written: string[] = [];
  const sandbox = new CloudSandbox({
    provider: {
      ...inner,
      exec(id, command, opts) {
        calls.push(command);
        assert.ok(command.length < 128 * 1024, 'fits in one Linux argument');

        return inner.exec(id, command, opts);
      },
      async writeFile(id, abs, data) {
        written.push(abs);
        await inner.writeFile(id, abs, data);
      },
    },
    repos: [{name: 'app', origin: async () => ({url: originRepo()})}],
    branch: 'loop/input',
  });

  const dir = sandbox.mounts[0]!.path;
  const blob = await sandbox.git.git(dir, ['rev-parse', 'HEAD:a.txt']);
  const sizes = ['cat-file', '--batch-check=%(objectsize)'];
  calls.length = 0;

  assert.equal(
    await sandbox.git.gitWithInput(dir, sizes, `${blob}\nit's %s\n`),
    `4\nit's %s missing\n`,
  );

  assert.equal(calls.length, 1, 'a short input goes with the command');
  assert.deepEqual(written, []);

  const many = 5000;

  for (const {git} of [sandbox, sandbox.view(sandbox.mounts)])
    assert.equal(
      await git.gitWithInput(dir, sizes, `${blob}\n`.repeat(many)),
      '4\n'.repeat(many),
    );

  assert.equal(written.length, 2);

  await assert.rejects(
    sandbox.git.gitWithInput(dir, ['nope'], `${blob}\n`.repeat(many)),
    /git nope failed/,
  );

  for (const file of written) assert.equal(existsSync(file), false);
});

test('a timed-out command reports it', async () => {
  const provider = localBoxes(
    realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-box-'))),
  );

  const sandbox = new CloudSandbox({
    provider,
    repos: [{name: 'app', origin: async () => ({url: originRepo()})}],
    branch: 'loop/t2',
  });

  const res = await sandbox.exec('sleep 5', {timeoutMs: 1000});
  assert.equal(res.timedOut, true);
});

test('ssh remotes are cloned over https', () => {
  assert.equal(
    httpsRemote('git@github.com:acme/app.git'),
    'https://github.com/acme/app.git',
  );

  assert.equal(
    httpsRemote('ssh://git@github.com/acme/app.git'),
    'https://github.com/acme/app.git',
  );

  assert.equal(httpsRemote('https://x.dev/a.git'), 'https://x.dev/a.git');
});

test('daytona splits stdout from stderr and talks to the toolbox', async () => {
  const calls: string[] = [];
  const provider = daytona({
    apiKey: 'k',
    apiUrl: 'https://d.test/api',
    fetch: (async (url: string, init: RequestInit) => {
      calls.push(`${init.method ?? 'GET'} ${url}`);
      if (url.endsWith('/sandbox/b1'))
        return Response.json({
          id: 'b1',
          state: 'started',
          toolboxProxyUrl: 'https://tb.test/',
        });

      if (url.endsWith('/process/execute')) {
        const {command} = JSON.parse(String(init.body)) as {command: string};
        const marker = /(__loop_stderr_[\w-]+__)/.exec(command)![1];

        return Response.json({
          exitCode: 2,
          result: `out\n\n${marker}\nerr\n`,
        });
      }

      return new Response('nope', {status: 404});
    }) as typeof fetch,
  });

  const res = await provider.exec('b1', 'thing');
  assert.deepEqual(res, {exitCode: 2, stdout: 'out\n', stderr: 'err\n'});
  assert.ok(calls.includes('POST https://tb.test/b1/process/execute'));
  assert.equal(await provider.stat('b1', '/missing'), undefined);
});

test('a refused daytona key is a sandbox error, not a model one', async () => {
  const provider = daytona({
    apiKey: 'wrong',
    apiUrl: 'https://d.test/api',
    fetch: (async () =>
      Response.json(
        {statusCode: 401, message: 'Invalid credentials'},
        {status: 401},
      )) as typeof fetch,
  });

  await assert.rejects(provider.create({labels: {}}), (err: unknown) => {
    assert.ok(err instanceof SandboxError);
    assert.equal(err.source, 'sandbox');
    assert.ok(err.unauthorized);
    assert.match(err.message, /Daytona didn't accept/);

    return true;
  });
});

test('daytona installs zsh on box create, launches pty with SHELL=zsh, and retries failed setup', async () => {
  const executed: string[] = [];
  const socketProtocols: string[][] = [];
  let createBody: Record<string, unknown> | undefined;
  let zshSetupCalls = 0;

  const provider = daytona({
    apiKey: 'k',
    apiUrl: 'https://d.test/api',
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith('/sandbox') && init.method === 'POST') {
        createBody = JSON.parse(String(init.body)) as Record<string, unknown>;

        return Response.json({id: 'b2', state: 'started'});
      }

      if (url.endsWith('/sandbox/b2'))
        return Response.json({
          id: 'b2',
          state: 'started',
          toolboxProxyUrl: 'https://tb.test',
        });

      if (url.endsWith('/process/execute')) {
        const {command} = JSON.parse(String(init.body)) as {command: string};
        executed.push(command);
        const marker = /(__loop_stderr_[\w-]+__)/.exec(command)?.[1];

        if (command.includes('ohmyzsh/ohmyzsh.git')) {
          zshSetupCalls += 1;
          if (zshSetupCalls === 1)
            return Response.json({exitCode: 1, result: 'apt failed'});

          return Response.json({
            exitCode: 0,
            result: 'Cloning...\n/usr/bin/zsh\n',
          });
        }

        return Response.json({
          exitCode: 0,
          result: marker ? `ok\n\n${marker}\n` : '',
        });
      }

      return new Response('nope', {status: 404});
    }) as typeof fetch,
    socket: (_url, init) => {
      socketProtocols.push(init.protocols);
      const ws = {
        binaryType: 'arraybuffer',
        readyState: 1,
        send() {},
        close() {},
        onopen: null as (() => void) | null,
        onmessage: null as ((e: {data: unknown}) => void) | null,
        onerror: null as (() => void) | null,
        onclose: null as ((e: {code: number; reason: string}) => void) | null,
      };

      queueMicrotask(() => {
        ws.onopen?.();
        ws.onmessage?.({
          data: JSON.stringify({type: 'control', status: 'connected'}),
        });
      });

      return ws;
    },
  });

  const id = await provider.create({labels: {}});
  assert.equal(id, 'b2');
  assert.equal(createBody?.snapshot, 'daytona-medium');
  assert.equal(createBody?.autoStopInterval, 15);
  assert.equal(createBody?.autoArchiveInterval, 24 * 60);
  assert.equal(createBody?.autoDeleteInterval, 5 * 24 * 60);
  assert.ok(
    executed.some(c => c.includes('PNPM_STORE_DIR')),
    'create configures shared package-manager caches outside worktrees',
  );

  assert.ok(
    executed.some(
      c =>
        c.includes('command -v zsh') &&
        c.includes('ohmyzsh/ohmyzsh.git') &&
        c.includes('robbyrussell') &&
        c.includes('chsh -s'),
    ),
    'create ensures zsh, Oh My Zsh, and login shell are configured',
  );

  // First setup failed (exitCode 1), so openPty retries it and passes SHELL=/usr/bin/zsh.
  assert.ok(provider.openPty);
  const pty = await provider.openPty(id, {
    cwd: '/home/daytona/workspace',
    cols: 80,
    rows: 24,
    env: {TERM: 'xterm-256color'},
    onData() {},
    onExit() {},
  });

  assert.equal(zshSetupCalls, 2);
  const envProto = socketProtocols[0]?.find(p =>
    p.startsWith('X-Daytona-Pty-Envs~'),
  );

  assert.ok(envProto, 'passes env subprotocol to Daytona PTY');
  const decodedEnv = JSON.parse(
    Buffer.from(
      envProto.slice('X-Daytona-Pty-Envs~'.length),
      'base64url',
    ).toString('utf8'),
  ) as Record<string, string>;

  assert.equal(decodedEnv.SHELL, '/usr/bin/zsh');
  assert.equal(decodedEnv.TERM, 'xterm-256color');
  pty.kill();

  await provider.exec(id, 'echo $ZSH_VERSION', {shell: 'zsh'});
  const last = executed.at(-1) ?? '';
  assert.match(last, /command -v .*zsh.*zsh.*-c/);
});

test('replacing a dead box recreates missing cloud worktrees', async () => {
  const remote = originRepo();
  const provider = localBoxes(
    realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-cloud-wt-'))),
  );

  const wtPath = path.join(provider.workdir, '.worktrees', 'wt-1', 'repo');

  const box = new CloudSandbox({
    provider,
    boxId: 'dead-box-id',
    repos: [{name: 'repo', origin: async () => ({url: remote})}],
    worktrees: () => [
      {
        repoName: 'repo',
        path: wtPath,
        branch: 'feat/recovered',
        baseBranch: 'main',
      },
    ],
  });

  const view = box.view([{name: 'repo', path: wtPath}]);
  const text = await view.readFile('a.txt');
  assert.equal(text, 'one\n');
  const branch = await view.git.git(wtPath, [
    'rev-parse',
    '--abbrev-ref',
    'HEAD',
  ]);

  assert.equal(branch, 'feat/recovered');
});

test('auto-stopped box is woken and retried once on stopped/503 errors', async () => {
  const origin = originRepo();
  const inner = localBoxes(
    realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-autostop-'))),
  );

  let starts = 0;
  let simulate503 = false;

  const provider = {
    ...inner,
    async start(id: string) {
      starts += 1;
      await inner.start(id);
    },
    async readFile(id: string, abs: string) {
      if (simulate503) {
        simulate503 = false;
        throw new SandboxError(
          'Cloud sandbox request failed (503): stopped',
          503,
        );
      }

      return inner.readFile(id, abs);
    },
  };

  const sandbox = new CloudSandbox({
    provider,
    repos: [{name: 'app', origin: async () => ({url: origin})}],
    branch: 'loop/autostop',
  });

  // Initial read creates and prepares the box.
  assert.equal(await sandbox.readFile('a.txt'), 'one\n');
  assert.equal(starts, 0);

  // Simulate Daytona auto-stopping the box behind our back (via localBoxes stop).
  assert.ok(sandbox.box);
  await inner.stop(sandbox.box);
  assert.equal(await sandbox.readFile('a.txt'), 'one\n');
  assert.equal(starts, 1, 're-woke stopped box');

  // Simulate a 503 from a view of the sandbox.
  const view = sandbox.view(sandbox.mounts);
  simulate503 = true;
  assert.equal(await view.readFile('a.txt'), 'one\n');
  assert.equal(starts, 2, 'view delegates recovery to parent');

  // Normal ENOENT should NOT trigger a wake retry.
  await assert.rejects(
    sandbox.readFile('does-not-exist.txt'),
    (err: {code?: string}) => err.code === 'ENOENT',
  );

  assert.equal(starts, 2, 'ENOENT does not invalidate or re-wake');
});

test('dynamic gitToken getter picks up updated tokens', async () => {
  const headers: string[] = [];
  let dynamicToken = 'first-secret';
  const stubProvider = {
    name: 'stub',
    workdir: '/workspace',
    async create() {
      return 'b-tok';
    },
    async start() {},
    async stop() {},
    async delete() {},
    async exec(
      _id: string,
      _cmd: string,
      opts?: {env?: Record<string, string>},
    ) {
      if (opts?.env?.GIT_CONFIG_VALUE_0)
        headers.push(opts.env.GIT_CONFIG_VALUE_0);

      return {exitCode: 0, stdout: 'ok\n', stderr: ''};
    },
    async readFile() {
      return '';
    },
    async readBytes() {
      return new Uint8Array();
    },
    async writeFile() {},
    async list() {
      return [];
    },
    async stat(_id: string, abs: string) {
      return abs.endsWith('/.git') ? {size: 0, mtimeMs: 0} : undefined;
    },
  };

  const dynBox = new CloudSandbox({
    provider: stubProvider,
    repos: [
      {
        name: 'app',
        origin: async () => ({url: 'https://github.com/acme/app.git'}),
      },
    ],
    gitToken: () => dynamicToken,
  });

  await dynBox.git.git('/workspace/app', ['status']);
  dynamicToken = 'second-secret';
  await dynBox.git.git('/workspace/app', ['status']);

  assert.equal(headers.length, 2);
  assert.equal(
    headers[0],
    `Authorization: Basic ${Buffer.from('x-access-token:first-secret').toString('base64')}`,
  );

  assert.equal(
    headers[1],
    `Authorization: Basic ${Buffer.from('x-access-token:second-secret').toString('base64')}`,
  );
});

test('daytona execStreaming handles env+shell syntax, flushes tail logs on exit, and aborts on repeated poll errors', async () => {
  let execCommand = '';
  let logReads = 0;
  let statusPolls = 0;
  const chunks: string[] = [];

  const provider = daytona({
    apiKey: 'k',
    apiUrl: 'https://d.test/api',
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith('/sandbox/b-stream'))
        return Response.json({
          id: 'b-stream',
          state: 'started',
          toolboxProxyUrl: 'https://tb.test',
        });

      if (url.endsWith('/process/session') && init.method === 'POST')
        return Response.json({ok: true});

      if (url.includes('/process/session/') && init.method === 'DELETE')
        return Response.json({ok: true});

      if (url.endsWith('/exec') && init.method === 'POST') {
        const body = JSON.parse(String(init.body)) as {command: string};
        execCommand = body.command;

        return Response.json({cmdId: 'cmd-1'});
      }

      if (url.endsWith('/logs')) {
        logReads += 1;

        // First read returns "hello ", final read after exit returns "hello world"
        return new Response(logReads === 1 ? 'hello ' : 'hello world', {
          status: 200,
        });
      }

      if (url.endsWith('/command/cmd-1')) {
        statusPolls += 1;

        return Response.json({exitCode: 0});
      }

      return new Response('not found', {status: 404});
    }) as typeof fetch,
  });

  const res = await provider.exec('b-stream', 'echo hi', {
    cwd: '/home/daytona/workspace',
    env: {FOO: 'bar', BAZ: '1'},
    shell: 'zsh',
    onChunk: c => chunks.push(c),
  });

  // Ensure valid POSIX sh syntax: export FOO='bar' BAZ='1' && if command -v 'zsh' ...
  assert.match(
    execCommand,
    /^cd '\/home\/daytona\/workspace' && export FOO='bar' BAZ='1' && if command -v 'zsh'/,
  );

  assert.equal(statusPolls, 1);
  assert.equal(logReads, 2, 'does a final log read after exitCode is reported');
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, 'hello world');
  assert.deepEqual(chunks, ['hello ', 'world']);

  // Verify repeated poll errors abort instead of looping forever.
  let pollFails = 0;
  const failingProvider = daytona({
    apiKey: 'k',
    apiUrl: 'https://d.test/api',
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith('/sandbox/b-fail'))
        return Response.json({
          id: 'b-fail',
          state: 'started',
          toolboxProxyUrl: 'https://tb.test',
        });

      if (url.endsWith('/process/session') && init.method === 'POST')
        return Response.json({ok: true});

      if (url.includes('/process/session/') && init.method === 'DELETE')
        return Response.json({ok: true});

      if (url.endsWith('/exec') && init.method === 'POST')
        return Response.json({cmdId: 'cmd-2'});

      if (url.endsWith('/logs') || url.endsWith('/command/cmd-2')) {
        pollFails += 1;

        return new Response('box stopped', {status: 503});
      }

      return new Response('not found', {status: 404});
    }) as typeof fetch,
  });

  await assert.rejects(
    failingProvider.exec('b-fail', 'echo hi', {onChunk() {}}),
    /503/,
  );

  assert.ok(pollFails >= 5, 'stopped after consecutive poll failures');
});

test('daytona-pty failed connect does not fire onExit', async () => {
  let exitCalled = false;

  const provider = daytona({
    apiKey: 'k',
    apiUrl: 'https://d.test/api',
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith('/sandbox/b-pty'))
        return Response.json({
          id: 'b-pty',
          state: 'started',
          toolboxProxyUrl: 'https://tb.test',
        });

      if (url.endsWith('/process/execute') && init.method === 'POST')
        return Response.json({exitCode: 0, result: '/usr/bin/zsh\n'});

      return new Response('not found', {status: 404});
    }) as typeof fetch,
    socket: () => {
      const ws = {
        binaryType: 'arraybuffer',
        readyState: 3,
        send() {},
        close() {},
        onopen: null as (() => void) | null,
        onmessage: null as ((e: {data: unknown}) => void) | null,
        onerror: null as (() => void) | null,
        onclose: null as ((e: {code: number; reason: string}) => void) | null,
      };

      queueMicrotask(() => {
        ws.onclose?.({code: 1006, reason: ''});
      });

      return ws;
    },
  });

  assert.ok(provider.openPty);
  await assert.rejects(
    provider.openPty('b-pty', {
      cwd: '/home/daytona/workspace',
      cols: 80,
      rows: 24,
      onData() {},
      onExit() {
        exitCalled = true;
      },
    }),
    /refused the shell \(1006\)/,
  );

  assert.equal(exitCalled, false, 'failed connect must not fire onExit');
});

test('daytona recovers from SANDBOX_NOT_RUNNING / container IP errors, waits for toolbox, and never swallows them in stat', async () => {
  const SANDBOX_NOT_RUNNING_BODY = JSON.stringify({
    statusCode: 400,
    code: 'SANDBOX_NOT_RUNNING',
    message:
      'failed to resolve container IP after 3 attempts: no IP address found. Is the Sandbox started?',
  });

  // 1. isDaytonaBoxStoppedError classifies SANDBOX_NOT_RUNNING 400s, not 404 or unauthorized.
  assert.equal(
    isDaytonaBoxStoppedError(
      new SandboxError(
        `Cloud sandbox request failed (400): ${SANDBOX_NOT_RUNNING_BODY}`,
        400,
      ),
    ),
    true,
  );

  assert.equal(
    isDaytonaBoxStoppedError(new SandboxError('file not found', 404)),
    false,
  );

  assert.equal(
    isDaytonaBoxStoppedError(new SandboxError('bad key', 401)),
    false,
  );

  // 2. stat() must rethrow SANDBOX_NOT_RUNNING 400 instead of returning undefined.
  let toolboxReadyAttempts = 0;
  let startPostCalls = 0;
  let state = 'started';
  let toolboxOnline = false;
  const progressEvents: (CloudProgress | null)[] = [];

  const provider = daytona({
    apiKey: 'k',
    apiUrl: 'https://d.test/api',
    pollIntervalMs: 5,
    toolboxReadyTimeoutMs: 25,
    fetch: (async (url: string, init: RequestInit) => {
      if (
        url.endsWith('/sandbox/b-wake') &&
        (!init.method || init.method === 'GET')
      ) {
        return Response.json({
          id: 'b-wake',
          state,
          toolboxProxyUrl: 'https://tb.test',
        });
      }

      if (url.endsWith('/sandbox/b-wake/start') && init.method === 'POST') {
        startPostCalls += 1;
        state = 'started';
        toolboxOnline = false;
        toolboxReadyAttempts = 0;

        return Response.json({ok: true});
      }

      if (url.includes('/files/info')) {
        if (!toolboxOnline) {
          // After POST /start, become reachable on the 2nd probe.
          if (startPostCalls > 0) {
            toolboxReadyAttempts += 1;

            if (toolboxReadyAttempts >= 2) {
              toolboxOnline = true;
            }
          }

          if (!toolboxOnline) {
            return new Response(SANDBOX_NOT_RUNNING_BODY, {status: 400});
          }
        }

        if (url.includes('.git')) {
          return Response.json({size: 4096});
        }

        return Response.json({size: 10});
      }

      if (url.includes('/files/download')) {
        if (!toolboxOnline) {
          return new Response(SANDBOX_NOT_RUNNING_BODY, {status: 400});
        }

        return new Response('hello from recovered box\n', {status: 200});
      }

      return new Response('not found', {status: 404});
    }) as typeof fetch,
  });

  await assert.rejects(
    provider.stat('b-wake', '/home/daytona/workspace/app/.git'),
    (err: unknown) =>
      err instanceof SandboxError &&
      err.status === 400 &&
      /SANDBOX_NOT_RUNNING/.test(err.message),
  );

  // 3. CloudSandbox wakes the box, falls through to POST /start when control plane says 'started'
  //    but toolbox stays unreachable, waits for toolbox readiness, emits progress, and succeeds.
  const sandbox = new CloudSandbox({
    provider,
    repos: [
      {name: 'app', origin: async () => ({url: 'https://example.com/app.git'})},
    ],
    boxId: 'b-wake',
    onProgress: p => progressEvents.push(p),
  });

  const content = await sandbox.readFile('hello.txt');
  assert.equal(content, 'hello from recovered box\n');
  assert.equal(
    startPostCalls,
    1,
    'triggered POST /start when toolbox was unreachable',
  );

  assert.ok(
    progressEvents.some(p => p?.stage === 'waking'),
    'emitted waking stage',
  );

  assert.ok(
    progressEvents.some(p => p?.stage === 'connecting'),
    'emitted connecting stage while waiting for toolbox',
  );

  assert.equal(
    progressEvents.at(-1),
    null,
    'clears progress once the sandbox is ready',
  );

  // 4. If the box auto-stops mid-session (returns SANDBOX_NOT_RUNNING), withBox wakes and retries automatically.
  toolboxOnline = false;
  state = 'stopped';
  const again = await sandbox.readFile('hello.txt');
  assert.equal(again, 'hello from recovered box\n');
  assert.equal(
    startPostCalls,
    2,
    'auto-woke and retried on SANDBOX_NOT_RUNNING',
  );
});

test('CloudProviderRegistry registers and instantiates providers generically', () => {
  const registry = new CloudProviderRegistry().register(daytonaProvider);
  assert.equal(registry.has('daytona'), true);
  assert.equal(registry.get('daytona')?.label, 'Daytona');
  assert.equal(registry.list().length, 1);

  const instance = registry.create('daytona', {apiKey: 'test-key'});
  assert.equal(instance.name, 'daytona');

  assert.throws(
    () => registry.create('unknown', {}),
    /Unknown cloud sandbox provider/,
  );
});

test('CloudSandbox creates and persists a scratch folder when origin returns null', async () => {
  const boxes = localBoxes(mkdtempSync(path.join(tmpdir(), 'loop-boxes-')));
  const stages: (string | undefined)[] = [];
  let boxId = '';

  const sandbox = new CloudSandbox({
    provider: boxes,
    repos: [{name: 'Personal', origin: async () => null}],
    onBox: id => {
      boxId = id;
    },
    onProgress: p => {
      if (p) stages.push(p.stage);
    },
  });

  await sandbox.writeFile('notes.md', 'hello scratch\n');
  assert.equal(await sandbox.readFile('notes.md'), 'hello scratch\n');
  const pwd = await sandbox.exec('pwd');
  assert.equal(pwd.exitCode, 0);
  assert.ok(pwd.output.trim().endsWith('/Personal'));
  assert.equal(stages.includes('cloning'), false);

  // Reopening the same box preserves files without re-creating or cloning.
  await sandbox.stop();
  const reopened = new CloudSandbox({
    provider: boxes,
    repos: [{name: 'Personal', origin: async () => null}],
    boxId,
  });

  assert.equal(await reopened.readFile('notes.md'), 'hello scratch\n');
});
