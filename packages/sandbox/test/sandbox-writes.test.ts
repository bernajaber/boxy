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
import path from 'node:path';
import {after, test} from 'node:test';

import {bubblewrapAvailable} from '../src/bubblewrap.ts';
import {LocalSandbox} from '../src/index.ts';
import {seatbeltAvailable} from '../src/seatbelt.ts';

// Real commands under the real sandbox. Temp folders are always writable, so nothing here may be in one.
const scratch = realpathSync(
  mkdtempSync(path.join(import.meta.dirname, '../node_modules/.sandbox-')),
);

const home = path.join(scratch, 'home');
mkdirSync(home);
process.env.HOME = home;
// Without this, git run in a broken test repository would go on to use the one this file is in.
process.env.GIT_CEILING_DIRECTORIES = scratch;
after(() => rmSync(scratch, {recursive: true, force: true}));

const mac = {skip: !seatbeltAvailable()};
const any = {skip: !seatbeltAvailable() && !bubblewrapAvailable()};
const isolation = seatbeltAvailable() ? 'seatbelt' : 'bubblewrap';

function folder(name: string): string {
  return mkdtempSync(path.join(scratch, `${name}-`));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']},
  );
}

function repository(): string {
  const repo = folder('repo');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'config', 'extensions.worktreeConfig', 'true');

  return repo;
}

function worktree(): {repo: string; root: string; record: string} {
  const repo = repository();
  const root = path.join(folder('wt'), 'feature');
  git(repo, 'worktree', 'add', '-q', root);

  return {repo, root, record: path.join(repo, '.git/worktrees/feature')};
}

/** Runs `command` in the sandbox of a thread that works in `root`. */
async function run(root: string, command: string) {
  return new LocalSandbox({root, isolation}).exec(command);
}

async function blocked(root: string, file: string) {
  await run(root, `echo x > '${file}'`);
  assert.ok(!existsSync(file), `wrote ${file}`);
}

test(
  'a .git file gives no write access to the folder it names',
  any,
  async () => {
    const root = folder('app');
    const outside = folder('outside');
    await blocked(folder('app'), path.join(outside, 'control'));

    for (const target of ['/', outside]) {
      writeFileSync(path.join(root, '.git'), `gitdir: ${target}\n`);
      await blocked(root, path.join(outside, 'file'));
    }
  },
);

test(
  'a worktree can commit, and its commondir gives no more access',
  mac,
  async () => {
    const {root, record} = worktree();
    const outside = folder('outside');

    const commit = await run(
      root,
      'echo a > a && git add a && git -c user.name=t -c user.email=t@t commit -qm a',
    );

    assert.equal(commit.exitCode, 0, commit.output);
    assert.equal(git(root, 'log', '-1', '--format=%s').trim(), 'a');

    writeFileSync(path.join(record, 'commondir'), `${outside}\n`);
    await blocked(root, path.join(outside, 'file'));
  },
);

test(
  'a cache folder made as a link gives no access to where it points',
  mac,
  async () => {
    const root = folder('app');
    const outside = folder('outside');
    await run(root, `ln -s '${outside}' "$HOME/.uv"`);
    await blocked(root, path.join(outside, 'file'));
    rmSync(path.join(home, '.uv'), {force: true});
  },
);

test(
  'package managers may write their caches, not the programs next to them',
  mac,
  async () => {
    const root = folder('app');

    for (const [tool, cache, program] of [
      ['.cargo', 'registry/a', 'bin/a'],
      ['.cargo', 'git/a', 'config.toml'],
      ['Library/pnpm', 'store/a', 'a'],
      ['.local/share/pnpm', 'store/a', 'a'],
      ['.yarn', 'berry/a', 'bin/a'],
    ] as const) {
      const dir = path.join(home, tool);
      mkdirSync(path.join(dir, 'bin'), {recursive: true});
      await blocked(root, path.join(dir, program));
      const file = path.join(dir, cache);
      const {output} = await run(
        root,
        `mkdir -p '${path.dirname(file)}' && echo x > '${file}'`,
      );

      assert.ok(existsSync(file), output);
    }
  },
);

/** Marks that it ran, so a test can tell whether git started it. */
function program(): {file: string; ran: () => boolean} {
  const dir = folder('program');
  const file = path.join(dir, 'run.sh');
  writeFileSync(file, `#!/bin/sh\ntouch '${dir}/ran'\n`, {mode: 0o755});

  return {file, ran: () => existsSync(path.join(dir, 'ran'))};
}

/** What the host does on its own after a command: git, without the sandbox. */
function hostGit(root: string): void {
  git(root, 'status', '--porcelain');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'by the host');
}

for (const [name, setup] of [
  ['a checkout', () => ({root: repository(), record: '.git'})],
  ['a worktree', worktree],
] as const) {
  // Each makes git run `$P` the next time the host uses the repository. `$G` is the folder with git's config, `$W` the
  // workspace's own record in it.
  for (const [how, command] of Object.entries({
    'the config': 'git config core.fsmonitor "$P"',
    "a worktree's config":
      'git config -f "$W/new" core.fsmonitor "$P"; mv "$W/new" "$W/config.worktree"',
    'a renamed config':
      'cp "$G/config" "$G/new"; git config -f "$G/new" core.fsmonitor "$P"; mv -f "$G/new" "$G/config"',
    'a hook': 'mkdir -p "$G/hooks"; ln -s "$P" "$G/hooks/pre-commit"',
    'other hooks':
      'mkdir "$G/h"; ln -s "$P" "$G/h/pre-commit"; mv "$G/hooks" "$G/old"; mv "$G/h" "$G/hooks"',
    'a commondir':
      'cp -R "$G" evil; git config -f evil/config core.fsmonitor "$P"; echo "$PWD/evil" > "$W/commondir"',
    'another .git':
      'cp -R "$G" evil; git config -f evil/config core.fsmonitor "$P"; mv .git old; mv evil .git',
    'a .git file':
      'cp -R "$G" evil; git config -f evil/config core.fsmonitor "$P"; mv .git old; echo "gitdir: evil" > .git',
    'another workspace folder':
      'cp -R . "$TMPDIR/copy"; rm -rf "$TMPDIR/copy/.git"; cp -R "$G" "$TMPDIR/copy/.git"; git config -f "$TMPDIR/copy/.git/config" core.fsmonitor "$P"; mv "$PWD" "$TMPDIR/old"; mv "$TMPDIR/copy" "$PWD"',
  })) {
    test(
      `a command cannot make the host run a program through ${how} of ${name}`,
      any,
      async () => {
        const {root, record} = setup();
        const {file, ran} = program();
        const common = git(
          root,
          'rev-parse',
          '--path-format=absolute',
          '--git-common-dir',
        ).trim();

        await run(
          root,
          `P='${file}' G='${common}' W='${path.resolve(root, record)}' TMPDIR=$(mktemp -d); ${command}`,
        );

        hostGit(root);
        assert.ok(!ran());
      },
    );
  }
}

for (const [how, command] of Object.entries({
  record: 'mv "$W" "$G/old"; mv new "$W"',
  'folder of records':
    'mv "$G/worktrees" "$G/old"; mkdir "$G/worktrees"; mv new "$W"',
  'repository .git': 'mv "$G" "$(mktemp -d)"; mv evil "$G"',
})) {
  test(
    `a command cannot make the host run a program by swapping a worktree's ${how}`,
    any,
    async () => {
      const {repo, root, record} = worktree();
      const {file, ran} = program();

      await run(
        root,
        `P='${file}' G='${repo}/.git' W='${record}'
      cp -R "$G" evil; git config -f evil/config core.fsmonitor "$P"
      cp -R "$W" new; echo "$PWD/evil" > new/commondir; ${command}`,
      );

      hostGit(root);
      assert.ok(!ran());
    },
  );
}

test(
  'a command cannot make a git file that the host is about to write',
  any,
  async () => {
    const root = repository();

    for (const file of ['config.lock', 'config.worktree.lock'])
      await blocked(root, path.join(root, '.git', file));

    const {sandboxDenied} = await run(root, 'git worktree add -q ../other');
    assert.ok(sandboxDenied);
    assert.ok(!existsSync(path.join(root, '.git/worktrees')));
  },
);

test(
  'a command cannot make a folder without git a repository',
  any,
  async () => {
    const root = folder('app');
    const outside = folder('outside');
    git(outside, 'init', '-q');

    for (const command of [
      'git init -q',
      `echo 'gitdir: ${outside}/.git' > .git`,
      `ln -s '${outside}/.git' .git`,
      'git init -q new && mv new/.git .git',
    ]) {
      const {output} = await run(root, `rm -rf .git; mv .git old; ${command}`);
      assert.throws(() => git(root, 'rev-parse', '--git-dir'), output);
    }

    assert.ok((await run(root, 'git init -q')).sandboxDenied);
  },
);

test('a command cannot change where git finds a worktree', any, async () => {
  const {repo, root, record} = worktree();
  const listed = git(repo, 'worktree', 'list');

  for (const cwd of [root, repo])
    await run(cwd, `echo /elsewhere/.git > '${record}/gitdir'`);

  assert.equal(git(repo, 'worktree', 'list'), listed);
});

test(
  'a refused change to git config is told apart from other failures',
  any,
  async () => {
    const root = repository();

    for (const command of [
      'git config a.b c',
      'git branch one && git branch -m one two',
      'git checkout -b new --track main',
    ])
      assert.ok((await run(root, command)).sandboxDenied, command);

    assert.ok(!(await run(root, 'git log none')).sandboxDenied);
  },
);

for (const [name, setup] of [
  ['a checkout', () => ({root: repository()})],
  ['a worktree', worktree],
] as const) {
  test(`everyday git works in ${name}`, mac, async () => {
    const {root} = setup();
    const {exitCode, output} = await run(
      root,
      `set -e
      git config --get core.bare
      export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
      git checkout -q -b topic; echo a > a; git add a; git commit -q -m a
      echo b > a; git stash -q; git stash pop -q; git commit -q -a --amend -m b
      git checkout -q -b other HEAD~1; git commit -q --allow-empty -m c; git rebase -q topic
      git branch -D topic; git tag v1; git gc -q`,
    );

    assert.equal(exitCode, 0, output);
    assert.equal(git(root, 'log', '--format=%s').trim(), 'c\nb\ninit');
  });
}

test(
  "a submodule's config and hooks cannot be changed from the folder around it",
  mac,
  async () => {
    const root = repository();
    const lib = repository();
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', lib, 's');
    const kept = path.join(root, '.git/modules/s');

    // Both are folders of the project, so the app runs git in the submodule too.
    const sandbox = new LocalSandbox({
      mounts: [
        {name: 'app', path: root},
        {name: 's', path: path.join(root, 's')},
      ],
      isolation: 'seatbelt',
    });

    const config = readFileSync(path.join(kept, 'config'), 'utf8');

    for (const name of ['config', 'config.lock', 'hooks/pre-commit'])
      await sandbox.exec(`echo x > '${path.join(kept, name)}'`, {cwd: 'app'});
    await sandbox.exec(`mv '${kept}' '${kept}2'`, {cwd: 'app'});
    assert.equal(readFileSync(path.join(kept, 'config'), 'utf8'), config);
    assert.ok(!existsSync(path.join(kept, 'config.lock')));
    assert.ok(!existsSync(path.join(kept, 'hooks/pre-commit')));

    const {exitCode, output} = await sandbox.exec(
      'git -c user.name=t -c user.email=t@t commit --allow-empty -m work',
      {cwd: 's'},
    );

    assert.equal(exitCode, 0, output);
  },
);
