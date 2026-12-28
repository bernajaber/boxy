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

test('moving a thread with its changes refuses to drop an unfinished merge', async () => {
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

  try {
    const {store} = host.context;
    const project = store.createWorkspace({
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

    const thread = store.createThread(project.id, 'Works in Local');

    assert.throws(() => git('merge', 'topic'));
    writeFileSync(join(repo, 'a.txt'), 'resolved by hand');
    git('add', 'a.txt');

    await assert.rejects(
      threadWorktreeHost(host.context, thread.id).apply({
        domain: 'worktree',
        action: 'switch',
        branch: 'dest',
        base: null,
        worktreeId: 'wt',
        from: 'your main checkout',
        to: 'dest',
        changes: ['a.txt'],
        carry: true,
      }),
      /in the middle of a merge/,
    );

    assert.ok(existsSync(join(repo, '.git', 'MERGE_HEAD')));
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'resolved by hand');
    assert.equal(store.thread(thread.id)?.worktreeId ?? null, null);
  } finally {
    await host.dispose();
    rmSync(root, {recursive: true, force: true});
  }
});
