import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {LocalSandbox} from '../src/index.ts';

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

test('a single mount resolves paths inside it and rejects escapes', () => {
  const root = tempDir('loop-sb-');
  const sandbox = new LocalSandbox({root, isolation: 'none'});

  assert.equal(sandbox.mounts.length, 1);
  assert.equal(sandbox.resolve('src/main.ts'), path.join(root, 'src/main.ts'));
  assert.equal(sandbox.resolve('.'), root);
  assert.throws(() => sandbox.resolve('../outside'), /outside the workspace/);
  assert.throws(() => sandbox.resolve('/etc/passwd'), /outside the workspace/);
});

test('several mounts are addressed by folder name', () => {
  const api = tempDir('loop-api-');
  const web = tempDir('loop-web-');
  const sandbox = new LocalSandbox({
    mounts: [
      {name: 'api', path: api},
      {name: 'web', path: web},
    ],
    isolation: 'none',
  });

  assert.equal(
    sandbox.resolve('api/src/index.ts'),
    path.join(api, 'src/index.ts'),
  );

  assert.equal(sandbox.resolve('web'), web);
  assert.deepEqual(
    sandbox.locate('.').map(location => location.abs),
    [api, web],
  );

  assert.throws(() => sandbox.resolve('.'), /only holds folders/);
  assert.throws(
    () => sandbox.resolve('other/file.ts'),
    /must start with a workspace folder/,
  );

  assert.throws(
    () => sandbox.resolve('../api/file.ts'),
    /outside the workspace/,
  );
});

test('a symlink cannot point a path outside its mount', () => {
  const root = tempDir('loop-link-');
  const outside = tempDir('loop-outside-');
  writeFileSync(path.join(outside, 'secret.txt'), 'nope');
  symlinkSync(outside, path.join(root, 'escape'));
  const sandbox = new LocalSandbox({root, isolation: 'none'});

  assert.throws(
    () => sandbox.resolve('escape/secret.txt'),
    /outside the workspace/,
  );
});

test('a link to something outside that does not exist yet cannot be written through', async () => {
  const root = tempDir('loop-link-');
  const outside = tempDir('loop-outside-');
  mkdirSync(path.join(root, 'd'));
  mkdirSync(path.join(outside, 'deep'));
  symlinkSync(path.join(outside, 'new.txt'), path.join(root, 'plain'));
  symlinkSync(outside, path.join(root, 'sub'));
  symlinkSync('sub/new.txt', path.join(root, 'chained'));
  symlinkSync(path.join(outside, 'deep'), path.join(root, 'deep'));
  symlinkSync('deep/../new.txt', path.join(root, 'up'));
  symlinkSync(path.join(outside, 'new'), path.join(root, 'folder'));
  symlinkSync(
    path.join('../..', path.basename(outside), 'new.txt'),
    path.join(root, 'd/relative'),
  );

  symlinkSync('loop', path.join(root, 'loop'));
  symlinkSync('d/made.txt', path.join(root, 'inside'));
  const sandbox = new LocalSandbox({root, isolation: 'none'});

  for (const link of ['plain', 'chained', 'up', 'folder/a.txt', 'd/relative']) {
    assert.equal(sandbox.outsideFolder(link), outside, link);
    await assert.rejects(sandbox.writeFile(link, 'x'), /outside the workspace/);
  }

  await assert.rejects(sandbox.writeFile('loop', 'x'), /Too many links/);
  assert.deepEqual(readdirSync(outside), ['deep']);

  await sandbox.writeFile('inside', 'x');
  assert.equal(await sandbox.readFile('d/made.txt'), 'x');
});

test(
  'a folder swapped for a link after the check is not written through',
  {skip: process.platform !== 'darwin'},
  async () => {
    const root = tempDir('loop-swap-');
    const outside = tempDir('loop-outside-');
    mkdirSync(path.join(root, 'd'));
    const sandbox = new LocalSandbox({root, isolation: 'none'});

    // The path is checked before `writeFile` returns its promise, and opened after this turn of the event loop.
    const write = sandbox.writeFile('d/new.txt', 'x');
    renameSync(path.join(root, 'd'), path.join(root, 'was'));

    try {
      symlinkSync(outside, path.join(root, 'd'));
    } catch {
      // `writeFile` made the folder again in between, which it does once.
      rmdirSync(path.join(root, 'd'));
      symlinkSync(outside, path.join(root, 'd'));
    }

    await assert.rejects(write, {code: 'ELOOP'});
    assert.deepEqual(readdirSync(outside), []);
  },
);

test('file tools write in .git only when the sandbox is off', async () => {
  const root = tempDir('loop-git-');
  mkdirSync(path.join(root, '.git'));
  symlinkSync('.git', path.join(root, 'link'));
  const sandboxed = new LocalSandbox({root, isolation: 'bubblewrap'});

  for (const file of [
    '.git/config',
    '.GIT/config',
    'link/config',
    'sub/.git',
    'sub/.git/hooks/pre-commit',
    path.join(root, '.git/config'),
  ])
    await assert.rejects(sandboxed.writeFile(file, 'x'), /in \.git/, file);

  assert.deepEqual(readdirSync(root).toSorted(), ['.git', 'link']);
  assert.deepEqual(readdirSync(path.join(root, '.git')), []);

  await sandboxed.writeFile('.gitignore', 'x');
  await sandboxed.writeFile('.github/a.git/b', 'x');
  const open = new LocalSandbox({root, isolation: 'none'});
  await open.writeFile('.git/config', 'x');
  assert.equal(await open.readFile('.git/config'), 'x');
});

test('a folder outside the mounts is reachable once allowed', async () => {
  const root = tempDir('loop-in-');
  const outside = tempDir('loop-out-');
  writeFileSync(path.join(outside, 'notes.txt'), 'hi');
  const sandbox = new LocalSandbox({root, isolation: 'none'});
  const file = path.join(outside, 'notes.txt');

  assert.equal(sandbox.outsideFolder('src/main.ts'), undefined);
  assert.equal(sandbox.outsideFolder(file), outside);
  assert.throws(() => sandbox.resolve(file), /outside the workspace/);

  sandbox.allowFolder(outside);
  assert.equal(sandbox.outsideFolder(file), undefined);
  assert.equal(await sandbox.readFile(file), 'hi');
  assert.equal(sandbox.locate(outside)[0]!.mount.path, outside);
});

test('the folder to allow is the git repository a path is in', () => {
  const repo = tempDir('loop-repo-');
  mkdirSync(path.join(repo, '.git'));
  mkdirSync(path.join(repo, 'src'));
  const sandbox = new LocalSandbox({
    root: tempDir('loop-in-'),
    isolation: 'none',
  });

  assert.equal(sandbox.outsideFolder(path.join(repo, 'src/new.ts')), repo);
});

test('folder names must be unique and path-free', () => {
  const root = tempDir('loop-name-');
  assert.throws(
    () =>
      new LocalSandbox({
        mounts: [
          {name: 'api', path: root},
          {name: 'api', path: root},
        ],
        isolation: 'none',
      }),
    /Duplicate folder name/,
  );

  assert.throws(
    () =>
      new LocalSandbox({
        mounts: [{name: 'a/b', path: root}],
        isolation: 'none',
      }),
    /Invalid folder name/,
  );

  assert.throws(
    () => new LocalSandbox({isolation: 'none'}),
    /at least one folder/,
  );
});

test('retarget moves paths and commands to the new folder', async () => {
  const main = tempDir('loop-main-');
  const worktree = tempDir('loop-wt-');
  const sandbox = new LocalSandbox({
    mounts: [{name: 'repo', path: main}],
    isolation: 'none',
  });

  sandbox.retarget([{name: 'repo', path: worktree}]);

  assert.equal(sandbox.resolve('src/a.ts'), path.join(worktree, 'src/a.ts'));
  await sandbox.writeFile('note.txt', 'hi');
  assert.equal(await sandbox.readFile('note.txt'), 'hi');
  const {output} = await sandbox.exec('pwd');
  assert.equal(realpathSync(output.trim()), worktree);
  // A path into the checkout it left is refused, not offered for approval, and names the new one.
  const old = path.join(main, 'x');
  assert.equal(sandbox.outsideFolder(old), undefined);
  assert.throws(
    () => sandbox.resolve(old),
    new RegExp(`Use ${path.join(worktree, 'x')} instead`),
  );

  // Moving back makes the main checkout usable again.
  sandbox.retarget([{name: 'repo', path: main}]);
  assert.equal(sandbox.resolve(old), old);
  assert.throws(() => sandbox.resolve(path.join(worktree, 'x')), /moved out/);
});

test('a bad retarget changes nothing', () => {
  const main = tempDir('loop-main-');
  const sandbox = new LocalSandbox({
    mounts: [{name: 'repo', path: main}],
    isolation: 'none',
  });

  assert.throws(() => sandbox.retarget([]), /at least one folder/);
  assert.throws(() =>
    sandbox.retarget([{name: 'repo', path: path.join(main, 'missing')}]),
  );

  assert.equal(sandbox.mounts[0]?.path, main);
});
