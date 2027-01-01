import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {
  type BoxPtyOptions,
  CloudSandbox,
  localBoxes,
  machineEnv,
} from '../src/index.ts';

const root = mkdtempSync(join(tmpdir(), 'loop-boxes-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('machine environments keep only what a shell needs, plus what is asked for', () => {
  const env = machineEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/a',
      LC_ALL: 'C',
      N8N_LOOP_SECRET_KEY: 'secret',
      N8N_LOOP_DATABASE_URL: 'postgres://x',
      GOOGLE_CLIENT_SECRET: 'g',
    },
    {TERM: 'xterm'},
  );

  assert.deepEqual(env, {
    PATH: '/usr/bin',
    HOME: '/home/a',
    LC_ALL: 'C',
    TERM: 'xterm',
  });
});

test("commands on a local box don't see the server's secrets", async () => {
  process.env.N8N_LOOP_SECRET_KEY = 'do-not-leak';

  try {
    const boxes = localBoxes(root);
    const id = await boxes.create({labels: {}});
    const r = await boxes.exec(id, 'env', {env: {ASKED: 'yes'}});

    assert.equal(r.exitCode, 0);
    assert.match(r.stdout, /^ASKED=yes$/m);
    assert.doesNotMatch(r.stdout, /do-not-leak/);
  } finally {
    delete process.env.N8N_LOOP_SECRET_KEY;
  }
});

test('characters split between two reads of a local box arrive whole', async () => {
  const boxes = localBoxes(root);
  const id = await boxes.create({labels: {}});
  // Three bytes each, so no power-of-two read ends between two of them.
  const text = '€'.repeat(100_000);
  writeFileSync(join(root, 'euro.txt'), text);
  let streamed = '';
  const r = await boxes.exec(id, 'cat euro.txt; cat euro.txt >&2', {
    cwd: root,
    onChunk: chunk => (streamed += chunk),
  });

  assert.ok(r.stdout === text, 'stdout is damaged');
  assert.ok(r.stderr === text, 'stderr is damaged');
  assert.equal(streamed.length, 2 * text.length);
});

test('a local box opens a terminal that runs what is typed and ends', async () => {
  process.env.N8N_LOOP_SECRET_KEY = 'do-not-leak';
  const boxes = localBoxes(root);
  const id = await boxes.create({labels: {}});
  let out = '';
  const exited = new Promise<number>(resolve => {
    void openPty(boxes, id, {
      cwd: root,
      cols: 80,
      rows: 24,
      env: {GREETING: 'hello-from-pty'},
      onData: d => (out += d),
      onExit: resolve,
    }).then(pty => {
      pty.write('echo "$GREETING:${N8N_LOOP_SECRET_KEY:-none}"; exit 3\n');
    });
  });

  try {
    assert.equal(await exited, 3);
    assert.match(out, /hello-from-pty:none/);
    assert.doesNotMatch(out, /do-not-leak/);
    assert.doesNotMatch(out, /loop-tty/);
  } finally {
    delete process.env.N8N_LOOP_SECRET_KEY;
  }
});

test('a local terminal follows the window when it is resized', async () => {
  const boxes = localBoxes(root);
  const id = await boxes.create({labels: {}});
  let out = '';

  let sawSize: () => void = () => {};

  const sized = new Promise<void>(resolve => (sawSize = resolve));
  const pty = await openPty(boxes, id, {
    cwd: root,
    cols: 80,
    rows: 24,
    onData: d => {
      out += d;
      if (/SIZE=40 132/.test(out)) sawSize();
    },
    onExit: () => {},
  });

  try {
    pty.resize(132, 40);

    // The resize runs beside the shell; ask until it has landed.
    for (let i = 0; i < 20 && !/SIZE=40 132/.test(out); i++) {
      pty.write('echo SIZE=$(stty size)\n');
      await Promise.race([sized, new Promise(r => setTimeout(r, 250))]);
    }

    assert.match(out, /SIZE=40 132/);
    assert.doesNotMatch(out, /loop-tty/);
  } finally {
    pty.kill();
  }
});

function availableUtf8Locale(): string {
  for (const candidate of ['pt_BR.UTF-8', 'en_US.UTF-8', 'C.UTF-8', 'UTF-8']) {
    try {
      const charmap = execFileSync('locale', ['charmap'], {
        encoding: 'utf8',
        env: {...process.env, LC_ALL: candidate},
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();

      if (charmap === 'UTF-8') return candidate;
    } catch {
      // Try next candidate.
    }
  }

  return 'C.UTF-8';
}

test('CloudSandbox pins internal git messages to English under LC_ALL while preserving LC_CTYPE and agent shell locale', async () => {
  const utf8Locale = availableUtf8Locale();
  const prevLanguage = process.env.LANGUAGE;
  const prevLcAll = process.env.LC_ALL;
  const prevLcCtype = process.env.LC_CTYPE;

  process.env.LANGUAGE = 'pt_BR';
  process.env.LC_ALL = utf8Locale;
  delete process.env.LC_CTYPE;

  try {
    const originDir = join(root, 'cloud-locale-origin');
    const boxDir = join(root, 'cloud-locale-box');
    mkdirSync(originDir, {recursive: true});
    mkdirSync(boxDir, {recursive: true});

    execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: originDir});
    execFileSync('git', ['config', 'user.email', 't@example.com'], {
      cwd: originDir,
    });

    execFileSync('git', ['config', 'user.name', 't'], {cwd: originDir});
    writeFileSync(join(originDir, 'a.txt'), 'one\n');
    execFileSync('git', ['add', 'a.txt'], {cwd: originDir});
    execFileSync('git', ['commit', '-qm', 'init'], {cwd: originDir});

    const cloud = new CloudSandbox({
      provider: localBoxes(boxDir),
      repos: [{name: 'app', origin: async () => ({url: originDir})}],
      branch: 'loop/locale-test',
    });

    const repoDir = cloud.mounts[0]!.path;

    // Internal cloud git must emit English messages even when the provider inherits LC_ALL.
    await assert.rejects(
      cloud.git.gitRaw(repoDir, ['rev-list', '--count', 'nonexistent..HEAD']),
      /unknown revision|ambiguous argument/i,
    );

    // Also verify internal cloud git unsets LC_ALL, sets LC_MESSAGES=C & LANGUAGE=C, and keeps UTF-8 LC_CTYPE.
    const localeCheck = await cloud.git.gitRaw(repoDir, [
      '-c',
      'alias.check-locale=!sh -c \'printf "LC_MESSAGES=%s\\nLANGUAGE=%s\\nLC_CTYPE=%s\\nLC_ALL_SET=%s\\nCHARMAP=%s\\n" "$LC_MESSAGES" "$LANGUAGE" "$LC_CTYPE" "${LC_ALL+yes}" "$(locale charmap)"\'',
      'check-locale',
    ]);

    assert.match(localeCheck, /^LC_MESSAGES=C$/m);
    assert.match(localeCheck, /^LANGUAGE=C$/m);
    assert.equal(
      localeCheck.includes(`LC_CTYPE=${utf8Locale}\n`),
      true,
      localeCheck,
    );

    assert.match(localeCheck, /^LC_ALL_SET=$/m);
    assert.match(localeCheck, /^CHARMAP=UTF-8$/m);

    // Agent shell commands via CloudSandbox.exec must retain the user's locale unchanged.
    const agentLocale = await cloud.exec(
      'printf "%s:%s" "$LANGUAGE" "$LC_ALL"',
    );

    assert.equal(agentLocale.exitCode, 0, agentLocale.output);
    assert.equal(agentLocale.output, `pt_BR:${utf8Locale}`);
  } finally {
    if (prevLanguage === undefined) delete process.env.LANGUAGE;
    else process.env.LANGUAGE = prevLanguage;
    if (prevLcAll === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = prevLcAll;
    if (prevLcCtype === undefined) delete process.env.LC_CTYPE;
    else process.env.LC_CTYPE = prevLcCtype;
  }
});

function openPty(
  boxes: ReturnType<typeof localBoxes>,
  id: string,
  opts: BoxPtyOptions,
) {
  assert.ok(boxes.openPty, 'local boxes open terminals');

  return boxes.openPty(id, opts);
}
