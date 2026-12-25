import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CloudSandbox} from '@n8n-werk/sandbox';

import {CloudGit} from '../src/cloud/cloud-git.ts';
import {GitLocks} from '../src/git/git-locks.ts';
import {porcelainNames} from '../src/git/thread-commit.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'});

/** A "box" whose one repository is a local folder, with git run for real. */
function box(root: string): CloudSandbox {
  const gitRaw = async (cwd: string, args: readonly string[]) =>
    sh(cwd, ...args);

  return {
    mounts: [{path: root}],
    resolve: (p: string) => path.posix.join(root, p),
    run: async (file: string, args: string[]) =>
      spawnSync(file, args, {encoding: 'utf8'}),
    git: {
      gitRaw,
      git: async (cwd: string, args: readonly string[]) =>
        (await gitRaw(cwd, args)).trim(),
    },
  } as unknown as CloudSandbox;
}

function repo(): string {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'loop-cloud-git-')),
  );

  sh(root, 'init', '-q');
  sh(root, 'config', 'user.email', 't@t');
  sh(root, 'config', 'user.name', 't');
  sh(root, 'config', 'commit.gpgsign', 'false');

  for (const f of ['a.txt', 'old name.txt', 'plain.txt'])
    writeFileSync(path.join(root, f), `${f}\n`);
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'init');

  return root;
}

test('cloud changes are read like Local: unquoted names, renames by their new name, the first entry intact', async () => {
  const root = repo();
  // Unstaged, so its status line starts with a space a trimmed output would lose.
  writeFileSync(path.join(root, 'a.txt'), 'changed\n');
  writeFileSync(path.join(root, 'with space.txt'), 'x\n');
  writeFileSync(path.join(root, 'say "hi".txt'), 'x\n');
  writeFileSync(path.join(root, 'café.txt'), 'x\n');
  // git reads a leading colon as an instruction when a name is taken as a pattern.
  writeFileSync(path.join(root, ':odd.txt'), 'x\n');
  sh(root, 'mv', 'old name.txt', 'new name.txt');

  const files = [
    'a.txt',
    'with space.txt',
    'say "hi".txt',
    'café.txt',
    ':odd.txt',
    'new name.txt',
    'plain.txt',
  ];

  const state = await new CloudGit(box(root)).state(
    files.map(f => path.posix.join(root, f)),
  );

  assert.deepEqual(
    state.uncommittedPaths.map(p => path.posix.relative(root, p)).sort(),
    files.filter(f => f !== 'plain.txt').sort(),
  );
});

test("a cloud file's stamp changes with its text and with HEAD, and is there for a deleted one", async () => {
  const root = repo();
  const a = path.posix.join(root, 'a.txt');
  const gone = path.posix.join(root, 'plain.txt');
  const cloud = new CloudGit(box(root));
  const stamps = async () => (await cloud.state([a, gone])).stamps;

  rmSync(gone);
  writeFileSync(a, 'one\n');
  const one = await stamps();
  assert.deepEqual(Object.keys(one), [a, gone]);
  assert.deepEqual(await stamps(), one);

  writeFileSync(a, 'two\n');
  const two = await stamps();
  assert.notEqual(two[a], one[a]);
  assert.equal(two[gone], one[gone]);

  sh(root, 'commit', '-q', '--allow-empty', '-m', 'moves HEAD');
  assert.notEqual((await stamps())[a], two[a]);
});

test('staging in the cloud reports names with spaces and quotes', async () => {
  const root = repo();
  writeFileSync(path.join(root, 'say "hi" there.txt'), 'x\n');
  const abs = path.posix.join(root, 'say "hi" there.txt');

  const {staged} = await new CloudGit(box(root)).stage([abs]);

  assert.deepEqual(staged, [abs]);
});

test('cloud changes to a name with brackets leave the names it would match alone', async () => {
  const root = repo();
  const at = (f: string) => path.posix.join(root, f);

  const change = () => {
    for (const f of ['[id].tsx', 'i.tsx']) writeFileSync(at(f), 'changed\n');
  };

  for (const f of ['[id].tsx', 'i.tsx']) writeFileSync(at(f), `${f}\n`);
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'both');
  const cloud = new CloudGit(box(root));

  change();
  await cloud.stage([at('[id].tsx')]);
  assert.equal(sh(root, 'diff', '--cached', '--name-only'), '[id].tsx\n');
  sh(root, 'reset', '-q');

  await cloud.discard([at('[id].tsx')]);
  assert.equal(sh(root, 'diff', '--name-only'), 'i.tsx\n');

  change();
  await cloud.commit([at('[id].tsx')], 'one');
  assert.equal(
    sh(root, 'show', '--name-only', '--format=', 'HEAD'),
    '[id].tsx\n',
  );

  assert.equal(sh(root, 'diff', '--name-only'), 'i.tsx\n');
});

test("cloud commits wait for a worktree operation on the machine's checkout, and for each other", async () => {
  const root = repo();
  const locks = new GitLocks();
  const lock = {locks, projectId: 'p'};
  const log: string[] = [];
  let finishMerge!: () => void;
  const mergeDone = new Promise<void>(r => (finishMerge = r));

  const merging = locks.exclusive(
    GitLocks.project('p', 'cloud'),
    async () => [GitLocks.cloudRepo('p', root)],
    async () => {
      log.push('merge start');
      await mergeDone;
      log.push('merge end');
    },
  );

  await new Promise(r => setTimeout(r, 5));
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  writeFileSync(path.join(root, 'plain.txt'), 'two\n');
  const a = path.posix.join(root, 'a.txt');
  const b = path.posix.join(root, 'plain.txt');
  const first = new CloudGit(box(root), lock)
    .commit([a], 'first')
    .then(() => log.push('first committed'));

  const second = new CloudGit(box(root), lock)
    .commit([b], 'second')
    .then(() => log.push('second committed'));

  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(log, ['merge start']);
  // The same folder on another project's machine isn't held.
  assert.equal(locks.busy(GitLocks.cloudRepo('q', root)), false);

  finishMerge();
  await Promise.all([merging, first, second]);
  assert.deepEqual(log, [
    'merge start',
    'merge end',
    'first committed',
    'second committed',
  ]);

  assert.deepEqual(sh(root, 'log', '--format=%s').trim().split('\n'), [
    'second',
    'first',
    'init',
  ]);
});

test('porcelain -z names: renames give both names', () => {
  assert.deepEqual(
    porcelainNames(' M a b.txt\0R  new.txt\0old.txt\0?? "q".txt\0'),
    ['a b.txt', 'new.txt', 'old.txt', '"q".txt'],
  );
});
