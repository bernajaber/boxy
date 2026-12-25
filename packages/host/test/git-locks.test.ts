import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {GitLocks} from '../src/git/git-locks.ts';

const tick = () => new Promise(r => setTimeout(r, 5));

/** Work that notes when it starts and ends, and finishes when told to. */
function step(log: string[], name: string) {
  let finish!: () => void;
  const done = new Promise<void>(r => (finish = r));

  return {
    finish,
    work: async () => {
      log.push(`${name} start`);
      await done;
      log.push(`${name} end`);

      return name;
    },
  };
}

test('a worktree operation and a commit on the same repository never overlap', async () => {
  const locks = new GitLocks();
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-locks-')));
  const log: string[] = [];
  const commit = step(log, 'commit');
  const merge = step(log, 'merge');
  const later = step(log, 'later commit');

  const committing = locks.repo(root, commit.work);
  const merging = locks.exclusive(
    GitLocks.project('p', 'local'),
    async () => [GitLocks.repo(root)],
    merge.work,
  );

  await tick();
  // The merge waits for the commit under way, and marks its project busy meanwhile.
  assert.deepEqual(log, ['commit start']);
  assert.ok(locks.busy(GitLocks.project('p', 'local')));

  const committingLater = locks.repo(root, later.work);
  commit.finish();
  await tick();
  assert.deepEqual(log, ['commit start', 'commit end', 'merge start']);

  merge.finish();
  later.finish();
  assert.deepEqual(await Promise.all([committing, merging, committingLater]), [
    'commit',
    'merge',
    'later commit',
  ]);

  assert.deepEqual(log, [
    'commit start',
    'commit end',
    'merge start',
    'merge end',
    'later commit start',
    'later commit end',
  ]);

  assert.equal(locks.busy(GitLocks.project('p', 'local')), false);
  assert.equal(locks.busy(GitLocks.repo(root)), false);
});

test('a second worktree operation on a project is refused; another machine or project runs alongside', async () => {
  const locks = new GitLocks();
  const log: string[] = [];
  const first = step(log, 'first');
  const running = locks.exclusive(
    GitLocks.project('p', 'local'),
    async () => [],
    first.work,
  );

  await assert.rejects(
    locks.exclusive(GitLocks.project('p', 'local'), async () => [], first.work),
    /Another worktree operation/,
  );

  const cloud = locks.exclusive(
    GitLocks.project('p', 'cloud'),
    async () => [],
    async () => 'cloud',
  );

  const other = locks.exclusive(
    GitLocks.project('q', 'local'),
    async () => [],
    async () => 'other',
  );

  assert.deepEqual(await Promise.all([cloud, other]), ['cloud', 'other']);
  first.finish();
  assert.equal(await running, 'first');
});

test('a worktree operation that waits runs after the one before it instead of being refused', async () => {
  const locks = new GitLocks();
  const log: string[] = [];
  const first = step(log, 'first');
  const second = step(log, 'second');
  const key = GitLocks.project('p', 'local');
  const running = locks.exclusive(key, async () => [], first.work);
  const waiting = locks.exclusive(key, async () => [], second.work, true);

  await tick();
  assert.deepEqual(log, ['first start'], 'it waits for the first to finish');
  first.finish();
  second.finish();
  assert.deepEqual(await Promise.all([running, waiting]), ['first', 'second']);
  assert.deepEqual(log, [
    'first start',
    'first end',
    'second start',
    'second end',
  ]);
});

test('a failed hold lets go, and two spellings of a folder share its lock', async () => {
  const locks = new GitLocks();
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-locks-')));
  const link = `${root}-link`;
  symlinkSync(root, link);

  await assert.rejects(
    locks.repo(link, async () => {
      throw new Error('boom');
    }),
    /boom/,
  );

  assert.equal(locks.busy(GitLocks.repo(root)), false);

  const log: string[] = [];
  const a = step(log, 'a');
  const first = locks.repo(link, a.work);
  const second = locks.repo(root, async () => log.push('b'));
  await tick();
  assert.deepEqual(log, ['a start']);
  a.finish();
  await Promise.all([first, second]);
  assert.deepEqual(log, ['a start', 'a end', 'b']);
});

test('folders of one checkout share its lock, and a checkout inside it has its own', () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-locks-')));
  const at = (...names: string[]) => path.join(base, ...names);
  mkdirSync(at('repo', '.git'), {recursive: true});
  mkdirSync(at('repo', 'packages', 'app'), {recursive: true});
  mkdirSync(at('repo', 'trees', 'x', '.git'), {recursive: true});
  mkdirSync(at('plain'));

  const repo = GitLocks.repo(at('repo'));
  assert.equal(GitLocks.repo(at('repo', 'packages', 'app')), repo);
  assert.notEqual(GitLocks.repo(at('repo', 'trees', 'x')), repo);
  assert.equal(GitLocks.repo(at('plain')), `repo:${at('plain')}`);
});
