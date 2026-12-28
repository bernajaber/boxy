import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {GitLocks} from '../src/git/git-locks.ts';
import {
  commitFiles,
  discardFiles,
  discardUnstaged,
  editsIn,
  forkAndHeadBatch,
  headTexts,
  otherStaged,
  othersOnly,
  ownVersion,
  plan,
  sharedFiles,
  stageFiles,
  threadEdits,
} from '../src/git/thread-commit.ts';
import {LocalThreadGit} from '../src/git/thread-git/local.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

function repo() {
  const root = path.join(
    realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-commit-'))),
    'app',
  );

  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  sh(root, 'config', 'user.email', 't@t');
  sh(root, 'config', 'user.name', 't');
  writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(path.join(root, 'b.txt'), 'b\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'init');

  return {root, folders: [{name: 'app', path: root}]};
}

/** The plan's one folder and its files. */
function only(planned: ReturnType<typeof plan>) {
  assert.equal(planned.size, 1);

  return [...planned][0]!;
}

let seq = 0;

/** The events of a thread that edited files with edit_file, applying each edit to disk as the agent would. */
function edits(
  root: string,
  list: {path: string; old: string; new: string}[],
): CoreEvent[] {
  const events: CoreEvent[] = [];

  for (const e of list) {
    const file = path.join(root, e.path);
    writeFileSync(file, readFileSync(file, 'utf8').replace(e.old, e.new));
    const callId = `c${seq++}`;
    const base = {sessionId: 's', seq: seq++};
    events.push({
      ...base,
      type: 'tool.started',
      callId,
      tool: 'edit_file',
      input: {path: e.path, old_string: e.old, new_string: e.new},
    });

    events.push({
      ...base,
      type: 'tool.finished',
      callId,
      ok: true,
      summary: '',
    });
  }

  return events;
}

test('own version replays edits on HEAD and skips ones already committed', () => {
  const e = (o: string, n: string) => ({
    kind: 'edit' as const,
    old: o,
    new: n,
    all: false,
  });

  assert.equal(ownVersion('a\nb\n', [e('a', 'A')]), 'A\nb\n');
  assert.equal(ownVersion('A\nb\n', [e('a', 'A'), e('b', 'B')]), 'A\nB\n');
  assert.equal(ownVersion('a\n', [e('x', 'y')]), null);
  assert.equal(ownVersion('a\n', [{kind: 'write'}]), null);
  // Edited twice: HEAD holds only the second edit's result, so the first one's text is nowhere.
  assert.equal(ownVersion('c\nb\n', [e('a', 'x'), e('x', 'c')]), 'c\nb\n');
  assert.equal(ownVersion('[C]\n', [e('a', '[b]'), e('b', 'C')]), '[C]\n');
  // Not yet committed, the chain still replays in order.
  assert.equal(ownVersion('a\nb\n', [e('a', 'x'), e('x', 'c')]), 'c\nb\n');
});

test('own version skips a committed addition that a later edit corrected', () => {
  const e = (o: string, n: string) => ({
    kind: 'edit' as const,
    old: o,
    new: n,
    all: false,
  });

  // The addition keeps the line it was put after, so that line is still in HEAD to match again.
  const add = e('start\n', 'start\nlocal()\n  .take()\n');
  const fix = e('local()\n', 'local\n');
  const again = e('local\n', 'local?\n');
  const added = 'start\nlocal\n  .take()\nend\n';
  const addedAgain = 'start\nlocal?\n  .take()\nend\n';

  assert.equal(ownVersion(added, [add, fix]), added);
  assert.equal(ownVersion(addedAgain, [add, fix, again]), addedAgain);
  // Committed between the two corrections: only the last one is left to make.
  assert.equal(ownVersion(added, [add, fix, again]), addedAgain);
  // Not committed yet, it's added once.
  assert.equal(ownVersion('start\nend\n', [add, fix]), added);
  // The later edit replaced all of the addition, and more around it.
  assert.equal(
    ownVersion('start\nnew\nend\n', [
      e('start\n', 'start\nold\n'),
      e('start\nold\nend\n', 'start\nnew\nend\n'),
    ]),
    'start\nnew\nend\n',
  );
});

test("a shared file commits only this thread's edits, leaving the other's unstaged", async () => {
  const {root, folders} = repo();
  const mine = edits(root, [
    {path: 'a.txt', old: 'one', new: 'ONE'},
    {path: 'b.txt', old: 'b', new: 'B'},
  ]);

  const theirs = edits(root, [{path: 'a.txt', old: 'three', new: 'THREE'}]);
  const paths = [...threadEdits(folders, mine).keys()].map(p =>
    path.relative(root, p),
  );

  assert.deepEqual(paths, ['a.txt', 'b.txt']);

  const shared = await sharedFiles(folders, paths, mine, [
    {id: 't2', title: 'Other', edits: editsIn(theirs)},
  ]);

  assert.deepEqual(
    shared.map(s => [s.path, s.separable, s.threads[0]!.title]),
    [['a.txt', true, 'Other']],
  );

  // Something the user staged on their own stays out of the commit, and staged.
  writeFileSync(path.join(root, 'c.txt'), 'c\n');
  sh(root, 'add', 'c.txt');

  const [r, files] = only(plan(folders, paths, shared, 'own'));
  assert.ok(await commitFiles(r, files, 'mine', sh(r, 'rev-parse', 'HEAD')));
  assert.equal(sh(root, 'show', 'HEAD:a.txt'), 'ONE\ntwo\nthree');
  assert.equal(sh(root, 'show', 'HEAD:b.txt'), 'B');
  // `sh` trims, so a.txt's leading space (unstaged) is gone; c.txt is still staged.
  assert.equal(sh(root, 'status', '--porcelain'), 'M a.txt\nA  c.txt');
  assert.equal(sh(root, 'diff', '--cached', '--name-only'), 'c.txt');
  assert.equal(
    readFileSync(path.join(root, 'a.txt'), 'utf8'),
    'ONE\ntwo\nTHREE\n',
  );
});

test("a shared file with changes no thread's edits explain is committed whole, not split", async () => {
  const {root, folders} = repo();
  const first = edits(root, [{path: 'a.txt', old: 'one', new: 'ONE'}]);
  const others = [
    {
      id: 't2',
      title: 'Other',
      edits: editsIn(edits(root, [{path: 'a.txt', old: 'three', new: '3'}])),
    },
  ];

  // An edit the thread made that its history, as read, doesn't have, like a formatter's or one not loaded yet.
  const file = path.join(root, 'a.txt');
  writeFileSync(file, readFileSync(file, 'utf8').replace('two', 'TWO'));

  const shared = await sharedFiles(folders, ['a.txt'], first, others);
  assert.deepEqual(
    shared.map(s => [s.path, s.separable]),
    [['a.txt', false]],
  );

  const [r, files] = only(plan(folders, ['a.txt'], shared, 'own'));
  await commitFiles(r, files, 'whole', sh(r, 'rev-parse', 'HEAD'));
  assert.equal(sh(root, 'show', 'HEAD:a.txt'), 'ONE\nTWO\n3');
});

test("a file left with only another thread's changes is no longer this thread's", async () => {
  const {root, folders} = repo();
  const mine = edits(root, [{path: 'a.txt', old: 'one', new: 'ONE'}]);
  const others = [
    {
      id: 't2',
      title: 'Other',
      edits: editsIn(edits(root, [{path: 'a.txt', old: 'three', new: '3'}])),
    },
  ];

  const left = () => othersOnly(folders, ['a.txt'], mine, () => others);
  assert.equal((await left()).size, 0, "its own edit isn't committed yet");

  const [r, files] = only(
    plan(
      folders,
      ['a.txt'],
      await sharedFiles(folders, ['a.txt'], mine, others),
      'own',
    ),
  );

  await commitFiles(r, files, 'mine', sh(r, 'rev-parse', 'HEAD'));
  assert.deepEqual([...(await left())], ['a.txt']);
  assert.equal(
    (await othersOnly(folders, ['a.txt'], mine, () => [])).size,
    0,
    'nobody else edited it',
  );
});

test('a file the thread edited twice is handed over once its final edit is committed', async () => {
  const {root, folders} = repo();
  const mine = edits(root, [
    {path: 'a.txt', old: 'one', new: 'One'},
    {path: 'a.txt', old: 'One', new: 'ONE'},
  ]);

  sh(root, 'commit', '-qam', 'mine');
  const others = [
    {
      id: 't2',
      title: 'Other',
      edits: editsIn(edits(root, [{path: 'a.txt', old: 'three', new: '3'}])),
    },
  ];

  assert.deepEqual(
    [...(await othersOnly(folders, ['a.txt'], mine, () => others))],
    ['a.txt'],
  );
});

test('skip leaves shared files out, all takes everything in them', async () => {
  const {root, folders} = repo();
  const mine = edits(root, [
    {path: 'a.txt', old: 'one', new: 'ONE'},
    {path: 'b.txt', old: 'b', new: 'B'},
  ]);

  const others = [
    {
      id: 't2',
      title: 'Other',
      edits: editsIn(edits(root, [{path: 'a.txt', old: 'three', new: '3'}])),
    },
  ];

  const paths = ['a.txt', 'b.txt'];

  const [r, skip] = only(
    plan(
      folders,
      paths,
      await sharedFiles(folders, paths, mine, others),
      'skip',
    ),
  );

  assert.deepEqual(
    skip.map(f => f.rel),
    ['b.txt'],
  );

  await commitFiles(r, skip, 'skip', sh(r, 'rev-parse', 'HEAD'));
  const [, all] = only(
    plan(
      folders,
      paths,
      await sharedFiles(folders, paths, mine, others),
      'all',
    ),
  );

  await commitFiles(r, all, 'all', sh(r, 'rev-parse', 'HEAD'));
  assert.equal(sh(root, 'show', 'HEAD:a.txt'), 'ONE\ntwo\n3');
});

test("staging for the agent stages only this thread's part, and reports, keeps or unstages what was staged before", async () => {
  const {root, folders} = repo();
  const mine = edits(root, [{path: 'a.txt', old: 'one', new: 'ONE'}]);
  const others = [
    {
      id: 't2',
      title: 'Other',
      edits: editsIn(edits(root, [{path: 'a.txt', old: 'two', new: '2'}])),
    },
  ];

  const [r, files] = only(
    plan(
      folders,
      ['a.txt'],
      await sharedFiles(folders, ['a.txt'], mine, others),
      'own',
    ),
  );

  writeFileSync(path.join(root, 'c.txt'), 'c\n');
  sh(root, 'add', 'c.txt');
  assert.deepEqual(await otherStaged(r, files), ['c.txt']);

  assert.deepEqual(await stageFiles(r, files, 'include'), ['a.txt', 'c.txt']);
  assert.equal(sh(root, 'show', ':a.txt'), 'ONE\ntwo\nthree');

  assert.deepEqual(await stageFiles(r, files, 'unstage'), ['a.txt']);
  assert.equal(sh(root, 'diff', '--cached', '--name-only'), 'a.txt');
  assert.equal(
    readFileSync(path.join(root, 'c.txt'), 'utf8'),
    'c\n',
    'unstaging keeps the file on disk',
  );
});

/**
 * A repository whose project is `prefix` below its top ('' for the top itself), with a tracked file whose name has a
 * space and a tracked executable, each changed by this thread and by another one.
 */
async function sharedInFolder(prefix: '' | 'pkg/') {
  const top = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-top-')));
  execFileSync('git', ['init', '-q', '-b', 'main', top]);
  sh(top, 'config', 'user.email', 't@t');
  sh(top, 'config', 'user.name', 't');
  const root = path.join(top, prefix);
  mkdirSync(path.join(root, 'src'), {recursive: true});
  writeFileSync(path.join(root, 'src', 'my file.ts'), 'one\ntwo\nthree\n');
  writeFileSync(path.join(root, 'src', 'run.sh'), 'a\nb\nc\n');
  chmodSync(path.join(root, 'src', 'run.sh'), 0o755);
  sh(top, 'add', '.');
  // Recorded as executable even where git ignores the bit on disk.
  sh(top, 'add', '--chmod=+x', `${prefix}src/run.sh`);
  sh(top, 'commit', '-qm', 'init');

  const folders = [{name: 'pkg', path: root}];
  const paths = ['src/my file.ts', 'src/run.sh'];
  const mine = edits(root, [
    {path: 'src/my file.ts', old: 'one', new: 'ONE'},
    {path: 'src/run.sh', old: 'a', new: 'A'},
  ]);

  const others = [
    {
      id: 't2',
      title: 'Other',
      edits: editsIn(
        edits(root, [
          {path: 'src/my file.ts', old: 'three', new: '3'},
          {path: 'src/run.sh', old: 'c', new: 'C'},
        ]),
      ),
    },
  ];

  const [r, files] = only(
    plan(
      folders,
      paths,
      await sharedFiles(folders, paths, mine, others),
      'own',
    ),
  );

  assert.deepEqual(
    files.map(f => f.content),
    ['ONE\ntwo\nthree\n', 'A\nb\nc\n'],
    'only part of each file is planned',
  );

  return {top, root, r, files};
}

async function commitsOwnPartIn(prefix: '' | 'pkg/') {
  const {top, root, r, files} = await sharedInFolder(prefix);
  const name = `${prefix}src/my file.ts`;
  const script = `${prefix}src/run.sh`;

  assert.ok(await commitFiles(r, files, 'mine', sh(r, 'rev-parse', 'HEAD')));
  assert.deepEqual(
    sh(top, 'diff-tree', '-r', '-z', '--name-only', 'HEAD~', 'HEAD')
      .split('\0')
      .filter(Boolean),
    [name, script],
    'the commit changes the real paths and nothing else',
  );

  assert.equal(sh(top, 'show', `HEAD:${name}`), 'ONE\ntwo\nthree');
  assert.equal(sh(top, 'show', `HEAD:${script}`), 'A\nb\nc');
  assert.match(sh(top, 'ls-tree', 'HEAD', '--', script), /^100755 /);
  assert.equal(
    sh(top, 'diff', '--cached', '--name-only'),
    '',
    'nothing is left staged',
  );

  // The other thread's part is still on disk, uncommitted.
  assert.equal(
    readFileSync(path.join(root, 'src', 'my file.ts'), 'utf8'),
    'ONE\ntwo\n3\n',
  );

  assert.equal(
    readFileSync(path.join(root, 'src', 'run.sh'), 'utf8'),
    'A\nb\nC\n',
  );

  assert.deepEqual(
    sh(top, 'diff', '--name-only', '-z').split('\0').filter(Boolean),
    [name, script],
  );
}

test("committing part of a shared file at the repository's top changes only that file", async () => {
  await commitsOwnPartIn('');
});

test('committing part of a shared file in a folder below the repository top changes the real path', async () => {
  await commitsOwnPartIn('pkg/');
});

test('staging part of a shared file for the agent in a folder below the repository top stages the real path', async () => {
  const {top, r, files} = await sharedInFolder('pkg/');

  assert.deepEqual(await stageFiles(r, files, 'unstage'), [
    'src/my file.ts',
    'src/run.sh',
  ]);

  assert.deepEqual(
    sh(top, 'diff', '--cached', '--name-only', '-z')
      .split('\0')
      .filter(Boolean),
    ['pkg/src/my file.ts', 'pkg/src/run.sh'],
  );

  assert.equal(sh(top, 'show', ':pkg/src/my file.ts'), 'ONE\ntwo\nthree');
  assert.match(sh(top, 'ls-files', '-s', '--', 'pkg/src/run.sh'), /^100755 /);
});

test('HEAD texts come back for every file git has, in folders at or below the repository root', async () => {
  const {root} = repo();
  // Multi-byte text first: a parser counting characters instead of bytes would garble the files after it.
  writeFileSync(path.join(root, 'with space.txt'), 'héllo ✓\n');
  writeFileSync(path.join(root, 'empty.txt'), '');
  mkdirSync(path.join(root, 'sub'));
  writeFileSync(path.join(root, 'sub', 'c.txt'), 'c\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-qm', 'more');
  writeFileSync(path.join(root, 'a.txt'), 'changed on disk\n');
  const plain = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-plain-')));
  const at = (folder: string, name: string) => ({
    root: folder,
    absolute: path.join(folder, name),
  });

  const got = await headTexts([
    at(root, 'with space.txt'),
    at(root, 'a.txt'),
    at(root, 'empty.txt'),
    at(root, 'new.txt'),
    at(path.join(root, 'sub'), 'c.txt'),
    at(plain, 'x.txt'),
  ]);

  assert.deepEqual(
    Object.fromEntries(
      [...got].map(([file, text]) => [path.relative(root, file), text]),
    ),
    {
      'with space.txt': 'héllo ✓\n',
      'a.txt': 'one\ntwo\nthree\n',
      'empty.txt': '',
      'sub/c.txt': 'c\n',
    },
    'new files and folders outside git are left out',
  );
});

test('discardFiles restores tracked files, deleted ones included, and deletes new ones', async () => {
  const {root} = repo();
  writeFileSync(path.join(root, 'a.txt'), 'changed\n');
  unlinkSync(path.join(root, 'b.txt'));
  writeFileSync(path.join(root, 'new.txt'), 'new\n');
  writeFileSync(path.join(root, 'staged.txt'), 'staged\n');
  sh(root, 'add', 'staged.txt');

  await discardFiles(root, ['a.txt', 'b.txt', 'new.txt', 'staged.txt']);

  assert.equal(
    readFileSync(path.join(root, 'a.txt'), 'utf8'),
    'one\ntwo\nthree\n',
  );

  assert.equal(readFileSync(path.join(root, 'b.txt'), 'utf8'), 'b\n');
  assert.equal(existsSync(path.join(root, 'new.txt')), false);
  assert.equal(existsSync(path.join(root, 'staged.txt')), false);
  assert.equal(sh(root, 'status', '--porcelain'), '');
});

test("discarding skips a file another thread changed too, and still discards the thread's own", async () => {
  const {root, folders} = repo();
  const mine = edits(root, [
    {path: 'a.txt', old: 'one', new: 'ONE'},
    {path: 'b.txt', old: 'b', new: 'B'},
  ]);

  const theirs = edits(root, [{path: 'a.txt', old: 'three', new: 'THREE'}]);
  const thread = new LocalThreadGit({
    folders,
    events: () => mine,
    others: () => [{id: 't2', title: 'Other', edits: editsIn(theirs)}],
    locks: new GitLocks(),
  });

  assert.deepEqual(await thread.discard(['a.txt', 'b.txt']), ['a.txt']);
  assert.equal(
    readFileSync(path.join(root, 'a.txt'), 'utf8'),
    'ONE\ntwo\nTHREE\n',
  );

  assert.equal(readFileSync(path.join(root, 'b.txt'), 'utf8'), 'b\n');
});

test('editsIn reads fileEdits recorded on tool.finished (run_script)', () => {
  const events: CoreEvent[] = [
    {
      sessionId: 's',
      seq: ++seq,
      type: 'tool.started',
      callId: 'script-1',
      tool: 'run_script',
      input: {title: 'edit', code: '...'},
    },
    {
      sessionId: 's',
      seq: ++seq,
      type: 'tool.finished',
      callId: 'script-1',
      ok: true,
      summary: 'edit (2 calls, 5ms)',
      fileEdits: [
        {kind: 'edit', path: 'a.txt', oldString: 'one', newString: 'ONE'},
        {kind: 'write', path: 'c.txt', lines: 3},
      ],
    },
  ];

  assert.deepEqual(editsIn(events), [
    {
      path: 'a.txt',
      edits: [{kind: 'edit', old: 'one', new: 'ONE', all: false}],
    },
    {path: 'c.txt', edits: [{kind: 'write'}]},
  ]);
});

test('discardUnstaged preserves tracked files staged for removal with git rm --cached', async () => {
  const {root: r} = repo();
  writeFileSync(path.join(r, 'keep.txt'), 'tracked content\n');
  writeFileSync(path.join(r, 'indexed.txt'), 'v1\n');
  sh(r, 'add', 'keep.txt', 'indexed.txt');
  sh(r, 'commit', '-q', '-m', 'init');

  // Stage removal of keep.txt while keeping it on disk; modify indexed.txt; create a genuinely untracked file.
  sh(r, 'rm', '--cached', '-q', 'keep.txt');
  writeFileSync(path.join(r, 'indexed.txt'), 'v2\n');
  writeFileSync(path.join(r, 'untracked.txt'), 'temp\n');

  await discardUnstaged(r, ['keep.txt', 'indexed.txt', 'untracked.txt']);

  assert.equal(
    readFileSync(path.join(r, 'keep.txt'), 'utf8'),
    'tracked content\n',
    'file staged for removal with git rm --cached must not be deleted from disk',
  );

  assert.equal(
    readFileSync(path.join(r, 'indexed.txt'), 'utf8'),
    'v1\n',
    'indexed file reverts to its staged version',
  );

  assert.equal(
    existsSync(path.join(r, 'untracked.txt')),
    false,
    'genuinely untracked file is deleted',
  );
});

test('stageFiles unstages non-ASCII and special filenames without leaking them into the index', async () => {
  const {root: r} = repo();
  const special = ['café.txt', 'note [1].txt'];
  writeFileSync(path.join(r, 'a.txt'), 'v1\n');
  for (const name of special) writeFileSync(path.join(r, name), 'v1\n');
  sh(r, 'add', 'a.txt', ...special);
  sh(r, 'commit', '-q', '-m', 'init');

  writeFileSync(path.join(r, 'a.txt'), 'v2\n');
  for (const name of special) writeFileSync(path.join(r, name), 'v2\n');
  sh(r, 'add', ...special);

  const files = [{path: 'a.txt', rel: 'a.txt', content: 'v2\n'}];
  assert.deepEqual((await otherStaged(r, files)).sort(), [...special].sort());

  const staged = await stageFiles(r, files, 'unstage');
  assert.deepEqual(staged, ['a.txt']);

  const cached = sh(r, 'diff', '--cached', '--name-only', '-z')
    .split('\0')
    .filter(Boolean);

  assert.deepEqual(cached, ['a.txt']);
});

test('forkAndHeadBatch batches text diffs, skips binary blob decoding, and isolates newline paths', async () => {
  const {root: r} = repo();
  writeFileSync(path.join(r, 'keep.txt'), 'line1\nline2\n');
  writeFileSync(path.join(r, 'drop.txt'), 'gone\n');
  writeFileSync(
    path.join(r, 'img.bin'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
  );

  sh(r, 'add', '.');
  sh(r, 'commit', '-q', '-m', 'base');

  sh(r, 'checkout', '-q', '-b', 'feat');
  writeFileSync(path.join(r, 'keep.txt'), 'line1\nline2-edited\nline3\n');
  unlinkSync(path.join(r, 'drop.txt'));
  writeFileSync(path.join(r, 'added.txt'), 'fresh\n');
  writeFileSync(
    path.join(r, 'img.bin'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 8, 7, 6]),
  );

  sh(r, 'add', '-A');
  sh(r, 'commit', '-q', '-m', 'feat changes');

  const keepAbs = path.join(r, 'keep.txt');
  const dropAbs = path.join(r, 'drop.txt');
  const addedAbs = path.join(r, 'added.txt');
  const binAbs = path.join(r, 'img.bin');
  const badAbs = path.join(r, 'bad\nname.txt');

  const results = await forkAndHeadBatch(
    [keepAbs, dropAbs, addedAbs, binAbs, badAbs].map(absolute => ({
      root: r,
      absolute,
    })),
    'main',
    'HEAD',
  );

  const keep = results.get(keepAbs);
  assert.ok(keep && !('error' in keep));
  assert.equal(keep.original, 'line1\nline2\n');
  assert.equal(keep.modified, 'line1\nline2-edited\nline3\n');
  assert.equal(keep.additions, 2);
  assert.equal(keep.deletions, 1);

  const drop = results.get(dropAbs);
  assert.ok(drop && !('error' in drop));
  assert.equal(drop.original, 'gone\n');
  assert.equal(drop.modified, '');
  assert.equal(drop.deletions, 1);

  const added = results.get(addedAbs);
  assert.ok(added && !('error' in added));
  assert.equal(added.original, '');
  assert.equal(added.modified, 'fresh\n');
  assert.equal(added.additions, 1);

  const bin = results.get(binAbs);
  assert.ok(bin && !('error' in bin));
  assert.equal(bin.binary, true);
  assert.equal(bin.original, '');
  assert.equal(bin.modified, '');

  const bad = results.get(badAbs);
  assert.ok(bad && 'error' in bad);
  assert.match(bad.error, /newline/i);
});
