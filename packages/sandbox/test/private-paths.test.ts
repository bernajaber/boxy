import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {isPrivate, LocalSandbox} from '../src/index.ts';
import {seatbeltAvailable} from '../src/seatbelt.ts';

const mac = {skip: !seatbeltAvailable()};
const posix = {skip: process.platform === 'win32'};

// Short, as a socket's path has to be.
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'priv-')));
after(() => rmSync(scratch, {recursive: true, force: true}));

/** An app's data folder with a key and a database, and a project beside it, or around it. */
function setup({around = false, readOnly = false} = {}) {
  const base = mkdtempSync(path.join(scratch, 'a-'));
  const data = path.join(base, 'data');
  const root = around ? base : path.join(base, 'app');
  const key = path.join(data, 'auth.json');
  mkdirSync(path.join(data, 'database', 'pg'), {recursive: true});
  mkdirSync(root, {recursive: true});
  writeFileSync(key, 'the-key');
  writeFileSync(`${key}.123.tmp`, 'the-key');
  writeFileSync(path.join(data, 'database', 'pg', 'table'), 'the-key');
  writeFileSync(path.join(data, 'settings.json'), 'a setting');

  const sandbox = new LocalSandbox({
    root,
    allowNetwork: 'full',
    privatePaths: ['auth.json', 'database', 'host.sock'].map(name =>
      path.join(data, name),
    ),
  });

  return {
    data,
    root,
    key,
    sandbox,
    sh: async (command: string) =>
      (await sandbox.exec(command, {readOnly})).output,
  };
}

const id = (file: string) => {
  const {dev, ino} = statSync(file);

  return `/.vol/${dev}/${ino}`;
};

for (const readOnly of [false, true])
  test(
    `a ${readOnly ? 'read-only ' : ''}command cannot read what is private, whatever name it uses`,
    mac,
    async () => {
      const {data, root, key, sh} = setup({readOnly});
      const table = path.join(data, 'database/pg/table');
      symlinkSync(key, path.join(root, 'link'));

      for (const file of [
        key,
        `${key}.123.tmp`,
        table,
        path.join(data, 'AUTH.JSON'),
        `/System/Volumes/Data${key}`,
        id(key),
        id(table),
        'link',
      ])
        assert.match(await sh(`cat '${file}'`), /not permitted/, file);

      for (const copy of ['cp -c', 'cp', 'ln'])
        assert.doesNotMatch(
          await sh(`${copy} '${key}' "$TMPDIR/copy"; cat "$TMPDIR/copy"`),
          /the-key/,
          copy,
        );

      // The rest of the folder is open as before, and the file is there to see.
      assert.equal(await sh(`cat '${data}/settings.json'`), 'a setting');
      assert.match(await sh(`ls -l '${data}'`), /auth\.json/);
    },
  );

test(
  'a project around the data folder does not open it, or let it be moved',
  mac,
  async () => {
    const {data, key, sandbox, sh} = setup({around: true});
    assert.match(await sh('cat data/auth.json'), /not permitted/);
    assert.match(await sh('mv data moved; cat moved/auth.json'), /not permit/);
    assert.match(await sh('mv data/database data/d'), /not permitted/);
    assert.match(await sh('echo mine > data/auth.json'), /not permitted/);
    assert.ok(existsSync(key));
    assert.equal(await sh('echo x > data/new && cat data/new'), 'x\n');

    // The search tools' ripgrep, which runs outside the sandbox.
    const {stdout} = await sandbox.run(
      'rg',
      ['-uu', '--no-messages', '-l', 'key|setting', '.'],
      {
        cwd: data,
      },
    );

    assert.equal(stdout, './settings.json\n');
  },
);

test(
  "a search follows no link to what is private, even when the user's own settings follow links",
  mac,
  async t => {
    const {root, key, sandbox} = setup();
    symlinkSync(key, path.join(root, 'link.txt'));
    writeFileSync(path.join(root, 'mine.txt'), 'the-key too');
    const config = path.join(root, '..', 'ripgreprc');
    writeFileSync(config, '--follow\n--no-messages\n');
    process.env.RIPGREP_CONFIG_PATH = config;
    t.after(() => delete process.env.RIPGREP_CONFIG_PATH);

    const {stdout} = await sandbox.run('rg', ['the-key', '.'], {cwd: root});
    assert.equal(stdout, './mine.txt:the-key too\n');
  },
);

test(
  'a program that is not installed is told apart from one that fails',
  mac,
  async () => {
    const {root, sandbox} = setup();
    await assert.rejects(sandbox.run('loop-no-such-binary', [], {cwd: root}), {
      code: 'ENOENT',
    });

    const {exitCode} = await sandbox.run('/bin/sh', ['-c', 'exit 71'], {
      cwd: root,
    });

    assert.equal(exitCode, 71);
  },
);

test('a command cannot use the socket of the app', mac, async () => {
  const {data, root, sandbox} = setup();
  const sockets = [path.join(data, 'host.sock'), path.join(root, 'own.sock')];

  const servers = await Promise.all(
    sockets.map(async socket => {
      const server = createServer(client => client.end('hello'));
      await new Promise<void>(done => server.listen(socket, done));

      return server;
    }),
  );

  const talk = `const s = require('net').connect(process.argv[1]); s.on('data', d => console.log(String(d))); s.on('error', e => console.log(e.code))`;

  try {
    for (const allowNetwork of ['full', 'git', 'off'] as const) {
      const box = new LocalSandbox({
        root,
        allowNetwork,
        privatePaths: [sockets[0]!],
      });

      const said = await Promise.all(
        sockets.map(
          async socket =>
            (await box.exec(`'${process.execPath}' -e "${talk}" '${socket}'`))
              .output,
        ),
      );

      assert.deepEqual(said, ['EPERM\n', 'hello\n'], allowNetwork);
    }

    // The user can still approve it.
    const {output} = await sandbox.exec(
      `'${process.execPath}' -e "${talk}" '${sockets[0]}'`,
      {unsandboxed: true},
    );

    assert.equal(output, 'hello\n');
  } finally {
    for (const server of servers) server.close();
  }
});

test('file tools refuse what is private, without asking', posix, async () => {
  const {data, root, key, sandbox} = setup();
  const link = path.join(root, 'AGENTS.md');
  symlinkSync(key, link);
  symlinkSync(path.join(data, 'database'), path.join(root, 'db'));
  sandbox.allowFolder(data);

  const names = [key, `${key}.123.tmp`, 'AGENTS.md', 'db/pg/table'];

  // The other names that macOS takes for these files: `ſ` is an s to it.
  if (process.platform === 'darwin') {
    const table = path.join(data, 'database', 'pg', 'table');
    const numbered = path.join(root, 'numbered');
    symlinkSync(id(table), numbered);
    symlinkSync('/', path.join(root, 'top'));
    assert.ok(isPrivate(`/${id(key)}`, [key]));
    assert.ok(isPrivate(path.join(root, 'top') + id(key), [key]));
    names.push(
      path.join(data, 'AUTH.JSON'),
      path.join(data, 'auth.j\u017Fon'),
      path.join(data, 'databa\u017Fe', 'pg', 'table'),
      `/System/Volumes/Data${key}`,
      `/.nofollow${key}`,
      id(key),
      id(table),
      `${id(data)}/auth.json`,
      numbered,
      `top${id(key)}`,
    );
  }

  for (const name of names) {
    assert.equal(sandbox.outsideFolder(name), undefined, name);
    await assert.rejects(sandbox.readFile(name), /keys and data/, name);
    await assert.rejects(sandbox.readBytes(name), /keys and data/, name);
    await assert.rejects(sandbox.writeFile(name, 'x'), /keys and data/, name);
  }

  // Neither can they make a file there.
  const missing = path.join(root, 'later');
  symlinkSync(path.join(data, 'host.sock'), missing);

  for (const name of [
    path.join(data, 'database', 'pg', 'new.conf'),
    path.join(data, 'auth.json.9.tmp'),
    path.join(data, 'Host.sock'),
    missing,
  ]) {
    assert.equal(sandbox.outsideFolder(name), undefined, name);
    await assert.rejects(sandbox.writeFile(name, 'x'), /keys and data/, name);
  }

  await sandbox.writeFile(path.join(data, 'other', 'auth.json'), 'mine');

  // Not even the folder is there yet.
  const later = path.join(data, 'later');
  const early = new LocalSandbox({
    root: data,
    privatePaths: [path.join(later, 'mcp-auth.json')],
  });

  await assert.rejects(early.writeFile('later/mcp-auth.json', 'x'), /keys and/);
  assert.ok(!existsSync(later));

  // How the instructions of a project are read.
  await assert.rejects(sandbox.readAbsolute(link), /keys and data/);
  assert.equal(
    await sandbox.readFile(path.join(data, 'settings.json')),
    'a setting',
  );
});
