import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {localRepos} from '../src/git/git.ts';
import {
  byRefs,
  readLocalBranch,
  readLocalIntegration,
  refStamp,
} from '../src/git/ref-cache.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

function repo() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-refs-')));
  const root = path.join(base, 'app');
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  sh(root, 'config', 'user.email', 't@t');
  sh(root, 'config', 'user.name', 't');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'init');

  return {base, root};
}

/** The branch listing, through the cache, with how many times git was actually asked. */
function lister(root: string) {
  let reads = 0;
  const list = () =>
    byRefs(root, `test-${root}`, async () => {
      reads++;

      return Promise.all([
        localRepos.allBranches(root).then(b => b.map(x => x.name)),
        localRepos.listWorktrees(root).then(w => w.map(x => x.branch)),
        localRepos.remoteNames(root),
      ]);
    });

  return {list, reads: () => reads};
}

test('a listing from the refs is reused until a ref, checkout or remote changes', async () => {
  const {base, root} = repo();
  const {list, reads} = lister(root);

  const first = await list();
  assert.deepEqual(first, [['main'], ['main'], []]);
  assert.equal(await list(), first, 'nothing changed, so the same answer');
  assert.equal(reads(), 1);

  // Edits and commits that move no branch other than the checked-out one: a commit does move it.
  writeFileSync(path.join(root, 'b.txt'), 'b');
  assert.equal(await list(), first, 'an uncommitted file is no ref');

  const steps: [string, () => void, (got: unknown) => void][] = [
    [
      'a new branch',
      () => sh(root, 'branch', 'feat'),
      got => assert.deepEqual((got as string[][])[0]!.sort(), ['feat', 'main']),
    ],
    [
      'a branch in a nested folder',
      () => sh(root, 'branch', 'fix/one'),
      got => assert.ok((got as string[][])[0]!.includes('fix/one')),
    ],
    [
      'packing the refs',
      () => sh(root, 'pack-refs', '--all'),
      got => assert.ok((got as string[][])[0]!.includes('fix/one')),
    ],
    [
      'a branch deleted from the packed refs',
      () => sh(root, 'branch', '-D', 'fix/one'),
      got => assert.ok(!(got as string[][])[0]!.includes('fix/one')),
    ],
    [
      'a new worktree',
      () => sh(root, 'worktree', 'add', '-q', path.join(base, 'wt'), 'feat'),
      got => assert.deepEqual((got as string[][])[1], ['main', 'feat']),
    ],
    [
      'a branch switch in the worktree',
      () => sh(path.join(base, 'wt'), 'checkout', '-q', '-b', 'other'),
      got => assert.deepEqual((got as string[][])[1], ['main', 'other']),
    ],
    [
      'a branch switch in the main checkout',
      () => sh(root, 'checkout', '-q', 'feat'),
      got => assert.deepEqual((got as string[][])[1], ['feat', 'other']),
    ],
    [
      'a commit',
      () => {
        sh(root, 'add', '.');
        sh(root, 'commit', '-qm', 'b');
      },
      got => assert.equal((got as string[][])[0]![0], 'feat'),
    ],
    [
      'a new remote',
      () => sh(root, 'remote', 'add', 'origin', path.join(base, 'nowhere')),
      got => assert.deepEqual((got as string[][])[2], ['origin']),
    ],
    [
      'a removed worktree',
      () => sh(root, 'worktree', 'remove', path.join(base, 'wt')),
      got => assert.deepEqual((got as string[][])[1], ['feat']),
    ],
  ];

  let before = reads();

  for (const [what, change, check] of steps) {
    change();
    const got = await list();
    assert.equal(reads(), before + 1, `${what} reads git again`);
    check(got);
    assert.equal(await list(), got, `then ${what} is kept`);
    before = reads();
  }
});

test('the refs are read through a linked worktree too, and a failed read is not kept', async () => {
  const {base, root} = repo();
  const wt = path.join(base, 'wt');
  sh(root, 'worktree', 'add', '-q', '-b', 'feat', wt);
  const stamp = refStamp(wt);
  assert.ok(stamp, 'a worktree finds its repository through its .git file');
  sh(root, 'branch', 'other');
  assert.notEqual(refStamp(wt), stamp, "its branches are the repository's");

  assert.equal(refStamp(path.join(base, 'not-a-repo')), null);

  let calls = 0;
  const failing = () =>
    byRefs(root, 'failing', async () => {
      calls++;
      throw new Error('no');
    });

  await assert.rejects(failing(), /no/);
  await assert.rejects(failing(), /no/);
  assert.equal(calls, 2);
});

test('readLocalBranch and readLocalIntegration read attached, detached, and worktree state and bypass WSL UNC paths', () => {
  const {base, root} = repo();
  assert.equal(readLocalBranch(root), 'main');
  assert.equal(readLocalIntegration(root), null);

  const wt = path.join(base, 'wt-local');
  sh(root, 'worktree', 'add', '-q', '-b', 'feature/fast', wt);
  assert.equal(readLocalBranch(wt), 'feature/fast');
  assert.equal(readLocalIntegration(wt), null);

  const sha = sh(wt, 'rev-parse', 'HEAD');
  sh(wt, 'checkout', '-q', '--detach', sha);
  assert.equal(readLocalBranch(wt), null);

  // WSL UNC paths must bypass local filesystem fast paths (undefined = fall back to git subprocess).
  assert.equal(
    readLocalBranch('\\\\wsl$\\Ubuntu\\home\\user\\repo'),
    undefined,
  );

  assert.equal(
    readLocalIntegration('\\\\wsl.localhost\\Ubuntu\\repo'),
    undefined,
  );
});
