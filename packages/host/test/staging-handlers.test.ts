import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {invokes} from '@n8n-werk/protocol/host-api/ipc';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** A project over a repository holding a.txt and b.txt, with one thread. */
async function setup() {
  const base = mkdtempSync(join(tmpdir(), 'loop-staging-'));
  const app = join(base, 'app');
  mkdirSync(app);
  sh(app, 'init', '-q', '-b', 'main');
  sh(app, 'config', 'user.email', 't@t');
  sh(app, 'config', 'user.name', 't');
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(app, 'b.txt'), 'b\n');
  sh(app, 'add', '.');
  sh(app, 'commit', '-qm', 'init');

  const host = await createHost({
    env: testEnv(join(base, 'data')),
    loadCatalog: false,
  });

  const {store} = host.context;
  const project = store.createProject({
    name: 'app',
    sources: [{kind: 'folder', path: app}],
  });

  const thread = store.createThread(project.id, 't');
  store.setActive(project.id, thread.id);

  return {host, app, id: thread.id, projectId: project.id};
}

test("staging for the agent in two folders of one repository takes both folders' files as the thread's", async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'loop-staging-two-')));
  const repo = join(base, 'repo');
  const folders = ['web', 'api'].map(name => join(repo, name));

  for (const folder of folders) {
    mkdirSync(folder, {recursive: true});
    writeFileSync(join(folder, 'a.txt'), 'old\n');
  }

  writeFileSync(join(repo, 'notes.txt'), 'old\n');
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'init');

  const host = await createHost({
    env: testEnv(join(base, 'data')),
    loadCatalog: false,
  });

  t.after(async () => {
    await host.dispose(0);
    rmSync(base, {recursive: true, force: true});
  });

  const {store} = host.context;
  const project = store.createProject({
    name: 'both',
    sources: folders.map(path => ({kind: 'folder' as const, path})),
  });

  const {id} = store.createThread(project.id, 't');
  const paths = ['web/a.txt', 'api/a.txt'];
  const stage = (others?: 'include' | 'unstage') =>
    host.handlers.stageForAgent(id, paths, 'own', others);

  const index = () => sh(repo, 'diff', '--cached', '--name-only').split('\n');

  for (const folder of folders) writeFileSync(join(folder, 'a.txt'), 'new\n');
  writeFileSync(join(repo, 'notes.txt'), 'new\n');
  sh(repo, 'add', '.');

  // Only the file of neither folder is someone else's.
  assert.deepEqual(await stage(), {staged: [], otherStaged: ['notes.txt']});

  const kept = await stage('include');
  assert.deepEqual(kept.staged.sort(), ['api/a.txt', 'notes.txt', 'web/a.txt']);
  assert.deepEqual(index(), ['api/a.txt', 'notes.txt', 'web/a.txt']);

  const own = await stage('unstage');
  assert.deepEqual(own.staged.sort(), ['api/a.txt', 'web/a.txt']);
  assert.deepEqual(index(), ['api/a.txt', 'web/a.txt']);
});

test('stagePaths stages a changed file and a new one, and a deletion', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(app, 'new.txt'), 'n\n');
  sh(app, 'rm', '-q', '--cached', 'b.txt');
  const paths = ['a.txt', 'new.txt', 'b.txt'];

  await host.handlers.stagePaths(id, ['a.txt', 'new.txt']);
  const staged = await host.handlers.getStagedChanges(id, paths);

  assert.deepEqual(
    staged.map(s => [s.path, s.status, s.partial, s.lines]),
    [
      ['a.txt', 'modified', false, {additions: 1, deletions: 0}],
      ['b.txt', 'deleted', false, {additions: 0, deletions: 1}],
      ['new.txt', 'new', false, {additions: 1, deletions: 0}],
    ],
  );

  await host.dispose(0);
});

test('a partly staged file is listed as partial, and unstagePaths takes it out of the index only', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\nthree\n');
  await host.handlers.stagePaths(id, ['a.txt']);
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\nthree\nfour\n');

  const staged = await host.handlers.getStagedChanges(id, ['a.txt']);
  assert.deepEqual(
    staged.map(s => [s.path, s.partial]),
    [['a.txt', true]],
  );

  await host.handlers.unstagePaths(id, ['a.txt']);
  assert.deepEqual(await host.handlers.getStagedChanges(id, ['a.txt']), []);
  assert.match(sh(app, 'status', '--porcelain'), /^M a\.txt$/);

  await host.dispose(0);
});

test('getFileDiff with a stage shows what is staged and what is not, as git diff --cached and git diff do', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\nthree\n');
  await host.handlers.stagePaths(id, ['a.txt']);
  writeFileSync(join(app, 'a.txt'), 'one\ntwo\nthree\nfour\n');
  sh(app, 'rm', '-q', 'b.txt');
  writeFileSync(join(app, 'new.txt'), 'n\n');

  const diff = async (path: string, stage?: 'staged' | 'unstaged') => {
    const d = await host.handlers.getFileDiff(id, path, stage);

    return [d.original, d.modified, d.additions, d.deletions];
  };

  assert.deepEqual(await diff('a.txt', 'staged'), [
    'one\ntwo\n',
    'one\ntwo\nthree\n',
    1,
    0,
  ]);

  assert.deepEqual(await diff('a.txt', 'unstaged'), [
    'one\ntwo\nthree\n',
    'one\ntwo\nthree\nfour\n',
    1,
    0,
  ]);

  // Without one, it's the whole change since HEAD.
  assert.deepEqual(await diff('a.txt'), [
    'one\ntwo\n',
    'one\ntwo\nthree\nfour\n',
    2,
    0,
  ]);

  assert.deepEqual(await diff('b.txt', 'staged'), ['b\n', '', 0, 1]);
  assert.deepEqual(await diff('new.txt', 'unstaged'), ['', 'n\n', 1, 0]);
  writeFileSync(join(app, 'bin.dat'), Buffer.from([0, 1, 10]));
  assert.equal(
    (await host.handlers.getFileDiff(id, 'bin.dat', 'unstaged')).binary,
    true,
  );

  assert.equal(
    (await host.handlers.getFileDiff(id, 'a.txt')).binary,
    undefined,
  );

  await assert.rejects(
    async () => host.handlers.getFileDiff(id, '../outside.txt', 'staged'),
    /outside the project/,
  );

  await host.dispose(0);
});

test('commitStaged commits exactly what is staged and leaves the rest', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'a.txt'), 'changed\n');
  writeFileSync(join(app, 'b.txt'), 'changed\n');
  await host.handlers.stagePaths(id, ['a.txt']);

  await host.handlers.commitStaged(id, 'only a');

  assert.equal(sh(app, 'log', '-1', '--format=%s'), 'only a');
  assert.equal(sh(app, 'show', '--name-only', '--format=', 'HEAD'), 'a.txt');
  assert.match(sh(app, 'status', '--porcelain'), /^M b\.txt$/);
  assert.deepEqual(await host.handlers.getStagedChanges(id, []), []);

  await host.dispose(0);
});

test('commitStaged fails when nothing is staged, and stagePaths ignores paths outside the project', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'a.txt'), 'changed\n');

  await assert.rejects(
    async () => host.handlers.commitStaged(id, 'nothing'),
    /Nothing is staged/,
  );

  await host.handlers.stagePaths(id, ['../outside.txt']);
  assert.deepEqual(await host.handlers.getStagedChanges(id, []), []);

  await host.dispose(0);
});

test('getUnstagedChanges shows a file added with intent-to-add as new', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'intent.txt'), 'i\n');
  sh(app, 'add', '-N', 'intent.txt');

  const unstaged = await host.handlers.getUnstagedChanges(id, []);

  assert.deepEqual(
    unstaged.map(s => [s.path, s.status]),
    [['intent.txt', 'new']],
  );

  await host.dispose(0);
});

test('getUnstagedChanges lists edited, deleted and untracked files but not staged or gitignored ones', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, '.gitignore'), 'ignored.txt\n');
  writeFileSync(join(app, 'ignored.txt'), 'i\n');
  writeFileSync(join(app, 'a.txt'), 'changed\n');
  rmSync(join(app, 'b.txt'));
  writeFileSync(join(app, 'staged.txt'), 's\n');
  sh(app, 'add', 'staged.txt');
  mkdirSync(join(app, 'dir'));
  writeFileSync(join(app, 'dir', 'new.txt'), 'n\n');
  writeFileSync(join(app, 'dir', 'no-end.txt'), 'x\ny');
  writeFileSync(join(app, 'dir', 'bin.dat'), Buffer.from([0, 1, 10]));

  const unstaged = await host.handlers.getUnstagedChanges(id, []);
  const lines = (additions: number, deletions: number) => ({
    additions,
    deletions,
  });

  assert.deepEqual(unstaged.map(s => [s.path, s.status, s.lines]).sort(), [
    ['.gitignore', 'new', lines(1, 0)],
    ['a.txt', 'modified', lines(1, 2)],
    ['b.txt', 'deleted', lines(0, 1)],
    ['dir/bin.dat', 'new', null],
    ['dir/new.txt', 'new', lines(1, 0)],
    ['dir/no-end.txt', 'new', lines(2, 0)],
  ]);

  // The thread changed none of them, and they can still be discarded.
  await host.handlers.discardChanges(
    id,
    unstaged.map(s => s.path).filter(p => p !== '.gitignore'),
  );

  assert.deepEqual(
    (await host.handlers.getUnstagedChanges(id, [])).map(s => s.path),
    ['.gitignore'],
  );

  await host.dispose(0);
});

test('before a thread starts, its checkout can be listed, staged, diffed, committed and discarded', async () => {
  const {host, app, projectId} = await setup();
  const at = {projectId, worktreeId: null};
  writeFileSync(join(app, 'a.txt'), 'changed\n');
  writeFileSync(join(app, 'b.txt'), 'changed\n');

  const unstaged = await host.handlers.getUnstagedChanges(at, []);
  assert.deepEqual(unstaged.map(s => s.path).sort(), ['a.txt', 'b.txt']);

  await host.handlers.stagePaths(at, ['a.txt']);
  const staged = await host.handlers.getStagedChanges(at, []);
  assert.deepEqual(
    staged.map(s => s.path),
    ['a.txt'],
  );

  assert.equal(
    (await host.handlers.getFileDiff(at, 'a.txt', 'staged')).modified,
    'changed\n',
  );

  // Only a thread has changes of its own to show without a stage.
  await assert.rejects(
    async () => host.handlers.getFileDiff(at, 'a.txt'),
    /needs a stage/,
  );

  await host.handlers.commitStaged(at, 'no thread yet');
  assert.equal(sh(app, 'log', '-1', '--format=%s'), 'no thread yet');
  assert.equal((await host.handlers.getBranchLog(at))?.branch, 'main');

  assert.deepEqual(await host.handlers.discardChanges(at, ['b.txt']), []);
  assert.equal(sh(app, 'status', '--porcelain'), '');

  await assert.rejects(
    async () =>
      host.handlers.getStagedChanges({projectId: 'nope', worktreeId: null}, []),
    /Project not found/,
  );

  await host.dispose(0);
});

test("a remote client's branch log call, with a null base before a pull request target, reaches the handler", async () => {
  const {host, projectId} = await setup();
  const at = {projectId, worktreeId: null};

  // JSON turns the absent base into null, and the host validates what arrives.
  const args = invokes.getBranchLog.args.parse([at, null, 'release']);
  const log = await host.handlers.getBranchLog(...args);

  assert.equal(log?.branch, 'main');
  await host.dispose(0);
});

test('discarding what is not staged keeps the staged version, and deletes a file git does not know', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'a.txt'), 'staged\n');
  await host.handlers.stagePaths(id, ['a.txt']);
  writeFileSync(join(app, 'a.txt'), 'staged\nthen more\n');
  writeFileSync(join(app, 'new.txt'), 'n\n');

  await host.handlers.discardChanges(id, ['a.txt', 'new.txt'], 'unstaged');

  assert.equal(readFileSync(join(app, 'a.txt'), 'utf8'), 'staged\n');
  assert.equal(existsSync(join(app, 'new.txt')), false);
  assert.equal(sh(app, 'status', '--porcelain'), 'M  a.txt');

  await host.dispose(0);
});

test('staging and unstaging take names literally: [id].tsx leaves i.tsx alone', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, '[id].tsx'), 'x\n');
  writeFileSync(join(app, 'i.tsx'), 'y\n');

  await host.handlers.stagePaths(id, ['[id].tsx']);
  assert.equal(sh(app, 'diff', '--cached', '--name-only'), '[id].tsx');

  sh(app, 'add', 'i.tsx');
  await host.handlers.unstagePaths(id, ['[id].tsx']);
  assert.equal(sh(app, 'diff', '--cached', '--name-only'), 'i.tsx');

  await host.dispose(0);
});

/** A project over the `app` folder of a larger repository holding app/a.txt and outside.txt, committed unless `fresh`. */
async function subfolder(fresh = false) {
  const base = mkdtempSync(join(tmpdir(), 'loop-staging-'));
  const repo = join(base, 'repo');
  const app = join(repo, 'app');
  mkdirSync(app, {recursive: true});
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@t');
  sh(repo, 'config', 'user.name', 't');
  writeFileSync(join(repo, 'outside.txt'), 'o\n');
  writeFileSync(join(app, 'a.txt'), 'a\n');

  if (!fresh) {
    sh(repo, 'add', '.');
    sh(repo, 'commit', '-qm', 'init');
  }

  const host = await createHost({
    env: testEnv(join(base, 'data')),
    loadCatalog: false,
  });

  const {store} = host.context;
  const project = store.createProject({
    name: 'app',
    sources: [{kind: 'folder', path: app}],
  });

  const thread = store.createThread(project.id, 't');
  store.setActive(project.id, thread.id);

  return {host, repo, app, thread};
}

test('a project in a subfolder commits only what is staged inside it, and leaves the rest staged', async () => {
  const {host, repo, app, thread} = await subfolder();

  writeFileSync(join(repo, 'outside.txt'), 'changed\n');
  sh(repo, 'add', 'outside.txt');
  writeFileSync(join(app, 'a.txt'), 'changed\n');
  await host.handlers.stagePaths(thread.id, ['a.txt']);

  await host.handlers.commitStaged(thread.id, 'only app');

  assert.equal(
    sh(repo, 'show', '--name-only', '--format=', 'HEAD'),
    'app/a.txt',
  );

  assert.equal(sh(repo, 'status', '--porcelain'), 'M  outside.txt');

  await host.dispose(0);
});

test('a subfolder commit is refused while a merge is pending, so the merge keeps its changes outside the folder', async () => {
  const {host, repo, app, thread} = await subfolder();
  sh(repo, 'checkout', '-qb', 'side');
  writeFileSync(join(repo, 'outside.txt'), 'side\n');
  writeFileSync(join(app, 'a.txt'), 'side\n');
  sh(repo, 'commit', '-qam', 'side');
  sh(repo, 'checkout', '-q', 'main');
  sh(repo, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  const head = sh(repo, 'rev-parse', 'HEAD');

  await assert.rejects(
    async () => host.handlers.commitStaged(thread.id, 'merge'),
    /middle of a merge/,
  );

  assert.equal(sh(repo, 'rev-parse', 'HEAD'), head);
  sh(repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');

  await host.dispose(0);
});

test('a subfolder commit keeps what a pre-commit hook staged, and the index agrees with it', async () => {
  const {host, repo, app, thread} = await subfolder();
  sh(repo, 'config', 'core.hooksPath', '.git/hooks');
  mkdirSync(join(repo, '.git', 'hooks'), {recursive: true});
  writeFileSync(
    join(repo, '.git', 'hooks', 'pre-commit'),
    "#!/bin/sh\nprintf 'formatted\\n' > app/a.txt && git add app/a.txt\n",
    {mode: 0o755},
  );

  writeFileSync(join(repo, 'outside.txt'), 'changed\n');
  sh(repo, 'add', 'outside.txt');
  writeFileSync(join(app, 'a.txt'), 'changed\n');
  await host.handlers.stagePaths(thread.id, ['a.txt']);

  await host.handlers.commitStaged(thread.id, 'formatted');

  assert.equal(sh(repo, 'show', 'HEAD:app/a.txt'), 'formatted');
  assert.equal(sh(repo, 'status', '--porcelain'), 'M  outside.txt');

  await host.dispose(0);
});

test('the first subfolder commit works with a file outside staged and edited again', async () => {
  const {host, repo, thread} = await subfolder(true);
  sh(repo, 'add', 'outside.txt');
  writeFileSync(join(repo, 'outside.txt'), 'edited again\n');
  await host.handlers.stagePaths(thread.id, ['a.txt']);

  await host.handlers.commitStaged(thread.id, 'first');

  assert.equal(
    sh(repo, 'show', '--name-only', '--format=', 'HEAD'),
    'app/a.txt',
  );

  assert.equal(sh(repo, 'status', '--porcelain'), 'AM outside.txt');

  await host.dispose(0);
});

test('commitChanges is refused while a merge is pending, so the merge keeps the files the thread did not touch', async () => {
  const {host, app, id} = await setup();
  sh(app, 'checkout', '-qb', 'side');
  writeFileSync(join(app, 'a.txt'), 'side\n');
  writeFileSync(join(app, 'feature.txt'), 'side\n');
  sh(app, 'add', '.');
  sh(app, 'commit', '-qm', 'side');
  sh(app, 'checkout', '-q', 'main');
  sh(app, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  const head = sh(app, 'rev-parse', 'HEAD');

  await assert.rejects(
    async () => host.handlers.commitChanges(id, ['a.txt'], 'merge'),
    /middle of a merge/,
  );

  assert.equal(sh(app, 'rev-parse', 'HEAD'), head);
  sh(app, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');

  await host.dispose(0);
});

test('a link that leads nowhere costs no other file its place in the lists', async () => {
  const {host, app, id} = await setup();
  writeFileSync(join(app, 'a.txt'), 'changed\n');
  symlinkSync('loop', join(app, 'loop'));

  const unstaged = await host.handlers.getUnstagedChanges(id, ['a.txt']);
  assert.deepEqual(unstaged.map(f => f.path).toSorted(), ['a.txt', 'loop']);
  const state = await host.handlers.getGitState(id, ['a.txt', 'loop']);
  assert.deepEqual(state.uncommittedPaths, ['a.txt', 'loop']);

  await host.dispose(0);
});

test("a diff tab's stamp tells apart versions that read as the same text", async () => {
  const {host, app, id} = await setup();
  // Two letters of Latin-1, which both decode to U+FFFD.
  const write = (letter: number) =>
    writeFileSync(join(app, 'a.txt'), Uint8Array.from([0x61, letter, 0x0a]));

  const seen = async (stage: 'staged' | 'unstaged' | 'branch') => {
    const d = await host.handlers.getFileDiff(id, 'a.txt', stage, 'main~1');

    return {text: d.modified, stamp: d.stamp};
  };

  const change = async (
    stage: 'staged' | 'unstaged' | 'branch',
    letter: number,
  ) => {
    write(letter);
    if (stage !== 'unstaged') sh(app, 'add', 'a.txt');
    if (stage === 'branch') sh(app, 'commit', '-qm', 'letter');

    return seen(stage);
  };

  sh(app, 'commit', '-q', '--allow-empty', '-m', 'second');
  sh(app, 'checkout', '-qb', 'feature');

  for (const stage of ['unstaged', 'staged', 'branch'] as const) {
    const one = await change(stage, 0xe9);
    assert.deepEqual(await seen(stage), one, `${stage}: the same, read again`);
    const two = await change(stage, 0xe8);
    assert.equal(two.text, one.text);
    assert.notEqual(two.stamp, one.stamp, stage);
  }

  // The Changes page and the tab mark the same diff.
  write(0xe9);
  const [page] = await host.handlers.getFileDiffs(id, ['a.txt']);
  assert.ok(page && 'stamp' in page);
  assert.equal(page.stamp, (await seen('unstaged')).stamp);
  const scope = {
    stage: 'branch' as const,
    base: 'main~1',
    head: sh(app, 'rev-parse', 'HEAD'),
  };

  const [branch] = await host.handlers.getFileDiffs(id, ['a.txt'], scope);
  assert.ok(branch && 'stamp' in branch);
  assert.equal(branch.stamp, (await seen('branch')).stamp);

  await host.dispose(0);
});
