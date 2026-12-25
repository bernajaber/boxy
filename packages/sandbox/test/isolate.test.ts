import assert from 'node:assert/strict';
import {execFile, spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

import {bubblewrapAvailable} from '../src/bubblewrap.ts';
import {isolate} from '../src/isolate.ts';
import {isolatedProfile, seatbeltAvailable} from '../src/seatbelt.ts';

/** Runs a program to its end, collecting what it sent. */
async function run(source: string, ...send: unknown[]) {
  const messages: unknown[] = [];
  const reason = await new Promise<string>(resolve => {
    const program = isolate(
      source,
      {message: m => messages.push(m), exit: resolve},
      true,
    );

    program.ref();
    for (const message of send) program.send(message);
  });

  return {messages, reason};
}

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const osIsolation = seatbeltAvailable() || bubblewrapAvailable();

test('an isolated program computes and answers, whatever the text it is sent', async () => {
  const texts = ['a\u2028b\nc', 'é'.repeat(300_000), '"\\'];
  const {messages, reason} = await run(
    `let all = '';
    process.stdin.setEncoding('utf8').on('data', d => {
      all += d;
      const lines = all.split('\\n');
      if (lines.length < 4) return;
      for (const line of lines.slice(0, 3)) console.log(line);
      process.exitCode = 3;
      process.stdin.destroy();
    });`,
    ...texts,
  );

  assert.deepEqual(messages, texts);
  assert.equal(reason, 'it exited (3)');
});

test('an isolated program has no files, commands, network, secrets or say over other processes', async t => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-isolate-')));
  writeFileSync(path.join(dir, 'private.txt'), 'private');
  process.env.ISOLATE_TEST_SECRET = 'secret';

  let connections = 0;
  const server = createServer(socket => {
    connections++;
    socket.destroy();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    delete process.env.ISOLATE_TEST_SECRET;
    server.close();
    rmSync(dir, {recursive: true, force: true});
  });

  const {port} = server.address() as {port: number};
  const {messages} = await run(`
    const fs = require('node:fs');
    const attempt = f => { try { return f() ?? 'done'; } catch { return 'refused'; } };
    const result = {
      read: attempt(() => fs.readFileSync(${JSON.stringify(path.join(dir, 'private.txt'))}, 'utf8')),
      write: attempt(() => fs.writeFileSync(${JSON.stringify(path.join(dir, 'written.txt'))}, 'x')),
      command: attempt(() => require('node:child_process').execFileSync('/bin/echo', ['ran'], {encoding: 'utf8'})),
      worker: attempt(() => { new (require('node:worker_threads').Worker)('', {eval: true}); }),
      secret: process.env.ISOLATE_TEST_SECRET ?? 'refused',
      signal: attempt(() => process.kill(${process.pid}, 0)),
    };
    const finish = network => { console.log(JSON.stringify({...result, network})); process.exit(); };
    require('node:net').connect(${port}, '127.0.0.1')
      .on('connect', () => finish('connected'))
      .on('error', () => finish('refused'));
  `);

  const open = osIsolation ? 'refused' : undefined;
  const {signal, network, ...rest} = messages[0] as Record<string, unknown>;
  assert.deepEqual(rest, {
    read: 'refused',
    write: 'refused',
    command: 'refused',
    worker: 'refused',
    secret: 'refused',
  });

  assert.equal(existsSync(path.join(dir, 'written.txt')), false);

  // Node's permission model covers neither of these; Seatbelt and Bubblewrap do.
  if (open) {
    assert.deepEqual({signal, network}, {signal: open, network: open});
    assert.equal(connections, 0);
  }
});

test(
  'the Seatbelt profile alone, without Node’s permission model, allows no files or commands',
  {skip: !seatbeltAvailable()},
  () => {
    const {stdout, stderr} = spawnSync(
      '/usr/bin/sandbox-exec',
      [
        '-p',
        isolatedProfile(process.execPath),
        process.execPath,
        '-e',
        `const fs = require('node:fs');
        const attempt = f => { try { f(); return 'done'; } catch (err) { return err.code; } };
        console.log([
          attempt(() => fs.readdirSync(${JSON.stringify(process.env.HOME)})),
          attempt(() => fs.statSync(${JSON.stringify(import.meta.filename)})),
          attempt(() => fs.writeFileSync('/private/tmp/loop-isolate-escaped', 'x')),
          attempt(() => { throw require('node:child_process').spawnSync('/bin/echo').error; }),
          attempt(() => { throw require('node:child_process').spawnSync(process.execPath, ['-v']).error; }),
        ].join());`,
      ],
      {encoding: 'utf8', env: {OPENSSL_CONF: '/dev/null'}, cwd: '/'},
    );

    assert.equal(stdout.trim(), 'EPERM,EPERM,EPERM,EPERM,EPERM', stderr);
  },
);

test(
  'where the app saw Bubblewrap work, it encloses programs whatever the thread uses for commands',
  {skip: !bubblewrapAvailable()},
  async t => {
    const before = process.env.LOOP_BWRAP;
    process.env.LOOP_BWRAP = 'system';
    t.after(() => {
      if (before === undefined) delete process.env.LOOP_BWRAP;
      else process.env.LOOP_BWRAP = before;
    });

    const interfaces = await new Promise(resolve => {
      const program = isolate(
        `console.log(JSON.stringify(Object.keys(require('node:os').networkInterfaces())));`,
        {message: resolve, exit: resolve},
      );

      program.ref();
    });

    assert.deepEqual(interfaces, ['lo']);
  },
);

test('a profile names the whole app an Electron program is part of, and quotes its path', () => {
  const profile = isolatedProfile(
    '/Applications/My "App".app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper',
  );

  assert.match(profile, /\(subpath "\/Applications\/My \\"App\\"\.app"\)/);
  assert.doesNotMatch(profile, /subpath "[^"]*Helper/);
});

test('a program that prints something else, or too much, is ended', async () => {
  const other = await run(`console.log('{"a":'); setInterval(() => {}, 1000);`);
  assert.deepEqual(other, {
    messages: [],
    reason: 'it sent something other than JSON',
  });

  const flood = await run(`
    const text = 'x'.repeat(8 * 1024 * 1024);
    const write = () => process.stdout.write(text, write);
    write();
  `);

  assert.deepEqual(flood, {messages: [], reason: 'it sent too much at once'});
});

test('a program that doesn’t read what it is sent is ended before that fills the memory', async () => {
  const reason = await new Promise<string>(resolve => {
    const program = isolate('setInterval(() => {}, 1000);', {
      message: () => {},
      exit: resolve,
    });

    const text = 'x'.repeat(32 * 1024 * 1024);
    for (let i = 0; i < 9; i++) program.send(text);
  });

  assert.equal(reason, 'it stopped reading');
});

test('a program that fails says why', async () => {
  const {reason} = await run(`throw new Error('broken inside');`);
  assert.match(reason, /^it exited \(1\).*broken inside/s);
});

test(
  'a program neither keeps the host running nor outlives it, even when stuck',
  {timeout: 30_000},
  async () => {
    const {stdout} = await promisify(execFile)(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import {isolate} from ${JSON.stringify(new URL('../src/isolate.ts', import.meta.url).href)};
    const on = {message: m => console.log(m.pid), exit: () => {}};
    // In a Linux container's own process namespace the id would mean nothing here, so without Bubblewrap.
    isolate('console.log(JSON.stringify({pid: process.pid})); setTimeout(() => { for (;;); });', on);
    isolate('console.log(JSON.stringify({pid: process.pid})); process.stdin.resume();', on);
    // Long enough for both to print; nothing else keeps this process here.
    let left = 2;
    const log = console.log;
    const hold = setInterval(() => {}, 1000);
    console.log = pid => { log(pid); if (!--left) clearInterval(hold); };`,
    ]);

    const pids = stdout.trim().split('\n').map(Number);
    assert.equal(pids.length, 2);

    for (const end = Date.now() + 10_000; pids.some(alive) && Date.now() < end;)
      await delay(20);

    assert.deepEqual(pids.filter(alive), []);
  },
);
