import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {GitLocks} from '../src/git/git-locks.ts';
import {LocalThreadGit} from '../src/git/thread-git/local.ts';

/** A repository on a branch `feature` off `main`: `before` is main's commit, `after` changes it into the branch's. */
function branch(
  t: TestContext,
  before: (app: string) => void,
  after: (app: string) => void,
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-branch-diffs-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  // The project is a subfolder, so git's paths must be read relative to it.
  const app = join(dir, 'repo', 'app');
  mkdirSync(app, {recursive: true});
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {cwd: app, encoding: 'utf8'},
    ).trim();

  git('init', '-q', '-b', 'main', '..');
  before(app);
  git('add', '-A', '.');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feature');
  after(app);
  git('add', '-A', '.');
  git('commit', '-qm', 'work');

  const thread = new LocalThreadGit({
    folders: [{name: 'app', path: app}],
    events: () => [],
    others: () => [],
    locks: new GitLocks(),
  });

  return {dir, app, git, thread};
}

type Diffs = Awaited<ReturnType<LocalThreadGit['diffs']>>;

/** Each diff as [original, modified, additions, deletions], with 'binary' after a binary one, or its error. */
const short = (diffs: Diffs) =>
  diffs.map(d =>
    'error' in d
      ? d.error
      : [
          d.original,
          d.modified,
          d.additions,
          d.deletions,
          ...(d.binary ? ['binary'] : []),
        ],
  );

/** Puts a `git` first in the PATH that runs `script` (with $real as git itself) until the test ends. */
function shimGit(t: TestContext, dir: string, script: string) {
  const real = execFileSync('which', ['git'], {encoding: 'utf8'}).trim();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nreal='${real}'\n${script}\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
}

test('a branch’s diffs show every kind of change as its own file’s, whatever the names', async t => {
  const names = ['a b.txt', 'q"\'.txt', 'ü-日本.txt', '[id].tsx', '12', '-x'];
  const {thread} = branch(
    t,
    app => {
      for (const n of names) writeFileSync(join(app, n), `${n}\n`);
      writeFileSync(join(app, 'line\nbreak.txt'), 'old\n');
      writeFileSync(join(app, 'gone.txt'), 'x\ny\n');
      writeFileSync(join(app, 'old-name.txt'), 'same\ntext\n');
      writeFileSync(join(app, 'filled.txt'), '');
      writeFileSync(join(app, 'mode.sh'), 'run\n');
      writeFileSync(join(app, 'crlf.txt'), 'a\r\nb\r\n');
      writeFileSync(join(app, 'image.bin'), 'a\0b');
      symlinkSync('gone.txt', join(app, 'link'));
    },
    app => {
      for (const n of names) writeFileSync(join(app, n), `${n}\nmore\n`);
      writeFileSync(join(app, 'line\nbreak.txt'), 'new\n');
      rmSync(join(app, 'gone.txt'));
      renameSync(join(app, 'old-name.txt'), join(app, 'new-name.txt'));
      writeFileSync(join(app, 'filled.txt'), 'full');
      writeFileSync(join(app, 'empty.txt'), '');
      chmodSync(join(app, 'mode.sh'), 0o755);
      writeFileSync(join(app, 'crlf.txt'), 'a\nb\n');
      writeFileSync(join(app, 'image.bin'), 'a\0c');
      rmSync(join(app, 'link'));
      symlinkSync('filled.txt', join(app, 'link'));
    },
  );

  // The name with a line break is in the middle, where it would shift the answers for the files after it.
  const diffs = await thread.diffs(
    [
      ...names,
      'line\nbreak.txt',
      'gone.txt',
      'old-name.txt',
      'new-name.txt',
      'filled.txt',
      'empty.txt',
      'mode.sh',
      'crlf.txt',
      'image.bin',
      'link',
      'nowhere.txt',
      '../outside.txt',
      'gone.txt',
    ],
    {stage: 'branch', base: 'main'},
  );

  assert.deepEqual(short(diffs), [
    ...names.map(n => [`${n}\n`, `${n}\nmore\n`, 1, 0]),
    ['', '', 0, 0],
    ['x\ny\n', '', 0, 2],
    ['same\ntext\n', '', 0, 2],
    ['', 'same\ntext\n', 2, 0],
    ['', 'full', 1, 0],
    ['', '', 0, 0],
    ['run\n', 'run\n', 0, 0],
    ['a\r\nb\r\n', 'a\nb\n', 2, 2],
    ['a\0b', 'a\0c', 0, 0, 'binary'],
    ['gone.txt', 'filled.txt', 1, 1],
    ['', '', 0, 0],
    "../outside.txt is outside the project's folders.",
    ['x\ny\n', '', 0, 2],
  ]);
});

test('a branch’s diffs keep a folder’s files apart from those of a repository inside it', async t => {
  const write = (text: string) => (app: string) =>
    writeFileSync(join(app, 'a.txt'), text);

  const outer = branch(t, write('outer\n'), write('outer\nmore\n'));
  const inner = branch(t, write('inner\n'), write('inner\nmore\n'));
  const nested = join(outer.app, 'nested');
  renameSync(join(inner.dir, 'repo'), nested);

  const thread = new LocalThreadGit({
    folders: [
      {name: 'outer', path: outer.app},
      {name: 'inner', path: join(nested, 'app')},
    ],
    events: () => [],
    others: () => [],
    locks: new GitLocks(),
  });

  // Both names are the same file, but only its own repository knows it.
  const diffs = await thread.diffs(
    ['inner/a.txt', 'outer/nested/app/a.txt', 'outer/a.txt'],
    {stage: 'branch', base: 'main'},
  );

  assert.deepEqual(short(diffs), [
    ['inner\n', 'inner\nmore\n', 1, 0],
    ['', '', 0, 0],
    ['outer\n', 'outer\nmore\n', 1, 0],
  ]);
});

test('a branch’s line counts are those of the texts shown, whatever the repository’s attributes say', async t => {
  const {thread} = branch(
    t,
    app => {
      writeFileSync(join(app, '.gitattributes'), '*.lock -diff\n');
      writeFileSync(join(app, 'a.lock'), 'one\n');
      writeFileSync(join(app, 'latin1.txt'), Buffer.from([0xe9, 10]));
    },
    app => {
      writeFileSync(join(app, 'a.lock'), 'one\ntwo\n');
      // Neither byte is UTF-8, so both texts show the same replacement character.
      writeFileSync(join(app, 'latin1.txt'), Buffer.from([0xe8, 10]));
    },
  );

  const diffs = await thread.diffs(['a.lock', 'latin1.txt'], {
    stage: 'branch',
    base: 'main',
  });

  assert.deepEqual(short(diffs), [
    ['one\n', 'one\ntwo\n', 1, 0],
    ['\ufffd\n', '\ufffd\n', 0, 0],
  ]);
});

test('a branch’s diffs start as many git processes for forty files as for two', async t => {
  const names = Array.from({length: 40}, (_, i) => `f${i}.txt`);
  const {dir, thread} = branch(
    t,
    app => names.forEach(n => writeFileSync(join(app, n), 'old\n')),
    app => names.forEach(n => writeFileSync(join(app, n), 'new\n')),
  );

  const log = join(dir, 'log');
  shimGit(t, dir, `echo run >> '${log}'\nexec "$real" "$@"`);

  const runs = async (paths: string[]) => {
    writeFileSync(log, '');
    const diffs = await thread.diffs(paths, {stage: 'branch', base: 'main'});
    assert.deepEqual(
      short(diffs),
      paths.map(() => ['old\n', 'new\n', 1, 1]),
    );

    return readFileSync(log, 'utf8').split('\n').length - 1;
  };

  assert.equal(await runs(names), await runs(names.slice(0, 2)));
});

for (const command of ['merge-base', 'cat-file', '--no-index'])
  test(`a branch’s diffs all still load when git ${command} is stopped once`, async t => {
    const {dir, thread} = branch(
      t,
      app => ['a', 'b'].forEach(n => writeFileSync(join(app, n), 'old\n')),
      app => ['a', 'b'].forEach(n => writeFileSync(join(app, n), 'new\n')),
    );

    shimGit(
      t,
      dir,
      `case " $* " in *' ${command} '*)
  if mkdir '${join(dir, 'stopped')}' 2>/dev/null; then kill -KILL $$; fi;;
esac
exec "$real" "$@"`,
    );

    const diffs = await thread.diffs(['a', 'b'], {
      stage: 'branch',
      base: 'main',
    });

    assert.ok(readdirSync(dir).includes('stopped'));
    assert.deepEqual(short(diffs), [
      ['old\n', 'new\n', 1, 1],
      ['old\n', 'new\n', 1, 1],
    ]);
  });

test('a file git can’t read fails alone, not the branch’s other diffs', async t => {
  const long = (end: string) =>
    Array.from({length: 40_000}, (_, i) => `${i} ${(i * 7919) % 10007}\n`)
      .concat(end)
      .join('');

  const {app, git, thread} = branch(
    t,
    dir => ['a', 'b', 'c'].forEach(n => writeFileSync(join(dir, n), '')),
    dir => ['a', 'b', 'c'].forEach(n => writeFileSync(join(dir, n), long(n))),
  );

  // Half of the stored file is damaged: git finds it, then fails partway through reading it.
  const sha = git('rev-parse', 'HEAD:./b');
  const stored = join(
    app,
    '..',
    '.git',
    'objects',
    sha.slice(0, 2),
    sha.slice(2),
  );

  const bytes = readFileSync(stored);
  bytes.fill(0xff, bytes.length >> 1);
  chmodSync(stored, 0o644);
  writeFileSync(stored, bytes);

  const [a, b, c] = await thread.diffs(['a', 'b', 'c'], {
    stage: 'branch',
    base: 'main',
  });

  assert.equal('modified' in a! && a.modified, long('a'));
  assert.ok('error' in b!);
  assert.equal('modified' in c! && c.modified, long('c'));
});

test('a branch that shares no history with its base says so for every file', async t => {
  const {git, thread} = branch(
    t,
    app => writeFileSync(join(app, 'a'), 'old\n'),
    app => writeFileSync(join(app, 'a'), 'new\n'),
  );

  git('checkout', '-q', '--orphan', 'alone');
  git('commit', '-qm', 'alone');

  for (const base of ['main', 'no-such-branch'])
    assert.deepEqual(
      short(await thread.diffs(['a', '../b'], {stage: 'branch', base})),
      [
        `The branch and ${base} share no history.`,
        "../b is outside the project's folders.",
      ],
    );
});
