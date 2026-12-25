import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {GitHost} from '../src/git/git-host.ts';
import {Git, isRefLockError} from '../src/git/git.ts';
import {fetchDefaultBranches} from '../src/worktrees/worktrees.ts';

const LOCKED =
  "error: cannot lock ref 'refs/remotes/origin/main': is at 1111 but expected 2222";

/** A machine whose git answers from `reply` and notes every command it ran. */
function fakeGit(reply: (args: readonly string[]) => Promise<string>) {
  const calls: string[] = [];
  const host = {
    gitRaw: async (_cwd: string, args: readonly string[]) => {
      calls.push(args.join(' '));

      return reply(args);
    },
  } as unknown as GitHost;

  return {g: new Git(host), calls};
}

test('a fetch or pull that hit another process holding a ref lock is tried again', async () => {
  let failures = 1;
  const {g, calls} = fakeGit(async args => {
    if (args[0] === 'pull' && failures-- > 0) throw new Error(LOCKED);

    return '';
  });

  await g.git('/repo', ['pull', '--rebase', '--autostash']);
  assert.equal(calls.filter(c => c.startsWith('pull')).length, 2);
});

test('a ref lock that never frees up still fails, after a few tries', async () => {
  const {g, calls} = fakeGit(async () => {
    throw new Error(LOCKED);
  });

  await assert.rejects(
    g.git('/repo', ['fetch', '-q', 'origin', 'main']),
    /cannot lock ref/,
  );

  assert.equal(calls.length, 3);
});

test('other commands and other failures are never retried', async () => {
  const {g, calls} = fakeGit(async args => {
    throw new Error(
      args[0] === 'commit' ? LOCKED : 'fatal: not a git repository',
    );
  });

  await assert.rejects(g.git('/repo', ['commit', '-m', 'x']));
  await assert.rejects(g.git('/repo', ['fetch', 'origin']));
  assert.equal(calls.length, 2);
});

test('fetches of the same branch in checkouts of one repository share one fetch', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const {g, calls} = fakeGit(async args => {
    if (args[0] === 'symbolic-ref') return 'origin/main';
    if (args[0] === 'rev-parse' && args.includes('--git-common-dir'))
      return '/repo/.git\n';
    if (args[0] === 'fetch') await gate;

    return '';
  });

  const both = Promise.all([
    fetchDefaultBranches(['/repo'], g),
    fetchDefaultBranches(['/worktrees/one'], g),
  ]);

  await new Promise(r => setTimeout(r, 20));
  release();
  await both;

  assert.equal(calls.filter(c => c.startsWith('fetch')).length, 1);
});

test('lock errors are told apart from other git failures', () => {
  assert.ok(isRefLockError(LOCKED));
  assert.ok(
    isRefLockError(
      ' ! [rejected] main -> origin/main  (unable to update local ref)',
    ),
  );

  assert.ok(
    isRefLockError(
      "fatal: Unable to create '/r/.git/packed-refs.lock': File exists.",
    ),
  );

  assert.ok(
    isRefLockError("error: cannot lock ref 'refs/werk/pull/5': is at a but"),
  );

  assert.ok(!isRefLockError('CONFLICT (content): Merge conflict in a.ts'));
});
