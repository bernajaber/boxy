import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {
  dropSnapshot,
  type GitHost,
  listTurnSnapshots,
  localGit,
  rebuildWorkspace,
  snapshotThread,
  turnDiff,
} from '../src/index.ts';

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8'}).trim();

function repo(dir = mkdtempSync(join(tmpdir(), 'loop-turns-'))): string {
  git(dir, 'init', '--quiet', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '--quiet', '-m', 'init');

  return dir;
}

async function turn(dir: string, n: number) {
  const r = await snapshotThread({dir, threadId: 't', turn: n});
  assert.notEqual(r.status, 'skipped');

  return r as Extract<typeof r, {commit: string}>;
}

test('per-turn diffs rebuild the thread exactly, whatever made the changes', async () => {
  const dir = repo();
  const base = git(dir, 'rev-parse', 'HEAD');

  writeFileSync(join(dir, 'a.txt'), 'two\n');
  writeFileSync(join(dir, 'new.txt'), 'made by a formatter\n');
  const t1 = await turn(dir, 1);
  // The user commits in between: diffs are between trees, so the rebuild doesn't need that commit.
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '--quiet', '-m', 'mid-thread');
  writeFileSync(join(dir, 'new.txt'), 'edited\n');
  writeFileSync(join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 255]));
  const t2 = await turn(dir, 2);

  assert.deepEqual(
    (await listTurnSnapshots(dir, 't')).map(t => t.turn),
    [1, 2],
  );

  const d1 = await turnDiff({root: dir, from: base, to: t1.commit});
  const d2 = await turnDiff({root: dir, from: t1.commit, to: t2.commit});
  assert.deepEqual(d1.files.sort(), ['a.txt', 'new.txt']);
  assert.deepEqual(d2.files.sort(), ['bin.dat', 'new.txt']);

  const target = join(mkdtempSync(join(tmpdir(), 'loop-rebuild-')), 'w');
  const result = await rebuildWorkspace({
    repoDir: dir,
    target,
    base,
    patches: [d1.patch, d2.patch],
    expectTree: t2.tree,
  });

  assert.deepEqual(result, {
    applied: 2,
    conflicts: [],
    failed: null,
    verified: true,
  });

  assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'two\n');
  assert.equal(readFileSync(join(target, 'new.txt'), 'utf8'), 'edited\n');
  assert.deepEqual([...readFileSync(join(target, 'bin.dat'))], [0, 1, 2, 255]);
  assert.equal(git(target, 'rev-parse', 'HEAD'), base);

  await dropSnapshot(dir, 't');
  assert.deepEqual(await listTurnSnapshots(dir, 't'), []);
});

test('big files are named, not carried, and a conflicting patch stops the rebuild with markers', async () => {
  const dir = repo();
  const base = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'big.bin'), Buffer.alloc(2048, 7));
  writeFileSync(join(dir, 'a.txt'), 'agent\n');
  const t1 = await turn(dir, 1);

  const d = await turnDiff({
    root: dir,
    from: base,
    to: t1.commit,
    maxFileBytes: 1024,
  });

  assert.deepEqual(
    d.notCarried.map(f => [f.path, f.bytes]),
    [['big.bin', 2048]],
  );

  assert.doesNotMatch(d.patch, /big\.bin/);

  // The other device's base already changed a.txt differently.
  git(dir, 'stash', '--include-untracked', '--quiet');
  writeFileSync(join(dir, 'a.txt'), 'theirs\n');
  git(dir, 'commit', '--quiet', '-am', 'theirs');
  const moved = git(dir, 'rev-parse', 'HEAD');

  const target = join(mkdtempSync(join(tmpdir(), 'loop-rebuild-')), 'w');
  const result = await rebuildWorkspace({
    repoDir: dir,
    target,
    base: moved,
    patches: [d.patch],
  });

  assert.equal(result.applied, 0);
  assert.deepEqual(result.conflicts, ['a.txt']);
  assert.match(readFileSync(join(target, 'a.txt'), 'utf8'), /<<<<<<</);
});

test('a turn over hundreds of files asks git for their sizes together', async () => {
  const dir = repo();
  const base = git(dir, 'rev-parse', 'HEAD');
  const names = Array.from({length: 250}, (_, i) => `f${i}.txt`);
  for (const name of names) writeFileSync(join(dir, name), name);
  // Names git would read as patterns, and a file that's gone after the turn.
  writeFileSync(join(dir, ':(top)*.txt'), 'x'.repeat(2048));
  writeFileSync(join(dir, 'né w[1].txt'), 'x'.repeat(2048));
  rmSync(join(dir, 'a.txt'));
  const {commit} = await turn(dir, 1);

  let runs = 0;
  const host: GitHost = {
    ...localGit,
    git: (...args) => {
      runs++;

      return localGit.git(...args);
    },
  };

  const d = await turnDiff({
    root: dir,
    from: base,
    to: commit,
    maxFileBytes: 1024,
    host,
  });

  assert.deepEqual(
    d.files.toSorted(),
    [...names, ':(top)*.txt', 'a.txt', 'né w[1].txt'].toSorted(),
  );

  const blob = git(dir, 'hash-object', 'né w[1].txt');
  assert.deepEqual(
    d.notCarried.toSorted((a, b) => a.path.localeCompare(b.path)),
    [':(top)*.txt', 'né w[1].txt']
      .map(path => ({path, blob, bytes: 2048}))
      .toSorted((a, b) => a.path.localeCompare(b.path)),
  );

  assert.ok(runs < 10, `${runs} git commands`);
});

test('a turn that commits in a submodule is recorded with its other changes', async () => {
  const dir = repo();
  const sub = join(dir, 'sub');
  mkdirSync(sub);
  repo(sub);
  git(dir, '-c', 'advice.addEmbeddedRepo=false', 'add', 'sub');
  git(dir, 'commit', '--quiet', '-m', 'add sub');
  const from = git(dir, 'rev-parse', 'HEAD');
  git(sub, 'commit', '--quiet', '--allow-empty', '-m', 'two');
  writeFileSync(join(dir, 'a.txt'), 'two\n');
  const {commit} = await turn(dir, 1);

  const d = await turnDiff({root: dir, from, to: commit});
  assert.deepEqual(d.files, ['a.txt', 'sub']);
  assert.deepEqual(d.notCarried, []);
  assert.match(d.patch, /\+two/);
});

test('a file replaced by a folder keeps its patch, and excluded files in that folder stay out', async () => {
  const dir = repo();
  const from = git(dir, 'rev-parse', 'HEAD');
  rmSync(join(dir, 'a.txt'));
  mkdirSync(join(dir, 'a.txt'));
  writeFileSync(join(dir, 'a.txt', 'small.txt'), 'small\n');
  writeFileSync(join(dir, 'a.txt', '1.bin'), 'x'.repeat(2048));
  writeFileSync(join(dir, 'a.txt', '2.bin'), 'x'.repeat(2048));
  const {commit} = await turn(dir, 1);

  const d = await turnDiff({
    root: dir,
    from,
    to: commit,
    maxFileBytes: 1024,
    exclude: ['*.bin'],
  });

  assert.deepEqual(d.files, ['a.txt', 'a.txt/small.txt']);
  assert.deepEqual(d.notCarried, []);
  assert.match(d.patch, /\+small/);
});

test('a big file whose name starts with a space is not carried', async () => {
  const dir = repo();
  const from = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, ' big.bin'), 'x'.repeat(2048));
  const {commit} = await turn(dir, 1);

  const d = await turnDiff({root: dir, from, to: commit, maxFileBytes: 1024});
  assert.deepEqual(d.files, [' big.bin']);
  assert.deepEqual(
    d.notCarried.map(f => f.path),
    [' big.bin'],
  );

  assert.equal(d.patch, '');
});
