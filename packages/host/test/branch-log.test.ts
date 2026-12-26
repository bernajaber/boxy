import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {GitLocks} from '../src/git/git-locks.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** A checkout with a bare `origin` remote (so push/pull have somewhere to go), one project, one thread. */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'loop-branch-log-'));
  const origin = join(dir, 'origin.git');
  const app = join(dir, 'app');
  mkdirSync(app);
  git(dir, 'init', '--bare', '-b', 'main', origin);
  git(app, 'init', '-q', '-b', 'main');
  git(app, 'config', 'user.email', 't@t');
  git(app, 'config', 'user.name', 't');
  writeFileSync(join(app, 'a.txt'), 'one\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'init');
  git(app, 'remote', 'add', 'origin', origin);
  git(app, 'push', '-u', 'origin', 'main');

  const host = await createHost({
    env: testEnv(join(dir, 'data')),
    loadCatalog: false,
  });

  const {store} = host.context;
  const project = store.createProject({
    name: 'app',
    sources: [{kind: 'folder', path: app}],
  });

  const thread = store.createThread(project.id, 't');
  store.setActive(project.id, thread.id);

  return {host, dir, origin, app, id: thread.id};
}

test('getBranchLog reports null upstream counts and no ahead/behind when clean on main', async () => {
  const {host, app, id} = await setup();
  const log = await host.handlers.getBranchLog(id, undefined);

  assert.equal(log?.branch, 'main');
  assert.equal(log?.head, git(app, 'rev-parse', 'HEAD'));
  assert.equal(log?.base, 'origin/main');
  assert.equal(log?.defaultBranch, 'main');
  assert.equal(log?.ahead, 0);
  assert.equal(log?.behind, 0);
  assert.deepEqual(log?.upstream, {ahead: 0, behind: 0});

  await host.dispose(0);
});

test('getBranchLog with a base override compares against it instead of the default branch', async () => {
  const {host, app, id} = await setup();
  git(app, 'checkout', '-qb', 'feature');
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'feature work');

  const auto = await host.handlers.getBranchLog(id, undefined);
  assert.equal(auto?.base, 'origin/main');
  assert.equal(auto?.ahead, 1);
  // The commit just made: what the branch's diff is read at.
  assert.equal(auto?.head, git(app, 'rev-parse', 'HEAD'));

  const overridden = await host.handlers.getBranchLog(id, 'main');
  assert.equal(overridden?.base, 'main');
  assert.equal(overridden?.defaultBranch, 'main');
  assert.equal(overridden?.ahead, 1);
  assert.equal(overridden?.behind, 0);

  // A saved base that's gone since falls back to the automatic base and still leaves the head.
  const gone = await host.handlers.getBranchLog(id, 'origin/deleted-since');
  assert.equal(gone?.base, 'origin/main');
  assert.equal(gone?.head, git(app, 'rev-parse', 'HEAD'));

  await host.dispose(0);
});

test('getBranchLog counts the lines changed since the base: committed, uncommitted and untracked', async () => {
  const {host, app, id} = await setup();
  assert.deepEqual((await host.handlers.getBranchLog(id, undefined))?.lines, {
    additions: 0,
    deletions: 0,
  });

  git(app, 'checkout', '-qb', 'feature');
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\n');
  git(app, 'commit', '-qam', 'feature work');
  writeFileSync(join(app, 'a.txt'), 'two\nthree\nfour\n');
  writeFileSync(join(app, 'new.txt'), 'n\nm\n');

  // a.txt went from `one` to `two three four` since main: +3 −1; new.txt adds 2.
  const log = await host.handlers.getBranchLog(id, 'main');
  assert.deepEqual(log?.lines, {additions: 5, deletions: 1});

  await host.dispose(0);
});

test('getBranchLog lists the files committed on the branch, and getFileDiff shows each one since the base', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'gone.txt'), 'bye\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'more on main');

  git(app, 'checkout', '-qb', 'feature');
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(app, 'added.txt'), 'hi\n');
  git(app, 'rm', '-q', 'gone.txt');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'feature work');
  // Uncommitted and untracked changes aren't the branch's yet.
  writeFileSync(join(app, 'a.txt'), 'edited\n');
  writeFileSync(join(app, 'untracked.txt'), 'u\n');

  const log = await host.handlers.getBranchLog(id, 'main');
  assert.deepEqual(log?.files, [
    {path: 'a.txt', status: 'modified', lines: {additions: 1, deletions: 0}},
    {path: 'added.txt', status: 'new', lines: {additions: 1, deletions: 0}},
    {path: 'gone.txt', status: 'deleted', lines: {additions: 0, deletions: 1}},
  ]);

  const diff = await host.handlers.getFileDiff(id, 'a.txt', 'branch', 'main');
  assert.equal(diff.original, 'one\n');
  assert.equal(diff.modified, 'one\ntwo\n');
  assert.equal(diff.additions, 1);

  const deleted = await host.handlers.getFileDiff(
    id,
    'gone.txt',
    'branch',
    'main',
  );

  assert.deepEqual([deleted.original, deleted.modified], ['bye\n', '']);

  // Read at the head the branch log saw, even after the commit is amended with the same counts.
  const seen = git(app, 'rev-parse', 'HEAD');
  writeFileSync(join(app, 'a.txt'), 'one\nTWO\n');
  git(app, 'commit', '-qam', 'amended', '--amend');
  const at = (head?: string) =>
    host.handlers.getFileDiffs(id, ['a.txt'], {
      stage: 'branch',
      base: 'main',
      ...(head && {head}),
    });

  assert.deepEqual(
    (await at(seen)).map(d => 'modified' in d && d.modified),
    ['one\ntwo\n'],
  );

  assert.deepEqual(
    (await at()).map(d => 'modified' in d && d.modified),
    ['one\nTWO\n'],
  );

  // Main has nothing the branch lacks: comparing main with itself lists nothing.
  git(app, 'checkout', '-q', '--', 'a.txt');
  git(app, 'checkout', '-q', 'main');
  assert.deepEqual((await host.handlers.getBranchLog(id, 'main'))?.files, []);

  await host.dispose(0);
});

test('getBranchLog reports upstream ahead/behind separately from the compare base', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'local work');

  const log = await host.handlers.getBranchLog(id, undefined);
  assert.equal(log?.ahead, 1);
  assert.deepEqual(log?.upstream, {ahead: 1, behind: 0});

  await host.dispose(0);
});

test('getBranchLog says of each commit whether the base has it and whether it was pushed', async () => {
  const {host, dir, origin, app, id} = await setup();
  const commit = (message: string, date = new Date().toISOString()) =>
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', message], {
      cwd: app,
      env: {...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date},
    });

  git(app, 'checkout', '-qb', 'feature');
  commit('early work', '2001-01-01T00:00:00Z');
  // Main moves on and is merged in: its commits are now listed above the branch's older one.
  pushFromElsewhere(dir, origin, 'b.txt', 'b\n');
  git(app, 'fetch', '-q');
  git(app, 'merge', '-q', '--no-edit', 'origin/main');

  const facts = async () =>
    (await host.handlers.getBranchLog(id, undefined))?.commits.map(c => [
      c.subject,
      c.onBase,
      c.pushed,
    ]);

  assert.deepEqual(await facts(), [
    ["Merge remote-tracking branch 'origin/main' into feature", false, false],
    ['from elsewhere', true, true],
    ['init', true, true],
    ['early work', false, false],
  ]);

  git(app, 'push', '-qu', 'origin', 'feature');
  commit('later work');
  assert.deepEqual(await facts(), [
    ['later work', false, false],
    ["Merge remote-tracking branch 'origin/main' into feature", false, true],
    ['from elsewhere', true, true],
    ['init', true, true],
    ['early work', false, true],
  ]);

  await host.dispose(0);
});

test('getBranchLog answers for a branch with no commit yet', async () => {
  const {host, app, id} = await setup();
  git(app, 'checkout', '-q', '--orphan', 'docs');
  const log = await host.handlers.getBranchLog(id, undefined);
  assert.deepEqual(
    [log?.branch, log?.base, log?.commits],
    ['docs', 'origin/main', []],
  );

  await host.dispose(0);
});

/** Another clone pushes a commit writing `file` to origin; the checkout under test doesn't have it yet. */
function pushFromElsewhere(
  dir: string,
  origin: string,
  file: string,
  text: string,
) {
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', origin, other);
  git(other, 'config', 'user.email', 't@t');
  git(other, 'config', 'user.name', 't');
  writeFileSync(join(other, file), text);
  git(other, 'add', '.');
  git(other, 'commit', '-qm', 'from elsewhere');
  git(other, 'push', '-q');
}

test('pullChanges fast-forwards from the upstream', async () => {
  const {host, dir, origin, app, id} = await setup();
  pushFromElsewhere(dir, origin, 'b.txt', 'b\n');
  // The checkout's remote-tracking ref only updates on fetch; `pull` below does that itself.
  git(app, 'fetch', '-q', 'origin');

  const before = await host.handlers.getBranchLog(id, undefined);
  assert.deepEqual(before?.upstream, {ahead: 0, behind: 1});

  await host.handlers.pullChanges(id, []);

  const after = await host.handlers.getBranchLog(id, undefined);
  assert.deepEqual(after?.upstream, {ahead: 0, behind: 0});
  assert.equal(git(app, 'log', '-1', '--format=%s'), 'from elsewhere');

  await host.dispose(0);
});

test('pullChanges waits for other git work on the same checkout', async () => {
  const {host, dir, origin, app, id} = await setup();
  pushFromElsewhere(dir, origin, 'b.txt', 'b\n');
  const before = git(app, 'rev-parse', 'HEAD');
  const locks = host.context.gitLocks as unknown as {
    repo: GitLocks['repo'];
    users: Map<string, number>;
  };

  let pulling: Promise<unknown> | undefined;

  await locks.repo(app, async () => {
    pulling = Promise.resolve(host.handlers.pullChanges(id, []));
    // It is in line for the checkout, or it didn't wait and moved the branch.
    while (
      locks.users.get(GitLocks.repo(app)) !== 2 &&
      git(app, 'rev-parse', 'HEAD') === before
    )
      await delay(5);
    assert.equal(git(app, 'rev-parse', 'HEAD'), before);
  });

  await pulling;
  assert.notEqual(git(app, 'rev-parse', 'HEAD'), before);
  await host.dispose(0);
});

test('pullChanges does nothing for a branch with no upstream', async () => {
  const {host, app, id} = await setup();
  git(app, 'checkout', '-qb', 'no-upstream');

  // Should not throw even though there's nothing to pull from.
  await host.handlers.pullChanges(id, []);
  assert.equal(git(app, 'rev-parse', '--abbrev-ref', 'HEAD'), 'no-upstream');

  await host.dispose(0);
});

test('pullChanges puts unpushed commits on top of the remote ones when both moved', async () => {
  const {host, dir, origin, app, id} = await setup();
  pushFromElsewhere(dir, origin, 'b.txt', 'b\n');
  writeFileSync(join(app, 'c.txt'), 'c\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'local work');

  await host.handlers.pullChanges(id, []);

  assert.equal(
    git(app, 'log', '--format=%s', '-3'),
    'local work\nfrom elsewhere\ninit',
  );

  const log = await host.handlers.getBranchLog(id, undefined);
  assert.deepEqual(log?.upstream, {ahead: 1, behind: 0});

  await host.dispose(0);
});

test('pullChanges leaves the checkout as it was when unpushed commits conflict with the remote', async () => {
  const {host, dir, origin, app, id} = await setup();
  pushFromElsewhere(dir, origin, 'a.txt', 'theirs\n');
  writeFileSync(join(app, 'a.txt'), 'ours\n');
  git(app, 'commit', '-qam', 'local work');
  const head = git(app, 'rev-parse', 'HEAD');

  await assert.rejects(
    async () => host.handlers.pullChanges(id, []),
    /conflict with the remote's/,
  );

  assert.equal(git(app, 'rev-parse', 'HEAD'), head);
  assert.equal(git(app, 'status', '--porcelain'), '');
  assert.throws(() => git(app, 'rev-parse', '--verify', '-q', 'REBASE_HEAD'));

  await host.dispose(0);
});

for (const key of ['pull.rebase', 'branch.main.rebase'])
  test(`pullChanges merges instead when the user set ${key}=false`, async () => {
    const {host, dir, origin, app, id} = await setup();
    git(app, 'config', key, 'false');
    pushFromElsewhere(dir, origin, 'b.txt', 'b\n');
    writeFileSync(join(app, 'c.txt'), 'c\n');
    git(app, 'add', '.');
    git(app, 'commit', '-qm', 'local work');

    await host.handlers.pullChanges(id, []);

    // A merge commit has two parents.
    assert.equal(
      git(app, 'rev-list', '--parents', '-1', 'HEAD').split(' ').length,
      3,
    );

    assert.equal(git(app, 'status', '--porcelain'), '');

    await host.dispose(0);
  });

test('pullChanges leaves the checkout as it was when a merge the user asked for conflicts', async () => {
  const {host, dir, origin, app, id} = await setup();
  git(app, 'config', 'pull.rebase', 'false');
  pushFromElsewhere(dir, origin, 'a.txt', 'theirs\n');
  writeFileSync(join(app, 'a.txt'), 'ours\n');
  git(app, 'commit', '-qam', 'local work');
  const head = git(app, 'rev-parse', 'HEAD');

  await assert.rejects(
    async () => host.handlers.pullChanges(id, []),
    /conflict with the remote's/,
  );

  assert.equal(git(app, 'rev-parse', 'HEAD'), head);
  assert.equal(git(app, 'status', '--porcelain'), '');
  assert.throws(() => git(app, 'rev-parse', '--verify', '-q', 'MERGE_HEAD'));

  await host.dispose(0);
});

test('pullChanges refuses while a merge of the user is in progress, so their resolution is kept', async () => {
  const {host, dir, origin, app, id} = await setup();
  git(app, 'checkout', '-qb', 'side');
  writeFileSync(join(app, 'a.txt'), 'side\n');
  git(app, 'commit', '-qam', 'side');
  git(app, 'checkout', '-q', 'main');
  writeFileSync(join(app, 'a.txt'), 'main\n');
  git(app, 'commit', '-qam', 'main');
  assert.throws(() => git(app, 'merge', 'side'));
  writeFileSync(join(app, 'a.txt'), 'resolved by hand\n');
  pushFromElsewhere(dir, origin, 'b.txt', 'b\n');

  await assert.rejects(
    async () => host.handlers.pullChanges(id, []),
    /in the middle of a merge/,
  );

  git(app, 'rev-parse', '--verify', '-q', 'MERGE_HEAD');
  assert.equal(readFileSync(join(app, 'a.txt'), 'utf8'), 'resolved by hand\n');

  await host.dispose(0);
});

test('pullChanges refuses during a cherry-pick, which the pull would drop, and names the way out', async () => {
  const {host, dir, origin, app, id} = await setup();
  writeFileSync(join(app, 'c.txt'), 'c\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'local work');
  const picked = git(app, 'rev-parse', 'HEAD');
  git(app, 'update-ref', 'CHERRY_PICK_HEAD', picked);
  pushFromElsewhere(dir, origin, 'b.txt', 'b\n');

  await assert.rejects(
    async () => host.handlers.pullChanges(id, []),
    /git cherry-pick --abort/,
  );

  assert.equal(git(app, 'rev-parse', 'CHERRY_PICK_HEAD'), picked);

  await host.dispose(0);
});

test('pushChanges publishes only the shown branch of a project over two repositories', async () => {
  const {host, dir, origin, app} = await setup();
  const libOrigin = join(dir, 'lib.git');
  const lib = join(dir, 'lib');
  mkdirSync(lib);
  git(dir, 'init', '--bare', '-b', 'main', libOrigin);
  git(lib, 'init', '-q', '-b', 'main');
  git(lib, 'config', 'user.email', 't@t');
  git(lib, 'config', 'user.name', 't');
  writeFileSync(join(lib, 'l.txt'), 'l\n');
  git(lib, 'add', '.');
  git(lib, 'commit', '-qm', 'init');
  git(lib, 'remote', 'add', 'origin', libOrigin);
  git(lib, 'push', '-u', 'origin', 'main');
  git(app, 'checkout', '-qb', 'feature');
  git(lib, 'checkout', '-qb', 'draft');

  const {store} = host.context;
  const project = store.createProject({
    name: 'both',
    sources: [
      {kind: 'folder', path: app},
      {kind: 'folder', path: lib},
    ],
  });

  const thread = store.createThread(project.id, 't');
  await host.handlers.pushChanges(thread.id, []);

  assert.equal(
    git(origin, 'rev-parse', 'feature'),
    git(app, 'rev-parse', 'HEAD'),
  );

  assert.equal(git(libOrigin, 'branch', '--list', 'draft'), '');

  await host.dispose(0);
});

test('pushChanges publishes a new branch even when it has no commits of its own', async () => {
  const {host, origin, app, id} = await setup();
  git(app, 'checkout', '-qb', 'feature');

  await host.handlers.pushChanges(id, []);

  assert.equal(
    git(origin, 'rev-parse', 'feature'),
    git(app, 'rev-parse', 'HEAD'),
  );

  assert.equal(git(app, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/feature');

  await host.dispose(0);
});

test("a worktree's place stages, commits and pushes on the worktree's branch, and leaves the main checkout alone", async () => {
  const {host, origin, app, id} = await setup();
  const {store} = host.context;
  const projectId = store.thread(id)!.projectId;
  const worktreeId = (
    await host.handlers.createWorktree(projectId, {
      branch: 'feat',
    })
  ).worktreeId!;

  const wt = store
    .project(projectId)!
    .worktrees!.find(w => w.id === worktreeId)!.repos[0]!.path;

  const at = {projectId, worktreeId};
  const main = git(app, 'rev-parse', 'HEAD');
  writeFileSync(join(wt, 'a.txt'), 'two\n');
  writeFileSync(join(app, 'a.txt'), 'local edit\n');

  await host.handlers.stagePaths(at, ['a.txt']);
  await host.handlers.commitStaged(at, 'on feat');
  await host.handlers.pushChanges(at, []);

  assert.equal(git(origin, 'log', '-1', '--format=%s', 'feat'), 'on feat');
  assert.equal(git(origin, 'rev-parse', 'main'), main);
  assert.equal(git(app, 'rev-parse', 'HEAD'), main);
  assert.equal(git(app, 'status', '--porcelain'), 'M a.txt');

  await host.dispose(0);
});

test('pushChanges publishes a branch cut from origin/main under its own name, never to main', async () => {
  const {host, origin, app, id} = await setup();
  const {store} = host.context;
  const projectId = store.thread(id)!.projectId;
  const worktreeId = (
    await host.handlers.createWorktree(projectId, {
      branch: 'feat',
      from: 'origin/main',
    })
  ).worktreeId!;

  const wt = store
    .project(projectId)!
    .worktrees!.find(w => w.id === worktreeId)!.repos[0]!.path;

  const main = git(origin, 'rev-parse', 'main');
  // With this setting a plain `git push` goes to the tracked branch: main.
  git(app, 'config', 'push.default', 'upstream');
  writeFileSync(join(wt, 'a.txt'), 'two\n');
  git(wt, 'commit', '-qam', 'on feat');

  await host.handlers.pushChanges({projectId, worktreeId}, []);

  assert.equal(git(origin, 'rev-parse', 'main'), main);
  assert.equal(git(origin, 'rev-parse', 'feat'), git(wt, 'rev-parse', 'HEAD'));
  assert.equal(git(wt, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/feat');

  await host.dispose(0);
});

/** `main`, a `stacked/base` branch 40 commits ahead of it on origin, and `feature` with 2 commits on top of that. */
function stackedBranches(app: string) {
  git(app, 'checkout', '-qb', 'stacked/base');

  for (let i = 0; i < 40; i++) {
    writeFileSync(join(app, `stacked-${i}.txt`), `${i}\n`);
    git(app, 'add', '.');
    git(app, 'commit', '-qm', `stacked ${i}`);
  }

  git(app, 'push', '-q', 'origin', 'stacked/base');
  git(app, 'checkout', '-qb', 'feature');

  for (const name of ['one', 'two']) {
    writeFileSync(join(app, `${name}.txt`), `${name}\n`);
    git(app, 'add', '.');
    git(app, 'commit', '-qm', name);
  }
}

test('getBranchLog compares with the branch its open pull request targets', async () => {
  const {host, app, id} = await setup();
  stackedBranches(app);
  const log = await host.handlers.getBranchLog(id, undefined, 'stacked/base');
  assert.equal(log?.base, 'origin/stacked/base');
  assert.equal(log?.defaultBranch, 'main');
  assert.equal(log?.ahead, 2);
  assert.deepEqual(log?.files.map(f => f.path).sort(), ['one.txt', 'two.txt']);

  await host.dispose(0);
});

test('getBranchLog uses the branch it was cut from when the pull request targets a branch the checkout lacks', async () => {
  const {host, app, id} = await setup();
  stackedBranches(app);
  const log = await host.handlers.getBranchLog(id, undefined, 'release/9');
  assert.equal(log?.base, 'origin/stacked/base');
  assert.equal(log?.ahead, 2);

  await host.dispose(0);
});

test('getBranchLog prefers an explicit base over the pull request target', async () => {
  const {host, app, id} = await setup();
  stackedBranches(app);
  const log = await host.handlers.getBranchLog(id, 'main', 'stacked/base');
  assert.equal(log?.base, 'main');
  assert.equal(log?.ahead, 42);

  await host.dispose(0);
});

test('getBranchLog uses the branch it was cut from when the branch has no pull request', async () => {
  const {host, app, id} = await setup();
  stackedBranches(app);

  const log = await host.handlers.getBranchLog(id, undefined);
  assert.equal(log?.base, 'origin/stacked/base');
  assert.equal(log?.ahead, 2);

  await host.dispose(0);
});

/** `release` pushed with 3 files of its own, ready for a branch stacked on it. */
function pushRelease(app: string) {
  git(app, 'checkout', '-qb', 'release');
  for (const n of ['r1', 'r2', 'r3'])
    writeFileSync(join(app, `${n}.txt`), 'x\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'release work');
  git(app, 'push', '-q', 'origin', 'release');
}

test('getBranchLog compares a branch cut from another branch with that branch, not the default one', async () => {
  const {host, app, id} = await setup();
  pushRelease(app);
  git(app, 'checkout', '-qb', 'stacked');
  writeFileSync(join(app, 'f.txt'), 'f\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'stacked work');

  const log = await host.handlers.getBranchLog(id, undefined);
  assert.equal(log?.base, 'origin/release');
  assert.equal(log?.ahead, 1);
  assert.deepEqual(
    log?.files.map(f => f.path),
    ['f.txt'],
  );

  await host.dispose(0);
});

test('getBranchLog reads the parent from "Created from <branch>" too', async () => {
  const {host, app, id} = await setup();
  pushRelease(app);
  git(app, 'checkout', '-q', 'main');
  git(app, 'branch', 'stacked', 'release');
  git(app, 'checkout', '-q', 'stacked');

  assert.equal(
    (await host.handlers.getBranchLog(id, undefined))?.base,
    'origin/release',
  );

  await host.dispose(0);
});

test('getBranchLog falls back to the default branch when the parent is not on the remote', async () => {
  const {host, app, id} = await setup();
  git(app, 'checkout', '-qb', 'local-only');
  writeFileSync(join(app, 'l.txt'), 'l\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'local');
  git(app, 'checkout', '-qb', 'stacked');

  assert.equal(
    (await host.handlers.getBranchLog(id, undefined))?.base,
    'origin/main',
  );

  await host.dispose(0);
});

test('getBranchLog: an open pull request wins over the branch it was cut from, and an override over both', async () => {
  const {host, app, id} = await setup();
  pushRelease(app);
  git(app, 'checkout', '-qb', 'stacked');
  git(app, 'push', '-q', 'origin', 'stacked');
  assert.equal(
    (await host.handlers.getBranchLog(id, undefined, 'main'))?.base,
    'origin/main',
  );

  assert.equal(
    (await host.handlers.getBranchLog(id, 'release', 'main'))?.base,
    'release',
  );

  await host.dispose(0);
});

test('getBranchLog ignores the parent of an older branch of the same name that was deleted', async () => {
  const {host, app, id} = await setup();
  pushRelease(app);
  git(app, 'checkout', '-qb', 'stacked');
  git(app, 'checkout', '-q', 'main');
  git(app, 'branch', '-qD', 'stacked');
  git(app, 'checkout', '-qb', 'stacked');

  assert.equal(
    (await host.handlers.getBranchLog(id, undefined))?.base,
    'origin/main',
  );

  await host.dispose(0);
});

test('getBranchLog keeps the parent after switching away from the branch and back', async () => {
  const {host, app, id} = await setup();
  pushRelease(app);
  git(app, 'checkout', '-qb', 'stacked');
  git(app, 'checkout', '-q', 'main');

  // Hours later, as the reflog records it: the same commit, but not the same moment as the creation.
  process.env.GIT_COMMITTER_DATE = new Date(
    Date.now() + 3 * 3600_000,
  ).toISOString();

  try {
    git(app, 'checkout', '-q', 'stacked');
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
  }

  writeFileSync(join(app, 'f.txt'), 'f\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'stacked work');

  assert.equal(
    (await host.handlers.getBranchLog(id, undefined))?.base,
    'origin/release',
  );

  await host.dispose(0);
});

test('getBranchLog follows the pull request target the caller learns later', async () => {
  const {host, app, id} = await setup();
  pushRelease(app);
  git(app, 'checkout', '-qb', 'stacked');
  git(app, 'push', '-q', 'origin', 'stacked');

  // First without the target (the pull request isn't known yet), then with it, then with it unchanged.
  assert.equal(
    (await host.handlers.getBranchLog(id, undefined))?.base,
    'origin/release',
  );

  assert.equal(
    (await host.handlers.getBranchLog(id, undefined, 'main'))?.base,
    'origin/main',
  );

  assert.equal(
    (await host.handlers.getBranchLog(id, undefined, 'main'))?.base,
    'origin/main',
  );

  await host.dispose(0);
});

test('getBranchLog goes back to the default branch once a stacked branch is rebased onto it', async () => {
  const {host, app, id} = await setup();
  pushRelease(app);
  git(app, 'checkout', '-qb', 'stacked');
  writeFileSync(join(app, 'f.txt'), 'f\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'stacked work');

  // The parent is merged, main moves on, and the parent's ref on the remote is left behind.
  git(app, 'checkout', '-q', 'main');
  git(app, 'merge', '-q', '--no-ff', '-m', 'merge release', 'release');
  writeFileSync(join(app, 'later.txt'), 'later\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'later work');
  git(app, 'push', '-q', 'origin', 'main');
  git(app, 'checkout', '-q', 'stacked');
  git(app, 'rebase', '-q', 'main');

  const log = await host.handlers.getBranchLog(id, undefined);
  assert.equal(log?.base, 'origin/main');
  assert.equal(log?.ahead, 1);
  assert.deepEqual(
    log?.files.map(f => f.path),
    ['f.txt'],
  );

  await host.dispose(0);
});

test('fetching drops a parent branch deleted on the remote, so the default branch is the base again', async () => {
  const {host, app, origin, id} = await setup();
  git(app, 'checkout', '-qb', 'release');
  writeFileSync(join(app, 'release.txt'), 'release\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'release work');
  git(app, 'push', '-q', 'origin', 'release');
  git(app, 'checkout', '-qb', 'stacked');

  const before = await host.handlers.getBranchLog(id, undefined);
  assert.equal(before?.base, 'origin/release');

  // As GitHub does once the parent's pull request is merged.
  git(origin, 'branch', '-D', 'release');
  const projectId = host.context.store.activeProjectId!;
  assert.equal(await host.handlers.fetchBranches(projectId), true);

  const after = await host.handlers.getBranchLog(id, undefined);
  assert.equal(after?.base, 'origin/main');
  assert.equal(git(app, 'branch', '-r', '--list', 'origin/release'), '');
  // Only the remote's copy goes: the local branch stays.
  assert.match(git(app, 'branch', '--list', 'release'), /release/);

  host.dispose();
});

test('getBranchLog compares automatically again once the picked base is deleted on the remote', async () => {
  const {host, app, origin, id} = await setup();
  git(app, 'push', '-q', 'origin', 'main:release', 'main:next');
  git(app, 'fetch', '-q');
  git(app, 'checkout', '-qb', 'feature');
  writeFileSync(join(app, 'f.txt'), 'f\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'feature work');

  const before = await host.handlers.getBranchLog(id, 'origin/release', 'next');
  assert.equal(before?.base, 'origin/release');

  git(origin, 'branch', '-D', 'release');
  const projectId = host.context.store.activeProjectId!;
  assert.equal(await host.handlers.fetchBranches(projectId), true);

  const after = await host.handlers.getBranchLog(id, 'origin/release');
  assert.equal(after?.base, 'origin/main');
  assert.deepEqual(
    after?.files.map(f => f.path),
    ['f.txt'],
  );

  // The open pull request's target still comes first.
  const withPr = await host.handlers.getBranchLog(id, 'origin/release', 'next');
  assert.equal(withPr?.base, 'origin/next');

  await host.dispose(0);
});

test('getBranchLog keeps the parent when it has no commits of its own beyond the default branch', async () => {
  const {host, app, id} = await setup();
  git(app, 'checkout', '-qb', 'release');
  git(app, 'push', '-q', 'origin', 'release');
  git(app, 'checkout', '-qb', 'hotfix');
  writeFileSync(join(app, 'h.txt'), 'h\n');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'hotfix');

  assert.equal(
    (await host.handlers.getBranchLog(id, undefined))?.base,
    'origin/release',
  );

  await host.dispose(0);
});
