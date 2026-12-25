import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

async function setup() {
  const base = mkdtempSync(join(tmpdir(), 'loop-explorer-'));
  const app = join(base, 'app');
  const host = await createHost({
    env: testEnv(join(base, 'data')),
    loadCatalog: false,
  });

  const {store} = host.context;
  const project = store.createProject({
    name: 'app',
    sources: [{kind: 'folder', path: app}],
  });

  const thread = store.createThread(project.id, 't');
  store.setActive(project.id, thread.id);

  return {host, app};
}

test('createEntry makes a file or folder, and refuses to overwrite one that exists', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/new.txt', 'file');
  assert.ok(existsSync(join(app, 'new.txt')));

  await host.handlers.createEntry('app/sub', 'folder');
  assert.ok(existsSync(join(app, 'sub')));

  await assert.rejects(
    async () => host.handlers.createEntry('app/new.txt', 'file'),
    /already exists/,
  );

  await host.dispose(0);
});

test('renamePath moves a file within its folder, and refuses a backslash or a name already taken', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/a.txt', 'file');
  await host.handlers.createEntry('app/b.txt', 'file');

  await host.handlers.renamePath('app/a.txt', 'renamed.txt');
  assert.ok(!existsSync(join(app, 'a.txt')));
  assert.ok(existsSync(join(app, 'renamed.txt')));

  await assert.rejects(
    async () => host.handlers.renamePath('app/renamed.txt', 'evil\\txt'),
    /backslash/,
  );

  await assert.rejects(
    async () => host.handlers.renamePath('app/renamed.txt', 'b.txt'),
    /already exists/,
  );

  await host.dispose(0);
});

test('renamePath changes only the case of a name, even on a case-insensitive disk', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/Foo.txt', 'file');
  await host.handlers.renamePath('app/Foo.txt', 'foo.txt');
  assert.ok(readdirSync(app).includes('foo.txt'));
  assert.ok(!readdirSync(app).includes('Foo.txt'));

  await host.dispose(0);
});

test('renamePath moves a file to a destination path with a slash, across folders', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/sub', 'folder');
  await host.handlers.createEntry('app/a.txt', 'file');

  await host.handlers.renamePath('app/a.txt', 'app/sub/a.txt');
  assert.ok(!existsSync(join(app, 'a.txt')));
  assert.ok(existsSync(join(app, 'sub', 'a.txt')));

  await host.handlers.createEntry('app/sub/clash.txt', 'file');
  await host.handlers.createEntry('app/clash.txt', 'file');

  await assert.rejects(
    async () => host.handlers.renamePath('app/clash.txt', 'app/sub/clash.txt'),
    /already exists/,
  );

  await host.dispose(0);
});

test('renamePath refuses to move a folder into itself or its own child', async () => {
  const {host} = await setup();

  await host.handlers.createEntry('app/sub', 'folder');
  await host.handlers.createEntry('app/sub/child', 'folder');

  await assert.rejects(
    async () => host.handlers.renamePath('app/sub', 'app/sub/moved'),
    /itself/,
  );

  await assert.rejects(
    async () => host.handlers.renamePath('app/sub', 'app/sub/child/moved'),
    /itself/,
  );

  await host.dispose(0);
});

test('duplicatePath copies a file beside itself, numbering repeats', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/a.txt', 'file');

  const first = await host.handlers.duplicatePath('app/a.txt');
  assert.equal(first, 'app/a copy.txt');
  assert.ok(existsSync(join(app, 'a copy.txt')));

  const second = await host.handlers.duplicatePath('app/a.txt');
  assert.equal(second, 'app/a copy 2.txt');
  assert.ok(existsSync(join(app, 'a copy 2.txt')));

  await host.dispose(0);
});

test('duplicatePath copies a folder and its contents', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/sub', 'folder');
  await host.handlers.createEntry('app/sub/inner.txt', 'file');

  const dup = await host.handlers.duplicatePath('app/sub');
  assert.equal(dup, 'app/sub copy');
  assert.ok(existsSync(join(app, 'sub copy', 'inner.txt')));

  await host.dispose(0);
});

test('listDir shows dotfiles and git-ignored files by default, and can hide either', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/visible.txt', 'file');
  await host.handlers.createEntry('app/.hidden', 'file');
  execFileSync('git', ['init', '-q'], {cwd: app});
  writeFileSync(join(app, '.gitignore'), 'ignored.txt\n');
  await host.handlers.createEntry('app/ignored.txt', 'file');

  const names = (es: {name: string}[]) => es.map(e => e.name).sort();

  assert.deepEqual(
    names(await host.handlers.listDir('app')),
    ['.gitignore', '.hidden', 'ignored.txt', 'visible.txt'].sort(),
  );

  assert.deepEqual(
    names(await host.handlers.listDir('app', {dotfiles: false, ignored: true})),
    ['ignored.txt', 'visible.txt'],
  );

  assert.deepEqual(
    names(await host.handlers.listDir('app', {dotfiles: true, ignored: false})),
    ['.gitignore', '.hidden', 'visible.txt'],
  );

  await host.dispose(0);
});

test('gitless folders hide dotfiles in listDir, searchFiles, and searchCode by default, while git repos include them', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/notes.txt', 'file');
  writeFileSync(join(app, 'notes.txt'), 'needle in notes\n');
  await host.handlers.createEntry('app/.n8n-loop/state.json', 'file');
  writeFileSync(join(app, '.n8n-loop', 'state.json'), 'needle in hidden\n');
  await host.handlers.createEntry('app/.env', 'file');
  writeFileSync(join(app, '.env'), 'needle in env\n');

  const names = (es: {name: string}[]) => es.map(e => e.name).sort();

  // Gitless: dotfiles stay hidden unless explicitly requested.
  assert.deepEqual(names(await host.handlers.listDir('app')), ['notes.txt']);
  assert.deepEqual(
    names(await host.handlers.listDir('app', {dotfiles: true, ignored: true})),
    ['.env', '.n8n-loop', 'notes.txt'],
  );

  assert.deepEqual(await host.handlers.searchFiles('', 'state'), []);
  assert.deepEqual(await host.handlers.searchFiles('', 'env'), []);
  assert.deepEqual(await host.handlers.searchFiles('', 'notes'), [
    'app/notes.txt',
  ]);

  assert.deepEqual(
    (await host.handlers.searchCode('', 'needle')).map(m => m.path),
    ['app/notes.txt'],
  );

  // Once it's a git repo, dotfiles are included by default across all three.
  execFileSync('git', ['init', '-q'], {cwd: app});
  assert.deepEqual(names(await host.handlers.listDir('app')), [
    '.env',
    '.n8n-loop',
    'notes.txt',
  ]);

  assert.deepEqual(await host.handlers.searchFiles('', 'state'), [
    'app/.n8n-loop/state.json',
  ]);

  assert.deepEqual(
    (await host.handlers.searchCode('', 'needle')).map(m => m.path).sort(),
    ['app/.env', 'app/.n8n-loop/state.json', 'app/notes.txt'],
  );

  await host.dispose(0);
});

test(
  'searchCode finds what it can next to a folder that cannot be read, and still says when a search is wrong',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'needs file permissions that apply'
        : false,
  },
  async t => {
    const {host, app} = await setup();
    const locked = join(app, 'locked');
    mkdirSync(locked, {recursive: true});
    writeFileSync(join(app, 'notes.txt'), 'needle\n');
    chmodSync(locked, 0);
    t.after(async () => {
      chmodSync(locked, 0o700);
      await host.dispose(0);
    });

    const search = async (query: string, regex = false) =>
      (
        await host.handlers.searchCode('', query, {
          caseSensitive: false,
          wholeWord: false,
          regex,
          include: '',
          exclude: '',
        })
      ).map(m => m.path);

    assert.deepEqual(await search('needle'), ['app/notes.txt']);
    assert.deepEqual(await search('absent'), []);
    await assert.rejects(search('needle(', true), /regex parse error/);
  },
);

test('deletePath removes a file for good when there is no desktop shell to trash it', async () => {
  const {host, app} = await setup();

  await host.handlers.createEntry('app/gone.txt', 'file');
  assert.ok(existsSync(join(app, 'gone.txt')));

  await host.handlers.deletePath('app/gone.txt');
  assert.ok(!existsSync(join(app, 'gone.txt')));

  await host.dispose(0);
});

test('New File refuses a dangling link instead of writing where it points', async () => {
  const {host, app} = await setup();
  const outside = mkdtempSync(join(tmpdir(), 'loop-outside-'));
  mkdirSync(app, {recursive: true});
  symlinkSync(join(outside, 'planted.txt'), join(app, 'new.txt'));

  await assert.rejects(async () =>
    host.handlers.createEntry('app/new.txt', 'file'),
  );

  assert.deepEqual(readdirSync(outside), []);

  await host.dispose(0);
});

test('a link inside the project to a folder elsewhere lets nothing be created, moved, copied or deleted there', async () => {
  const {host, app} = await setup();
  const outside = mkdtempSync(join(tmpdir(), 'loop-outside-'));
  writeFileSync(join(outside, 'keep.txt'), 'keep');
  mkdirSync(app, {recursive: true});
  symlinkSync(outside, join(app, 'link'));
  await host.handlers.createEntry('app/a.txt', 'file');

  await assert.rejects(
    async () => host.handlers.createEntry('app/link/new.txt', 'file'),
    /isn't in this project/,
  );

  await assert.rejects(
    async () => host.handlers.renamePath('app/a.txt', 'app/link/a.txt'),
    /isn't in this project/,
  );

  await assert.rejects(
    async () => host.handlers.renamePath('app/link/keep.txt', 'moved.txt'),
    /isn't in this project/,
  );

  await assert.rejects(
    async () => host.handlers.duplicatePath('app/link/keep.txt'),
    /isn't in this project/,
  );

  await assert.rejects(
    async () => host.handlers.deletePath('app/link/keep.txt'),
    /isn't in this project/,
  );

  assert.deepEqual(readdirSync(outside), ['keep.txt']);
  assert.ok(existsSync(join(app, 'a.txt')));

  // The link itself is the project's: it can still be removed.
  await host.handlers.deletePath('app/link');
  assert.ok(!existsSync(join(app, 'link')));
  assert.ok(existsSync(join(outside, 'keep.txt')));

  await host.dispose(0);
});

test('listDir and watchCheckout handle deleted project folders and missing worktrees without throwing ENOENT', async () => {
  const {host, app} = await setup();
  const projectId = host.context.store.activeProjectId!;

  rmSync(app, {recursive: true, force: true});

  assert.deepEqual(await host.handlers.listDir('app'), []);
  await host.handlers.watchCheckout({projectId, worktreeId: null});
  await host.handlers.watchCheckout({projectId, worktreeId: 'wt-missing'});
  host.handlers.unwatchCheckout();

  await host.dispose(0);
});
