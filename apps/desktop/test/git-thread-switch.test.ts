import assert from 'node:assert/strict';
import {rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {before, test, type TestContext} from 'node:test';

import {commit, elements, git, gitPlace, renderer} from './git-place.ts';

let useGitState: (...args: any[]) => any;
let SourceControl: {type: (props: object) => unknown};
let ChangesPage: (props: object) => unknown;
let ConflictsPage: (props: object) => unknown;
let useCommitFlow: (...args: any[]) => any;
let useConflicts: (place: object, signal: unknown) => any;

before(async () => {
  ({useGitState} = await import(renderer('features/changes/use-git-state.ts')));

  ({SourceControl} = await import(
    renderer('features/changes/source-control.tsx')
  ));

  ({ChangesPage} = await import(renderer('features/changes/changes-page.tsx')));

  ({useCommitFlow} = await import(
    renderer('features/changes/use-commit-flow.ts')
  ));

  ({ConflictsPage} = await import(
    renderer('features/conflicts/conflicts-page.tsx')
  ));

  ({useConflicts} = await import(
    renderer('features/conflicts/use-conflicts.ts')
  ));
});

type App = Awaited<ReturnType<typeof gitPlace>>;
type Worktree = Awaited<ReturnType<App['worktree']>>;

const NO_CHANGES: never[] = [];

/** The Source Control panel, on the thread that is open. */
async function openPanel(app: App, first: Worktree) {
  const project = await app.project();
  // One object per checkout, as in the app: threads in the same one share it.
  const places = new Map<string, object>();

  const props = (w: Worktree) => {
    const place = places.get(w.id) ?? {
      projectId: app.projectId,
      worktreeId: w.id,
    };

    places.set(w.id, place);

    return {at: w.thread, place};
  };

  const seen = await app.render(({at, place}) => {
    const state = useGitState(at, NO_CHANGES, false, false);

    return {
      git: state,
      tree: SourceControl.type({
        at,
        place,
        project,
        git: state,
        changes: NO_CHANGES,
        diffs: new Map(),
        statuses: new Map(),
        comments: NO_CHANGES,
        viewed: new Set(),
        cloud: false,
        worktrees: NO_CHANGES,
        onOpenFile() {},
        onViewAll() {},
      }),
    };
  }, props(first));

  return {
    show: (w: Worktree) => seen.rerender(props(w)),
    error: () => seen.current.git.error,
    click: (title: string) => {
      const button = elements(seen.current.tree).find(
        e => e.props.title === title && e.props.onClick,
      );

      assert.ok(button, `${title} is offered`);

      return app.act(() => button.props.onClick());
    },
    async pushFromMenu() {
      const menu = await app.until(() =>
        elements(seen.current.tree).find(e => Array.isArray(e.props.actions)),
      );

      await app.act(() =>
        menu.props.actions.find((a: {key: string}) => a.key === 'push').act(),
      );
    },
  };
}

/** Two published branches in worktrees: one ahead and behind its upstream, one with a commit nobody pushed. */
async function branches(t: TestContext) {
  const app = await gitPlace(t);
  const synced = await app.worktree('synced');
  const other = await app.worktree('other');
  for (const w of [synced, other]) git(w.path, 'push', '-qu', 'origin', 'HEAD');

  const clone = join(app.dir, 'clone');
  git(app.dir, 'clone', '-q', '-b', 'synced', app.origin, clone);
  git(clone, 'config', 'user.email', 't@example.com');
  git(clone, 'config', 'user.name', 't');
  commit(clone, 'theirs.txt', 'theirs\n');
  git(clone, 'push', '-q');
  git(app.work, 'fetch', '-q');
  git(app.work, 'config', 'pull.rebase', 'true');

  commit(synced.path, 'ours.txt', 'ours\n');
  commit(other.path, 'unfinished.txt', 'unfinished\n');

  return {
    app,
    synced,
    other,
    files: (branch: string) =>
      git(app.origin, 'ls-tree', '--name-only', branch).split('\n'),
  };
}

test('Sync pushes the branch it pulled, also when another thread is opened meanwhile', async t => {
  const {app, synced, other, files} = await branches(t);
  const panel = await openPanel(app, synced);
  const pulled = app.hold('pullChanges');

  await panel.click('Sync');
  await panel.show(other);
  await pulled();

  assert.deepEqual(files('synced'), ['a.txt', 'ours.txt', 'theirs.txt']);
  assert.deepEqual(files('other'), ['a.txt']);
});

test('Sync does not push when its pull failed', async t => {
  const {app, synced} = await branches(t);
  const panel = await openPanel(app, synced);
  rmSync(app.origin, {recursive: true});

  await panel.click('Sync');

  // A push would have put its own error in place of this one.
  assert.equal(panel.error()?.action, 'pull');
});

test("a failed push keeps its error with its thread, beside another thread's", async t => {
  const {app, synced, other} = await branches(t);
  const panel = await openPanel(app, synced);
  const pulled = app.hold('pullChanges');
  await panel.click('Sync');
  await panel.show(other);
  rmSync(app.origin, {recursive: true});
  await panel.pushFromMenu();
  const shown = panel.error();
  assert.equal(shown?.action, 'push');

  // The first thread's push starts, and fails, only now.
  await pulled();
  assert.equal(panel.error(), shown);
  await panel.show(synced);
  assert.equal(panel.error()?.action, 'push');
});

test('the branch menu acts for the open thread, also after another one in the same checkout', async t => {
  const {app, synced} = await branches(t);
  const {id: thread} = app.ctx.store.createThread(
    app.projectId,
    'next',
    undefined,
    synced.id,
  );

  const panel = await openPanel(app, synced);
  await panel.show({...synced, thread});
  rmSync(app.origin, {recursive: true});

  await panel.pushFromMenu();

  assert.equal(panel.error()?.action, 'push');
});

/** Two threads, each with an edit of its own to commit, in a project that asks about shared files first. */
async function commits(t: TestContext) {
  const app = await gitPlace(t);
  const first = await app.worktree('first');
  const second = await app.worktree('second');
  const files = {[first.thread]: 'first.txt', [second.thread]: 'second.txt'};
  for (const w of [first, second])
    writeFileSync(join(w.path, files[w.thread]!), 'edited\n');

  const changes = Object.fromEntries(
    Object.entries(files).map(([thread, path]) => [
      thread,
      [{path, written: true, hunks: [], additions: 1, deletions: 0}],
    ]),
  );

  return {app, first, second, changes};
}

async function commitFlow(t: TestContext) {
  const {app, first, second, changes} = await commits(t);
  const asked: string[] = [];
  const seen = await app.render(
    thread =>
      useCommitFlow(
        useGitState(thread, changes[thread], false, true),
        ({text}: {text: string}) => asked.push(text),
        () => {},
      ),
    first.thread,
  );

  return {
    app,
    first,
    second,
    asked,
    flow: () => seen.current,
    show: (w: Worktree) => seen.rerender(w.thread),
    log: (w: Worktree) => git(w.path, 'log', '-1', '--format=%s'),
    staged: (w: Worktree) => git(w.path, 'diff', '--cached', '--name-only'),
  };
}

test('a commit goes to its own thread, also when another is opened while shared files are looked up', async t => {
  const {app, first, second, flow, show, log} = await commitFlow(t);
  const lookedUp = app.hold('getSharedChanges');

  await app.act(() => flow().commit('First work'));
  await show(second);
  await lookedUp();

  assert.equal(log(first), 'First work');
  assert.equal(log(second), 'a.txt');
});

test('an agent commit stages its own thread, also when another is opened while shared files are looked up', async t => {
  const {app, first, second, asked, flow, show, staged} = await commitFlow(t);
  const lookedUp = app.hold('getSharedChanges');

  await app.act(() => flow().agentCommit());
  await show(second);
  await lookedUp();

  assert.equal(staged(first), 'first.txt');
  assert.equal(staged(second), '');
  assert.match(asked.join(), /first\.txt/);
});

test("the review page asks about a thread's commit only while that thread is open", async t => {
  const {app, first, second, changes} = await commits(t);
  writeFileSync(join(first.path, 'staged.txt'), 'by hand\n');
  git(first.path, 'add', 'staged.txt');

  let state: unknown;
  const page = await app.render(
    thread => {
      const threadGit = useGitState(thread, changes[thread], false, false);
      state = threadGit.state;

      return ChangesPage({
        git: threadGit,
        changes: changes[thread],
        diffs: new Map(),
        review: {
          threadId: thread,
          comments: [],
          drafts: [],
          asks: [],
          viewed: new Set(),
        },
        mode: 'files',
        running: false,
        onAskAgent() {},
      });
    },
    first.thread,
    'CommitMenu',
  );

  /** The menu offers nothing until git has answered for the thread. */
  const loaded = () => app.until(() => state);

  const click = (is: (props: Record<string, any>) => boolean) =>
    app.act(() =>
      elements(page.inner)
        .find(e => is(e.props))!
        .props.onClick(),
    );

  const question = () =>
    elements(page.inner).find(e => e.type.name === 'CommitWarning')?.props.flow
      .warning.files;

  await loaded();
  await click(p => p['aria-label'] === 'Commit');
  await click(p => /ask the agent to commit/.test(p.title));
  assert.deepEqual(question(), ['staged.txt']);

  await page.rerender(second.thread);
  await loaded();
  assert.equal(question(), undefined);
});

/** Two worktrees in the middle of a merge: one with its conflict resolved, one with it still open. */
async function merges(t: TestContext) {
  const app = await gitPlace(t);
  const resolved = await app.worktree('resolved');
  const open = await app.worktree('open');
  commit(app.work, 'a.txt', 'main\n');

  for (const w of [resolved, open]) {
    commit(w.path, 'a.txt', `${w.id}\n`);
    assert.throws(() => git(w.path, 'merge', 'main'));
  }

  git(resolved.path, 'checkout', '--ours', 'a.txt');
  git(resolved.path, 'add', 'a.txt');
  const at = (w: Worktree) => ({projectId: app.projectId, worktreeId: w.id});
  let closed = 0;
  const page = await app.render(place => {
    const conflicts = useConflicts(place, 'idle');

    return {
      conflicts,
      tree: ConflictsPage({
        conflicts,
        running: false,
        onAskAgent() {},
        onClose: () => closed++,
      }),
    };
  }, at(resolved));

  const button = (label: string) =>
    elements(page.current.tree).find(
      e => e.props.onClick && [e.props.children].flat().includes(label),
    )!;

  return {
    app,
    resolved,
    open,
    show: (w: Worktree) => page.rerender(at(w)),
    finish: () => app.act(() => button('Commit merge').props.onClick()),
    canAskAgent: () => !button('Ask the agent').props.disabled,
    closed: () => closed,
    error: () => page.current.conflicts.error,
    count: () =>
      page.current.conflicts.active ? page.current.conflicts.count : null,
  };
}

test("finishing a merge leaves another place's conflicts page as it is", async t => {
  const {app, resolved, open, show, finish, canAskAgent, closed, count} =
    await merges(t);

  const finished = app.hold('finishConflicts');

  await finish();
  await show(open);
  assert.equal(count(), 1);
  assert.ok(canAskAgent());
  await finished();
  assert.equal(count(), 1);
  assert.equal(closed(), 0);

  await show(resolved);
  assert.equal(count(), null);
});

test("a merge that can't be finished keeps its error with its place, beside another place's", async t => {
  const {app, resolved, open, show, finish, error} = await merges(t);
  git(open.path, 'checkout', '--ours', 'a.txt');
  git(open.path, 'add', 'a.txt');
  writeFileSync(
    join(app.work, '.git', 'hooks', 'pre-commit'),
    '#!/bin/sh\necho "no commits on $(git branch --show-current)" >&2\nexit 1\n',
    {mode: 0o755},
  );

  const refused = app.hold('finishConflicts', 'call');

  await finish();
  await show(open);
  await finish();
  assert.match(error()!, /no commits on open/);
  await refused();
  assert.match(error()!, /no commits on open/);

  await show(resolved);
  assert.match(error()!, /no commits on resolved/);
});

test('finishing a merge shows when its place is open again, over what was read before', async t => {
  const {app, resolved, open, show, finish, closed, count} = await merges(t);
  const finished = app.hold('finishConflicts', 'call');

  await finish();
  await show(open);
  const read = app.hold('getConflicts');
  await show(resolved);
  await finished();
  assert.equal(count(), null);
  assert.equal(closed(), 1);
  await read();
  assert.equal(count(), null);
});
