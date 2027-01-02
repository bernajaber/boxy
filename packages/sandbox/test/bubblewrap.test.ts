import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {
  resolvConfBindTarget,
  worktreeMetadata,
  worktreeWritableMetadata,
} from '../src/bubblewrap.ts';
import {LocalSandbox} from '../src/index.ts';

const linux = {skip: process.platform !== 'linux'};

test('resolvConfBindTarget allows /run and /mnt/wsl targets only', () => {
  assert.equal(
    resolvConfBindTarget('/run/systemd/resolve/stub-resolv.conf'),
    '/run/systemd/resolve/stub-resolv.conf',
  );

  assert.equal(
    resolvConfBindTarget('/mnt/wsl/resolv.conf'),
    '/mnt/wsl/resolv.conf',
  );

  assert.equal(resolvConfBindTarget('/etc/resolv.conf'), undefined);
  assert.equal(
    resolvConfBindTarget('/mnt/c/Windows/System32/drivers/etc/hosts'),
    undefined,
  );
});

test('worktreeWritableMetadata narrows active-worktree Git writes and protects hooks, config, packfiles, and sibling refs', t => {
  const parent = realpathSync(
    mkdtempSync(join(tmpdir(), 'loop-bwrap-wt-meta-')),
  );

  t.after(() => rmSync(parent, {recursive: true, force: true}));

  const repo = join(parent, 'repo');
  repository(repo);
  const attached = join(parent, 'attached');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', attached);
  const detached = join(parent, 'detached');
  git(repo, 'worktree', 'add', '-q', '--detach', detached);

  const meta = worktreeWritableMetadata(attached);
  assert.ok(meta, 'expected worktreeWritableMetadata for attached worktree');
  assert.ok(meta.common.endsWith(join('repo', '.git')));
  assert.ok(meta.writableDirs.includes(join(meta.common, 'objects')));
  assert.ok(meta.writableDirs.includes(join(meta.common, 'refs', 'heads')));
  assert.ok(meta.writableDirs.includes(meta.worktreeDir));
  assert.equal(meta.writableDirs.includes(meta.common), false);
  assert.equal(meta.writableDirs.includes(join(meta.common, 'hooks')), false);
  assert.equal(meta.writableDirs.includes(join(meta.common, 'refs')), false);

  // Packfiles, objects/info, and sibling branches (e.g. main) stay read-only.
  assert.ok(meta.readOnlyPaths.includes(join(meta.common, 'objects', 'pack')));
  assert.ok(meta.readOnlyPaths.includes(join(meta.common, 'objects', 'info')));
  assert.ok(
    meta.readOnlyPaths.includes(join(meta.common, 'refs', 'heads', 'main')),
    'main branch ref must stay read-only',
  );

  assert.equal(
    meta.readOnlyPaths.includes(join(meta.common, 'refs', 'heads', 'feature')),
    false,
    'active feature branch ref must remain writable',
  );

  // All 4 sensitive worktree files are always protected even when config.worktree is absent.
  for (const name of [
    'commondir',
    'gitdir',
    'config.worktree',
    'config.worktree.lock',
  ]) {
    assert.ok(
      meta.protectedWorktreeFiles.includes(join(meta.worktreeDir, name)),
      `${name} must be protected`,
    );
  }

  // Detached worktree must not open refs or logs writable at all.
  const detachedMeta = worktreeWritableMetadata(detached);
  assert.ok(detachedMeta);
  assert.equal(
    detachedMeta.writableDirs.some(d => d.includes(`${join('.git', 'refs')}`)),
    false,
  );

  // Symlinked config.worktree must fail closed for Linux write eligibility,
  // while worktreeMetadata still resolves common `.git` so Seatbelt keeps protecting it.
  symlinkSync(
    join(meta.common, 'config'),
    join(meta.worktreeDir, 'config.worktree'),
  );

  assert.equal(worktreeWritableMetadata(attached), undefined);
  assert.equal(worktreeMetadata(attached), meta.common);

  // Ordinary repos and forged .git pointers get no writable metadata mounts.
  assert.equal(worktreeWritableMetadata(repo), undefined);

  const forged = join(parent, 'forged');
  mkdirSync(forged);
  writeFileSync(join(forged, '.git'), `gitdir: ${detachedMeta.worktreeDir}\n`);
  assert.equal(worktreeWritableMetadata(forged), undefined);
});

function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'loop-bwrap-'));
  t.after(() => rmSync(parent, {recursive: true, force: true}));
  const root = join(parent, 'project with spaces');
  const other = join(parent, 'other');
  mkdirSync(root);
  mkdirSync(other);
  writeFileSync(join(other, 'private'), 'host only');

  return {
    root,
    other,
    sandbox: new LocalSandbox({root, isolation: 'bubblewrap'}),
  };
}

test(
  'saved outputs stay read-only across rebuilds and hidden from other threads',
  linux,
  async t => {
    const {root, other, sandbox: original} = fixture(t);
    const log = join(other, 'job.log');
    writeFileSync(log, 'saved');
    assert.ok(original.toolOutputFiles);
    original.toolOutputFiles.add(log);
    const sandbox = new LocalSandbox({
      root,
      isolation: 'bubblewrap',
      toolOutputFiles: original.toolOutputFiles,
    });

    const unrelated = new LocalSandbox({root, isolation: 'bubblewrap'});
    assert.equal((await unrelated.exec('test ! -e "' + log + '"')).exitCode, 0);
    const read = await sandbox.exec(
      'test ! -e "' + other + '/private" && cat "' + log + '"',
    );

    assert.equal(read.exitCode, 0, read.output);
    assert.equal(read.output, 'saved');
    assert.notEqual(
      (await sandbox.exec('echo overwrite > "' + log + '"')).exitCode,
      0,
    );

    assert.equal(readFileSync(log, 'utf8'), 'saved');
    rmSync(log);
    symlinkSync(join(other, 'private'), log);
    assert.equal((await sandbox.exec('test ! -e "' + log + '"')).exitCode, 0);
  },
);

test('Linux auto stays unisolated for server and CLI', linux, async t => {
  const {root} = fixture(t);
  const sandbox = new LocalSandbox({root});
  assert.equal(sandbox.canEscalate, false);
  assert.match(sandbox.description, /no OS isolation/);
  const result = await sandbox.exec('echo plain-ok');
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.output.trim(), 'plain-ok');
});

test(
  'Linux bubblewrap isolates commands, private temp files and host environment',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    assert.equal(sandbox.canEscalate, true);
    assert.match(sandbox.description, /Bubblewrap/);
    symlinkSync(other, join(root, 'outside'));
    const key = 'LOOP_TEST_PRIVATE_TOKEN';
    process.env[key] = 'host only';
    t.after(() => {
      delete process.env[key];
    });

    const result = await sandbox.exec(
      'set -e; echo ok > local; echo temp > /tmp/test; test ! -e outside/private; test -z "$LOOP_TEST_PRIVATE_TOKEN"; test ! -e /run/user/$(id -u)/bus; grep NoNewPrivs /proc/self/status',
    );

    assert.equal(result.exitCode, 0, result.output);
    assert.match(result.output, /NoNewPrivs:\s+1/);
    assert.equal(readFileSync(join(root, 'local'), 'utf8'), 'ok\n');
    assert.notEqual(
      (await sandbox.exec('echo bad > outside/private')).exitCode,
      0,
    );

    assert.equal(readFileSync(join(other, 'private'), 'utf8'), 'host only');
    assert.equal((await sandbox.exec('test ! -e /tmp/test')).exitCode, 0);
    const denied = await sandbox.exec('echo bad > /usr/loop-test-denied');
    assert.equal(denied.sandboxDenied, true);
  },
);

test(
  'approved folders, explicit outside execution and retarget work independently',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    assert.equal(
      (await sandbox.exec('cat "' + other + '/private"', {unsandboxed: true}))
        .output,
      'host only',
    );

    sandbox.allowFolder(other);
    const write = await sandbox.exec('echo ok > approved', {cwd: other});
    assert.equal(write.exitCode, 0, write.output);
    assert.equal(readFileSync(join(other, 'approved'), 'utf8'), 'ok\n');
    writeFileSync(join(root, 'old'), 'old');
    sandbox.retarget([{name: 'new', path: other}]);
    const moved = await sandbox.exec('test ! -e "' + root + '/old" && pwd');
    assert.equal(moved.output.trim(), other);
  },
);

test(
  'a changed mount fails closed instead of following a symlink or retrying on host',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    renameSync(root, root + '-old');
    symlinkSync(other, root);
    await assert.rejects(
      sandbox.exec('touch marker'),
      /folder missing or changed|ELOOP|folder changed/,
    );

    assert.equal(existsSync(join(other, 'marker')), false);
    assert.equal(existsSync(join(other, '.git')), false);
  },
);

test(
  'untrusted .git pointers cannot grant access; real worktree status is readable',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    writeFileSync(join(root, '.git'), 'gitdir: ' + other);
    assert.equal(
      (await sandbox.exec('test ! -e "' + other + '/private"')).exitCode,
      0,
    );

    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args],
        {cwd: other, stdio: 'ignore'},
      );

    git('init', '-q', '-b', 'main');
    git('commit', '--allow-empty', '-m', 'initial');
    const linked = join(other, '..', 'linked');
    git('worktree', 'add', '--detach', linked);
    sandbox.retarget([{name: 'repo', path: linked}]);
    const status = await sandbox.exec('git status --porcelain');
    assert.equal(status.exitCode, 0, status.output);
    const write = await sandbox.exec('touch "' + other + '/.git/not-allowed"');
    assert.notEqual(write.exitCode, 0);
    assert.equal(existsSync(join(other, '.git/not-allowed')), false);

    // Active linked worktree on an attached branch allows git add/commit WITHOUT
    // approving the main repo, while keeping config, hooks, main ref, and worktree
    // pointers read-only.
    const mainHeadBefore = execFileSync(
      'git',
      ['rev-parse', 'refs/heads/main'],
      {cwd: other, encoding: 'utf8'},
    ).trim();

    const feature = join(other, '..', 'feature-wt');
    git('worktree', 'add', '-q', '-b', 'feature', feature);
    const wtSandbox = new LocalSandbox({
      root: feature,
      isolation: 'bubblewrap',
    });

    const commit = await wtSandbox.exec(
      'echo staged > file.txt && git add file.txt && git -c user.name=t -c user.email=t@t commit -q -m "wt commit"',
    );

    assert.equal(commit.exitCode, 0, commit.output);
    assert.equal(
      execFileSync('git', ['log', '-1', '--format=%s'], {
        cwd: feature,
        encoding: 'utf8',
      }).trim(),
      'wt commit',
    );

    for (const deniedCmd of [
      'echo "# evil" >> "' + other + '/.git/config"',
      'touch "' + other + '/.git/hooks/pre-commit"',
      'echo deadbeef > "' + other + '/.git/refs/heads/main"',
      'echo evil > "' + other + '/.git/worktrees/feature-wt/commondir"',
      'echo evil > "' + other + '/.git/worktrees/feature-wt/gitdir"',
    ]) {
      const denied = await wtSandbox.exec(deniedCmd);
      assert.equal(
        denied.sandboxDenied,
        true,
        `${deniedCmd}: ${denied.output}`,
      );
    }

    assert.equal(
      execFileSync('git', ['rev-parse', 'refs/heads/main'], {
        cwd: other,
        encoding: 'utf8',
      }).trim(),
      mainHeadBefore,
    );

    // Read-only mode denies git staging/committing even in the active linked worktree.
    const roAdd = await wtSandbox.exec('git add file.txt', {readOnly: true});
    assert.equal(roAdd.sandboxDenied, true, roAdd.output);
  },
);

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']},
  );
}

function repository(root: string): void {
  mkdirSync(root, {recursive: true});
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
}

/** Runs `command` after `meanwhile`, which starts when the sandbox is up. */
async function during(
  sandbox: LocalSandbox,
  meanwhile: () => void | Promise<void>,
  command: string,
) {
  const go = sandbox.resolve('go');
  let work: Promise<void> | undefined;
  const result = await sandbox.exec(
    `echo up; until test -e "${go}"; do sleep 0.02; done; ${command}`,
    {
      onChunk: chunk => {
        if (!chunk.startsWith('up')) return;
        work = (async () => {
          await meanwhile();
          writeFileSync(go, '');
        })();
      },
    },
  );

  await work;

  return result;
}

test(
  'git reads a repository in the sandbox, and each change to it is told apart as refused',
  linux,
  async t => {
    const {root, sandbox} = fixture(t);
    repository(root);
    writeFileSync(join(root, 'tracked'), 'a');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '--amend', '-m', 'init');
    writeFileSync(join(root, 'a'), 'a');

    const read = await sandbox.exec(
      'git status --porcelain && git log --format=%s && git diff && git branch --show-current && git worktree list',
    );

    assert.equal(read.exitCode, 0, read.output);
    assert.match(read.output, /^\?\? a\ninit\nmain\n/);
    const before = git(root, 'for-each-ref');

    for (const command of [
      'git add a',
      'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m b',
      'git checkout -q -b b',
      'git branch b',
      'git tag b',
      'echo b > tracked && git stash',
      `git -C "${root}" -c user.name="A B" stash push`,
      'git fetch',
      'git config a.b c',
      'mv .git old',
    ]) {
      const {sandboxDenied, output} = await sandbox.exec(command);
      assert.equal(sandboxDenied, true, `${command}: ${output}`);
    }

    // These fail in silence too, but not because of the sandbox.
    for (const command of [
      'git grep stash',
      'git --no-pager grep -n stash',
      'git stash list | grep none',
      'test -n "$(git stash list)"',
      'git status > /dev/null && grep -r stash a',
    ])
      assert.ok(!(await sandbox.exec(command)).sandboxDenied, command);

    assert.equal(git(root, 'for-each-ref'), before);
    assert.equal(git(root, 'status', '--porcelain'), ' M tracked\n?? a\n');
  },
);

test(
  'git config stays out of reach after the host replaces it while a command runs',
  linux,
  async t => {
    const {root, sandbox} = fixture(t);
    repository(root);
    const {output} = await during(
      sandbox,
      () => void git(root, 'config', 'a.b', 'c'),
      'git config core.fsmonitor evil; echo "# evil" >> .git/config',
    );

    const config = readFileSync(join(root, '.git/config'), 'utf8');
    assert.match(config, /b = c/);
    assert.doesNotMatch(config, /evil/, output);
  },
);

test(
  'a folder without git stays one until its last command ends, and is left as it was',
  linux,
  async t => {
    const {root, sandbox} = fixture(t);
    const dotGit = join(root, '.git');
    t.mock.timers.enable({apis: ['setTimeout']});

    const {output} = await during(
      sandbox,
      async () => {
        await sandbox.exec('true');
        t.mock.timers.tick(1000);
      },
      'git init -q',
    );

    assert.throws(() => git(root, 'rev-parse', '--git-dir'), output);
    // Not removed at once: what the command left running may not have ended yet.
    assert.ok(existsSync(dotGit));
    t.mock.timers.tick(1000);
    assert.ok(!existsSync(dotGit));

    // Nor does a command that can't start leave anything behind.
    sandbox.allowFolder(join(root, 'missing'));
    await assert.rejects(sandbox.exec('true'), /folder missing/);
    assert.ok(!existsSync(dotGit));
    mkdirSync(join(root, 'missing'));

    await during(sandbox, () => repository(root), 'true');
    t.mock.timers.tick(1000);
    assert.equal(git(root, 'log', '--format=%s'), 'init\n');
  },
);

test(
  'a folder between two writable ones cannot be swapped, nor made a repository',
  linux,
  async t => {
    const {root} = fixture(t);
    const inner = join(root, 'group/inner');
    const linked = join(root, 'linked');
    const main = join(root, 'repos/main');
    repository(inner);
    repository(main);
    git(main, 'worktree', 'add', '-q', linked);
    const sandbox = new LocalSandbox({
      mounts: [
        {name: 'root', path: root},
        {name: 'inner', path: inner},
        {name: 'linked', path: linked},
      ],
      isolation: 'bubblewrap',
    });

    for (const command of [
      'mv group old',
      'mv repos/main old',
      'mv linked old',
      'git init -q group',
      'git -C group/inner config a.b c',
      'git -C repos/main config a.b c',
    ]) {
      const {sandboxDenied, output} = await sandbox.exec(command);
      assert.equal(sandboxDenied, true, `${command}: ${output}`);
    }

    const write = await sandbox.exec(
      'echo a | tee group/a group/inner/a repos/a repos/main/a linked/a',
    );

    assert.equal(write.exitCode, 0, write.output);
  },
);

function bareRepository(dir: string): void {
  mkdirSync(dir, {recursive: true});
  git(dir, 'init', '-q', '--bare');
}

// Each makes a repository for a thread with these folders. Git on the host reads the files in `read`, and finds them by
// way of `way`.
for (const [how, setup] of Object.entries({
  'a .git file names': (dir: string) => {
    mkdirSync(join(dir, 'app/sub'), {recursive: true});
    git(dir, 'init', '-q', '--separate-git-dir', 'app/sub/data', 'app');

    return {folders: ['app'], read: ['app/sub/data/config'], way: 'app/sub'};
  },
  'a .git file names through a link': (dir: string) => {
    bareRepository(join(dir, 'app/data'));
    symlinkSync('data', join(dir, 'app/link'));
    writeFileSync(join(dir, 'app/.git'), 'gitdir: link\n');

    return {folders: ['app'], read: ['app/data/config'], way: 'app/link'};
  },
  'a .git file names past a link': (dir: string) => {
    bareRepository(join(dir, 'app/x/data'));
    mkdirSync(join(dir, 'app/x/y'));
    symlinkSync('x/y', join(dir, 'app/a'));
    writeFileSync(join(dir, 'app/.git'), 'gitdir: a/../data\n');
    // Where the path would lead without following the link.
    mkdirSync(join(dir, 'app/data'));

    return {folders: ['app'], read: ['app/x/data/config'], way: 'app/a'};
  },
  'a .git file names by way of the workspace': (dir: string) => {
    bareRepository(join(dir, 'data'));
    mkdirSync(join(dir, 'app/sub'), {recursive: true});
    writeFileSync(join(dir, 'app/.git'), 'gitdir: sub/../../data\n');

    return {folders: ['app'], read: [], way: 'app/sub'};
  },
  'a .git link names in another folder': (dir: string) => {
    bareRepository(join(dir, 'other/data'));
    mkdirSync(join(dir, 'app'));
    symlinkSync('../other/data', join(dir, 'app/.git'));

    return {
      folders: ['app', 'other'],
      read: ['other/data/config'],
      way: 'app/.git',
    };
  },
  'a commondir names': (dir: string) => {
    repository(join(dir, 'app'));
    bareRepository(join(dir, 'app/sub/common'));
    writeFileSync(join(dir, 'app/.git/commondir'), '../sub/common\n');

    return {folders: ['app'], read: ['app/sub/common/config'], way: 'app/sub'};
  },
  'a commondir names with a space at the end': (dir: string) => {
    repository(join(dir, 'app'));
    bareRepository(join(dir, 'app/common '));
    mkdirSync(join(dir, 'app/common'));
    writeFileSync(join(dir, 'app/.git/commondir'), '../common \n');

    return {folders: ['app'], read: ['app/common /config'], way: 'app/common '};
  },
  'the commondir of a bare one names': (dir: string) => {
    bareRepository(join(dir, 'bare'));
    bareRepository(join(dir, 'other/common'));
    writeFileSync(join(dir, 'bare/commondir'), '../other/common\n');

    return {
      folders: ['bare', 'other'],
      read: ['bare/config', 'other/common/config'],
      way: 'bare/commondir',
    };
  },
  'several worktrees of a bare one use': (dir: string) => {
    repository(join(dir, 'main'));
    git(dir, 'clone', '-q', '--bare', 'main', 'all/sub/bare');
    for (const name of ['app', 'app2'])
      git(join(dir, 'all/sub/bare'), 'worktree', 'add', '-q', join(dir, name));

    return {
      folders: ['app', 'all'],
      read: [
        'all/sub/bare/config',
        'all/sub/bare/worktrees/app/commondir',
        'all/sub/bare/worktrees/app2/commondir',
      ],
      way: 'all/sub',
    };
  },
  'is bare and open next to its worktrees': (dir: string) => {
    repository(join(dir, 'main'));
    git(dir, 'clone', '-q', '--bare', 'main', 'bare');
    for (const name of ['app', 'app2'])
      git(join(dir, 'bare'), 'worktree', 'add', '-q', join(dir, name));

    return {
      folders: ['app', 'bare'],
      read: ['bare/config', 'bare/worktrees/app2/commondir'],
      way: 'bare/worktrees/app2',
    };
  },
  'a workspace called .git holds': (dir: string) => {
    repository(join(dir, 'all/.git/sub/app'));

    return {
      folders: ['all/.git', 'all/.git/sub/app'],
      read: ['all/.git/sub/app/.git/config'],
      way: 'all/.git/sub',
    };
  },
  'has its own folders open': (dir: string) => {
    repository(join(dir, 'app'));
    mkdirSync(join(dir, 'app/.git/a/b'), {recursive: true});

    return {
      folders: ['app', 'app/.git/hooks', 'app/.git/a/b'],
      read: ['app/.git/config', 'app/.git/hooks/pre-commit'],
      way: 'app/.git/a',
    };
  },
})) {
  test(
    `what git reads of a repository that ${how} is out of reach`,
    linux,
    async t => {
      const {other} = fixture(t);
      const {folders, read, way} = setup(other);
      const files = () =>
        read.map(name => {
          const file = join(other, name);

          return existsSync(file) && readFileSync(file, 'utf8');
        });

      const before = files();
      const sandbox = new LocalSandbox({
        mounts: folders.map(name => ({
          name: name.replaceAll('/', '-'),
          path: join(other, name),
        })),
        isolation: 'bubblewrap',
      });

      for (const command of [
        ...read.map(name => `echo '# evil' >> '${join(other, name)}'`),
        `mv '${join(other, way)}' '${join(other, way)}-old'`,
      ]) {
        const {sandboxDenied, output} = await sandbox.exec(command);
        assert.equal(sandboxDenied, true, `${command}: ${output}`);
      }

      assert.deepEqual(files(), before);
    },
  );
}

test('a .git file that names no folder yet cannot get one', linux, async t => {
  const {root, sandbox} = fixture(t);

  for (const [name, make] of [
    ['missing', () => {}],
    ['file', () => writeFileSync(join(root, 'file'), '')],
  ] as const) {
    make();
    writeFileSync(join(root, '.git'), `gitdir: ${name}\n`);
    const {output} = await sandbox.exec(
      `rm -f ${name}; git init -q --bare ${name}`,
    );

    assert.throws(() => git(root, 'rev-parse', '--git-dir'), output);
  }
});

test('worktrees stay writable wherever they are', linux, async t => {
  const {other} = fixture(t);
  const at = (name: string) => join(other, name);
  repository(at('disk/main'));
  git(other, 'clone', '-q', '--bare', 'disk/main', 'bare');
  git(at('bare'), 'worktree', 'add', '-q', at('bare/trees/in'));
  git(at('disk/main'), 'worktree', 'add', '-q', at('disk/main/.git/in'));
  git(at('disk/main'), 'worktree', 'add', '-q', at('disk/linked'));
  // As when the folder was moved to another disk, with a link left in its place.
  symlinkSync('disk', at('link'));
  writeFileSync(
    at('disk/linked/.git'),
    `gitdir: ${at('link/main/.git/worktrees/linked')}\n`,
  );

  for (const [tree, repo] of [
    ['bare/trees/in', 'bare'],
    ['bare/trees/in/packages/app', 'bare'],
    ['disk/main/.git/in', 'disk/main'],
    ['disk/main/.git/in/packages/app', 'disk/main'],
    ['disk/linked', 'disk/main'],
  ] as const) {
    mkdirSync(at(tree), {recursive: true});
    assert.equal(git(at(tree), 'log', '--format=%s'), 'init\n');

    for (const paths of [[at(tree)], [at(tree), at(repo)]]) {
      const sandbox = new LocalSandbox({
        mounts: paths.map((path, i) => ({name: `m${i}`, path})),
        isolation: 'bubblewrap',
      });

      const {exitCode, output} = await sandbox.exec('mkdir -p a && touch a/b');
      assert.equal(exitCode, 0, `${paths.join()}: ${output}`);
    }
  }
});

test(
  'a folder whose .git cannot be kept from commands is read-only to them',
  linux,
  async t => {
    const {root, sandbox} = fixture(t);
    // No `.git` can be put here ahead of a command, which could itself make the folder writable.
    chmodSync(root, 0o555);
    const locked = await sandbox.exec('chmod 755 .; git init -q');
    assert.equal(locked.sandboxDenied, true, locked.output);
    assert.throws(() => git(root, 'rev-parse', '--git-dir'));
  },
);

test(
  'only full networking reaches a host loopback listener',
  linux,
  async t => {
    const {root} = fixture(t);
    const server = createServer(socket => socket.end());
    t.after(() => {
      server.close();
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');

    for (const allowNetwork of ['off', 'git', 'full'] as const) {
      const box = new LocalSandbox({
        root,
        allowNetwork,
        isolation: 'bubblewrap',
      });

      const result = await box.exec(
        "/bin/bash -c 'echo test >/dev/tcp/127.0.0.1/" + address.port + "'",
        {timeoutMs: 3000},
      );

      assert.equal(result.timedOut, false);
      assert.equal(
        result.exitCode === 0,
        allowNetwork === 'full',
        result.output,
      );
    }
  },
);

test('timeout and cancellation stop sandbox children', linux, async t => {
  const {sandbox} = fixture(t);
  const timed = await sandbox.exec('sleep 30', {timeoutMs: 150});
  assert.equal(timed.timedOut, true);
  const controller = new AbortController();
  const stopped = await sandbox.exec('echo ready; sleep 30', {
    signal: controller.signal,
    timeoutMs: 3000,
    onChunk: () => controller.abort(),
  });

  assert.match(stopped.output, /ready/);
  assert.equal(stopped.timedOut, false);
  assert.notEqual(stopped.exitCode, 0);
});

test(
  'if namespaces are denied, the command is not retried on the host',
  linux,
  t => {
    // Exercise a real launch failure without changing kernel or AppArmor settings.
    const script = [
      "import {LocalSandbox} from './src/index.ts';",
      "const box = new LocalSandbox({root: process.cwd(), isolation: 'bubblewrap'});",
      "const result = await box.exec('echo unexpected-execution');",
      'console.log(JSON.stringify(result));',
    ].join('\n');

    // Stage Node in the sandbox's private /dev without traversing its host install path there.
    const node = '/dev/boxy-test-node';
    const nodeFd = openSync(process.execPath, 'r');
    t.after(() => closeSync(nodeFd));
    const output = execFileSync(
      '/usr/bin/bwrap',
      [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--unshare-user',
        '--disable-userns',
        '--perms',
        '0555',
        '--ro-bind-data',
        '3',
        node,
        '--',
        node,
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        script,
      ],
      {
        encoding: 'utf8',
        cwd: new URL('../', import.meta.url),
        stdio: ['ignore', 'pipe', 'pipe', nodeFd],
      },
    );

    const result = JSON.parse(output);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /Linux sandbox could not start/);
    assert.doesNotMatch(result.output, /unexpected-execution/);
  },
);

test(
  'unavailable AppImage sandbox never falls back to the system or host',
  linux,
  async t => {
    const {root, sandbox} = fixture(t);
    const previous = process.env.LOOP_BWRAP;
    process.env.LOOP_BWRAP = 'unavailable';

    try {
      await assert.rejects(
        sandbox.exec('touch unexpected'),
        /Linux sandbox could not start/,
      );

      assert.equal(existsSync(join(root, 'unexpected')), false);
    } finally {
      if (previous === undefined) delete process.env.LOOP_BWRAP;
      else process.env.LOOP_BWRAP = previous;
    }
  },
);

test(
  'missing writable folders block commands until host persistence is restored',
  linux,
  async t => {
    const {root, other, sandbox} = fixture(t);
    sandbox.allowFolder(other);
    rmSync(other, {recursive: true, force: true});

    const command =
      'touch started && mkdir -p "' +
      other +
      '" && echo saved > "' +
      other +
      '/out"';

    await assert.rejects(sandbox.exec(command), (err: Error) => {
      assert.ok(err.message.includes(other));
      assert.match(err.message, /Restore.*remove the stale folder approval/);

      return true;
    });

    assert.equal(existsSync(join(root, 'started')), false);
    assert.equal(existsSync(other), false);

    mkdirSync(other);
    const ok = await sandbox.exec(command);
    assert.equal(ok.exitCode, 0, ok.output);
    assert.equal(readFileSync(join(other, 'out'), 'utf8'), 'saved\n');

    rmSync(root, {recursive: true, force: true});
    await assert.rejects(sandbox.exec('pwd'), /folder missing or changed/);
  },
);

test(
  'readOnly folders are readable and executable while nested allowed .state is writable',
  linux,
  async t => {
    const {root, other} = fixture(t);
    const skillDir = join(other, 'my-skill');
    const stateRoot = join(other, '.state');
    mkdirSync(skillDir, {recursive: true});
    mkdirSync(stateRoot, {recursive: true});
    writeFileSync(join(skillDir, 'run.sh'), '#!/bin/sh\necho skill-ok\n');

    const sandbox = new LocalSandbox({
      root,
      readOnly: [other],
      isolation: 'bubblewrap',
    });

    sandbox.allowFolder(stateRoot);

    const ran = await sandbox.exec('bash "' + join(skillDir, 'run.sh') + '"');
    assert.equal(ran.exitCode, 0, ran.output);
    assert.equal(ran.output.trim(), 'skill-ok');

    const writeState = await sandbox.exec(
      'echo saved > "' + join(stateRoot, 'out.txt') + '"',
    );

    assert.equal(writeState.exitCode, 0, writeState.output);
    assert.equal(readFileSync(join(stateRoot, 'out.txt'), 'utf8'), 'saved\n');

    const writeSkill = await sandbox.exec(
      'echo bad > "' + join(skillDir, 'tamper') + '"',
    );

    assert.notEqual(writeSkill.exitCode, 0);
    assert.equal(existsSync(join(skillDir, 'tamper')), false);
  },
);

test(
  'a folder open inside a readOnly one leaves the rest of it read-only',
  linux,
  async t => {
    const {root} = fixture(t);
    const state = join(root, 'skills/one/.state');
    mkdirSync(state, {recursive: true});
    const sandbox = new LocalSandbox({
      root,
      readOnly: [join(root, 'skills')],
      isolation: 'bubblewrap',
    });

    sandbox.allowFolder(state);
    assert.equal((await sandbox.exec(`touch "${state}/a"`)).exitCode, 0);
    const {sandboxDenied} = await sandbox.exec('touch skills/one/a');
    assert.equal(sandboxDenied, true);
  },
);

test(
  'pnpm store and cache are private and writable without exposing home or modifying the toolchain',
  linux,
  async t => {
    const {other, sandbox} = fixture(t);
    const toolchain = join(other, '.local/share/pnpm');
    mkdirSync(toolchain, {recursive: true});
    writeFileSync(join(toolchain, 'pnpm'), 'original');
    mkdirSync(join(other, '.rustup'));
    writeFileSync(join(other, '.rustup/settings.toml'), 'version = "12"');
    writeFileSync(join(other, '.rustup/private'), 'host only');
    const previous = process.env.HOME;
    process.env.HOME = other;
    t.after(() => {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    });

    const result = await sandbox.exec(
      [
        'set -eu',
        'test ! -e "$HOME/private"',
        'test -r "$HOME/.rustup/settings.toml"',
        'test ! -w "$HOME/.rustup/settings.toml"',
        'test ! -e "$HOME/.rustup/private"',
        'tool="$HOME/.local/share/pnpm/pnpm"',
        'test "$(cat "$tool")" = original',
        'if echo modified > "$tool"; then exit 1; fi',
        'test "$npm_config_store_dir" = "$PNPM_CONFIG_STORE_DIR"',
        'test "$npm_config_cache_dir" = "$PNPM_CONFIG_CACHE_DIR"',
        'mkdir -p "$PNPM_CONFIG_STORE_DIR" "$PNPM_CONFIG_CACHE_DIR"',
        'touch "$PNPM_CONFIG_STORE_DIR/pkg" "$PNPM_CONFIG_CACHE_DIR/meta"',
      ].join('\n'),
    );

    assert.equal(result.exitCode, 0, result.output);
    assert.equal(readFileSync(join(toolchain, 'pnpm'), 'utf8'), 'original');
    const fresh = await sandbox.exec(
      'test ! -e "$PNPM_CONFIG_STORE_DIR/pkg" && test ! -e "$PNPM_CONFIG_CACHE_DIR/meta"',
    );

    assert.equal(fresh.exitCode, 0, fresh.output);
  },
);

test(
  'an unmounted login SHELL does not stop sandboxed commands from starting',
  linux,
  async t => {
    const {other, sandbox} = fixture(t);
    const customShell = join(other, 'custom-shell');
    writeFileSync(customShell, '#!/bin/sh\nexit 0\n', {mode: 0o755});

    const previous = process.env.SHELL;
    process.env.SHELL = customShell;

    try {
      const result = await sandbox.exec(
        'test "$SHELL" = /bin/bash && "$SHELL" -c "echo hello-from-bwrap"',
      );

      assert.equal(result.exitCode, 0, result.output);
      assert.equal(result.output.trim(), 'hello-from-bwrap');
    } finally {
      if (previous === undefined) delete process.env.SHELL;
      else process.env.SHELL = previous;
    }
  },
);

test(
  'a read-only command writes to its private temp folder alone',
  linux,
  async t => {
    const {root, other} = fixture(t);
    const main = join(other, 'main');
    const linked = join(other, 'linked');
    const plain = join(other, 'plain');
    repository(main);
    git(main, 'worktree', 'add', '-q', linked);
    mkdirSync(plain);
    const sandbox = new LocalSandbox({
      mounts: [
        {name: 'plain', path: plain},
        {name: 'linked', path: linked},
      ],
      isolation: 'bubblewrap',
    });

    sandbox.allowFolder(root);

    for (const dir of [plain, linked, join(main, '.git'), root]) {
      const file = join(dir, 'made');
      const {sandboxDenied, output} = await sandbox.exec(`echo x > "${file}"`, {
        readOnly: true,
      });

      assert.equal(sandboxDenied, true, output);
      assert.ok(!existsSync(file), file);
    }

    const {exitCode, output} = await sandbox.exec(
      'echo x > "$TMPDIR/a" && cat "$TMPDIR/a" && git status --porcelain',
      {cwd: 'linked', readOnly: true},
    );

    assert.equal(exitCode, 0, output);
    assert.ok(!existsSync(join(plain, '.git')));

    rmSync(plain, {recursive: true});
    await assert.rejects(
      sandbox.exec('ls', {readOnly: true}),
      /folder missing or changed/,
    );
  },
);
