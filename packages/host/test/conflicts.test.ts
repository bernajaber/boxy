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
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {
  checkoutId,
  conflictState,
  resolveConflict,
} from '../src/git/conflicts.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const FILE = 'app/[id]/page.tsx';
/** Names that `[id]` matches when it's read as a pattern: one that conflicts too, and one the merge doesn't touch. */
const CONFLICTED = 'app/i/page.tsx';
const UNTOUCHED = 'app/d/page.tsx';

/** A checkout stopped in a merge that conflicts in FILE and CONFLICTED, with the user's own edit in UNTOUCHED. */
function conflicted(t: TestContext, theirs: 'change' | 'delete') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'loop-conflicts-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));

  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), {recursive: true});
    writeFileSync(join(root, file), text);
  };

  const commit = (text: string) => {
    put(CONFLICTED, text);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', text);
  };

  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@t');
  git(root, 'config', 'user.name', 't');
  put(FILE, 'base\n');
  put(UNTOUCHED, 'base\n');
  commit('base\n');
  git(root, 'checkout', '-q', '-b', 'side');
  if (theirs === 'delete') git(root, 'rm', '-q', '--', FILE);
  else put(FILE, 'theirs\n');
  commit('theirs\n');
  git(root, 'checkout', '-q', 'main');
  put(FILE, 'mine\n');
  commit('mine\n');
  assert.throws(() => git(root, 'merge', 'side'));
  put(UNTOUCHED, 'uncommitted\n');

  return root;
}

for (const [name, theirs, resolution, expected] of [
  ['mine', 'change', {kind: 'mine'}, 'mine\n'],
  ['theirs', 'change', {kind: 'theirs'}, 'theirs\n'],
  ['a text', 'change', {kind: 'text', text: 'both\n'}, 'both\n'],
  ['their deletion', 'delete', {kind: 'theirs'}, null],
] as const)
  test(`resolving a file with brackets in its path to ${name} leaves the paths they match alone`, async t => {
    const root = conflicted(t, theirs);
    const markers = readFileSync(join(root, CONFLICTED), 'utf8');
    await resolveConflict([root], {
      checkout: checkoutId(root),
      path: FILE,
      resolution,
    });

    const text = (file: string) =>
      existsSync(join(root, file))
        ? readFileSync(join(root, file), 'utf8')
        : null;

    assert.equal(text(FILE), expected);
    assert.equal(text(CONFLICTED), markers);
    assert.equal(text(UNTOUCHED), 'uncommitted\n');
    const {checkouts} = await conflictState([root]);
    assert.deepEqual(
      checkouts[0]!.files.map(f => f.path),
      [CONFLICTED],
    );

    assert.equal(
      git(root, 'diff', '--name-only', '--', UNTOUCHED).trim(),
      UNTOUCHED,
    );
  });
