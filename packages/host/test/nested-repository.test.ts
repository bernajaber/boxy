import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {LocalSandbox} from '@n8n-werk/sandbox';

import {localGit, localGitBuffer} from '../src/git/git-host.ts';
import {localRepos} from '../src/git/git.ts';
import {snapshotThread} from '../src/git/snapshot.ts';
import {commitFiles, headId} from '../src/git/thread-commit.ts';
import {checkoutLocal, removeWorktrees} from '../src/worktrees/worktrees.ts';

const posix = {skip: process.platform === 'win32'};

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** Ways for the inner repository to be part of the outer one. */
const LAYOUTS = {
  'a repository that .gitmodules does not list': '',
  'a submodule that asks to be looked into': `
    printf '[submodule "sub"]\\n\\tpath = sub\\n\\turl = ./sub\\n\\tignore = none\\n\\tfetchRecurseSubmodules = true\\n' > .gitmodules
    git add .gitmodules
    mkdir -p .git/modules && mv sub/.git .git/modules/sub
    echo 'gitdir: ../.git/modules/sub' > sub/.git
    git -C sub config core.worktree ../../../sub`,
};

type Layout = keyof typeof LAYOUTS;

/**
 * A repository in which a sandboxed command left another one, `sub`, that names a program wherever git would run one.
 * `main` and `other` have each a commit the other lacks, `a.txt` and `sub` have uncommitted changes.
 */
async function trap(layout: Layout) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'nested-')));
  const root = join(base, 'app');
  const ran = join(base, 'ran');
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  sh(root, 'config', 'user.email', 't@t');
  sh(root, 'config', 'user.name', 't');
  writeFileSync(join(root, 'a.txt'), 'one\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'init');

  // `ran` is in the temp folder, where the sandbox lets commands write.
  const {exitCode, output} = await new LocalSandbox({root}).exec(`set -e
    export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
    git init -q sub
    printf '#!/bin/sh\\necho "$0" >> "${ran}"\\n' > sub/run.sh && chmod +x sub/run.sh
    echo '*.f filter=evil' > sub/.gitattributes && echo 1 > sub/x.f
    git -C sub add . && git -C sub commit -qm one
    git add sub 2> /dev/null
    ${LAYOUTS[layout]}
    git commit -qm sub
    git checkout -q -b other && echo o > o.txt && git add o.txt && git commit -qm other
    git checkout -q main && echo m > m.txt && git add m.txt && git commit -qm main
    git -C sub config core.fsmonitor "$PWD/sub/run.sh"
    git -C sub config filter.evil.clean "$PWD/sub/run.sh; cat"
    git -C sub config diff.external "$PWD/sub/run.sh"
    cp sub/run.sh "$(git -C sub rev-parse --absolute-git-dir)/hooks/post-index-change"
    echo 2 > sub/x.f && echo two >> a.txt`);

  assert.equal(exitCode, 0, output);
  assert.ok(!existsSync(ran), 'nothing ran while it was made');

  const origin = join(base, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  sh(root, 'remote', 'add', 'origin', origin);
  sh(root, 'push', '-q', '-u', 'origin', 'main', 'other');

  return {
    base,
    root,
    /** Commits in the inner repository, without running what it names. */
    commitInside: () => {
      rmSync(join(root, 'sub', 'x.f'));
      sh(
        join(root, 'sub'),
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '-qam',
        'two',
      );

      return sh(join(root, 'sub'), 'rev-parse', 'HEAD');
    },
    /** Forgets what ran so far. */
    forget: () => rmSync(ran, {force: true}),
    assertQuiet: () => {
      assert.equal(
        existsSync(ran) ? readFileSync(ran, 'utf8') : '',
        '',
        'git ran a program the inner repository names',
      );

      assert.doesNotMatch(
        sh(root, 'ls-files', '-v'),
        /^[a-z] /m,
        'an entry is still marked as unchanged',
      );
    },
  };
}

/** Makes the upstream a commit that `main` has none of, so that a rebase replays the one adding the inner repository. */
function replayAll(root: string): void {
  const first = 'main~2';
  const theirs = sh(root, 'commit-tree', `${first}^{tree}`, '-p', first, '-mu');
  sh(root, 'push', '-q', '-f', 'origin', `${theirs}:refs/heads/other`);
  sh(root, 'branch', '-q', '-u', 'origin/other');
}

const whole = (rel: string) => ({path: rel, rel, content: null});

const linkIn = (root: string, rev: string) =>
  sh(root, 'rev-parse', `${rev}:sub`);

const ACTIONS: Record<string, (root: string) => Promise<unknown>> = {
  'reading the changes': async root => {
    assert.deepEqual(await localRepos.changedFiles(root), [' M a.txt']);
    assert.equal((await localRepos.statusSummary(root)).changed, 1);
  },
  'reading the diff': async root => {
    assert.match(await localRepos.git(root, ['diff']), /\+two/);
    assert.match(await localGit.git(root, ['diff', 'HEAD~1']), /\+two/);
    await localGitBuffer(root, ['diff', '--binary', 'HEAD']);
  },
  'taking a snapshot': async root => {
    const taken = await snapshotThread({dir: root, threadId: 't1'});
    assert.ok(taken.status === 'saved');
    assert.equal(sh(root, 'show', `${taken.commit}:a.txt`), 'one\ntwo');
    assert.equal(linkIn(root, taken.commit), linkIn(root, 'HEAD'));
  },
  'committing everything': async root => {
    await localRepos.git(root, ['add', '--all']);
    await localRepos.git(root, ['commit', '-m', 'all']);
    assert.equal(sh(root, 'show', 'HEAD:a.txt'), 'one\ntwo');
  },
  'committing with nothing staged': root =>
    assert.rejects(localRepos.git(root, ['commit', '-m', 'none'])),
  'committing chosen files': async root => {
    const files = [whole('a.txt'), whole('sub')];
    await commitFiles(root, files, 'chosen', await headId(root));
    assert.equal(sh(root, 'show', 'HEAD:a.txt'), 'one\ntwo');
  },
  'stashing and putting back': async root => {
    const sha = await localRepos.stash(root, 'mine');
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\n');
    assert.ok(await localRepos.stashApply(root, sha!));
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\ntwo\n');
  },
  'merging over uncommitted work': async root => {
    assert.deepEqual(await localRepos.integrate(root, 'other', 'merge'), []);
    assert.ok(existsSync(join(root, 'o.txt')));
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\ntwo\n');
  },
  'pulling a merge over uncommitted work': async root => {
    sh(root, 'branch', '-q', '-u', 'origin/other');
    await localRepos.git(root, ['pull', '--no-rebase', '--no-edit']);
    assert.ok(existsSync(join(root, 'o.txt')));
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\ntwo\n');
  },
  'finishing a rebase': async root => {
    writeFileSync(join(root, 'o.txt'), 'mine\n');
    await localRepos.git(root, ['add', '--', 'a.txt', 'o.txt']);
    await localRepos.git(root, ['commit', '-m', 'mine']);
    const conflicts = await localRepos.integrate(root, 'other', 'rebase');
    assert.deepEqual(conflicts, ['o.txt']);
    writeFileSync(join(root, 'o.txt'), 'both\n');
    await localRepos.git(root, ['add', '--', 'o.txt']);
    await localRepos.continueIntegration(root, 'rebase');
    assert.equal(sh(root, 'show', 'HEAD:o.txt'), 'both');
  },
  'pulling around uncommitted work': async root => {
    replayAll(root);
    const sha = await localRepos.stash(root, 'pulling', false);
    await localRepos.git(root, ['pull', '--rebase']);
    assert.ok(await localRepos.stashApply(root, sha!));
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\ntwo\n');
  },
  'switching branches': async root => {
    await checkoutLocal([root], 'other');
    assert.ok(existsSync(join(root, 'o.txt')));
  },
};

for (const layout of Object.keys(LAYOUTS) as Layout[])
  for (const [name, act] of Object.entries(ACTIONS))
    test(`${name} runs nothing that ${layout} names`, posix, async () => {
      const {root, assertQuiet} = await trap(layout);
      await act(root);
      assertQuiet();
    });

test(
  "the user's own settings for submodules do not take git inside one",
  posix,
  async t => {
    const {root, base, commitInside, assertQuiet} = await trap(
      'a submodule that asks to be looked into',
    );

    const config = join(base, 'gitconfig');
    const was = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    t.after(() => {
      if (was === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = was;
    });

    commitInside();
    sh(root, 'config', 'submodule.sub.url', './sub');
    sh(root, 'commit', '-qm', 'move sub', 'sub', 'a.txt');
    writeFileSync(
      config,
      '[submodule]\n\trecurse = true\n[diff]\n\tsubmodule = diff\n[push]\n\trecurseSubmodules = on-demand\n[fetch]\n\trecurseSubmodules = true\n[rebase]\n\tautoStash = true\n[merge]\n\tautoStash = true\n',
    );

    await localRepos.git(root, ['diff', 'HEAD~1', 'HEAD']);
    await localRepos.git(root, ['show', 'HEAD']);
    await localRepos.git(root, ['push', '-q', 'origin', 'main']);
    await localRepos.git(root, ['fetch', '-q', 'origin']);
    await checkoutLocal([root], 'other');
    writeFileSync(join(root, 'o.txt'), 'unsaved');
    await assert.rejects(
      localRepos.integrate(root, 'main', 'rebase'),
      /unstaged changes/,
    );

    assert.deepEqual(await localRepos.integrate(root, 'main', 'merge'), []);
    assert.equal(readFileSync(join(root, 'o.txt'), 'utf8'), 'unsaved');
    assertQuiet();
  },
);

test(
  'finishing a rebase that another git started with an autostash runs nothing',
  posix,
  async () => {
    const {root, commitInside, assertQuiet, forget} = await trap(
      'a repository that .gitmodules does not list',
    );

    replayAll(root);
    commitInside();
    sh(root, 'commit', '-qm', 'move sub', 'sub');
    // Stops after each commit until the file is there.
    assert.throws(() =>
      execFileSync(
        'git',
        ['rebase', '--autostash', '-x', 'test -e .git/go', 'origin/other'],
        {cwd: root, stdio: 'ignore'},
      ),
    );

    writeFileSync(join(root, '.git', 'go'), '');
    forget();
    await localRepos.continueIntegration(root, 'rebase');
    assert.equal(await localRepos.operationInProgress(root), null);
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\ntwo\n');
    assertQuiet();
  },
);

test(
  'putting back a stash that moves a submodule runs nothing it names',
  posix,
  async () => {
    const {root, commitInside, assertQuiet} = await trap(
      'a submodule that asks to be looked into',
    );

    commitInside();
    await localRepos.git(root, ['add', '--', 'sub']);
    const sha = await localRepos.stash(root, 'mine');
    assert.ok(await localRepos.stashApply(root, sha!));
    assert.deepEqual(await localRepos.changedFiles(root), [
      ' M a.txt',
      ' M sub',
    ]);

    assertQuiet();
  },
);

test(
  'a new commit in an inner repository is a change, and is committed with the rest',
  posix,
  async () => {
    const {root, commitInside, assertQuiet} = await trap(
      'a repository that .gitmodules does not list',
    );

    const inside = commitInside();
    assert.deepEqual(await localRepos.changedFiles(root), [
      ' M a.txt',
      ' M sub',
    ]);

    const taken = await snapshotThread({dir: root, threadId: 't1'});
    assert.ok(taken.status === 'saved');
    assert.equal(linkIn(root, taken.commit), inside);

    await localRepos.git(root, ['add', 'a.txt']);
    assert.match(sh(root, 'diff', '--cached', '--name-only'), /^a\.txt$/);
    await commitFiles(root, [whole('a.txt')], 'only a', await headId(root));
    assert.notEqual(linkIn(root, 'HEAD'), inside);
    await commitFiles(root, [whole('sub')], 'only sub', await headId(root));
    assert.equal(linkIn(root, 'HEAD'), inside);
    assert.deepEqual(await localRepos.changedFiles(root), []);

    // Deleted, it goes from the index like any file.
    rmSync(join(root, 'sub'), {recursive: true});
    await localRepos.git(root, ['add', '--all']);
    assert.equal(sh(root, 'ls-files', 'sub'), '');
    assertQuiet();
  },
);

test(
  'an inner repository the user told git to ignore stays ignored',
  posix,
  async () => {
    const {root, commitInside} = await trap(
      'a repository that .gitmodules does not list',
    );

    commitInside();
    sh(root, 'update-index', '--assume-unchanged', 'sub');
    sh(root, 'clone', '-q', join(root, 'sub'), 'sub2');
    await localRepos.git(root, ['add', '--all']);
    await localRepos.git(root, ['commit', '-m', 'all']);
    assert.equal(linkIn(root, 'HEAD'), linkIn(root, 'HEAD~1'));
    assert.match(sh(root, 'ls-files', '-v'), /^h sub$/m);
  },
);

test(
  'an index that another git holds for a moment is still put back as it was',
  posix,
  async () => {
    const {root, assertQuiet} = await trap(
      'a repository that .gitmodules does not list',
    );

    writeFileSync(
      join(root, '.git', 'hooks', 'post-commit'),
      '#!/bin/sh\ntouch .git/index.lock\n(sleep 0.1; rm .git/index.lock) > /dev/null 2>&1 &\n',
      {mode: 0o755},
    );

    await localRepos.git(root, ['add', '--', 'a.txt']);
    await localRepos.git(root, ['commit', '-m', 'a']);
    assertQuiet();
  },
);

test(
  'a worktree with a submodule checked out is only deleted by force',
  posix,
  async () => {
    const {root, base, assertQuiet} = await trap(
      'a repository that .gitmodules does not list',
    );

    const path = join(base, 'wt');
    sh(root, 'worktree', 'add', '-q', '-b', 'feat', path);
    const worktree = {repoRoot: root, path, branch: 'feat', baseBranch: 'main'};
    sh(path, 'clone', '-q', join(root, 'sub'), 'sub');
    writeFileSync(join(path, 'sub', 'work.txt'), 'unsaved');

    await assert.rejects(
      removeWorktrees([worktree], {deleteBranch: true, force: false}),
      /submodule/,
    );

    assert.ok(existsSync(join(path, 'sub', 'work.txt')));
    await removeWorktrees([worktree], {deleteBranch: true, force: true});
    assert.ok(!existsSync(path));
    assertQuiet();
  },
);
