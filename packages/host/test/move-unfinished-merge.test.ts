import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {memoryStorage} from '../src/data/memory-storage.ts';
import {createHost} from '../src/index.ts';
import {threadWorktreeHost} from '../src/worktrees/thread-move.ts';
import {testEnv} from './host-env.ts';

/** A project whose Local has a merge resolved by hand, next to a worktree on `dest`. */
async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'loop-move-merge-')));
  const dataDir = join(root, 'data');
  const repo = join(root, 'app');
  mkdirSync(dataDir);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd: repo,
        stdio: 'pipe',
      },
    );

  const commit = (text: string) => {
    writeFileSync(join(repo, 'a.txt'), text);
    git('add', '.');
    git('commit', '-qm', text);
  };

  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  commit('base');
  git('checkout', '-qb', 'topic');
  commit('theirs');
  git('checkout', '-q', 'main');
  commit('ours');

  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: memoryStorage(),
  });

  const {store} = host.context;
  const project = store.createProject({
    name: 'Move',
    sources: [{kind: 'folder', path: repo}],
  });

  const path = join(dataDir, 'worktrees', project.id, 'wt', 'app');
  git('worktree', 'add', '-q', '-b', 'dest', path);
  store.addWorktree(project.id, {
    id: 'wt',
    createdAt: 1,
    repos: [{repoRoot: repo, path, branch: 'dest', baseBranch: 'main'}],
  });

  assert.throws(() => git('merge', 'topic'));
  writeFileSync(join(repo, 'a.txt'), 'resolved by hand');
  git('add', 'a.txt');

  /** Moves a new thread, with its changes, out of the place it works in. */
  const move = (from: 'Local' | 'wt', to: {action: 'create' | 'switch'}) => {
    const thread = store.createThread(
      project.id,
      'Moves',
      undefined,
      from === 'wt' ? 'wt' : undefined,
    );

    return threadWorktreeHost(host.context, thread.id).apply({
      domain: 'worktree',
      ...to,
      branch: to.action === 'create' ? 'new' : from === 'wt' ? 'main' : 'dest',
      base: null,
      worktreeId: to.action === 'switch' && from === 'Local' ? 'wt' : null,
      from,
      to: 'there',
      changes: ['a.txt'],
      carry: true,
    });
  };

  const assertKept = () => {
    assert.ok(existsSync(join(repo, '.git', 'MERGE_HEAD')));
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'resolved by hand');
  };

  return {
    git,
    path,
    move,
    assertKept,
    worktrees: () => store.project(project.id)!.worktrees!.length,
    dispose: async () => {
      await host.dispose();
      rmSync(root, {recursive: true, force: true});
    },
  };
}

test('moving a thread with its changes refuses to drop an unfinished merge', async () => {
  const {move, assertKept, dispose} = await setup();
  await assert.rejects(
    move('Local', {action: 'switch'}),
    /in the middle of a merge/,
  );

  assertKept();
  await dispose();
});

test('moving a thread refuses to put its changes on top of an unfinished merge', async () => {
  const {path, move, assertKept, dispose} = await setup();
  writeFileSync(join(path, 'a.txt'), 'from the worktree');
  const refused = await move('wt', {action: 'switch'}).catch(String);

  assertKept();
  assert.match(refused, /in the middle of a merge/);
  assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'from the worktree');
  await dispose();
});

test('moving a thread out of a place with conflicted files makes no worktree', async () => {
  const {git, move, worktrees, dispose} = await setup();
  // Conflicted files with nothing to finish, as a stash that clashed leaves them.
  git('stash');
  git('checkout', '-q', 'topic');
  assert.throws(() => git('stash', 'apply'));
  await assert.rejects(move('Local', {action: 'create'}), /conflicted file/);
  assert.equal(worktrees(), 1);
  await dispose();
});
