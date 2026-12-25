import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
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

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'loop-turns-'));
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

/** This computer's git, noting the commands it was asked for. */
function counted(): {host: GitHost; calls: string[]} {
  const calls: string[] = [];
  const host: GitHost = {
    ...localGit,
    git(cwd, args, env) {
      calls.push(args[0]!);

      return localGit.git(cwd, args, env);
    },
    gitWithInput(cwd, args, input) {
      calls.push(args[0]!);

      return localGit.gitWithInput(cwd, args, input);
    },
  };

  return {host, calls};
}

test('each file is held to the size limit by its own size, whatever changed around it', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'gone-first.txt'), 'x'.repeat(5000));
  writeFileSync(join(dir, 'moved.txt'), 'm'.repeat(1025));
  git(dir, 'add', '.');
  git(dir, 'commit', '--quiet', '-m', 'more');
  const base = git(dir, 'rev-parse', 'HEAD');

  rmSync(join(dir, 'a.txt'));
  rmSync(join(dir, 'gone-first.txt'));
  rmSync(join(dir, 'moved.txt'));
  mkdirSync(join(dir, 'sub dir'));
  writeFileSync(join(dir, 'sub dir', 'moved.txt'), 'm'.repeat(1025));
  writeFileSync(join(dir, 'at-limit.txt'), 'l'.repeat(1024));
  writeFileSync(join(dir, 'over.bin'), Buffer.alloc(1026, 0));
  writeFileSync(join(dir, 'empty'), '');
  symlinkSync('n'.repeat(200), join(dir, 'link'));
  writeFileSync(join(dir, 'new\nline "é".txt'), 'o'.repeat(1027));
  const t1 = await turn(dir, 1);

  const {host, calls} = counted();
  const d = await turnDiff({
    root: dir,
    from: base,
    to: t1.commit,
    maxFileBytes: 1024,
    host,
  });

  assert.deepEqual(d.files.toSorted(), [
    'a.txt',
    'at-limit.txt',
    'empty',
    'gone-first.txt',
    'link',
    'moved.txt',
    'new\nline "é".txt',
    'over.bin',
    'sub dir/moved.txt',
  ]);

  assert.deepEqual(
    d.notCarried.map(f => [f.path, f.bytes]),
    [
      ['new\nline "é".txt', 1027],
      ['over.bin', 1026],
      ['sub dir/moved.txt', 1025],
    ],
  );

  for (const f of d.notCarried)
    assert.equal(
      git(dir, 'rev-parse', `${t1.commit}:${f.path}`),
      git(dir, 'rev-parse', f.blob),
    );

  assert.deepEqual(
    [...d.patch.matchAll(/^diff --git a\/(.+) b\//gm)].map(m => m[1]),
    ['a.txt', 'at-limit.txt', 'empty', 'gone-first.txt', 'link', 'moved.txt'],
  );

  // One process for all the sizes, not one per file.
  assert.deepEqual(calls, ['diff', 'cat-file', 'diff']);
});

test('a turn that only deletes files asks for no sizes', async () => {
  const dir = repo();
  const base = git(dir, 'rev-parse', 'HEAD');
  rmSync(join(dir, 'a.txt'));
  const t1 = await turn(dir, 1);
  const {host, calls} = counted();
  const d = await turnDiff({root: dir, from: base, to: t1.commit, host});
  assert.match(d.patch, /deleted file mode/);
  assert.deepEqual(calls, ['diff', 'diff']);
});

test('a changed file whose object is not in the repository fails the diff instead of passing as small', async () => {
  const dir = repo();
  const base = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'a.txt'), 'two\n');
  writeFileSync(join(dir, 'z.txt'), 'last\n');
  const t1 = await turn(dir, 1);
  const blob = git(dir, 'rev-parse', `${t1.commit}:a.txt`);
  rmSync(join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));

  await assert.rejects(
    turnDiff({root: dir, from: base, to: t1.commit}),
    /couldn't read the size of/,
  );
});
