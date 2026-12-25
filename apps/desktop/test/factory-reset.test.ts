import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {
  emptyTrash,
  requestReset,
  resetFolders,
  resetPending,
  wipe,
  worktreesAtRisk,
} from '../src/main/factory-reset';

function tempDir(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'werk-reset-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  return dir;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', cwd, ...args],
    {encoding: 'utf8'},
  );

/** A user's repository with worktrees on `branches` in the data folder, and one of the user's own. */
function repoWithWorktrees(root: string, dataDir: string, branches: string[]) {
  const repo = join(root, 'relay');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'one');

  const paths = branches.map((branch, i) => {
    const path = join(dataDir, 'worktrees', 'p1', `w${i}`, 'relay');
    git(repo, 'worktree', 'add', '-q', '-b', branch, path);

    return path;
  });

  git(repo, 'worktree', 'add', '-q', '-b', 'mine', join(root, 'mine'));

  return {repo, paths};
}

test('a wipe empties the data folder and the given folders, and keeps the lock', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const home = join(root, 'home');
  mkdirSync(join(dataDir, 'threads'), {recursive: true});
  mkdirSync(home);
  writeFileSync(join(home, 'mcp.json'), '{}');
  writeFileSync(join(dataDir, 'settings.json'), '{}');
  writeFileSync(join(dataDir, 'host.lock'), '{}');
  requestReset(dataDir);
  assert.equal(resetPending(dataDir), true);

  assert.deepEqual(wipe(dataDir, [home, join(root, 'missing')]), []);
  await emptyTrash(dataDir);
  assert.deepEqual(readdirSync(dataDir), ['host.lock']);
  assert.equal(existsSync(home), false);
  assert.equal(resetPending(dataDir), false);
});

test('a wipe removes a link but not what it points at', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const project = join(root, 'project');
  mkdirSync(dataDir);
  mkdirSync(project);
  writeFileSync(join(project, 'keep.txt'), 'keep');
  symlinkSync(project, join(dataDir, 'inside'));
  symlinkSync(project, join(root, 'home'));

  wipe(dataDir, [join(root, 'home')]);
  await emptyTrash(dataDir);
  assert.equal(existsSync(join(root, 'home')), false);
  assert.deepEqual(readdirSync(project), ['keep.txt']);
});

test('worktrees go, their branches and the user’s own worktrees stay', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const {repo} = repoWithWorktrees(root, dataDir, ['feat/one']);

  wipe(dataDir, []);
  await emptyTrash(dataDir);
  const listed = git(repo, 'worktree', 'list');
  assert.doesNotMatch(listed, /feat\/one/);
  assert.match(listed, /\[mine\]/);
  // Free to check out again: git refuses a branch another worktree has.
  git(repo, 'checkout', '-q', 'feat/one');
});

test('lists only the worktrees with uncommitted changes', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const {paths} = repoWithWorktrees(root, dataDir, ['feat/one', 'feat/two']);
  assert.deepEqual(await worktreesAtRisk(dataDir), []);

  writeFileSync(join(paths[1]!, 'a.txt'), 'changed');
  writeFileSync(join(paths[1]!, 'new.txt'), 'new');
  assert.deepEqual(await worktreesAtRisk(dataDir), [
    {name: 'relay/feat/two', files: 2},
  ]);
});

test('lists a worktree with a submodule checked out, without running what the submodule names', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const {paths} = repoWithWorktrees(root, dataDir, ['feat/one']);
  const sub = join(paths[0]!, 'sub');
  mkdirSync(sub);
  git(sub, 'init', '-q');
  git(sub, 'commit', '-q', '--allow-empty', '-m', 'inside');
  git(paths[0]!, 'add', 'sub');
  git(paths[0]!, 'commit', '-q', '-m', 'sub');

  const program = join(root, 'run.sh');
  writeFileSync(program, '#!/bin/sh\ntouch "$0.ran"\n', {mode: 0o755});
  git(sub, 'config', 'core.fsmonitor', program);

  assert.deepEqual(await worktreesAtRisk(dataDir), [
    {name: 'relay/feat/one', files: null},
  ]);

  assert.ok(!existsSync(`${program}.ran`));
});

test('takes the Boxy home folder along, never the n8n Werk one, and never the real one from a test data folder', () => {
  const home = join('/', 'u');
  const appData = join(home, 'app');
  const standard = resetFolders({
    dataDir: join(appData, 'Boxy'),
    appData,
    env: {},
    home,
  });

  assert.deepEqual(standard, [join(home, '.boxy')]);

  const dataDir = join('/', 'tmp', 'data');
  assert.deepEqual(resetFolders({dataDir, env: {}, home}), []);
  assert.deepEqual(
    resetFolders({dataDir, env: {N8N_WERK_HOME: '/tmp/home'}, home}),
    ['/tmp/home'],
  );

  // A home folder set to somewhere that holds more than the app's files.
  assert.deepEqual(
    resetFolders({dataDir, env: {N8N_WERK_HOME: home}, home}),
    [],
  );

  assert.deepEqual(
    resetFolders({dataDir, env: {N8N_WERK_HOME: '/tmp'}, home}),
    [],
  );
});
