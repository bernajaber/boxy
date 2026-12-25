import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {GIT_FAILED, hostErrorInfo} from '@n8n-werk/protocol/host-api/errors';

import {sessionTools} from '../src/composition/tools.ts';
import {createHost} from '../src/index.ts';
import {worktreeService} from '../src/worktrees/worktree-service.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

const commit = (cwd: string, file: string, text: string, msg = file) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', '.');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', msg);
};

/** A host with one project on a git checkout that tracks a bare origin. */
async function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-wts-')));
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'app');
  mkdirSync(work);
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'config', 'user.email', 't@t');
  git(work, 'config', 'user.name', 't');
  commit(work, 'a.txt', 'one\n', 'init');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', '-u', 'origin', 'main');

  const host = await createHost({
    env: testEnv(join(dir, 'data')),
    loadCatalog: false,
  });

  const {handlers: h, context: ctx} = host;
  await h.createProject({name: 'App', sources: [{kind: 'folder', path: work}]});
  const projectId = ctx.store.activeProjectId!;

  async function worktree(branch: string) {
    const made = await h.createWorktree(projectId, {branch});
    const id = made.worktreeId!;
    const path = ctx.store
      .project(projectId)!
      .worktrees!.find(w => w.id === id)!.repos[0]!.path;

    return {id, path};
  }

  const thread = (title: string, worktreeId?: string) =>
    ctx.store.createThread(projectId, title, undefined, worktreeId).id;

  const stored = (id: string) =>
    ctx.store.project(projectId)!.worktrees?.find(w => w.id === id);

  return {dir, origin, work, host, h, ctx, projectId, worktree, thread, stored};
}

test('renaming a worktree to its branch clears the name, so it follows the branch again', async () => {
  const {h, projectId, worktree, stored, host} = await setup();
  const {id} = await worktree('feat');

  await h.renameWorktree(projectId, id, 'Feature work');
  assert.equal(stored(id)!.name, 'Feature work');

  await h.renameWorktree(projectId, id, 'feat');
  assert.ok(
    !stored(id)!.name,
    'named after its branch means no name of its own',
  );

  await assert.rejects(
    async () => h.renameWorktree(projectId, 'missing', 'x'),
    /Worktree not found/,
  );

  host.dispose();
});

test('reordering worktrees updates their stored order while keeping unlisted worktrees in place', async () => {
  const {h, ctx, projectId, worktree, host} = await setup();
  const a = await worktree('alpha');
  const b = await worktree('beta');
  const c = await worktree('gamma');

  const ids = () => ctx.store.project(projectId)!.worktrees!.map(w => w.id);
  assert.deepEqual(ids(), [a.id, b.id, c.id]);

  await h.reorderWorktrees(projectId, [c.id, a.id, b.id]);
  assert.deepEqual(ids(), [c.id, a.id, b.id]);

  // Reordering a subset (e.g. active worktrees while another sits in Closed) preserves the unlisted slot.
  await h.reorderWorktrees(projectId, [b.id, c.id]);
  assert.deepEqual(ids(), [b.id, a.id, c.id]);

  host.dispose();
});

test('merging a worktree lands its branch on main, removes it and moves its threads to Local', async () => {
  const {h, ctx, projectId, work, worktree, thread, stored, host} =
    await setup();

  const {id, path} = await worktree('feat');
  const t = thread('in the worktree', id);
  commit(path, 'b.txt', 'feature\n');

  const result = await h.mergeWorktree(projectId, id, {
    commit: false,
    switchMain: false,
  });

  assert.match(result.message, /Merged into main\. Removed the worktree/);
  assert.equal(readFileSync(join(work, 'b.txt'), 'utf8'), 'feature\n');
  assert.equal(stored(id), undefined);
  assert.ok(!existsSync(path));
  assert.equal(ctx.store.thread(t)!.worktreeId, null);

  host.dispose();
});

test('a worktree made from another branch merges into that branch, not the default one', async () => {
  const {h, projectId, work, stored, host} = await setup();
  git(work, 'switch', '-q', '-c', 'stack');
  commit(work, 'base.txt', 'stack\n');
  // Explicitly cut from stack, so stack is its base.
  const created = await h.createWorktree(projectId, {
    branch: 'child',
    from: 'stack',
  });

  const id = created.worktreeId!;
  const path = stored(id)!.repos[0]!.path;
  commit(path, 'child.txt', 'child\n');
  git(work, 'switch', '-q', 'main');

  const blocked = await h.mergeWorktree(projectId, id, {
    commit: false,
    switchMain: false,
  });

  assert.equal(blocked.blocked?.switchTo, 'stack');

  const merged = await h.mergeWorktree(projectId, id, {
    commit: false,
    switchMain: true,
  });

  assert.match(merged.message, /Merged into stack/);
  assert.equal(git(work, 'branch', '--show-current'), 'stack');
  assert.equal(readFileSync(join(work, 'child.txt'), 'utf8'), 'child\n');
  assert.equal(git(work, 'log', '-1', '--format=%s', 'main'), 'init');

  host.dispose();
});

test('a worktree asked for while another is being removed is made once the removal is done', async () => {
  const {h, projectId, worktree, stored, host} = await setup();
  const {id: old, path} = await worktree('old');

  // Both asked for at once: the second waits its turn rather than being refused.
  const [removed, made] = await Promise.all([
    h.removeWorktree(projectId, old, {threads: 'archive', force: false}),
    h.createWorktree(projectId, {branch: 'new'}),
  ]);

  assert.match(removed.message, /Removed the worktree/);
  assert.equal(stored(old), undefined);
  assert.ok(!existsSync(path));
  assert.equal(stored(made.worktreeId!)!.repos[0]!.branch, 'new');

  // And the other way round, a removal asked for while one is being made.
  const [again, gone] = await Promise.all([
    h.createWorktree(projectId, {branch: 'newer'}),
    h.removeWorktree(projectId, made.worktreeId!, {
      threads: 'archive',
      force: false,
    }),
  ]);

  assert.equal(stored(made.worktreeId!), undefined);
  assert.match(gone.message, /Removed the worktree/);
  assert.equal(stored(again.worktreeId!)!.repos[0]!.branch, 'newer');

  host.dispose();
});

test('merging with uncommitted work is blocked until the user says to commit it', async () => {
  const {h, projectId, work, worktree, host} = await setup();
  const {id, path} = await worktree('feat');
  writeFileSync(join(path, 'b.txt'), 'draft\n');

  const blocked = await h.mergeWorktree(projectId, id, {
    commit: false,
    switchMain: false,
  });

  assert.equal(blocked.blocked?.commit, true);
  assert.ok(!existsSync(join(work, 'b.txt')), 'nothing merged yet');

  const merged = await h.mergeWorktree(projectId, id, {
    commit: true,
    switchMain: false,
  });

  assert.match(merged.message, /Merged into main/);
  assert.equal(readFileSync(join(work, 'b.txt'), 'utf8'), 'draft\n');

  host.dispose();
});

test('removing a worktree archives its threads or moves them to Local', async () => {
  const {h, ctx, projectId, worktree, thread, stored, host} = await setup();

  const one = await worktree('one');
  const kept = thread('kept', one.id);
  const moved = await h.removeWorktree(projectId, one.id, {
    threads: 'local',
    force: false,
  });

  assert.match(moved.message, /its threads moved to Local/);
  assert.equal(stored(one.id), undefined);
  assert.equal(ctx.store.thread(kept)!.worktreeId, null);
  assert.ok(!ctx.store.thread(kept)!.archivedAt);

  const two = await worktree('two');
  const archived = thread('archived', two.id);
  const gone = await h.removeWorktree(projectId, two.id, {
    threads: 'archive',
    force: false,
  });

  assert.match(gone.message, /archived its threads/);
  assert.ok(ctx.store.thread(archived)!.archivedAt);

  // Uncommitted work keeps a worktree unless the removal is forced.
  const three = await worktree('three');
  writeFileSync(join(three.path, 'c.txt'), 'draft\n');
  await assert.rejects(async () =>
    h.removeWorktree(projectId, three.id, {threads: 'local', force: false}),
  );

  assert.ok(stored(three.id));
  await h.removeWorktree(projectId, three.id, {threads: 'local', force: true});
  assert.equal(stored(three.id), undefined);

  host.dispose();
});

test('swapping trades branches and threads between Local and a worktree', async () => {
  const {h, ctx, projectId, work, worktree, thread, stored, host} =
    await setup();

  const {id, path} = await worktree('feat');
  const inMain = thread('on main');
  const inWorktree = thread('on feat', id);

  const result = await h.swapWithLocal(projectId, id);

  assert.match(result.message, /Local is on feat now/);
  assert.equal(git(work, 'branch', '--show-current'), 'feat');
  assert.equal(git(path, 'branch', '--show-current'), 'main');
  assert.equal(stored(id)!.repos[0]!.branch, 'main');
  assert.equal(ctx.store.thread(inMain)!.worktreeId, id);
  assert.equal(ctx.store.thread(inWorktree)!.worktreeId, null);

  host.dispose();
});

test('syncing brings the base branch into a worktree, and Local can bring main into its branch', async () => {
  const {h, projectId, work, worktree, host} = await setup();
  const {id, path} = await worktree('feat');

  const nothing = await h.syncWorktree(projectId, id, {
    strategy: 'merge',
    commit: false,
  });

  assert.equal(nothing.message, 'Already up to date.');

  commit(work, 'base.txt', 'base\n');
  git(work, 'push', '-q');
  const synced = await h.syncWorktree(projectId, id, {
    strategy: 'merge',
    commit: false,
  });

  assert.equal(synced.message, 'Brought the base branch in.');
  assert.equal(readFileSync(join(path, 'base.txt'), 'utf8'), 'base\n');

  // Local on a branch of its own takes main in the same way.
  git(work, 'checkout', '-q', '-b', 'side');
  git(work, 'checkout', '-q', 'main');
  commit(work, 'later.txt', 'later\n');
  git(work, 'checkout', '-q', 'side');
  const current = await h.syncCurrent(projectId, {
    strategy: 'rebase',
    commit: false,
  });

  assert.equal(current.message, 'Brought the default branch in.');
  assert.ok(existsSync(join(work, 'later.txt')));

  host.dispose();
});

test('checkDefaultBranch fetches read-only by default and reports upstreamBehind and headCommitAt', async () => {
  const {dir, origin, h, projectId, work, host} = await setup();

  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'r1.txt', 'one\n');
  commit(other, 'r2.txt', 'two\n');
  git(other, 'push', '-q');

  // Before fetch, Local does not know origin moved.
  assert.equal(
    (await h.getWorktreeStatus(projectId)).current.upstreamBehind,
    undefined,
  );

  const first = await h.checkDefaultBranch(projectId);
  assert.deepEqual(first, {fetched: true, pulled: false});
  assert.equal(
    existsSync(join(work, 'r1.txt')),
    false,
    'local checkout is untouched',
  );

  const status = await h.getWorktreeStatus(projectId);
  assert.equal(status.current.upstreamBehind, 2);
  assert.ok(
    typeof status.current.headCommitAt === 'number' &&
      status.current.headCommitAt > 0,
  );

  // Within the cooldown window, a repeat call is skipped unless forced.
  const throttled = await h.checkDefaultBranch(projectId);
  assert.deepEqual(throttled, {fetched: false, pulled: false});

  host.dispose();
});

test('checkDefaultBranch fast-forwards when autoPullDefaultBranch is on, clean and idle, and skips dirty or diverged checkouts', async () => {
  const {dir, origin, h, projectId, work, host} = await setup();
  await h.updateSettings({autoPullDefaultBranch: true});

  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'clean.txt', 'from origin\n');
  git(other, 'push', '-q');

  // Clean and idle: fast-forwards local main.
  const synced = await h.checkDefaultBranch(projectId, 'local', true);
  assert.deepEqual(synced, {fetched: true, pulled: true});
  assert.equal(readFileSync(join(work, 'clean.txt'), 'utf8'), 'from origin\n');
  assert.equal(
    (await h.getWorktreeStatus(projectId)).current.upstreamBehind,
    undefined,
  );

  // Dirty working tree: fetches, but does not touch local main.
  commit(other, 'dirty-skip.txt', 'later\n');
  git(other, 'push', '-q');
  writeFileSync(join(work, 'wip.txt'), 'uncommitted\n');

  const whileDirty = await h.checkDefaultBranch(projectId, 'local', true);
  assert.deepEqual(whileDirty, {fetched: true, pulled: false});
  assert.equal(existsSync(join(work, 'dirty-skip.txt')), false);
  assert.equal(
    (await h.getWorktreeStatus(projectId)).current.upstreamBehind,
    1,
  );

  // Diverged local main: --ff-only refuses cleanly and leaves local commits intact.
  git(work, 'add', 'wip.txt');
  git(work, 'commit', '-q', '-m', 'local diverge');

  const diverged = await h.checkDefaultBranch(projectId, 'local', true);
  assert.deepEqual(diverged, {fetched: true, pulled: false});
  assert.equal(existsSync(join(work, 'dirty-skip.txt')), false);

  host.dispose();
});

test('pulling brings origin into Local, and says when there is nothing to pull', async () => {
  const {dir, origin, h, projectId, work, host} = await setup();

  assert.equal((await h.pullCurrent(projectId)).message, 'Already up to date.');

  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'remote.txt', 'from origin\n');
  git(other, 'push', '-q');

  const pulled = await h.pullCurrent(projectId);
  assert.equal(pulled.message, 'Pulled the latest changes.');
  assert.equal(readFileSync(join(work, 'remote.txt'), 'utf8'), 'from origin\n');

  // A branch with no upstream has nothing to pull from.
  git(work, 'checkout', '-q', '-b', 'loose');
  await assert.rejects(
    async () => h.pullCurrent(projectId),
    /doesn't track a remote/,
  );

  host.dispose();
});

test('a pull whose changes clash with uncommitted work reports the conflicts and where the work is', async () => {
  const {dir, origin, h, projectId, work, host} = await setup();
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'a.txt', 'from origin\n');
  git(other, 'push', '-q');
  writeFileSync(join(work, 'a.txt'), 'unsaved\n');

  const pulled = await h.pullCurrent(projectId);
  assert.match(pulled.message, /hit conflicts/);
  assert.deepEqual(pulled.conflicts, ['app/a.txt']);
  assert.match(pulled.warnings.join(), /git stash list/);
  assert.equal(git(work, 'show', 'stash@{0}:a.txt'), 'unsaved');

  host.dispose();
});

test('a switch or pull that git fails at is marked as such, one that Boxy refuses is not', async () => {
  const {dir, origin, h, projectId, work, host} = await setup();
  const code = (change: Promise<unknown> | unknown) =>
    Promise.resolve(change).then(
      () => assert.fail('it went through'),
      err => hostErrorInfo(err)?.code,
    );

  git(work, 'checkout', '-qb', 'side');
  commit(work, 'a.txt', 'side\n');
  git(work, 'checkout', '-q', 'main');
  writeFileSync(join(work, 'a.txt'), 'unsaved\n');
  assert.equal(await code(h.checkoutLocal(projectId, 'side')), GIT_FAILED);
  assert.equal(await code(h.checkoutLocal(projectId, 'gone')), undefined);
  git(work, 'checkout', '-q', 'a.txt');

  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'remote.txt', 'from origin\n');
  git(other, 'push', '-q');

  // Another git process that holds the ref is waited for, then named: trying again is all it takes.
  const lock = join(work, '.git', 'refs', 'remotes', 'origin', 'main.lock');
  writeFileSync(lock, '');
  const locked = await h.pullCurrent(projectId);
  assert.match(locked.warnings.join(), /Another git process/);
  assert.ok(!locked.gitFailed);
  rmSync(lock);

  git(work, 'remote', 'set-url', 'origin', join(dir, 'gone.git'));
  const failed = await h.pullCurrent(projectId);
  assert.match(failed.warnings.join(), /does not appear to be a git repo/);
  assert.ok(failed.gitFailed);

  host.dispose();
});

test('a pull replays local commits under uncommitted work, which waits in the stash list when they conflict', async () => {
  const {dir, origin, h, projectId, work, host} = await setup();
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'remote.txt', 'from origin\n');
  git(other, 'push', '-q');
  commit(work, 'mine.txt', 'mine\n');
  writeFileSync(join(work, 'a.txt'), 'unsaved\n');
  writeFileSync(join(work, 'new.txt'), 'untracked\n');

  const pulled = await h.pullCurrent(projectId);
  assert.equal(pulled.message, 'Pulled the latest changes.');
  assert.deepEqual(pulled.warnings, []);
  assert.ok(existsSync(join(work, 'remote.txt')));
  assert.equal(git(work, 'status', '--porcelain'), 'M a.txt\n?? new.txt');
  assert.equal(git(work, 'stash', 'list'), '');

  commit(other, 'mine.txt', 'theirs\n');
  git(other, 'push', '-q');
  const stopped = await h.pullCurrent(projectId);
  assert.deepEqual(stopped.conflicts, ['app/mine.txt']);
  assert.match(
    stopped.warnings.join(),
    /uncommitted work in app is in the stash list/,
  );

  assert.equal(git(work, 'show', 'stash@{0}:a.txt'), 'unsaved');
  assert.ok(existsSync(join(work, 'new.txt')));

  host.dispose();
});

test('a pull says so when uncommitted work cannot be put back', async () => {
  const {dir, origin, h, projectId, work, host} = await setup();
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'remote.txt', 'from origin\n');
  git(other, 'push', '-q');
  writeFileSync(join(work, 'new.txt'), 'mine\n');
  git(work, 'add', 'new.txt');
  writeFileSync(
    join(work, '.git', 'hooks', 'post-merge'),
    '#!/bin/sh\necho theirs > new.txt\n',
    {mode: 0o755},
  );

  const pulled = await h.pullCurrent(projectId);
  assert.ok(existsSync(join(work, 'remote.txt')));
  assert.deepEqual(pulled.conflicts, []);
  assert.match(pulled.warnings.join(), /app .*stash list/);
  assert.equal(git(work, 'show', 'stash@{0}:new.txt'), 'mine');

  host.dispose();
});

test('a repository whose work cannot be set aside does not keep the others from a pull', async () => {
  const {dir, origin, h, ctx, work, host} = await setup();
  const second = join(dir, 'second');
  git(dir, 'clone', '-q', origin, second);
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'remote.txt', 'from origin\n');
  git(other, 'push', '-q');
  await h.createProject({
    name: 'Both',
    sources: [
      {kind: 'folder', path: work},
      {kind: 'folder', path: second},
    ],
  });

  writeFileSync(join(work, 'a.txt'), 'unsaved\n');
  writeFileSync(join(work, '.git', 'index.lock'), '');
  const pulled = await h.pullCurrent(ctx.store.activeProjectId!);
  assert.match(pulled.warnings.join(), /^app: /);
  assert.ok(existsSync(join(second, 'remote.txt')));
  assert.equal(readFileSync(join(work, 'a.txt'), 'utf8'), 'unsaved\n');

  host.dispose();
});

test('a pull that cannot start leaves uncommitted work where it was', async () => {
  const {origin, h, projectId, work, host} = await setup();
  writeFileSync(join(work, 'a.txt'), 'unsaved\n');
  renameSync(origin, `${origin}.gone`);

  const {warnings} = await h.pullCurrent(projectId);
  assert.match(warnings.join(), /app: /);
  assert.equal(git(work, 'status', '--porcelain'), 'M a.txt');
  assert.equal(git(work, 'stash', 'list'), '');

  host.dispose();
});

test('pulling waits for a merge or rebase in progress, and says so', async () => {
  const {h, projectId, work, host} = await setup();

  git(work, 'checkout', '-q', '-b', 'side');
  commit(work, 'a.txt', 'side\n');
  git(work, 'checkout', '-q', 'main');
  commit(work, 'a.txt', 'main\n');
  assert.throws(() => git(work, 'merge', 'side'));

  await assert.rejects(
    async () => h.pullCurrent(projectId),
    /app is in the middle of a merge\. Finish or abort it first\./,
  );

  // Nothing was touched: the merge is still there to finish.
  assert.ok(existsSync(join(work, '.git', 'MERGE_HEAD')));

  host.dispose();
});

test('pulling leaves a cherry-pick the user resolved alone, and names the way out', async () => {
  const {dir, origin, h, projectId, work, host} = await setup();
  git(work, 'checkout', '-q', '-b', 'side');
  commit(work, 'a.txt', 'side\n');
  git(work, 'checkout', '-q', 'main');
  commit(work, 'a.txt', 'main\n');
  assert.throws(() => git(work, 'cherry-pick', 'side'));
  writeFileSync(join(work, 'a.txt'), 'resolved by hand\n');
  git(work, 'add', 'a.txt');
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'remote.txt', 'from origin\n');
  git(other, 'push', '-q');

  const pull = async () => h.pullCurrent(projectId);
  const refused = await pull().catch(String);

  assert.equal(
    git(work, 'rev-parse', 'CHERRY_PICK_HEAD'),
    git(work, 'rev-parse', 'side'),
  );

  assert.equal(git(work, 'show', ':a.txt'), 'resolved by hand');
  assert.match(String(refused), /git cherry-pick --continue/);

  host.dispose();
});

test('a conflicting sync is left to resolve: listed, resolved file by file, then finished', async () => {
  const {h, projectId, work, worktree, host} = await setup();
  const {id, path} = await worktree('feat');
  commit(path, 'a.txt', 'feature\n');
  commit(work, 'a.txt', 'main\n');
  git(work, 'push', '-q');

  const synced = await h.syncWorktree(projectId, id, {
    strategy: 'merge',
    commit: false,
  });

  assert.match(synced.message, /hit conflicts/);
  const place = {projectId, worktreeId: id};
  const state = await h.getConflicts(place);
  const checkout = state.checkouts[0]!;
  assert.equal(checkout.operation, 'merge');
  assert.deepEqual(
    checkout.files.map(f => f.path),
    ['a.txt'],
  );

  const resolved = await h.resolveConflict(place, {
    checkout: checkout.id,
    path: 'a.txt',
    resolution: {kind: 'text', text: 'both\n'},
  });

  assert.equal(resolved.checkouts[0]!.files.length, 0);
  const finished = await h.finishConflicts(place);
  assert.equal(finished.checkouts.length, 0);
  assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'both\n');
  assert.equal(git(path, 'status', '--porcelain'), '');

  host.dispose();
});

test('aborting conflicts puts the checkout back as it was', async () => {
  const {h, projectId, work, worktree, host} = await setup();
  const {id, path} = await worktree('feat');
  commit(path, 'a.txt', 'feature\n');
  commit(work, 'a.txt', 'main\n');
  git(work, 'push', '-q');
  const before = git(path, 'rev-parse', 'HEAD');

  await h.syncWorktree(projectId, id, {strategy: 'merge', commit: false});
  const place = {projectId, worktreeId: id};
  assert.equal((await h.getConflicts(place)).checkouts.length, 1);

  const aborted = await h.abortConflicts(place);
  assert.equal(aborted.checkouts.length, 0);
  assert.equal(git(path, 'rev-parse', 'HEAD'), before);
  assert.equal(readFileSync(join(path, 'a.txt'), 'utf8'), 'feature\n');

  host.dispose();
});

test('createWorktree fetches and starts from the latest origin/main even when Local is on another branch', async () => {
  const {dir, origin, work, worktree, host} = await setup();

  // Put Local on a different branch with a local-only commit.
  git(work, 'checkout', '-q', '-b', 'local-wip');
  commit(work, 'local-wip.txt', 'wip\n');

  // Advance origin/main from another clone.
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  commit(other, 'latest-main.txt', 'from origin\n');
  git(other, 'push', '-q');

  const {path} = await worktree('fresh-feat');
  assert.equal(
    readFileSync(join(path, 'latest-main.txt'), 'utf8'),
    'from origin\n',
  );

  assert.equal(existsSync(join(path, 'local-wip.txt')), false);

  host.dispose();
});

test('a thread in a worktree sees skills from its worktree, not the main checkout', async () => {
  const {ctx, projectId, work, worktree, thread, host} = await setup();

  try {
    const credentialId = ctx.settings.addCredential(
      {
        name: 'Test',
        providerId: 'custom',
        adapter: 'anthropic',
        baseURL: 'https://provider.test/v1',
        apiKey: 'test-key',
      },
      [],
    );

    ctx.settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Test',
          modelId: 'test-model',
          credentialId,
          contextWindow: 8000,
          reasoning: [],
        },
      ],
      {},
    );

    const {id: wtId, path: wtPath} = await worktree('feat');

    const writeSkill = (root: string, name: string, desc: string) => {
      const dir = join(root, '.agents', 'skills', name);
      mkdirSync(dir, {recursive: true});
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${desc}\n---\nBody of ${name}.\n`,
      );
    };

    writeSkill(work, 'main-only', 'Only on main.');
    writeSkill(wtPath, 'wt-only', 'Only in the worktree.');

    const skillsOf = async (threadId: string) => {
      const provider = await sessionTools(ctx)(projectId, threadId);
      const section = provider.sections?.find(s => s.slot === 'skills');

      return section?.context ?? '';
    };

    const wtSkills = await skillsOf(thread('in worktree', wtId));
    assert.match(wtSkills, /wt-only: Only in the worktree\./);
    assert.doesNotMatch(wtSkills, /main-only/);

    const localSkills = await skillsOf(thread('on main'));
    assert.match(localSkills, /main-only: Only on main\./);
    assert.doesNotMatch(localSkills, /wt-only/);
  } finally {
    host.dispose();
  }
});

test("the skills listing for a worktree shows the worktree's skills, as its threads see them", async () => {
  const {h, projectId, work, worktree, host} = await setup();

  try {
    const {id: wtId, path: wtPath} = await worktree('feat');

    const writeSkill = (root: string, name: string) => {
      const dir = join(root, '.agents', 'skills', name);
      mkdirSync(dir, {recursive: true});
      writeFileSync(
        join(dir, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name} skill.\n---\nBody.\n`,
      );
    };

    writeSkill(work, 'main-only');
    writeSkill(wtPath, 'wt-only');

    const projectSkills = async (worktreeId?: string) =>
      (await h.skills({projectId, worktreeId})).skills
        .filter(s => s.scope === 'project')
        .map(s => s.name);

    assert.deepEqual(await projectSkills(wtId), ['wt-only']);
    assert.deepEqual(await projectSkills(), ['main-only']);
    // An unknown worktree falls back to the main checkout rather than failing.
    assert.deepEqual(await projectSkills('missing'), ['main-only']);

    // Opening checks the same listing: a worktree's skill can only be opened from that worktree.
    const wtFile = (await h.skills({projectId, worktreeId: wtId})).skills.find(
      s => s.name === 'wt-only',
    )!.file;

    await assert.rejects(
      async () => h.openSkill({projectId, file: wtFile, action: 'open'}),
      /Skill not found/,
    );
  } finally {
    host.dispose();
  }
});

test('status calls made together share one read, but never one from before a git change the host made', async () => {
  const {h, ctx, projectId, work, host} = await setup();

  const together = [
    h.getWorktreeStatus(projectId),
    h.getWorktreeStatus(projectId),
  ];

  assert.equal(together[0], together[1], 'asked at once, read once');
  assert.notEqual(
    h.getWorktreeStatus(projectId, 'cloud'),
    together[0],
    "another placement's status is its own",
  );

  await Promise.all(together);

  // Once settled, the entry is evicted so external file/git changes are never masked by stale cache.
  const fresh = h.getWorktreeStatus(projectId);
  assert.notEqual(fresh, together[0], 'settled read is not reused');
  await fresh;

  // A read still under way when the user's own switch lands isn't shared with the reads after it.
  const before = h.getWorktreeStatus(projectId);
  await h.checkoutLocal(projectId, 'side', 'local', undefined, true);
  const after = h.getWorktreeStatus(projectId);
  assert.notEqual(after, before);
  assert.equal((await after).branch, 'side');
  assert.equal(git(work, 'branch', '--show-current'), 'side');

  // So is one under way while locked git work runs.
  let finish!: () => void;
  const running = ctx.gitLocks.repo(
    work,
    () => new Promise<void>(r => (finish = r)),
  );

  const during = h.getWorktreeStatus(projectId);
  assert.notEqual(h.getWorktreeStatus(projectId), during);
  while (!finish) await new Promise(r => setTimeout(r, 5));
  finish();
  await Promise.all([running, during]);

  host.dispose();
});

test('a worktree made before its repository was moved can still be removed', async () => {
  const {h, ctx, dir, projectId, work, worktree, stored, host} = await setup();
  const kept = await worktree('kept');
  const gone = await worktree('gone');

  // The repository moves, git is told (`git worktree repair`), and the project is pointed at the new folder.
  mkdirSync(join(dir, 'moved'));
  const moved = join(dir, 'moved', 'app');
  renameSync(work, moved);
  git(moved, 'worktree', 'repair', kept.path, gone.path);
  git(moved, 'worktree', 'remove', '--force', gone.path);
  const source = ctx.store.project(projectId)!.sources[0]!.id;
  ctx.store.bindFolder(projectId, source, moved);

  await h.getWorktreeStatus(projectId);
  assert.equal(stored(kept.id)!.repos[0]!.repoRoot, moved);
  assert.equal(stored(gone.id)!.repos[0]!.repoRoot, moved);

  for (const {id, path} of [kept, gone]) {
    await h.removeWorktree(projectId, id, {threads: 'archive', force: false});
    assert.equal(stored(id), undefined);
    assert.ok(!existsSync(path));
  }

  host.dispose();
});

test('branch lists follow the branches and worktrees the user makes', async () => {
  const {h, projectId, work, worktree, host} = await setup();
  const names = async () =>
    (await h.listBranches(projectId, '')).map(b => b.name);

  assert.deepEqual(await names(), ['main', 'origin/main']);
  git(work, 'branch', 'made-in-a-terminal');
  assert.ok((await names()).includes('made-in-a-terminal'));

  await worktree('feat');
  const feat = (await h.listBranches(projectId, 'feat'))[0];
  assert.equal(feat?.taken, 'has a worktree');
  assert.equal(
    (await h.listLocalBranches(projectId)).find(b => b.name === 'feat')?.heldBy,
    'feat',
  );

  git(work, 'branch', '-D', 'made-in-a-terminal');
  assert.ok(!(await names()).includes('made-in-a-terminal'));
  assert.ok(
    !(await h.listLocalBranches(projectId)).some(
      b => b.name === 'made-in-a-terminal',
    ),
  );

  host.dispose();
});

test('merging a worktree while a thread is working in Local or the worktree queues and runs once idle', async () => {
  const {h, ctx, projectId, work, worktree, thread, stored, host} =
    await setup();

  const {id, path} = await worktree('feat');
  const localThread = thread('working on main');
  commit(path, 'b.txt', 'feature\n');

  // Simulate an active turn in Local by overriding status for that thread.
  let busy = true;
  const origStatus = ctx.threads.status.bind(ctx.threads);
  ctx.threads.status = (tid: string) =>
    tid === localThread && busy ? 'running' : origStatus(tid);

  const queued = await h.mergeWorktree(projectId, id, {
    commit: false,
    switchMain: false,
  });

  assert.ok(queued.queued, 'merge is queued instead of throwing');
  assert.equal(queued.queued.busy, 1);
  assert.match(queued.message, /Merge into main queued/);
  assert.ok(stored(id), 'worktree is still open while queued');
  assert.ok(ctx.gitQueue.holds(localThread), 'Local threads are held');

  // Wait for the queued job to finish once Local goes idle.
  const finished = new Promise<void>(resolve => {
    const off = ctx.events.subscribe(name => {
      if (name === 'gitJobFinished') {
        off();
        resolve();
      }
    });
  });

  busy = false;
  ctx.gitQueue.check();
  await finished;

  assert.equal(readFileSync(join(work, 'b.txt'), 'utf8'), 'feature\n');
  assert.equal(stored(id), undefined);
  assert.ok(!existsSync(path));

  host.dispose();
});

test('repeated pullCurrent calls while a thread is working reuse the single queued pull job', async () => {
  const {h, ctx, projectId, thread, host} = await setup();
  const localThread = thread('working on main');

  let busy = true;
  const origStatus = ctx.threads.status.bind(ctx.threads);
  ctx.threads.status = (tid: string) =>
    tid === localThread && busy ? 'running' : origStatus(tid);

  const first = await h.pullCurrent(projectId);
  const second = await h.pullCurrent(projectId);
  const third = await h.pullCurrent(projectId);

  assert.ok(first.queued);
  assert.equal(second.queued?.jobId, first.queued.jobId);
  assert.equal(third.queued?.jobId, first.queued.jobId);
  assert.equal(ctx.gitQueue.list().length, 1);

  busy = false;
  ctx.gitQueue.remove(first.queued.jobId);
  host.dispose();
});

test('worktrees made outside Boxy are listed and imported together, and can be removed without deleting them', async () => {
  const {dir, h, work, worktree, host, projectId, stored} = await setup();
  await worktree('ours');
  const a = join(work, '.claude', 'worktrees', 'a');
  const b = join(dir, 'elsewhere', 'b');
  git(work, 'worktree', 'add', '-q', a, '-b', 'a');
  git(work, 'worktree', 'add', '-q', b, '-b', 'b');
  git(work, 'worktree', 'add', '-q', '--detach', join(dir, 'detached'));

  const found = await h.listOutsideWorktrees(projectId);
  assert.deepEqual(found.map(w => w.branch).sort(), ['a', 'b']);

  const made = await h.importWorktrees(projectId, [a, b, join(dir, 'nope')]);
  assert.match(made.message, /Added 2 worktrees/);
  assert.equal(made.warnings.length, 1);
  assert.deepEqual(await h.listOutsideWorktrees(projectId), []);

  const adopted = host.context.store
    .project(projectId)!
    .worktrees!.filter(w => w.adopted);

  assert.equal(adopted.length, 2);
  await h.removeWorktree(projectId, adopted[0]!.id, {
    threads: 'archive',
    force: false,
  });

  assert.equal(stored(adopted[0]!.id), undefined);
  assert.ok(existsSync(adopted[0]!.repos[0]!.path));
  assert.equal((await h.listOutsideWorktrees(projectId)).length, 1);

  host.dispose();
});

test('worktrees made outside Boxy can be deleted from disk, keeping dirty ones and unmerged branches', async () => {
  const {dir, h, work, host, projectId} = await setup();
  const merged = join(dir, 'out', 'merged');
  const ahead = join(dir, 'out', 'ahead');
  const dirty = join(dir, 'out', 'dirty');
  git(work, 'worktree', 'add', '-q', merged, '-b', 'merged');
  git(work, 'worktree', 'add', '-q', ahead, '-b', 'ahead');
  git(work, 'worktree', 'add', '-q', dirty, '-b', 'dirty');
  git(ahead, 'commit', '-q', '--allow-empty', '-m', 'not landed');
  writeFileSync(join(dirty, 'wip.txt'), 'wip');

  const res = await h.deleteOutsideWorktrees(projectId, [
    merged,
    ahead,
    dirty,
    work,
  ]);

  assert.match(res.message, /Deleted 2 worktrees/);
  assert.ok(!existsSync(merged) && !existsSync(ahead) && existsSync(dirty));
  assert.ok(res.warnings.some(w => /ahead.*kept/.test(w)));
  assert.ok(res.warnings.some(w => /dirty: .*uncommitted/.test(w)));
  // The main checkout is never one of them, whatever the renderer sends.
  assert.ok(res.warnings.some(w => /isn't a worktree outside/.test(w)));
  assert.ok(existsSync(work));
  const branches = git(work, 'branch', '--format=%(refname:short)');
  assert.ok(!/\bmerged\b/.test(branches) && /\bahead\b/.test(branches));

  host.dispose();
});

test('syncWorktree fetches non-default remote base branches (origin/<branch>) before syncing', async () => {
  const {dir, origin, work, h, projectId, stored, host} = await setup();

  // Create and push a non-default branch `release` on origin.
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  git(other, 'checkout', '-q', '-b', 'release');
  commit(other, 'release-v1.txt', 'v1\n');
  git(other, 'push', '-q', '-u', 'origin', 'release');

  // Fetch release into main checkout so we can cut a worktree from origin/release.
  git(work, 'fetch', '-q', 'origin', 'release');
  const created = await h.createWorktree(projectId, {
    branch: 'feat-on-release',
    from: 'origin/release',
  });

  const id = created.worktreeId!;
  const wtPath = stored(id)!.repos[0]!.path;
  assert.equal(readFileSync(join(wtPath, 'release-v1.txt'), 'utf8'), 'v1\n');

  // Push a new commit to origin/release from the other clone.
  commit(other, 'release-v2.txt', 'v2\n');
  git(other, 'push', '-q', 'origin', 'release');

  // syncWorktree must fetch origin/release (not only origin/main) and bring v2 in.
  const synced = await h.syncWorktree(projectId, id, {
    strategy: 'merge',
    commit: false,
  });

  assert.doesNotMatch(synced.message, /Already up to date/);
  assert.equal(readFileSync(join(wtPath, 'release-v2.txt'), 'utf8'), 'v2\n');

  host.dispose();
});

test('createForNewThread prefers the suggested slug, avoids local and origin collisions, and skips non-git projects', async () => {
  const {dir, origin, work, h, ctx, projectId, stored, host} = await setup();

  const wt = worktreeService(ctx);

  try {
    // Suggested slug wins over raw prompt text.
    const firstId = await wt.createForNewThread(
      projectId,
      'local',
      'it seems like whenever i start a new thread it picks bad names',
      async () => 'fix-login-redirect',
    );

    assert.ok(firstId);
    assert.equal(stored(firstId)!.repos[0]!.branch, 'werk/fix-login-redirect');

    // Local collision appends -2 instead of discarding the slug.
    const secondId = await wt.createForNewThread(
      projectId,
      'local',
      'some prompt',
      'fix-login-redirect',
    );

    assert.ok(secondId);
    assert.equal(
      stored(secondId)!.repos[0]!.branch,
      'werk/fix-login-redirect-2',
    );

    // Remote origin collision also increments to -3.
    const other = join(dir, 'other');
    git(dir, 'clone', '-q', origin, other);
    git(other, 'checkout', '-q', '-b', 'werk/fix-login-redirect-3');
    commit(other, 'remote-collision.txt', 'taken\n');
    git(other, 'push', '-q', '-u', 'origin', 'werk/fix-login-redirect-3');
    git(work, 'fetch', '-q', 'origin', 'werk/fix-login-redirect-3');

    const thirdId = await wt.createForNewThread(
      projectId,
      'local',
      'some prompt',
      'fix-login-redirect',
    );

    assert.ok(thirdId);
    assert.equal(
      stored(thirdId)!.repos[0]!.branch,
      'werk/fix-login-redirect-4',
    );

    // Null/unusable suggestion falls back to message text; unusable message falls back to werk/<id>.
    const msgId = await wt.createForNewThread(
      projectId,
      'local',
      'Add dark mode toggle',
      null,
    );

    assert.equal(stored(msgId!)!.repos[0]!.branch, 'werk/add-dark-mode-toggle');

    const uuidId = await wt.createForNewThread(
      projectId,
      'local',
      '???',
      '???',
    );

    assert.match(stored(uuidId!)!.repos[0]!.branch, /^werk\/[0-9a-f]{8}$/);

    // A non-git project returns null without invoking the slug callback.
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    await h.createProject({
      name: 'Plain',
      sources: [{kind: 'folder', path: plain}],
    });

    const plainProjectId = ctx.store.activeProjectId!;
    let called = false;
    const none = await wt.createForNewThread(
      plainProjectId,
      'local',
      'Do something',
      async () => {
        called = true;

        return 'should-not-run';
      },
    );

    assert.equal(none, null);
    assert.equal(called, false);
  } finally {
    host.dispose();
  }
});

test('opening a pull request again never moves a branch that has commits of its own', async t => {
  const {dir, origin, work, h, projectId, stored, host} = await setup();
  const base = git(work, 'rev-parse', 'main');

  const pushPr = (text: string) => {
    git(work, 'checkout', '-q', '-b', 'tmp', base);
    commit(work, 'a.txt', text, `pr ${text}`);
    git(work, 'push', '-qf', origin, 'HEAD:refs/pull/5/head');
    git(work, 'checkout', '-q', 'main');
    git(work, 'branch', '-qD', 'tmp');
  };

  const open = async () => {
    const made = await h.createWorktree(projectId, {pr: 5});
    const {branch, path} = stored(made.worktreeId!)!.repos[0]!;

    return {
      id: made.worktreeId!,
      path,
      at: `${branch}: ${git(path, 'log', '-1', '--format=%s')}`,
    };
  };

  const remove = (id: string) =>
    h.removeWorktree(projectId, id, {force: false, threads: 'local'});

  // `gh` says the pull request's branch is `main`, as from a fork, which Local has.
  mkdirSync(join(dir, 'bin'));
  writeFileSync(
    join(dir, 'bin', 'gh'),
    '#!/bin/sh\necho \'{"headRefName":"main","baseRefName":"main","title":"t"}\'\n',
    {mode: 0o755},
  );

  const {PATH} = process.env;
  process.env.PATH = `${join(dir, 'bin')}:${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
    host.dispose();
  });

  pushPr('one');
  const first = await open();
  assert.equal(first.at, 'pr-5: pr one');

  // The branch stays when its worktree goes, as its commit is nowhere else.
  commit(first.path, 'mine.txt', 'mine\n', 'my commit');
  await remove(first.id);
  const again = await open();
  assert.equal(git(work, 'log', '-1', '--format=%s', 'pr-5'), 'my commit');
  assert.equal(again.at, 'pr-5-2: pr one');
  assert.equal((await open()).at, 'pr-5-3: pr one', 'pr-5-2 is checked out');

  // One with nothing of its own moves on with the pull request.
  await remove(again.id);
  pushPr('two');
  git(work, 'branch', '-f', 'pr-5-2', base);
  assert.equal((await open()).at, 'pr-5-2: pr two');
  assert.equal(git(work, 'log', '-1', '--format=%s', 'main'), 'init');
});
