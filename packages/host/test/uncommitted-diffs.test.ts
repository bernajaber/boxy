import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';

import {GitLocks} from '../src/git/git-locks.ts';
import {editsIn, type OtherThread} from '../src/git/thread-commit.ts';
import {LocalThreadGit} from '../src/git/thread-git/local.ts';

const BASE = 'one\ntwo\nthree\n';

/** A repository with these files committed as BASE and then left on disk as given. */
function repo(files: Record<string, string>): string {
  const root = join(
    realpathSync(mkdtempSync(join(tmpdir(), 'loop-uncommitted-'))),
    'app',
  );

  mkdirSync(join(root, 'sub'), {recursive: true});
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {cwd: root},
    );

  for (const rel of Object.keys(files)) writeFileSync(join(root, rel), BASE);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'init');
  for (const [rel, text] of Object.entries(files))
    writeFileSync(join(root, rel), text);

  return root;
}

let seq = 0;

/** The events of one successful edit_file call. */
function edit(path: string, from: string, to: string): CoreEvent[] {
  const callId = `c${seq}`;
  const base = {sessionId: 's', callId};

  return [
    {
      ...base,
      seq: seq++,
      type: 'tool.started',
      tool: 'edit_file',
      input: {path, old_string: from, new_string: to},
    },
    {...base, seq: seq++, type: 'tool.finished', ok: true, summary: ''},
  ];
}

function threadGit(
  root: string,
  events: CoreEvent[],
  others: () => OtherThread[] | Promise<OtherThread[]>,
) {
  return new LocalThreadGit({
    folders: [{name: 'app', path: root}],
    events: () => events,
    others,
    locks: new GitLocks(),
  });
}

const other = (events: CoreEvent[]): OtherThread => ({
  id: 't2',
  title: 'Other',
  edits: editsIn(events),
});

test("only the thread's own part shows in files another thread edited, whatever path each used", async () => {
  const root = repo({
    'a.txt': 'ONE\ntwo\n3\n',
    'sub/b.txt': 'ONE\ntwo\n3\n',
    'mine.txt': 'ONE\ntwo\nthree\n',
    // Changed by hand as well, so it isn't what the thread's edits give, but no other thread touched it.
    'hand.txt': 'ONE\ntwo\nby hand\n',
  });

  const paths = ['a.txt', 'app/sub/b.txt', 'mine.txt', 'hand.txt'];
  const mine = paths.flatMap(path => edit(path, 'one', 'ONE'));
  const theirs = [
    ...edit(join(root, 'a.txt'), 'three', '3'),
    ...edit('sub/../sub/b.txt', 'three', '3'),
    ...edit('/elsewhere/hand.txt', 'three', 'by hand'),
  ];

  let reads = 0;
  const git = threadGit(root, mine, () => (reads++, [other(theirs)]));
  const own = 'ONE\ntwo\nthree\n';
  const counts = {original: BASE, additions: 1, deletions: 1};

  assert.deepEqual(await git.diffs(paths), [
    {...counts, modified: own, othersExcluded: true},
    {...counts, modified: own, othersExcluded: true},
    {...counts, modified: own},
    {
      ...counts,
      modified: 'ONE\ntwo\nby hand\n',
      additions: 2,
      deletions: 2,
    },
  ]);

  assert.equal(reads, 1, 'other threads are read once for all the files');
});

test("other threads aren't read when the thread's own edits explain every file", async () => {
  const root = repo({'a.txt': 'ONE\ntwo\nthree\n', 'b.txt': 'b\n'});
  const git = threadGit(root, edit('a.txt', 'one', 'ONE'), () =>
    assert.fail('read other threads'),
  );

  const [a, b] = await git.diffs(['a.txt', 'b.txt']);
  assert.equal(a && 'modified' in a && a.modified, 'ONE\ntwo\nthree\n');
  // Not edited by the thread, so there's no part of it to tell apart.
  assert.equal(b && 'modified' in b && b.modified, 'b\n');
});

test('an edit that finishes while the diffs load counts for the files after it', async () => {
  const names = Array.from({length: 40}, (_, i) => `f${i}.txt`);
  const root = repo(Object.fromEntries(names.map(n => [n, 'ONE\ntwo\n3\n'])));

  const last = names.at(-1)!;
  const events = edit('f0.txt', 'one', 'ONE');
  const theirs = names.flatMap(n => edit(n, 'three', '3'));
  // The first file asks for the others; the running turn's next call finishes meanwhile.
  const git = threadGit(root, events, () => {
    events.push(...edit(last, 'one', 'ONE'));

    return [other(theirs)];
  });

  const diffs = await git.diffs(names);
  const shown = diffs.map(d => ('error' in d ? d.error : d.modified));
  assert.equal(shown[0], 'ONE\ntwo\nthree\n');
  assert.equal(shown.at(-1), 'ONE\ntwo\nthree\n');
  assert.equal(shown[1], 'ONE\ntwo\n3\n');
});
