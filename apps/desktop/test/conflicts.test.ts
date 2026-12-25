import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  abortConflicts,
  checkoutId,
  conflictState,
  finishConflicts,
  resolveConflict,
} from '@n8n-werk/host';

import {
  choose,
  countConflicts,
  parseConflicts,
} from '../src/renderer/src/features/conflicts/markers.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** A repository on `feat` mid-merge of `main`, with a.txt conflicting and gone.txt deleted on main but changed here. */
function conflicted() {
  const root = path.join(
    realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-cf-'))),
    'app',
  );

  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  sh(root, 'config', 'core.autocrlf', 'false');
  sh(root, 'config', 'user.email', 't@t');
  sh(root, 'config', 'user.name', 't');

  const commit = (file: string, text: string) => {
    writeFileSync(path.join(root, file), text);
    sh(root, 'add', '.');
    sh(root, 'commit', '-qm', file);
  };

  commit('a.txt', 'top\none\nbottom\n');
  commit('gone.txt', 'x\n');
  sh(root, 'checkout', '-qb', 'feat');
  commit('a.txt', 'top\nmine\nbottom\n');
  commit('gone.txt', 'changed\n');
  sh(root, 'checkout', '-q', 'main');
  commit('a.txt', 'top\ntheirs\nbottom\n');
  sh(root, 'rm', '-q', 'gone.txt');
  sh(root, 'commit', '-qm', 'rm');
  sh(root, 'checkout', '-q', 'feat');

  try {
    sh(root, 'merge', 'main');
  } catch {
    // Conflicts, as intended.
  }

  return root;
}

test('conflict markers parse into blocks, and a choice replaces just that block', () => {
  const text =
    'a\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> main\nb\n<<<<<<< HEAD\nx\n||||||| base\no\n=======\ny\n>>>>>>> main\n';

  const segments = parseConflicts(text);
  assert.equal(segments.length, 4);
  assert.deepEqual(
    segments.map(s => s.kind),
    ['text', 'conflict', 'text', 'conflict'],
  );

  const second = segments[3];
  assert.ok(second?.kind === 'conflict');
  assert.equal(second.base, 'o\n');
  assert.equal(second.theirsLabel, 'main');
  assert.equal(
    segments.map(s => (s.kind === 'text' ? s.text : s.raw)).join(''),
    text,
    'nothing is lost',
  );

  const once = choose(text, 0, 'theirs');
  assert.equal(countConflicts(once), 1);
  assert.ok(once.startsWith('a\ntheirs\nb\n<<<<<<< HEAD\n'));
  assert.equal(choose(once, 0, 'both'), 'a\ntheirs\nb\nx\ny\n');
  assert.equal(
    countConflicts('<<<<<<< HEAD\nunclosed\n'),
    0,
    "markers that don't close are plain text",
  );
});

test('conflicts are listed, resolved file by file, and the merge is committed once none are left', async () => {
  const root = conflicted();
  const state = await conflictState([root]);
  assert.equal(state.checkouts.length, 1);
  const [c] = state.checkouts;
  assert.equal(c!.operation, 'merge');
  const files = new Map(c!.files.map(f => [f.path, f]));
  assert.equal(files.get('a.txt')?.deletedBy, null);
  assert.match(
    files.get('a.txt')?.text ?? '',
    /<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> main/,
  );

  assert.equal(files.get('gone.txt')?.deletedBy, 'theirs');

  await assert.rejects(finishConflicts([root]), /2 files still have conflicts/);
  await assert.rejects(
    resolveConflict(['/elsewhere'], {
      checkout: checkoutId(root),
      path: 'a.txt',
      resolution: {kind: 'mine'},
    }),
    /isn't part/,
  );

  await assert.rejects(
    resolveConflict([root], {
      checkout: checkoutId(root),
      path: '../x.txt',
      resolution: {kind: 'text', text: ''},
    }),
    /no longer has conflicts/,
    'only files git lists as conflicted are written',
  );

  const merged = choose(files.get('a.txt')!.text!, 0, 'both');
  await resolveConflict([root], {
    checkout: checkoutId(root),
    path: 'a.txt',
    resolution: {kind: 'text', text: merged},
  });

  // Main deleted it; taking theirs deletes it here too.
  await resolveConflict([root], {
    checkout: checkoutId(root),
    path: 'gone.txt',
    resolution: {kind: 'theirs'},
  });

  assert.ok(!existsSync(path.join(root, 'gone.txt')));
  assert.equal((await conflictState([root])).checkouts[0]?.files.length, 0);

  await finishConflicts([root]);
  assert.deepEqual(await conflictState([root]), {checkouts: []});
  assert.equal(
    readFileSync(path.join(root, 'a.txt'), 'utf8'),
    'top\nmine\ntheirs\nbottom\n',
  );

  assert.equal(
    sh(root, 'rev-list', '--count', '--merges', 'HEAD'),
    '1',
    'the merge is committed',
  );
});

test("a file that isn't UTF-8 can only be resolved to one side, which keeps its characters", async () => {
  const root = conflicted();
  await abortConflicts([root]);

  const write = (text: string) => {
    writeFileSync(path.join(root, 'old.txt'), Buffer.from(text, 'latin1'));
    sh(root, 'add', 'old.txt');
    sh(root, 'commit', '-qm', 'old.txt');
  };

  sh(root, 'checkout', '-q', 'main');
  // Windows-1252 for ñ“”: three bytes that decode to one replacement character, which takes three bytes too.
  write('\xf1\x93\x94\ntheirs\n');
  sh(root, 'checkout', '-q', 'feat');
  write('\xf1\x93\x94\nmine\n');
  assert.throws(() => sh(root, 'merge', 'main'));

  const files = (await conflictState([root])).checkouts[0]!.files;
  assert.equal(files.find(f => f.path === 'old.txt')?.text, null);
  assert.match(files.find(f => f.path === 'a.txt')?.text ?? '', /<<<<<<</);

  await resolveConflict([root], {
    checkout: checkoutId(root),
    path: 'old.txt',
    resolution: {kind: 'theirs'},
  });

  assert.equal(
    readFileSync(path.join(root, 'old.txt'), 'latin1'),
    '\xf1\x93\x94\ntheirs\n',
  );
});

test('aborting puts the checkout back as it was before the merge', async () => {
  const root = conflicted();
  const before = sh(root, 'rev-parse', 'HEAD');
  await abortConflicts([root]);
  assert.deepEqual(await conflictState([root]), {checkouts: []});
  assert.equal(sh(root, 'rev-parse', 'HEAD'), before);
  assert.equal(
    readFileSync(path.join(root, 'a.txt'), 'utf8'),
    'top\nmine\nbottom\n',
  );
});

test('in a rebase, mine is the branch being rebased', async () => {
  const root = conflicted();
  await abortConflicts([root]);

  try {
    sh(root, 'rebase', 'main');
  } catch {
    // Conflicts, as intended.
  }

  const [c] = (await conflictState([root])).checkouts;
  assert.equal(c?.operation, 'rebase');
  await resolveConflict([root], {
    checkout: checkoutId(root),
    path: 'a.txt',
    resolution: {kind: 'mine'},
  });

  assert.equal(
    readFileSync(path.join(root, 'a.txt'), 'utf8'),
    'top\nmine\nbottom\n',
  );
});
