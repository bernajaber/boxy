import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';

import {keepKnownFiles} from '../src/git/scratch-index.ts';

const git = (cwd: string, args: string[], index?: string) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {...process.env, ...(index && {GIT_INDEX_FILE: index})},
  }).trim();

/** A repository whose files are older than its index, so git trusts their times rather than looking inside. */
async function repo() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-index-')));
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 't@t']);
  git(root, ['config', 'user.name', 't']);
  writeFileSync(path.join(root, 'a.txt'), 'one\n');
  writeFileSync(path.join(root, 'b.txt'), 'two\n');
  writeFileSync(path.join(root, 'crlf.txt'), 'x\r\ny\r\n');
  utimesSync(path.join(root, 'a.txt'), 1e9, 1e9);
  await sleep(1100);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'init']);

  return root;
}

/** Same size and modified time as before, with other content. */
function editUnseen(file: string, text: string) {
  const {atime, mtime} = statSync(file);
  writeFileSync(file, text);
  utimesSync(file, atime, mtime);
}

/** The tree of the files on disk, from an index `git read-tree` filled and from one with `keepKnownFiles`. */
async function trees(root: string) {
  const real = path.join(root, '.git/index');
  const before = readFileSync(real);
  const at = statSync(real).mtimeMs;
  const plain = path.join(root, '.git/plain');
  const scratch = path.join(root, '.git/scratch');

  git(root, ['read-tree', 'HEAD'], plain);
  git(root, ['read-tree', 'HEAD'], scratch);
  await keepKnownFiles(scratch, root, 'HEAD', 0);

  // Files git still has times for are the ones it won't hash again.
  const reused = [
    ...git(root, ['ls-files', '--debug'], scratch).matchAll(
      /^(\S.*)\n {2}ctime: [1-9]/gm,
    ),
  ].map(m => m[1]);

  const [expected, actual] = [plain, scratch].map(index => {
    git(root, ['add', '--all'], index);

    return git(root, ['write-tree'], index);
  });

  assert.deepEqual(readFileSync(real), before, 'the real index was written');
  assert.equal(statSync(real).mtimeMs, at);

  return {expected, actual, reused};
}

// Most of each test is waiting for a file to be older than the index.
describe('keepKnownFiles', {concurrency: true}, () => {
  test('files unchanged since git hashed them are not hashed again, and the others are', async () => {
    const root = await repo();
    writeFileSync(path.join(root, 'b.txt'), 'TWO\n');
    writeFileSync(path.join(root, 'new.txt'), 'new\n');
    const {expected, actual, reused} = await trees(root);
    assert.equal(actual, expected);
    assert.deepEqual(reused, ['a.txt', 'crlf.txt']);
  });

  test('names shortened by index version 4 are read back whole', async () => {
    const root = await repo();
    git(root, ['update-index', '--index-version', '4']);
    const {expected, actual, reused} = await trees(root);
    assert.equal(actual, expected);
    assert.deepEqual(reused, ['a.txt', 'b.txt', 'crlf.txt']);
  });

  const hidden: Record<
    string,
    (root: string, a: string) => Promise<void> | void
  > = {
    'edited in the second it was hashed, with its time put back': async (
      root,
      a,
    ) => {
      // On a busy machine the edit can miss the second, and git then sees it.
      do {
        writeFileSync(a, 'one\n');
        await sleep(1000 - (Date.now() % 1000));
        utimesSync(a, 1e9, 1e9);
        git(root, ['add', 'a.txt']);
        editUnseen(a, 'ONE\n');
      } while (git(root, ['status', '--porcelain']));
    },
    'with core.trustctime off': async (root, a) => {
      git(root, ['config', 'core.trustctime', 'false']);
      await sleep(1100);
      editUnseen(a, 'ONE\n');
    },
    'marked assume-unchanged': (root, a) => {
      git(root, ['update-index', '--assume-unchanged', 'a.txt']);
      writeFileSync(a, 'ONE\n');
    },
    'marked skip-worktree': (root, a) => {
      git(root, ['update-index', '--skip-worktree', 'a.txt']);
      writeFileSync(a, 'ONE\n');
    },
  };

  for (const [name, hide] of Object.entries(hidden))
    test(`a change git status can't see is still found: ${name}`, async () => {
      const root = await repo();
      await hide(root, path.join(root, 'a.txt'));
      assert.equal(git(root, ['status', '--porcelain']), '');
      const {expected, actual} = await trees(root);
      assert.notEqual(expected, git(root, ['rev-parse', 'HEAD^{tree}']));
      assert.equal(actual, expected);
    });

  test('a file marked assume-unchanged can be staged once a hook changes it', async () => {
    const root = await repo();
    const scratch = path.join(root, '.git/scratch');
    git(root, ['update-index', '--assume-unchanged', 'a.txt']);
    git(root, ['read-tree', 'HEAD'], scratch);
    await keepKnownFiles(scratch, root, 'HEAD', 0);
    writeFileSync(path.join(root, 'a.txt'), 'changed by the hook\n');
    git(root, ['add', 'a.txt'], scratch);
    assert.equal(git(root, ['show', ':a.txt'], scratch), 'changed by the hook');
  });

  test('with a sparse index, hooks see the same files as before', async () => {
    const root = await repo();
    const scratch = path.join(root, '.git/scratch');
    mkdirSync(path.join(root, 'in'));
    mkdirSync(path.join(root, 'out'));
    writeFileSync(path.join(root, 'in/a.txt'), 'in\n');
    writeFileSync(path.join(root, 'out/b.txt'), 'out\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'folders']);
    git(root, ['sparse-checkout', 'set', '--cone', '--sparse-index', 'in']);
    git(root, ['read-tree', 'HEAD'], scratch);
    const before = git(root, ['diff', '--name-only'], scratch);
    assert.equal(before, 'out/b.txt');
    await keepKnownFiles(scratch, root, 'HEAD', 0);
    assert.equal(git(root, ['diff', '--name-only'], scratch), before);
  });

  test('a line-ending rule added or dropped since a file was hashed applies to it', async () => {
    const added = await repo();
    writeFileSync(path.join(added, '.git/info/attributes'), '*.txt text\n');
    const a = await trees(added);
    assert.notEqual(a.expected, git(added, ['rev-parse', 'HEAD^{tree}']));
    assert.equal(a.actual, a.expected);

    const dropped = await repo();
    git(dropped, ['config', 'core.autocrlf', 'input']);
    git(dropped, ['rm', '-q', '--cached', 'crlf.txt']);
    git(dropped, ['commit', '-qm', 'out']);
    git(dropped, ['add', '.']);
    git(dropped, ['commit', '-qm', 'in']);
    git(dropped, ['config', '--unset', 'core.autocrlf']);
    const b = await trees(dropped);
    assert.notEqual(b.expected, git(dropped, ['rev-parse', 'HEAD^{tree}']));
    assert.equal(b.actual, b.expected);
  });

  test('files follow a deleted .gitattributes as they do without the real index', async () => {
    const root = await repo();
    // Sorts before .gitattributes, so a plain index has git read the rules before it drops them.
    writeFileSync(path.join(root, ' first.txt'), 'first\n');
    writeFileSync(path.join(root, '.gitattributes'), 'a.txt filter=up\n');
    git(root, ['config', 'filter.up.clean', 'tr a-z A-Z; echo']);
    await sleep(1100);
    git(root, ['add', '.']);
    git(root, ['commit', '-qm', 'rules']);
    rmSync(path.join(root, '.gitattributes'));
    const {expected, actual} = await trees(root);
    assert.equal(actual, expected);
  });

  test('without a usable index the scratch one still holds the tree', async () => {
    const root = await repo();
    const real = path.join(root, '.git/index');
    const scratch = path.join(root, '.git/scratch');
    const whole = readFileSync(real);

    for (const damage of [
      () => rmSync(real),
      () => writeFileSync(real, ''),
      () => writeFileSync(real, whole.subarray(0, 100)),
      () => writeFileSync(real, 'not an index at all'),
    ]) {
      damage();
      git(root, ['read-tree', 'HEAD'], scratch);
      await keepKnownFiles(scratch, root, 'HEAD', 0);
      git(root, ['add', '--all'], scratch);
      assert.equal(
        git(root, ['write-tree'], scratch),
        git(root, ['rev-parse', 'HEAD^{tree}']),
      );
    }
  });
});
