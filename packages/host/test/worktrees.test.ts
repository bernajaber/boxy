import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {localGit} from '../src/git/git-host.ts';
import {
  cachesUntracked,
  currentBranch,
  Git,
  git,
  listWorktrees,
  localRepos,
} from '../src/git/git.ts';
import {sandboxMounts, worktreeProblem} from '../src/sources.ts';
import {
  branchStatus,
  checkoutLocal,
  createWorktrees,
  currentStatus,
  existingBranchWorktrees,
  fetchDefaultBranches,
  mergeCurrent,
  mergeWorktrees,
  removeWorktrees,
  swapWorktrees,
  syncWorktrees,
} from '../src/worktrees/worktrees.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

function repo(...init: string[]) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-wt-')));
  const root = path.join(base, 'app');
  execFileSync('git', ['init', '-q', '-b', 'main', ...init, root]);
  sh(root, 'config', 'user.email', 't@t');
  sh(root, 'config', 'user.name', 't');
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'init');

  return {base, root, dir: (n: string) => path.join(base, 'wt', n)};
}

const commit = (cwd: string, file: string, text: string, msg = file) => {
  writeFileSync(path.join(cwd, file), text);
  sh(cwd, 'add', '.');
  sh(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg);
};

test('a created worktree is a new branch checked out elsewhere, leaving the main checkout alone', async () => {
  const {root, dir} = repo();
  writeFileSync(path.join(root, 'wip.txt'), 'unsaved');
  const repos = await createWorktrees([root], dir('one'), 'feat', undefined);
  assert.equal(repos[0]!.baseBranch, 'main');
  assert.equal(await currentBranch(repos[0]!.path), 'feat');
  assert.equal(await currentBranch(root), 'main');
  assert.ok(
    existsSync(path.join(root, 'wip.txt')),
    'the main checkout keeps its uncommitted file',
  );

  assert.ok(!existsSync(path.join(repos[0]!.path, 'wip.txt')));
  await assert.rejects(
    createWorktrees([root], dir('two'), 'feat'),
    /already has a branch/,
  );

  assert.ok(!existsSync(dir('two')), 'a failed create leaves nothing behind');
});

test('a new worktree gets copies of the ignored files its patterns name, and nothing else', async () => {
  const {root, dir} = repo();
  writeFileSync(path.join(root, '.gitignore'), '.env*\nnode_modules/\n*.log\n');
  commit(root, '.env.example', 'KEY=\n');
  writeFileSync(path.join(root, '.env'), 'KEY=secret\n');
  writeFileSync(path.join(root, '.env.local'), 'LOCAL=1\n');
  writeFileSync(path.join(root, 'debug.log'), 'noise\n');
  mkdirSync(path.join(root, 'apps', 'web'), {recursive: true});
  commit(root, 'apps/web/index.ts', '\n');
  writeFileSync(path.join(root, 'apps', 'web', '.env'), 'WEB=1\n');
  mkdirSync(path.join(root, 'node_modules', 'pkg'), {recursive: true});
  writeFileSync(path.join(root, 'node_modules', 'pkg', '.env'), 'NO\n');

  const [r] = await createWorktrees(
    [root],
    dir('copy'),
    'feat',
    undefined,
    localRepos,
    ['.env*', '!.env.local'],
  );

  const read = (f: string) => readFileSync(path.join(r!.path, f), 'utf8');
  assert.equal(read('.env'), 'KEY=secret\n');
  assert.equal(read('apps/web/.env'), 'WEB=1\n', 'names match at any depth');
  assert.ok(!existsSync(path.join(r!.path, '.env.local')), '! takes it out');
  assert.ok(!existsSync(path.join(r!.path, 'debug.log')), 'not named');
  assert.ok(
    !existsSync(path.join(r!.path, 'node_modules')),
    'ignored folders are not looked inside',
  );

  const [none] = await createWorktrees(
    [root],
    dir('none'),
    'bare',
    undefined,
    localRepos,
    [],
  );

  assert.ok(!existsSync(path.join(none!.path, '.env')), 'empty copies nothing');
});

test('syncing brings the base in, around uncommitted work', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('s'), 'feat');
  commit(r!.path, 'mine.txt', 'mine\n');
  commit(root, 'theirs.txt', 'theirs\n');
  writeFileSync(path.join(r!.path, 'wip.txt'), 'wip');
  assert.deepEqual(await branchStatus([r!]), {
    dirty: 1,
    ahead: 1,
    behind: 1,
    missing: false,
    conflicts: 0,
    unfinished: false,
    unpushed: 1,
    movedFromBase: true,
  });

  const report = await syncWorktrees([r!], 'merge');
  assert.equal(report.updated, 1);
  assert.ok(existsSync(path.join(r!.path, 'theirs.txt')));
  assert.ok(
    existsSync(path.join(r!.path, 'wip.txt')),
    'uncommitted work is put back',
  );

  assert.equal(sh(root, 'stash', 'list'), '');
  assert.equal((await branchStatus([r!])).behind, 0);
  assert.equal((await syncWorktrees([r!], 'merge')).updated, 0);
});

test('a conflict aborts when work is stashed, and is left to resolve when the worktree is clean', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('c'), 'feat');
  commit(r!.path, 'a.txt', 'mine\n');
  commit(root, 'a.txt', 'theirs\n');

  writeFileSync(path.join(r!.path, 'wip.txt'), 'wip');
  const dirty = await syncWorktrees([r!], 'merge');
  assert.equal(dirty.conflicts.length, 0);
  assert.equal(dirty.warnings.length, 1);
  assert.equal(dirty.blocked, true);
  assert.equal(
    sh(r!.path, 'status', '--porcelain'),
    '?? wip.txt',
    'back as it was, merge aborted',
  );

  assert.equal(sh(root, 'stash', 'list'), '');

  execFileSync('rm', [path.join(r!.path, 'wip.txt')]);
  const clean = await syncWorktrees([r!], 'merge');
  assert.deepEqual(clean.conflicts, ['app/a.txt']);
  assert.match(sh(r!.path, 'status', '--porcelain'), /^UU a\.txt/m);
});

test('uncommitted work that clashes with the update leaves everything as it was, until the user commits first', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('u'), 'feat');
  commit(root, 'a.txt', 'theirs\n');
  const before = sh(r!.path, 'rev-parse', 'HEAD');
  // The branch itself merges cleanly; only the uncommitted edit, and an untracked file, are in the way.
  writeFileSync(path.join(r!.path, 'a.txt'), 'mine\n');
  writeFileSync(path.join(r!.path, 'new.txt'), 'new\n');

  const report = await syncWorktrees([r!], 'merge');
  assert.equal(report.blocked, true);
  assert.equal(report.updated, 0);
  assert.match(report.warnings.join(' '), /a\.txt/);
  assert.equal(
    sh(r!.path, 'rev-parse', 'HEAD'),
    before,
    'the update is undone',
  );

  assert.equal(
    sh(r!.path, 'status', '--porcelain'),
    'M a.txt\n?? new.txt',
    'the work is back, untouched',
  );

  assert.equal(sh(r!.path, 'show', ':a.txt'), 'one', 'and not staged');
  assert.equal(
    sh(root, 'stash', 'list'),
    '',
    'the stash is dropped once the work is back',
  );

  const committed = await syncWorktrees([r!], 'merge', {commit: true});
  assert.deepEqual(committed.conflicts, ['app/a.txt']);
  assert.match(sh(r!.path, 'status', '--porcelain'), /^UU a\.txt/m);
});

test('removing keeps unmerged branches and refuses dirty worktrees without force', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('r'), 'feat');
  commit(r!.path, 'x.txt', 'x\n');
  writeFileSync(path.join(r!.path, 'wip.txt'), 'wip');
  await assert.rejects(
    removeWorktrees([r!], {deleteBranch: true, force: false}),
    /uncommitted/,
  );

  assert.ok(existsSync(r!.path));

  const report = await removeWorktrees([r!], {deleteBranch: true, force: true});
  assert.ok(!existsSync(r!.path));
  assert.equal(
    report.warnings.length,
    1,
    'the unmerged branch is kept and reported',
  );

  assert.match(sh(root, 'branch', '--list', 'feat'), /feat/);

  const [m] = await createWorktrees([root], dir('m'), 'merged');
  assert.deepEqual(
    (await removeWorktrees([m!], {deleteBranch: true, force: false})).warnings,
    [],
  );

  assert.equal(sh(root, 'branch', '--list', 'merged'), '');
});

test('removing a worktree keeps commits that are on no branch, and its status counts them', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('d'), 'feat');
  sh(r!.path, 'checkout', '-q', '--detach');
  commit(r!.path, 'x.txt', 'x\n');
  const sha = sh(r!.path, 'rev-parse', 'HEAD');
  assert.equal((await branchStatus([r!])).ahead, 1);

  const report = await removeWorktrees([r!], {
    deleteBranch: true,
    force: false,
  });

  assert.ok(!existsSync(r!.path));
  const kept = sh(
    root,
    'branch',
    '--format=%(refname:short)',
    '--contains',
    sha,
  );

  assert.equal(kept, `feat-rescued-${sha.slice(0, 7)}`);
  assert.equal(report.warnings.length, 1);
  assert.ok(report.warnings[0]!.includes(kept), 'and says where they are');

  // One that is detached at a commit some branch has loses nothing.
  const [m] = await createWorktrees([root], dir('m'), 'other');
  sh(m!.path, 'checkout', '-q', '--detach');
  assert.deepEqual(
    (await removeWorktrees([m!], {deleteBranch: true, force: false})).warnings,
    [],
  );
});

test('a worktree whose folder was deleted can still be removed, and is reported as a problem', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('g'), 'feat');
  execFileSync('rm', ['-rf', r!.path]);
  assert.equal((await branchStatus([r!])).missing, true);
  const stored = {id: 'w', createdAt: 0, repos: [r!]};
  assert.match(worktreeProblem(stored, []) ?? '', /not found/);
  await removeWorktrees([r!], {deleteBranch: true, force: true});
  assert.ok(!(await listWorktrees(root)).some(w => w.path === r!.path));
});

test('a worktree with unbound paths or a deleted repo folder can still be removed', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('gone-repo'), 'feat');
  execFileSync('rm', ['-rf', root, r!.path]);

  const unbound = {
    repoRoot: '',
    path: '',
    branch: 'feat/from-other-host',
    baseBranch: 'origin/main',
    baseCommit: 'deadbeef',
  };

  assert.equal((await branchStatus([unbound])).missing, true);
  assert.deepEqual(
    await removeWorktrees([unbound], {deleteBranch: true, force: false}),
    {warnings: [], conflicts: []},
  );

  assert.deepEqual(
    await removeWorktrees([r!], {deleteBranch: true, force: false}),
    {warnings: [], conflicts: []},
  );
});

test('operational git or WSL failures still reject removeWorktrees instead of skipping cleanup', async () => {
  const {Git} = await import('../src/git/git.ts');
  const {localGit} = await import('../src/git/git-host.ts');
  const failingGit = new Git({
    ...localGit,
    async exists() {
      return false;
    },
    async git() {
      throw new Error(
        'wsl(Ubuntu) git rev-parse failed (exit 1): WSL timed out',
      );
    },
    async gitRaw() {
      throw new Error(
        'wsl(Ubuntu) git rev-parse failed (exit 1): WSL timed out',
      );
    },
  });

  await assert.rejects(
    removeWorktrees(
      [
        {
          repoRoot: '/mnt/c/repo',
          path: '/mnt/c/worktrees/feat',
          branch: 'feat/wsl',
          baseBranch: 'main',
        },
      ],
      {deleteBranch: true, force: false},
      failingGit,
    ),
    /WSL timed out/,
  );
});

test("a thread in a worktree mounts the worktree's copy of each git folder, and shares the others", async () => {
  const {base, root, dir} = repo();
  execFileSync('mkdir', ['-p', path.join(root, 'pkg')]);
  commit(root, 'pkg/p.txt', 'p\n');
  const [r] = await createWorktrees([root], dir('m'), 'feat');
  const plain = path.join(base, 'plain');
  execFileSync('mkdir', ['-p', plain]);
  const folder = (name: string, p: string) => ({
    id: name,
    kind: 'folder' as const,
    name,
    path: p,
  });

  const stored = {id: 'w', createdAt: 0, repos: [r!]};
  const mounts = sandboxMounts(
    [
      folder('app', root),
      folder('pkg', path.join(root, 'pkg')),
      folder('plain', plain),
    ],
    stored,
  );

  assert.deepEqual(mounts, [
    {name: 'app', path: r!.path},
    {name: 'pkg', path: path.join(r!.path, 'pkg')},
    {name: 'plain', path: plain},
  ]);

  assert.equal(
    await git(r!.path, ['rev-parse', '--abbrev-ref', 'HEAD']).then(s =>
      s.trim(),
    ),
    'feat',
  );
});

test('swapping trades the branches between the main checkout and the worktree, each keeping its own uncommitted work', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('sw'), 'test-worktree');
  commit(r!.path, 't.txt', 'from the worktree branch\n');
  writeFileSync(path.join(root, 'main-wip.txt'), 'main work');
  writeFileSync(path.join(r!.path, 'wt-wip.txt'), 'worktree work');

  const swapped = await swapWorktrees([r!]);
  assert.equal(
    await currentBranch(root),
    'test-worktree',
    'the main checkout can now run the app on this branch',
  );

  assert.equal(await currentBranch(r!.path), 'main');
  assert.ok(existsSync(path.join(root, 't.txt')));
  assert.ok(
    existsSync(path.join(root, 'wt-wip.txt')) &&
      !existsSync(path.join(root, 'main-wip.txt')),
  );

  assert.ok(
    existsSync(path.join(r!.path, 'main-wip.txt')) &&
      !existsSync(path.join(r!.path, 'wt-wip.txt')),
  );

  assert.equal(sh(root, 'stash', 'list'), '');
  assert.equal(swapped.repos[0]!.branch, 'main');
  assert.equal(
    swapped.repos[0]!.baseBranch,
    null,
    "a branch isn't its own base",
  );

  const back = await swapWorktrees(swapped.repos);
  assert.equal(await currentBranch(root), 'main');
  assert.equal(await currentBranch(r!.path), 'test-worktree');
  assert.ok(
    existsSync(path.join(root, 'main-wip.txt')) &&
      existsSync(path.join(r!.path, 'wt-wip.txt')),
  );

  assert.equal(back.repos[0]!.branch, 'test-worktree');
  assert.equal(
    back.repos[0]!.baseBranch,
    'main',
    'the branch coming back is based on the default branch again',
  );
});

test('checking out in Local works like git checkout: uncommitted work comes along, and nothing is stashed', async () => {
  const {root, dir} = repo();
  sh(root, 'branch', 'other');
  const [r] = await createWorktrees([root], dir('co'), 'feat');
  writeFileSync(path.join(root, 'wip.txt'), 'main work');

  await checkoutLocal([root], 'other');
  assert.equal(await currentBranch(root), 'other');
  assert.ok(
    existsSync(path.join(root, 'wip.txt')),
    'the uncommitted file comes along',
  );

  assert.equal(sh(root, 'stash', 'list'), '');

  await assert.rejects(
    checkoutLocal([root], 'feat'),
    /already (checked out|used by worktree)/,
  );

  assert.equal(
    await currentBranch(root),
    'other',
    'a branch a worktree has stays there',
  );

  assert.equal(await currentBranch(r!.path), 'feat');
});

test('a Local checkout that clashes with uncommitted work changes nothing', async () => {
  const {root} = repo();
  sh(root, 'checkout', '-q', '-b', 'other');
  commit(root, 'a.txt', 'other\n');
  sh(root, 'checkout', '-q', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'mine\n');
  await assert.rejects(checkoutLocal([root], 'other'));
  assert.equal(await currentBranch(root), 'main');
  assert.equal(sh(root, 'status', '--porcelain'), 'M a.txt');
});

test('a worktree opens on an existing local branch, or on a remote one through a new tracking branch', async () => {
  const {base, root, dir} = repo();
  sh(root, 'branch', 'feat');
  const [local] = await existingBranchWorktrees([root], dir('local'), 'feat');
  assert.equal(await currentBranch(local!.path), 'feat');
  assert.equal(local!.baseBranch, 'main');

  // A clone whose origin has a branch it hasn't checked out locally.
  commit(root, 'r.txt', 'remote work\n');
  sh(root, 'branch', 'release');
  const clone = path.join(base, 'clone');
  execFileSync('git', ['clone', '-q', root, clone]);
  const [remote] = await existingBranchWorktrees(
    [clone],
    dir('remote'),
    'origin/release',
  );

  assert.equal(await currentBranch(remote!.path), 'release');
  assert.equal(
    sh(remote!.path, 'rev-parse', '--abbrev-ref', '@{u}'),
    'origin/release',
  );

  assert.ok(existsSync(path.join(remote!.path, 'r.txt')));

  await assert.rejects(
    existingBranchWorktrees([clone], dir('again'), 'origin/release'),
    /local release already/,
  );

  await assert.rejects(
    existingBranchWorktrees([clone], dir('none'), 'nope'),
    /no branch called nope/,
  );
});

test('a new worktree can be cut from a remote branch', async () => {
  const {base, root, dir} = repo();
  commit(root, 'r.txt', 'remote work\n');
  sh(root, 'branch', 'release');
  const clone = path.join(base, 'clone');
  execFileSync('git', ['clone', '-q', root, clone]);
  const [r] = await createWorktrees(
    [clone],
    dir('cut'),
    'fix',
    'origin/release',
  );

  assert.equal(await currentBranch(r!.path), 'fix');
  assert.equal(r!.baseBranch, 'origin/release');
  assert.ok(existsSync(path.join(r!.path, 'r.txt')));
});

test('creating a worktree from its own remote ref tracks it and uses the default branch as baseBranch', async () => {
  const {base, root, dir} = repo();
  sh(root, 'checkout', '-q', '-b', 'feat/appimage');
  commit(root, 'a.txt', 'v1\n');
  sh(root, 'checkout', '-q', 'main');

  const clone = path.join(base, 'clone');
  execFileSync('git', ['clone', '-q', root, clone]);
  const [r] = await createWorktrees(
    [clone],
    dir('same-remote'),
    'feat/appimage',
    'origin/feat/appimage',
  );

  assert.equal(await currentBranch(r!.path), 'feat/appimage');
  assert.equal(r!.baseBranch, 'main');
  assert.equal(
    sh(r!.path, 'rev-parse', '--abbrev-ref', '@{u}'),
    'origin/feat/appimage',
  );

  // Committing and pushing keeps the branch ahead of main instead of looking merged into origin/feat/appimage.
  commit(r!.path, 'b.txt', 'v2\n');
  const st = await branchStatus([r!]);
  assert.equal(st.ahead, 2);
  assert.equal(st.movedFromBase, true);

  // Legacy worktrees already stored with baseBranch = origin/<branch> also compare against main.
  const legacyStatus = await branchStatus([
    {...r!, baseBranch: 'origin/feat/appimage'},
  ]);

  assert.equal(legacyStatus.ahead, 2);
});

test('removing a worktree that holds the default branch keeps the branch', async () => {
  const {root, dir} = repo();
  sh(root, 'checkout', '-q', '-b', 'feat');
  const target = dir('def');
  sh(root, 'worktree', 'add', '-q', target, 'main');
  await removeWorktrees(
    [{repoRoot: root, path: target, branch: 'main', baseBranch: null}],
    {
      deleteBranch: true,
      force: false,
    },
  );

  assert.equal(sh(root, 'branch', '--list', 'main'), 'main');
});

test("a swap that can't happen changes nothing", async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('sf'), 'feat');
  sh(root, 'checkout', '-q', '--detach');
  await assert.rejects(swapWorktrees([r!]), /detached HEAD/);
  assert.equal(await currentBranch(r!.path), 'feat');

  sh(root, 'checkout', '-q', 'main');
  execFileSync('rm', ['-rf', r!.path]);
  await assert.rejects(swapWorktrees([r!]), /folder is missing/);
  assert.equal(await currentBranch(root), 'main');
});

test('status counts the same conflicts git diff does, of every kind, from its one git status', async () => {
  const {root} = repo();
  commit(root, 'd.txt', 'keep\n');
  sh(root, 'checkout', '-q', '-b', 'feat');
  commit(root, 'a.txt', 'mine\n');
  sh(root, 'rm', '-q', 'd.txt');
  sh(root, 'commit', '-qm', 'drop d');
  commit(root, 'n.txt', 'mine\n');
  sh(root, 'checkout', '-q', 'main');
  commit(root, 'a.txt', 'theirs\n');
  commit(root, 'd.txt', 'changed\n');
  commit(root, 'n.txt', 'theirs\n');
  assert.deepEqual(await localRepos.integrate(root, 'feat', 'merge'), [
    'a.txt',
    'd.txt',
    'n.txt',
  ]);

  writeFileSync(path.join(root, 'new.txt'), 'untracked');
  const {current} = await currentStatus([root]);
  assert.equal(
    current.conflicts,
    3,
    'both changed, deleted by one, both added',
  );

  assert.equal(
    current.conflicts,
    (await localRepos.unmergedFiles(root)).length,
  );

  assert.equal(current.unfinished, true);
  assert.equal(
    current.dirty,
    (await localRepos.changedFiles(root)).length,
    'every listed file counts as uncommitted, the conflicted ones too',
  );
});

test('the untracked cache is used only from git 2.37, the first that uses it when every untracked file is listed', () => {
  assert.equal(cachesUntracked('git version 2.54.0 (Apple Git-157)'), true);
  assert.equal(cachesUntracked('git version 2.37.0'), true);
  assert.equal(cachesUntracked('git version 3.0.1'), true);
  assert.equal(cachesUntracked('git version 2.36.6'), false);
  assert.equal(cachesUntracked('git version 2.30.1 (Apple Git-130)'), false);
  assert.equal(cachesUntracked('git version 2.9.0'), false);
  assert.equal(cachesUntracked('not git'), false);
});

test("status counts every untracked file once git's untracked cache is saved and trusted, and follows ignore rules", async () => {
  const {root} = repo();
  mkdirSync(path.join(root, 'src/a'), {recursive: true});
  writeFileSync(path.join(root, 'src/a/x.ts'), 'x');
  commit(root, '.gitignore', '*.log\n');
  const counts = () => localRepos.changeCounts(root);

  assert.deepEqual(await counts(), {changed: 0, unmerged: 0});
  // git trusts a folder's cached listing once its timestamp is older than the saved index.
  await new Promise(r => setTimeout(r, 1100));
  await counts();
  assert.ok(
    readFileSync(path.join(root, '.git/index')).includes('UNTR'),
    'the index carries the untracked cache',
  );

  // New files deep in new folders are each counted, not their folder; ignored ones aren't.
  mkdirSync(path.join(root, 'src/a/new/deeper'), {recursive: true});
  writeFileSync(path.join(root, 'src/a/new/deeper/one.ts'), '1');
  writeFileSync(path.join(root, 'src/a/new/two.ts'), '2');
  writeFileSync(path.join(root, 'src/a/skip.log'), 'ignored');
  assert.deepEqual(await counts(), {changed: 2, unmerged: 0});
  assert.deepEqual((await localRepos.changedFiles(root)).sort(), [
    '?? src/a/new/deeper/one.ts',
    '?? src/a/new/two.ts',
  ]);

  // An ignore rule added later, and one taken away, both count.
  writeFileSync(path.join(root, 'src/a/.gitignore'), 'new/\n');
  assert.deepEqual(await localRepos.changedFiles(root), [
    '?? src/a/.gitignore',
  ]);

  writeFileSync(path.join(root, '.gitignore'), '');
  assert.deepEqual((await localRepos.changedFiles(root)).sort(), [
    ' M .gitignore',
    '?? src/a/.gitignore',
    '?? src/a/skip.log',
  ]);
});

test('the main checkouts are read together: a detached one gets its line, conflicts and, when none is on a branch, its changes', async () => {
  const one = repo();
  const two = repo();
  sh(one.root, 'checkout', '-q', '-b', 'feat');
  commit(one.root, 'b.txt', 'b\n');
  writeFileSync(path.join(one.root, 'wip.txt'), 'wip');
  sh(two.root, 'checkout', '-q', '--detach');
  writeFileSync(path.join(two.root, 'x.txt'), 'x');
  writeFileSync(path.join(two.root, 'y.txt'), 'y');

  assert.deepEqual(await currentStatus([one.root, two.root]), {
    branch: 'feat',
    defaultBranch: 'main',
    current: {
      // The detached checkout's changes don't count while another is on a branch.
      dirty: 1,
      ahead: 1,
      behind: 0,
      missing: false,
      conflicts: 0,
      unfinished: false,
      unpushed: 1,
      repos: [
        {name: 'app', branch: 'feat', baseBranch: 'main', dirty: 1, ahead: 1},
        {name: 'app', branch: null, baseBranch: null, dirty: 2, ahead: 0},
      ],
    },
  });

  sh(one.root, 'checkout', '-q', '--detach');
  const detached = await currentStatus([one.root, two.root]);
  assert.equal(detached.branch, null);
  assert.equal(detached.current.dirty, 3);
  assert.equal(detached.current.ahead, 0);

  assert.deepEqual((await currentStatus([two.root])).current, {
    dirty: 2,
    ahead: 0,
    behind: 0,
    missing: false,
    conflicts: 0,
    unfinished: false,
    repos: undefined,
  });
});

test('movedFromBase stays unset on a brand-new or fast-forwarded empty worktree, and turns on once commits land', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('m'), 'feat');
  assert.equal((await branchStatus([r!])).movedFromBase, undefined);

  // Main advances and the empty worktree syncs from it: still no work of its own.
  commit(root, 'base.txt', 'base\n');
  assert.equal((await syncWorktrees([r!], 'merge')).updated, 1);
  assert.equal((await branchStatus([r!])).movedFromBase, undefined);

  // Committing moves HEAD past baseCommit, and stays true after merging back into main.
  commit(r!.path, 'mine.txt', 'mine\n');
  assert.equal((await branchStatus([r!])).movedFromBase, true);

  sh(root, 'merge', '--no-edit', 'feat');
  const merged = await branchStatus([r!]);
  assert.equal(merged.ahead, 0);
  assert.equal(merged.movedFromBase, true);
});

test('fetchDefaultBranches + preferRemoteDefault cuts from origin/main without touching stale local main, and sets no upstream', async () => {
  const {base, root, dir} = repo();
  const origin = path.join(base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  sh(root, 'remote', 'add', 'origin', origin);
  sh(root, 'push', '-q', '-u', 'origin', 'main');

  // Another clone pushes a newer commit to origin/main while our local main stays behind.
  const other = path.join(base, 'other');
  execFileSync('git', ['clone', '-q', origin, other]);
  sh(other, 'config', 'user.email', 't@t');
  sh(other, 'config', 'user.name', 't');
  commit(other, 'remote.txt', 'fresh\n', 'remote commit');
  sh(other, 'push', '-q', 'origin', 'main');
  const remoteHead = sh(other, 'rev-parse', 'HEAD');
  const localHeadBefore = sh(root, 'rev-parse', 'main');

  await fetchDefaultBranches([root]);
  const [r] = await createWorktrees(
    [root],
    dir('fresh'),
    'feat-fresh',
    undefined,
    localRepos,
    [],
    {preferRemoteDefault: true},
  );

  assert.equal(r!.baseBranch, 'origin/main');
  assert.equal(sh(r!.path, 'rev-parse', 'HEAD'), remoteHead);
  assert.ok(existsSync(path.join(r!.path, 'remote.txt')));
  assert.equal(
    sh(root, 'rev-parse', 'main'),
    localHeadBefore,
    'local main stays untouched',
  );

  assert.equal(
    await localRepos.hasUpstream(r!.path),
    false,
    'new branch does not track origin/main',
  );

  const status = await branchStatus([r!]);
  assert.equal(status.ahead, 0);
  assert.equal(status.behind, 0);

  // When origin/main advances again, syncWorktrees can merge from origin/main.
  commit(other, 'remote2.txt', 'fresh2\n', 'remote commit 2');
  sh(other, 'push', '-q', 'origin', 'main');
  await fetchDefaultBranches([root]);
  assert.equal((await branchStatus([r!])).behind, 1);
  const report = await syncWorktrees([r!], 'merge');
  assert.equal(report.updated, 1);
  assert.ok(existsSync(path.join(r!.path, 'remote2.txt')));
});

test('preferRemoteDefault falls back to local default branch when there is no remote', async () => {
  const {root, dir} = repo();
  await fetchDefaultBranches([root]);
  const [r] = await createWorktrees(
    [root],
    dir('local-only'),
    'feat-local',
    undefined,
    localRepos,
    [],
    {preferRemoteDefault: true},
  );

  assert.equal(r!.baseBranch, 'main');
  assert.equal(await currentBranch(r!.path), 'feat-local');
});

test('mergeWorktrees keeps a merge the user already resolved in the main checkout', async () => {
  const {root, dir} = repo();
  const [a] = await createWorktrees([root], dir('a'), 'feat-a');
  const [b] = await createWorktrees([root], dir('b'), 'feat-b');
  commit(a!.path, 'a.txt', 'from a\n');
  commit(b!.path, 'b.txt', 'from b\n');
  commit(root, 'a.txt', 'from main\n');

  const options = {commit: false, switchMain: false};
  const first = await mergeWorktrees([a!], options);
  assert.deepEqual(first.conflicts, ['app/a.txt']);

  // Resolved and staged, but not committed yet.
  writeFileSync(path.join(root, 'a.txt'), 'resolved by hand\n');
  sh(root, 'add', 'a.txt');
  const mergeHead = sh(root, 'rev-parse', 'MERGE_HEAD');

  const refused = await mergeWorktrees([b!], options).catch(String);

  assert.equal(
    readFileSync(path.join(root, 'a.txt'), 'utf8'),
    'resolved by hand\n',
  );

  assert.equal(sh(root, 'rev-parse', 'MERGE_HEAD'), mergeHead);
  assert.match(String(refused), /in the middle of a merge/);

  await assert.rejects(
    localRepos.integrate(root, 'feat-b', 'merge'),
    /in the middle of a merge/,
  );

  assert.equal(sh(root, 'rev-parse', 'MERGE_HEAD'), mergeHead);
});

/** A main checkout on `branch` with a merge that conflicted, and is resolved and staged but not committed. */
function resolvedMerge(root: string, branch: string) {
  sh(root, 'checkout', '-qb', branch);
  sh(root, 'branch', 'incoming');
  commit(root, 'a.txt', 'ours\n');
  sh(root, 'checkout', '-q', 'incoming');
  commit(root, 'a.txt', 'theirs\n');
  sh(root, 'checkout', '-q', branch);
  assert.throws(() =>
    execFileSync('git', ['merge', 'incoming'], {cwd: root, stdio: 'ignore'}),
  );

  writeFileSync(path.join(root, 'a.txt'), 'resolved by hand\n');
  sh(root, 'add', 'a.txt');

  return () => {
    assert.ok(sh(root, 'rev-parse', '--verify', 'MERGE_HEAD'));
    assert.equal(sh(root, 'branch', '--show-current'), branch);
    assert.equal(sh(root, 'show', ':a.txt'), 'resolved by hand');
  };
}

test('mergeCurrent, swapWorktrees and checkoutLocal leave an unfinished merge in the main checkout alone', async () => {
  const {root, dir} = repo();
  const wt = await createWorktrees([root], dir('one'), 'feat');
  const assertKept = resolvedMerge(root, 'topic');

  await assert.rejects(
    mergeCurrent([root], {commit: true}),
    /in the middle of a merge/,
  );

  assertKept();

  await assert.rejects(swapWorktrees(wt), /in the middle of a merge/);
  assertKept();

  for (const create of [false, true])
    await assert.rejects(
      checkoutLocal([root], create ? 'new' : 'incoming', localRepos, create),
      /in the middle of a merge/,
    );
  assertKept();
});

test('mergeWorktrees refuses over an unfinished cherry-pick or revert in the main checkout, not a bisect', async () => {
  const {root, dir} = repo();
  commit(root, 'a.txt', 'two\n');
  const wt = await createWorktrees([root], dir('one'), 'feat');
  commit(wt[0]!.path, 'b.txt', 'b\n');
  const land = () => mergeWorktrees(wt, {commit: false, switchMain: true});
  const head = sh(root, 'rev-parse', 'HEAD');

  sh(root, 'revert', '--no-commit', 'HEAD');
  sh(root, 'update-ref', 'REVERT_HEAD', head);
  await assert.rejects(land(), /in the middle of a revert/);
  sh(root, 'revert', '--quit');
  sh(root, 'reset', '-q', '--hard');

  sh(root, 'update-ref', 'CHERRY_PICK_HEAD', head);
  await assert.rejects(land(), /in the middle of a cherry-pick/);
  sh(root, 'cherry-pick', '--quit');

  assert.equal(sh(root, 'rev-parse', 'HEAD'), head);

  // Its log survives a merge, and one forgotten long ago would block every merge.
  sh(root, 'bisect', 'start');
  assert.equal((await land()).merged, 1);
});

test('an unfinished cherry-pick is seen in a repository that keeps its refs in a reftable', async t => {
  const [, major, minor] = /(\d+)\.(\d+)/.exec(sh('.', '--version'))!;
  if (Number(major) === 2 && Number(minor) < 45)
    return t.skip('needs git 2.45');
  const {root} = repo('--ref-format=reftable');
  assert.equal(await localRepos.operationInProgress(root), null);
  sh(root, 'update-ref', 'CHERRY_PICK_HEAD', 'HEAD');
  assert.equal(await localRepos.operationInProgress(root), 'cherry-pick');
});

test('mergeWorktrees leaves a rebase paused in the main checkout alone when it may switch branches', async () => {
  const {root, dir} = repo();
  const wt = await createWorktrees([root], dir('one'), 'feat');
  commit(wt[0]!.path, 'b.txt', 'b\n');
  sh(root, 'checkout', '-q', '-b', 'topic');
  commit(root, 'a.txt', 'topic\n');
  sh(root, 'checkout', '-q', 'main');
  commit(root, 'a.txt', 'main\n');
  sh(root, 'checkout', '-q', 'topic');
  assert.throws(() =>
    execFileSync('git', ['rebase', 'main'], {cwd: root, stdio: 'ignore'}),
  );

  writeFileSync(path.join(root, 'a.txt'), 'resolved by hand\n');
  sh(root, 'add', 'a.txt');

  const refused = await mergeWorktrees(wt, {
    commit: false,
    switchMain: true,
  }).catch(String);

  assert.equal(sh(root, 'show', ':a.txt'), 'resolved by hand');
  assert.equal(await localRepos.integrationInProgress(root), 'rebase');
  assert.equal(await currentBranch(root), null);
  assert.match(String(refused), /in the middle of a rebase/);
});

test('syncWorktrees and swapWorktrees leave an unfinished revert in the worktree alone', async () => {
  const {root, dir} = repo();
  const wt = await createWorktrees([root], dir('one'), 'feat');
  const side = wt[0]!.path;
  commit(side, 'b.txt', 'b\n');
  commit(root, 'm.txt', 'main\n');
  sh(side, 'revert', '--no-commit', 'HEAD');
  sh(side, 'update-ref', 'REVERT_HEAD', 'HEAD');
  const before = sh(side, 'status', '--porcelain=v2', '--branch');

  await assert.rejects(syncWorktrees(wt, 'merge'), /git revert --abort/);
  await assert.rejects(swapWorktrees(wt), /git revert --abort/);
  assert.equal(sh(side, 'status', '--porcelain=v2', '--branch'), before);
  assert.ok(sh(side, 'rev-parse', '--verify', 'REVERT_HEAD'));
});

test('mergeWorktrees ignores an unfinished merge in a repository it has nothing to merge into', async () => {
  const one = repo();
  const two = repo();
  const wt = await createWorktrees([one.root, two.root], one.dir('x'), 'feat');
  commit(wt[0]!.path, 'b.txt', 'b\n');
  const assertKept = resolvedMerge(two.root, 'topic');
  sh(two.root, 'branch', '-f', 'main', 'topic');

  const report = await mergeWorktrees(wt, {commit: false, switchMain: true});
  assert.equal(report.merged, 1);
  assertKept();
});

/** Makes git run `script` as one of the repository's hooks, for its worktrees too. */
const hook = (root: string, event: string, script: string) =>
  writeFileSync(
    path.join(root, '.git', 'hooks', event),
    `#!/bin/sh\n${script}\n`,
    {mode: 0o755},
  );

const read = (cwd: string, file: string) =>
  readFileSync(path.join(cwd, file), 'utf8');

for (const at of ['other', null])
  test(`a merge git refuses puts Local back ${at ? 'on its branch' : 'at its commit'}, with its uncommitted work`, async () => {
    const {root, dir} = repo();
    const wt = await createWorktrees([root], dir('one'), 'feat');
    commit(wt[0]!.path, 'b.txt', 'b\n');
    sh(root, 'checkout', '-q', '-b', 'other');
    commit(root, 'o.txt', 'other\n');
    const head = sh(root, 'rev-parse', 'HEAD');
    sh(root, 'checkout', '-q', 'main');
    commit(root, 'm.txt', 'main\n');
    sh(root, 'checkout', '-q', at ?? head);
    writeFileSync(path.join(root, 'o.txt'), 'unsaved\n');
    writeFileSync(path.join(root, 'new.txt'), 'untracked\n');
    hook(root, 'pre-merge-commit', 'echo refused by hook >&2; exit 1');

    await assert.rejects(
      mergeWorktrees(wt, {commit: false, switchMain: true}),
      /refused by hook/,
    );

    assert.equal(await currentBranch(root), at);
    assert.equal(sh(root, 'rev-parse', 'HEAD'), head);
    assert.equal(read(root, 'o.txt'), 'unsaved\n');
    assert.equal(read(root, 'new.txt'), 'untracked\n');
    assert.equal(sh(root, 'stash', 'list'), '');
  });

test('a refused merge says so when the uncommitted work it set aside stays in the stash list', async () => {
  const {root, dir} = repo();
  const wt = await createWorktrees([root], dir('one'), 'feat');
  commit(wt[0]!.path, 'b.txt', 'b\n');
  commit(root, 'm.txt', 'main\n');
  sh(root, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(root, 'new.txt'), 'untracked\n');
  // The hook leaves a file where the untracked one has to go back.
  hook(root, 'pre-merge-commit', 'echo hook > new.txt; exit 1');

  await assert.rejects(
    mergeWorktrees(wt, {commit: false, switchMain: true}),
    /kept in the stash list/,
  );

  assert.equal(sh(root, 'show', 'stash@{0}^3:new.txt'), 'untracked');
});

test('a refused merge still says what the repositories merged before it left in the stash list', async () => {
  const one = repo();
  const two = repo();
  const wt = await createWorktrees([one.root, two.root], one.dir('x'), 'feat');
  for (const r of wt) commit(r.path, 'b.txt', 'b\n');
  sh(one.root, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(one.root, 'b.txt'), 'untracked\n');
  commit(two.root, 'm.txt', 'main\n');
  hook(two.root, 'pre-merge-commit', 'echo refused by hook >&2; exit 1');

  await assert.rejects(
    mergeWorktrees(wt, {commit: false, switchMain: true}),
    /refused by hook[^]*kept in the stash list/,
  );

  assert.equal(sh(one.root, 'show', 'stash@{0}^3:b.txt'), 'untracked');
});

test('a refused update says so when the uncommitted work it set aside stays in the stash list', async () => {
  const {root, dir} = repo();
  const wt = await createWorktrees([root], dir('one'), 'feat');
  const side = wt[0]!.path;
  commit(side, 'b.txt', 'b\n');
  commit(root, 'm.txt', 'main\n');
  writeFileSync(path.join(side, 'new.txt'), 'untracked\n');
  hook(root, 'pre-merge-commit', 'echo hook > new.txt; exit 1');

  await assert.rejects(syncWorktrees(wt, 'merge'), /kept in the stash list/);
  assert.equal(sh(root, 'show', 'stash@{0}^3:new.txt'), 'untracked');
});

test('mergeCurrent goes back to the branch it was merging when git refuses the merge', async () => {
  const {root} = repo();
  sh(root, 'checkout', '-q', '-b', 'feat');
  commit(root, 'b.txt', 'b\n');
  sh(root, 'checkout', '-q', 'main');
  commit(root, 'm.txt', 'main\n');
  sh(root, 'checkout', '-q', 'feat');
  hook(root, 'pre-merge-commit', 'echo refused by hook >&2; exit 1');

  await assert.rejects(
    mergeCurrent([root], {commit: false}),
    /refused by hook/,
  );

  assert.equal(await currentBranch(root), 'feat');
});

test('a swap that fails puts both sides back with their uncommitted work', async () => {
  const {root, dir} = repo();
  const wt = await createWorktrees([root], dir('one'), 'feat');
  const side = wt[0]!.path;
  writeFileSync(path.join(root, 'a.txt'), 'unsaved in Local\n');
  writeFileSync(path.join(side, 'a.txt'), 'unsaved in the worktree\n');

  const assertBack = async () => {
    assert.equal(await currentBranch(root), 'main');
    assert.equal(await currentBranch(side), 'feat');
    assert.equal(read(root, 'a.txt'), 'unsaved in Local\n');
    assert.equal(read(side, 'a.txt'), 'unsaved in the worktree\n');
    assert.equal(sh(root, 'stash', 'list'), '');
  };

  hook(root, 'post-checkout', 'exit 1');
  await assert.rejects(swapWorktrees(wt));
  await assertBack();
  hook(root, 'post-checkout', 'exit 0');

  // Another git process holds the worktree's index: Local's work is set aside by then.
  const lock = path.join(sh(side, 'rev-parse', '--git-dir'), 'index.lock');
  writeFileSync(lock, '');
  await assert.rejects(swapWorktrees(wt), /index\.lock/);
  unlinkSync(lock);
  await assertBack();
});

test('a failed swap says so when uncommitted work it set aside stays in the stash list', async () => {
  const {root, dir} = repo();
  const wt = await createWorktrees([root], dir('one'), 'feat');
  writeFileSync(path.join(root, 'new.txt'), 'untracked\n');
  // The hook leaves a file where the untracked one has to go back.
  hook(root, 'post-checkout', `echo hook > '${root}/new.txt'; exit 1`);

  await assert.rejects(swapWorktrees(wt), /kept in the stash list/);
  assert.equal(sh(root, 'show', 'stash@{0}^3:new.txt'), 'untracked');
});

test('syncWorktrees and mergeWorktrees fail with a clear message when a rebase is already paused on conflicts', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('conflict-rebase'), 'feat');
  commit(r!.path, 'a.txt', 'branch version\n');
  commit(root, 'a.txt', 'main version\n');

  // First rebase stops on conflicts and leaves the rebase in progress.
  const first = await syncWorktrees([r!], 'rebase');
  assert.deepEqual(first.conflicts, ['app/a.txt']);

  // Rebasing again should explain the conflict rather than failing inside git stash with "could not write index".
  await assert.rejects(
    syncWorktrees([r!], 'rebase'),
    /has 1 conflicted file. Resolve them or abort the rebase first./,
  );

  // Merging into main should also refuse while conflicts remain.
  await assert.rejects(
    mergeWorktrees([r!], {commit: false, switchMain: false}),
    /has 1 conflicted file. Resolve them or abort the rebase first./,
  );
});

/** A worktree whose merge into main makes a merge commit, with Local on `other` holding a changed and a new file. */
async function mergeIntoMainFromOtherBranch(task: string) {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir(task), 'feat');
  commit(r!.path, 'feat.txt', 'feat\n');
  // main moves on too, so the merge can't fast-forward and git runs the pre-merge-commit hook.
  commit(root, 'main.txt', 'main\n');
  const mainBefore = sh(root, 'rev-parse', 'main');
  sh(root, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(root, 'a.txt'), 'mine\n');
  writeFileSync(path.join(root, 'new.txt'), 'new\n');

  return {root, r: r!, mainBefore};
}

function rejectMergeCommits(root: string) {
  const hook = path.join(root, '.git', 'hooks', 'pre-merge-commit');
  writeFileSync(hook, '#!/bin/sh\necho "the hook says no" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
}

const stashList = (root: string) => sh(root, 'stash', 'list', '--format=%H');

test('a merge that fails without conflicts puts Local back on its branch with its uncommitted work', async () => {
  const {root, r, mainBefore} = await mergeIntoMainFromOtherBranch('hook');
  rejectMergeCommits(root);

  await assert.rejects(
    mergeWorktrees([r], {commit: false, switchMain: true}),
    (err: Error) => {
      assert.match(err.message, /the hook says no/);
      assert.doesNotMatch(err.message, /stash list/, 'nothing was left behind');

      return true;
    },
  );

  assert.equal(await currentBranch(root), 'other');
  assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'mine\n');
  assert.equal(readFileSync(path.join(root, 'new.txt'), 'utf8'), 'new\n');
  assert.equal(
    sh(root, 'status', '--porcelain'),
    'M a.txt\n?? new.txt',
    'the work is back as it was',
  );

  assert.equal(await localRepos.integrationInProgress(root), null);
  assert.equal(sh(root, 'rev-parse', 'main'), mainBefore, 'main is untouched');
  assert.equal(
    stashList(root),
    '',
    'the stash is dropped once the work is back',
  );
});

test('a failed merge from a detached HEAD detaches Local again at the commit it was on', async () => {
  const {root, r, mainBefore} = await mergeIntoMainFromOtherBranch('detached');
  // Detached behind main's tip, so going back to the saved commit differs from detaching wherever HEAD ends up.
  sh(root, 'checkout', '-q', '--detach', 'HEAD~1');
  const head = sh(root, 'rev-parse', 'HEAD');
  assert.notEqual(head, mainBefore);
  rejectMergeCommits(root);

  await assert.rejects(
    mergeWorktrees([r], {commit: false, switchMain: true}),
    /the hook says no/,
  );

  assert.equal(await currentBranch(root), null);
  assert.equal(sh(root, 'rev-parse', 'HEAD'), head);
  assert.equal(sh(root, 'status', '--porcelain'), 'M a.txt\n?? new.txt');
  assert.equal(stashList(root), '');
});

test('a merge refuses to start while Local is in the middle of a rebase, and leaves the rebase as it was', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('local-rebase'), 'feat');
  commit(r!.path, 'feat.txt', 'feat\n');
  commit(root, 'main.txt', 'main\n');
  sh(root, 'checkout', '-q', '-b', 'other');
  commit(root, 'b.txt', 'b\n');
  commit(root, 'c.txt', 'c\n');
  // An interactive rebase stopped at an `edit` step: Local is detached with the rest of the todo list waiting.
  execFileSync('git', ['rebase', '-q', '-i', 'HEAD~2'], {
    cwd: root,
    env: {...process.env, GIT_SEQUENCE_EDITOR: "sed -i -e 's/^pick/edit/'"},
  });

  rejectMergeCommits(root);
  assert.equal(await localRepos.integrationInProgress(root), 'rebase');

  await assert.rejects(
    mergeWorktrees([r!], {commit: false, switchMain: true}),
    /is in the middle of a rebase. Finish or abort it first./,
  );

  assert.equal(await localRepos.integrationInProgress(root), 'rebase');
  assert.match(await git(root, ['status']), /interactive rebase in progress/);
});

test("when the work can't be put back after a failed merge, the error names the stash, and the stash is kept", async () => {
  const {root, r} = await mergeIntoMainFromOtherBranch('apply');
  rejectMergeCommits(root);

  class ApplyFails extends Git {
    override stashApply() {
      return Promise.resolve(false);
    }
  }

  let message = '';
  await assert.rejects(
    mergeWorktrees(
      [r],
      {commit: false, switchMain: true},
      new ApplyFails(localGit),
    ),
    (err: Error) => ((message = err.message), true),
  );

  const [sha] = stashList(root).split('\n');
  assert.ok(sha, 'the stash entry still exists');
  assert.match(message, /the hook says no/);
  assert.match(message, /n8n-werk: merging feat into main/);
  assert.ok(message.includes(sha.slice(0, 7)), message);
  assert.match(message, /git stash list/);
  assert.equal(await currentBranch(root), 'other');
});

test("when Local can't be switched back after a failed merge, the work stays in the stash and the error says where", async () => {
  const {root, r} = await mergeIntoMainFromOtherBranch('switch');
  rejectMergeCommits(root);

  class SwitchBackFails extends Git {
    override async checkout(cwd: string, branch: string | null) {
      if (branch === 'other') throw new Error('checkout refused');
      await super.checkout(cwd, branch);
    }
  }

  let message = '';
  await assert.rejects(
    mergeWorktrees(
      [r],
      {commit: false, switchMain: true},
      new SwitchBackFails(localGit),
    ),
    (err: Error) => ((message = err.message), true),
  );

  const [sha] = stashList(root).split('\n');
  assert.ok(sha, 'the stash entry still exists');
  assert.match(message, /the hook says no/);
  assert.match(message, /other/);
  assert.match(message, /n8n-werk: merging feat into main/);
  assert.match(message, /git stash list/);
  assert.ok(!existsSync(path.join(root, 'new.txt')), 'not put back on main');
});

test('a post-checkout hook that fails on the way back still counts as switched back, and the work is put back', async () => {
  const {root, r} = await mergeIntoMainFromOtherBranch('post-checkout');
  rejectMergeCommits(root);
  // git reports the checkout as failed when this hook fails, though the switch has happened.
  const hook = path.join(root, '.git', 'hooks', 'post-checkout');
  writeFileSync(
    hook,
    '#!/bin/sh\n[ "$(git branch --show-current)" = other ] && exit 1\nexit 0\n',
  );

  chmodSync(hook, 0o755);

  await assert.rejects(
    mergeWorktrees([r], {commit: false, switchMain: true}),
    (err: Error) => {
      assert.match(err.message, /the hook says no/);
      assert.doesNotMatch(err.message, /switched back|stash list/);

      return true;
    },
  );

  assert.equal(await currentBranch(root), 'other');
  assert.equal(sh(root, 'status', '--porcelain'), 'M a.txt\n?? new.txt');
  assert.equal(stashList(root), '');
});

test("when a failed merge can't be undone, Local stays put with the work in the stash, and the error says so", async () => {
  const {root, r} = await mergeIntoMainFromOtherBranch('abort');
  rejectMergeCommits(root);

  class AbortFails extends Git {
    override abortIntegration() {
      return Promise.resolve();
    }
  }

  let message = '';
  await assert.rejects(
    mergeWorktrees(
      [r],
      {commit: false, switchMain: true},
      new AbortFails(localGit),
    ),
    (err: Error) => ((message = err.message), true),
  );

  assert.match(message, /the hook says no/);
  assert.match(message, /git merge --abort/);
  assert.match(message, /n8n-werk: merging feat into main/);
  assert.equal(await localRepos.integrationInProgress(root), 'merge');
  assert.equal(
    await currentBranch(root),
    'main',
    'not switched with a merge half done',
  );

  assert.notEqual(stashList(root), '', 'the stash entry still exists');
});

test('a merge that conflicts is left to resolve on the target, with the uncommitted work in the stash list', async () => {
  const {root, dir} = repo();
  const [r] = await createWorktrees([root], dir('conflict'), 'feat');
  commit(r!.path, 'a.txt', 'branch\n');
  commit(root, 'a.txt', 'main\n');
  sh(root, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(root, 'new.txt'), 'new\n');

  const report = await mergeWorktrees([r!], {commit: false, switchMain: true});
  assert.deepEqual(report.conflicts, ['app/a.txt']);
  assert.match(report.warnings.join(' '), /stash list/);
  assert.equal(await currentBranch(root), 'main');
  assert.equal(await localRepos.integrationInProgress(root), 'merge');
  assert.notEqual(stashList(root), '');
});

test('removeWorktrees deletes an exact squash-merged branch and owned refs while keeping unmerged and whitespace-diff branches', async () => {
  const {root, dir} = repo();
  const [sq] = await createWorktrees([root], dir('squash'), 'feat/squash');
  commit(sq!.path, 'feature.txt', 'hello\n');
  commit(sq!.path, 'feature2.txt', 'world\n');

  // Simulate GitHub Squash & Merge onto main (new commit with combined diff, no merge parent).
  sh(root, 'merge', '--squash', 'feat/squash');
  sh(
    root,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'feat: squash (#42)',
  );

  // Advance main with another unrelated commit after the squash-merge.
  commit(root, 'other-after-squash.txt', 'later\n');

  // Attach explicitly owned PR ref with its exact recorded OID.
  const tip = sh(root, 'rev-parse', 'feat/squash');
  sh(root, 'update-ref', 'refs/werk/pull/42', tip);

  const report = await removeWorktrees([sq!], {
    deleteBranch: true,
    force: false,
    prRefs: [{repoRoot: root, pr: 42, oid: tip}],
  });

  assert.deepEqual(report.warnings, []);
  assert.equal(
    sh(root, 'branch', '--list', 'feat/squash'),
    '',
    'exact squash-merged local branch should be deleted',
  );

  assert.equal(
    sh(root, 'for-each-ref', 'refs/werk/pull/42'),
    '',
    'explicitly owned PR ref matching recorded OID should be cleaned up',
  );

  // Replaced PR ref pointing to an orphan commit OID NOT held by any checkout MUST still be kept by the OID guard.
  const [sq2] = await createWorktrees([root], dir('squash-2'), 'feat/squash-2');
  commit(sq2!.path, 'f3.txt', 'v3\n');
  const tip2 = sh(root, 'rev-parse', 'feat/squash-2');
  sh(root, 'merge', '--squash', 'feat/squash-2');
  sh(
    root,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'feat: squash 2',
  );

  const orphanTree = sh(root, 'rev-parse', 'main^{tree}');
  const orphanOid = sh(
    root,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit-tree',
    orphanTree,
    '-m',
    'replaced PR ref target',
  );

  sh(root, 'update-ref', 'refs/werk/pull/43', orphanOid);

  await removeWorktrees([sq2!], {
    deleteBranch: true,
    force: false,
    prRefs: [{repoRoot: root, pr: 43, oid: tip2}],
  });

  assert.notEqual(
    sh(root, 'for-each-ref', 'refs/werk/pull/43'),
    '',
    'replaced PR ref with different orphan OID must be kept by OID ownership check',
  );

  // Whitespace-only difference MUST NOT be treated as squash-merged (exact content containment).
  const [wsDiff] = await createWorktrees([root], dir('ws-diff'), 'feat/ws');
  commit(wsDiff!.path, 'ws.txt', 'line with trailing space   \n');
  commit(root, 'ws.txt', 'line with trailing space\n');
  sh(root, 'update-ref', 'refs/werk/pull/99', sh(root, 'rev-parse', 'feat/ws'));

  const wsReport = await removeWorktrees([wsDiff!], {
    deleteBranch: true,
    force: false,
  });

  assert.equal(wsReport.warnings.length, 1);
  assert.match(
    sh(root, 'branch', '--list', 'feat/ws'),
    /feat\/ws/,
    'branch with whitespace-only unmerged difference must be kept',
  );

  assert.notEqual(
    sh(root, 'for-each-ref', 'refs/werk/pull/99'),
    '',
    'unowned PR ref must not be deleted',
  );

  // Squash-merge into a non-default PR base branch is deleted when prBaseBranch is supplied.
  sh(root, 'branch', 'release', 'main');
  const [rel] = await createWorktrees(
    [root],
    dir('rel-wt'),
    'feat/rel',
    'release',
  );

  commit(rel!.path, 'rel.txt', 'release change\n');
  sh(root, 'checkout', '-q', 'release');
  sh(root, 'merge', '--squash', 'feat/rel');
  sh(
    root,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-qm',
    'feat: rel squash',
  );

  sh(root, 'checkout', '-q', 'main');

  const relReport = await removeWorktrees([rel!], {
    deleteBranch: true,
    force: false,
    prBaseBranch: 'release',
  });

  assert.deepEqual(relReport.warnings, []);
  assert.equal(sh(root, 'branch', '--list', 'feat/rel'), '');

  // A genuinely unmerged branch must still be kept with a warning.
  const [unmerged] = await createWorktrees([root], dir('unmerged'), 'feat/wip');
  commit(unmerged!.path, 'wip-only.txt', 'not merged\n');

  const keepReport = await removeWorktrees([unmerged!], {
    deleteBranch: true,
    force: false,
  });

  assert.equal(keepReport.warnings.length, 1);
  assert.match(sh(root, 'branch', '--list', 'feat/wip'), /feat\/wip/);
});

test('fetchDefaultBranches enforces timeoutMs on git fetch without overlapping retries', async () => {
  const {Git} = await import('../src/git/git.ts');
  const {localGit} = await import('../src/git/git-host.ts');
  let fetchCount = 0;
  let activeFetches = 0;
  let maxConcurrentFetches = 0;
  let firstTimedOut = false;

  const slowGit = new Git({
    ...localGit,
    gitRaw: async (_cwd, args, _env, options) => {
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return '/tmp/slow-repo/.git\n';
      }

      if (args[0] === 'fetch') {
        fetchCount++;
        activeFetches++;
        maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);

        try {
          if (fetchCount === 1) {
            const deadline = options?.timeoutMs;
            assert.ok(
              deadline && deadline > 0,
              'sharedFetch must pass timeoutMs directly to gitRaw',
            );

            await new Promise<void>((_, reject) => {
              const t = setTimeout(() => {
                firstTimedOut = true;
                reject(new Error('ETIMEDOUT'));
              }, deadline);

              t.unref();
            });
          }

          return '';
        } finally {
          activeFetches--;
        }
      }

      return 'refs/remotes/origin/main\n';
    },
  });

  const startedAt = Date.now();
  await fetchDefaultBranches(['/tmp/slow-repo'], slowGit, {timeoutMs: 60});
  const elapsed = Date.now() - startedAt;
  assert.equal(fetchCount, 1, 'first fetch must have started');
  assert.equal(firstTimedOut, true, 'first fetch must terminate via deadline');
  assert.equal(
    activeFetches,
    0,
    'first fetch must be fully terminated before returning',
  );

  assert.ok(elapsed < 1000, `expected bounded wait, got ${elapsed}ms`);

  // A shorter waiter joining a longer in-flight fetch returns at its own short deadline without overlapping.
  let releaseLongFetch!: () => void;
  const longGit = new Git({
    ...localGit,
    gitRaw: async (_cwd, args) => {
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return '/tmp/long-join-repo/.git\n';
      }

      if (args[0] === 'fetch') {
        fetchCount++;
        activeFetches++;
        maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);

        try {
          await new Promise<void>(resolve => {
            releaseLongFetch = resolve;
          });

          return '';
        } finally {
          activeFetches--;
        }
      }

      return 'refs/remotes/origin/main\n';
    },
  });

  const longCaller = fetchDefaultBranches(['/tmp/long-join-repo'], longGit, {
    timeoutMs: 2_000,
  });

  await new Promise(r => setTimeout(r, 15));
  const shortStart = Date.now();
  await fetchDefaultBranches(['/tmp/long-join-repo'], longGit, {timeoutMs: 50});
  assert.ok(
    Date.now() - shortStart < 500,
    'short waiter joining a longer shared fetch must return within its own deadline',
  );

  assert.equal(
    maxConcurrentFetches,
    1,
    'short waiter must not start an overlapping fetch',
  );

  releaseLongFetch?.();
  await longCaller;

  // Real production fetchDefaultBranches under saturated MAX_CONCURRENT_GIT slots must finish within timeoutMs.
  const {root: realRoot} = repo();
  const {MAX_CONCURRENT_GIT, withGitSlot} =
    await import('../src/git/git-host.ts');

  const releases: (() => void)[] = [];
  const holders = Array.from({length: MAX_CONCURRENT_GIT}, () =>
    withGitSlot(
      () =>
        new Promise<void>(resolve => {
          releases.push(resolve);
        }),
    ),
  );

  try {
    const slotStart = Date.now();
    await fetchDefaultBranches([realRoot], localRepos, {timeoutMs: 80});
    const slotElapsed = Date.now() - slotStart;
    assert.ok(
      slotElapsed < 500,
      `production fetchDefaultBranches must respect timeoutMs under saturated slots, got ${slotElapsed}ms`,
    );
  } finally {
    for (const r of releases) r();
    await Promise.all(holders);
  }

  // Real stalled disposable `git fetch` (via a local bare remote with a stalling uploadpack script) with
  // `origin/HEAD` absent so it also exercises the `defaultBranch` fallback budget.
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

  const stallDir = mkdtempSync(path.join(tmpdir(), 'werk-stalled-fetch-'));

  try {
    const bareRemote = path.join(stallDir, 'origin.git');
    const cloneRoot = path.join(stallDir, 'clone');
    const startedLog = path.join(stallDir, 'started.log');
    const ticksLog = path.join(stallDir, 'ticks.log');
    const stallScript = path.join(stallDir, 'stall-upload-pack.mjs');

    writeFileSync(
      stallScript,
      [
        "import {appendFileSync} from 'node:fs';",
        `appendFileSync(${JSON.stringify(startedLog)}, 'start\\n');`,
        `setInterval(() => appendFileSync(${JSON.stringify(ticksLog)}, 't'), 25);`,
        'setTimeout(() => process.exit(0), 10_000);',
      ].join('\n'),
    );

    runGit(stallDir, 'init', '--bare', bareRemote);
    runGit(stallDir, 'clone', bareRemote, cloneRoot);
    runGit(cloneRoot, 'config', 'user.email', 't@t');
    runGit(cloneRoot, 'config', 'user.name', 't');
    runGit(cloneRoot, 'checkout', '-b', 'main');
    writeFileSync(path.join(cloneRoot, 'a.txt'), 'a\n');
    runGit(cloneRoot, 'add', '.');
    runGit(cloneRoot, 'commit', '-m', 'init');
    runGit(cloneRoot, 'push', '-u', 'origin', 'main');
    // Remove refs/remotes/origin/HEAD so fetchDefaultBranches exercises the defaultBranch fallback path.
    runGit(cloneRoot, 'update-ref', '-d', 'refs/remotes/origin/HEAD');
    runGit(
      cloneRoot,
      'config',
      'remote.origin.uploadpack',
      `"${process.execPath}" "${stallScript}"`,
    );

    const stallStart = Date.now();
    // Run a primary caller (600ms) and a shorter concurrent waiter (100ms) against the same real repo.
    let primarySettled = false;
    const primary = fetchDefaultBranches([cloneRoot], localRepos, {
      timeoutMs: 600,
    }).finally(() => {
      primarySettled = true;
    });

    const waitStarted = Date.now() + 2_000;

    while (!existsSync(startedLog) && Date.now() < waitStarted) {
      await new Promise(r => setTimeout(r, 15));
    }

    assert.equal(
      existsSync(startedLog),
      true,
      'real git fetch process must have started',
    );

    const joinStart = Date.now();
    await fetchDefaultBranches([cloneRoot], localRepos, {timeoutMs: 100});
    assert.equal(
      primarySettled,
      false,
      'shorter waiter must return while the primary shared fetch is still pending',
    );

    assert.ok(
      Date.now() - joinStart < 450,
      'shorter waiter joining real stalled fetch must return within its own budget',
    );

    await primary;
    const stallElapsed = Date.now() - stallStart;
    assert.ok(
      stallElapsed < 2_500,
      `real stalled git fetch must terminate near its deadline, took ${stallElapsed}ms`,
    );

    assert.equal(
      readFileSync(startedLog, 'utf8').trim().split('\n').length,
      1,
      'concurrent waiter must share the in-flight fetch without starting an overlapping git fetch',
    );

    // Wait briefly and verify the timed-out git fetch child stopped writing.
    await new Promise(r => setTimeout(r, 80));
    const ticksAfterTimeout = existsSync(ticksLog)
      ? readFileSync(ticksLog, 'utf8').length
      : 0;

    await new Promise(r => setTimeout(r, 120));
    const ticksLater = existsSync(ticksLog)
      ? readFileSync(ticksLog, 'utf8').length
      : 0;

    assert.equal(
      ticksLater,
      ticksAfterTimeout,
      'stalled git fetch process must be terminated and stop writing after timeout',
    );

    // After the first stalled fetch settled and released its slot/dedup entry, a subsequent refresh can retry cleanly.
    await fetchDefaultBranches([cloneRoot], localRepos, {timeoutMs: 250});
    assert.equal(
      readFileSync(startedLog, 'utf8').trim().split('\n').length,
      2,
      'next refresh after settled timeout must be able to retry without overlapping the exited writer',
    );
  } finally {
    rmSync(stallDir, {recursive: true, force: true});
  }
});

test('removeWorktrees scopes prBaseBranchesByRoot per repository and preserves sibling unmerged branches', async () => {
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

  const repoA = repo();
  const repoB = repo();
  const wtA = repoA.dir('wt-a');
  const wtB = repoB.dir('wt-b');

  // Repo A: create non-default base `release`, squash-merge `feat/multi` into `release` only.
  runGit(repoA.root, 'checkout', '-b', 'release');
  runGit(repoA.root, 'checkout', 'main');
  runGit(repoA.root, 'worktree', 'add', '-b', 'feat/multi', wtA, 'release');
  writeFileSync(path.join(wtA, 'a.txt'), 'merged into release\n');
  runGit(wtA, 'add', '.');
  runGit(wtA, 'commit', '-m', 'feat a');
  runGit(repoA.root, 'checkout', 'release');
  runGit(repoA.root, 'merge', '--squash', 'feat/multi');
  runGit(repoA.root, 'commit', '-m', 'squash feat a');
  runGit(repoA.root, 'checkout', 'main');

  // Repo B: also has a branch named `release` containing the feature, plus `feat/multi` unmerged into `main`,
  // but PR proof was ONLY for Repo A.
  runGit(repoB.root, 'checkout', '-b', 'release');
  runGit(repoB.root, 'checkout', 'main');
  runGit(repoB.root, 'worktree', 'add', '-b', 'feat/multi', wtB, 'release');
  writeFileSync(path.join(wtB, 'b.txt'), 'unverified sibling\n');
  runGit(wtB, 'add', '.');
  runGit(wtB, 'commit', '-m', 'feat b');
  runGit(repoB.root, 'checkout', 'release');
  runGit(repoB.root, 'merge', '--squash', 'feat/multi');
  runGit(repoB.root, 'commit', '-m', 'squash feat b');
  runGit(repoB.root, 'checkout', 'main');

  const report = await removeWorktrees(
    [
      {
        repoRoot: repoA.root,
        path: wtA,
        branch: 'feat/multi',
        baseBranch: 'main',
      },
      {
        repoRoot: repoB.root,
        path: wtB,
        branch: 'feat/multi',
        baseBranch: 'main',
      },
    ],
    {
      deleteBranch: true,
      force: false,
      prBaseBranchesByRoot: new Map([[repoA.root, 'release']]),
    },
    localRepos,
  );

  assert.equal(
    runGit(repoA.root, 'branch', '--list', 'feat/multi'),
    '',
    'verified repo A branch merged into its PR base must be deleted',
  );

  assert.equal(
    runGit(repoB.root, 'branch', '--list', 'feat/multi'),
    'feat/multi',
    'sibling repo B branch without its own PR proof must be kept',
  );

  assert.ok(
    report.warnings.some(w => /feat\/multi.*kept/i.test(w)),
    'warning must report kept sibling branch',
  );
});

test('removeWorktrees local branch delete keeps tips moved before deletion, rejects mid-rebase merged branches via native branch -D, and fails closed on unreadable worktree enumeration', async () => {
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

  const {root, dir} = repo();

  // 1. Tip moved after merge proof before pre-delete rev-parse must be kept intact (never deleted).
  const wtDir = dir('wt-moved-tip');
  runGit(root, 'worktree', 'add', '-b', 'feat/moved-tip', wtDir, 'main');
  writeFileSync(path.join(wtDir, 'm.txt'), 'v1\n');
  runGit(wtDir, 'add', '.');
  runGit(wtDir, 'commit', '-m', 'v1');
  runGit(root, 'merge', '--ff-only', 'feat/moved-tip');

  let movedBeforeDelete = false;
  let revParseCount = 0;
  let extraSha = '';
  const racingGit = new Git({
    ...localRepos.host,
    async gitRaw(cwd, args, env, opts) {
      if (
        args[0] === 'rev-parse' &&
        args.includes('refs/heads/feat/moved-tip')
      ) {
        revParseCount++;

        if (revParseCount === 2 && !movedBeforeDelete) {
          movedBeforeDelete = true;
          const tree = runGit(
            root,
            'rev-parse',
            'refs/heads/feat/moved-tip^{tree}',
          );

          const parent = runGit(root, 'rev-parse', 'refs/heads/feat/moved-tip');
          extraSha = runGit(
            root,
            'commit-tree',
            tree,
            '-p',
            parent,
            '-m',
            'concurrent commit after merge proof',
          );

          runGit(root, 'update-ref', 'refs/heads/feat/moved-tip', extraSha);
        }
      }

      return localRepos.host.gitRaw(cwd, args, env, opts);
    },
  });

  const movedReport = await removeWorktrees(
    [
      {
        repoRoot: root,
        path: wtDir,
        branch: 'feat/moved-tip',
        baseBranch: 'main',
      },
    ],
    {deleteBranch: true, force: false},
    racingGit,
  );

  assert.equal(movedBeforeDelete, true);
  assert.ok(extraSha.length >= 40);
  assert.equal(
    runGit(root, 'rev-parse', 'refs/heads/feat/moved-tip'),
    extraSha,
    'new commit OID added after merge proof must be kept intact',
  );

  assert.ok(movedReport.warnings.some(w => /feat\/moved-tip.*kept/i.test(w)));

  // 2. Independently proved merged branch paused mid-rebase in a sibling worktree must reach native `branch -D` and be kept.
  const wtRebase = dir('wt-rebasing');
  const wtDummy = dir('wt-dummy');
  runGit(root, 'worktree', 'add', '-b', 'feat/rebasing', wtRebase, 'main');
  writeFileSync(path.join(wtRebase, 'r.txt'), 'branch-content\n');
  runGit(wtRebase, 'add', '.');
  runGit(wtRebase, 'commit', '-m', 'branch-content');
  // Merge feat/rebasing into main so isBranchSquashMerged proves it merged into main.
  runGit(root, 'merge', '--ff-only', 'feat/rebasing');
  // Create a conflicting target branch `other-base` and pause a real rebase of feat/rebasing onto `other-base`.
  runGit(root, 'checkout', '-b', 'other-base', 'HEAD~1');
  writeFileSync(path.join(root, 'r.txt'), 'other-base-conflict\n');
  runGit(root, 'add', '.');
  runGit(root, 'commit', '-m', 'other-base-conflict');
  runGit(root, 'checkout', 'main');

  let rebaseFailed = false;

  try {
    runGit(wtRebase, 'rebase', 'other-base');
  } catch {
    rebaseFailed = true;
  }

  assert.equal(rebaseFailed, true, 'rebase must pause on conflict');
  const rebaseGitDir = runGit(wtRebase, 'rev-parse', '--git-dir');
  assert.equal(
    existsSync(path.join(rebaseGitDir, 'rebase-merge')),
    true,
    'sibling worktree must have a real paused rebase-merge state',
  );

  let nativeDeleteCalled = false;
  const spyDeleteGit = new Git({
    ...localRepos.host,
    async gitRaw(cwd, args, env, opts) {
      if (
        args.includes('branch') &&
        args.includes('-D') &&
        args.includes('feat/rebasing')
      ) {
        nativeDeleteCalled = true;
      }

      return localRepos.host.gitRaw(cwd, args, env, opts);
    },
  });

  runGit(root, 'worktree', 'add', '--detach', wtDummy, 'main');
  const rebaseReport = await removeWorktrees(
    [
      {
        repoRoot: root,
        path: wtDummy,
        branch: 'feat/rebasing',
        baseBranch: 'main',
      },
    ],
    {deleteBranch: true, force: false},
    spyDeleteGit,
  );

  assert.equal(
    nativeDeleteCalled,
    true,
    'merged mid-rebase branch must reach native git branch -D',
  );

  assert.ok(
    runGit(root, 'branch', '--list', 'feat/rebasing').includes('feat/rebasing'),
    'branch mid-rebase in a sibling worktree must be kept by native git branch -D',
  );

  assert.ok(rebaseReport.warnings.some(w => /feat\/rebasing.*kept/i.test(w)));

  // 3. Unreadable worktree enumeration (`worktree list` failure) must fail closed and keep the branch.
  const wtEnumErr = dir('wt-enum-err');
  runGit(root, 'worktree', 'add', '-b', 'feat/enum-err', wtEnumErr, 'main');
  writeFileSync(path.join(wtEnumErr, 'e.txt'), 'e\n');
  runGit(wtEnumErr, 'add', '.');
  runGit(wtEnumErr, 'commit', '-m', 'e');
  runGit(root, 'merge', '--ff-only', 'feat/enum-err');

  const failingListGit = new Git({
    ...localRepos.host,
    async gitRaw(cwd, args, env, opts) {
      if (args[0] === 'worktree' && args[1] === 'list') {
        throw new Error('EACCES: cannot enumerate worktrees');
      }

      return localRepos.host.gitRaw(cwd, args, env, opts);
    },
  });

  const enumReport = await removeWorktrees(
    [
      {
        repoRoot: root,
        path: wtEnumErr,
        branch: 'feat/enum-err',
        baseBranch: 'main',
      },
    ],
    {deleteBranch: true, force: false},
    failingListGit,
  );

  assert.equal(
    runGit(root, 'branch', '--list', 'feat/enum-err'),
    'feat/enum-err',
    'branch must be kept when worktree enumeration fails',
  );

  assert.ok(enumReport.warnings.some(w => /feat\/enum-err.*kept/i.test(w)));
});

test('fetchDefaultBranches bounds initiating caller on a held provider reply while keeping in-flight ownership until provider settles', async () => {
  const {root} = repo();
  let fetchCalls = 0;
  let providerPending = false;
  const holder: {release?: () => void} = {};

  const heldProviderGit = new Git({
    ...localRepos.host,
    async gitRaw(cwd, args, env, opts) {
      if (args[0] === 'fetch') {
        fetchCalls++;
        providerPending = true;

        return new Promise<string>(resolve => {
          const fallback = setTimeout(() => {
            providerPending = false;
            resolve('');
          }, 600);

          fallback.unref();

          holder.release = () => {
            clearTimeout(fallback);
            providerPending = false;
            resolve('');
          };
        });
      }

      return localRepos.host.gitRaw(cwd, args, env, opts);
    },
  });

  const start = Date.now();
  await fetchDefaultBranches([root], heldProviderGit, {timeoutMs: 80});
  const elapsed = Date.now() - start;
  assert.ok(
    elapsed < 450,
    `initiating caller must return within budget on held provider reply, took ${elapsed}ms`,
  );

  assert.equal(
    providerPending,
    true,
    'provider reply must still be pending when initiating caller returns',
  );

  // A second caller while the provider is still held must not launch an overlapping fetch.
  await fetchDefaultBranches([root], heldProviderGit, {timeoutMs: 60});
  assert.equal(
    fetchCalls,
    1,
    'held provider fetch must retain in-flight ownership without overlapping retries',
  );

  // Once the held provider settles, the next refresh can start cleanly.
  holder.release?.();
  await new Promise(r => setTimeout(r, 20));
  const retryPromise = fetchDefaultBranches([root], heldProviderGit, {
    timeoutMs: 80,
  });

  await retryPromise;
  assert.equal(
    fetchCalls,
    2,
    'refresh after held provider settles must launch a fresh fetch',
  );

  holder.release?.();
});

test('fetchDefaultBranches enforces default discovery budget without options and bounds held symbolic-ref, defaultBranch fallback, and git-common-dir without starting late fetch', async () => {
  const {root} = repo();

  // 1. Callers omitting options (manual create, Board, thread-move, thread-starter) still get a finite discovery budget,
  // while an explicit shorter budget (e.g. createForNewThread) still wins.
  const seenTimeouts: Array<number | undefined> = [];
  const spyGit = new Git({
    ...localRepos.host,
    async gitRaw(cwd, args, env, opts) {
      if (args[0] === 'symbolic-ref') {
        seenTimeouts.push(opts?.timeoutMs);

        return 'origin/main\n';
      }

      if (args[0] === 'fetch') return '';

      return localRepos.host.gitRaw(cwd, args, env, opts);
    },
  });

  await fetchDefaultBranches([root], spyGit);
  await fetchDefaultBranches([root], spyGit, {timeoutMs: 4_000});
  assert.equal(seenTimeouts.length, 2);
  assert.ok(
    typeof seenTimeouts[0] === 'number' &&
      seenTimeouts[0] > 0 &&
      seenTimeouts[0] <= 15_000,
    `default refresh without options must pass finite discovery timeoutMs, got ${String(seenTimeouts[0])}`,
  );

  assert.ok(
    typeof seenTimeouts[1] === 'number' &&
      seenTimeouts[1] > 0 &&
      seenTimeouts[1] <= 4_000,
    `explicit shorter refresh budget must win, got ${String(seenTimeouts[1])}`,
  );

  // 2. Held symbolic-ref: entered, still pending at return, released afterward -> no late fetch.
  let symEntered = false;
  let symPending = false;
  let symFetchStarted = 0;
  const symHolder: {release?: () => void} = {};
  const heldSymbolicRefGit = new Git({
    ...localRepos.host,
    async gitRaw(cwd, args, env, opts) {
      if (args[0] === 'symbolic-ref') {
        symEntered = true;
        symPending = true;

        return new Promise<string>(resolve => {
          const fallback = setTimeout(() => {
            symPending = false;
            resolve('origin/main\n');
          }, 600);

          fallback.unref();

          symHolder.release = () => {
            clearTimeout(fallback);
            symPending = false;
            resolve('origin/main\n');
          };
        });
      }

      if (args[0] === 'fetch') symFetchStarted++;

      return localRepos.host.gitRaw(cwd, args, env, opts);
    },
  });

  const symStart = Date.now();
  await fetchDefaultBranches([root], heldSymbolicRefGit, {timeoutMs: 80});
  const symElapsed = Date.now() - symStart;
  assert.equal(symEntered, true, 'held symbolic-ref must have been entered');
  assert.equal(
    symPending,
    true,
    'held symbolic-ref must still be pending when caller returns',
  );

  assert.ok(
    symElapsed < 450,
    `held symbolic-ref discovery must return within budget, took ${symElapsed}ms`,
  );

  symHolder.release?.();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(
    symFetchStarted,
    0,
    'releasing expired symbolic-ref must not start a late git fetch',
  );

  // 3. Forced symbolic-ref failure followed by held defaultBranch fallback: entered, pending at return, released -> no late fetch.
  let defEntered = false;
  let defPending = false;
  let defFetchStarted = 0;
  const defHolder: {release?: () => void} = {};
  const heldDefaultBranchGit = new Git({
    ...localRepos.host,
    async gitRaw(cwd, args, env, opts) {
      if (args[0] === 'symbolic-ref') {
        throw new Error(
          'fatal: ref refs/remotes/origin/HEAD is not a symbolic ref',
        );
      }

      if (args[0] === 'fetch') defFetchStarted++;

      return localRepos.host.gitRaw(cwd, args, env, opts);
    },
  });

  heldDefaultBranchGit.defaultBranch = async () => {
    defEntered = true;
    defPending = true;

    return new Promise<string>(resolve => {
      const fallback = setTimeout(() => {
        defPending = false;
        resolve('main');
      }, 600);

      fallback.unref();

      defHolder.release = () => {
        clearTimeout(fallback);
        defPending = false;
        resolve('main');
      };
    });
  };

  const defStart = Date.now();
  await fetchDefaultBranches([root], heldDefaultBranchGit, {timeoutMs: 80});
  const defElapsed = Date.now() - defStart;
  assert.equal(
    defEntered,
    true,
    'held defaultBranch fallback must have been entered',
  );

  assert.equal(
    defPending,
    true,
    'held defaultBranch fallback must still be pending when caller returns',
  );

  assert.ok(
    defElapsed < 450,
    `held defaultBranch fallback must return within budget, took ${defElapsed}ms`,
  );

  defHolder.release?.();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(
    defFetchStarted,
    0,
    'releasing expired defaultBranch fallback must not start a late git fetch',
  );

  // 4. Held rev-parse --git-common-dir (after immediate symbolic-ref): entered, pending at return, released -> no late fetch.
  let dirEntered = false;
  let dirPending = false;
  let dirFetchStarted = 0;
  const dirHolder: {release?: () => void} = {};
  const heldCommonDirGit = new Git({
    ...localRepos.host,
    async gitRaw(cwd, args, env, opts) {
      if (args[0] === 'symbolic-ref') return 'origin/main\n';

      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        dirEntered = true;
        dirPending = true;

        return new Promise<string>(resolve => {
          const fallback = setTimeout(() => {
            dirPending = false;
            resolve(`${root}/.git\n`);
          }, 600);

          fallback.unref();

          dirHolder.release = () => {
            clearTimeout(fallback);
            dirPending = false;
            resolve(`${root}/.git\n`);
          };
        });
      }

      if (args[0] === 'fetch') dirFetchStarted++;

      return localRepos.host.gitRaw(cwd, args, env, opts);
    },
  });

  const dirStart = Date.now();
  await fetchDefaultBranches([root], heldCommonDirGit, {timeoutMs: 80});
  const dirElapsed = Date.now() - dirStart;
  assert.equal(dirEntered, true, 'held git-common-dir must have been entered');
  assert.equal(
    dirPending,
    true,
    'held git-common-dir must still be pending when caller returns',
  );

  assert.ok(
    dirElapsed < 450,
    `held git-common-dir discovery must return within budget, took ${dirElapsed}ms`,
  );

  dirHolder.release?.();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(
    dirFetchStarted,
    0,
    'releasing expired git-common-dir must not start a late git fetch',
  );
});
