import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {CloudSandbox, localBoxes} from '@n8n-werk/sandbox';

import {memoryStorage} from '../src/data/memory-storage.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';
import {runBy} from './run-helper.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

/** A laptop checkout whose `origin` is a bare repository, as if on GitHub. */
function checkout(dir: string) {
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'app');
  mkdirSync(work);
  git(dir, 'init', '--bare', '-b', 'main', origin);
  git(work, 'init', '-b', 'main');
  git(work, 'config', 'user.email', 't@t');
  git(work, 'config', 'user.name', 't');
  git(work, 'commit', '--allow-empty', '-m', 'init');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-u', 'origin', 'main');

  return {origin, work};
}

test('a cloud thread works, commits and pushes in its box, never in the laptop checkout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {origin, work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  const {handlers, context: ctx} = host;
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = ctx.store.activeWorkspaceId!;
  assert.deepEqual(ctx.appState().placements, ['local', 'cloud']);

  handlers.newThread(workspaceId, null, 'cloud');
  assert.equal(ctx.appState().activePlacement, 'cloud');
  const threadId = ctx.store.createThread(
    workspaceId,
    'Add a readme',
    undefined,
    undefined,
    ctx.store.draftPlacement,
  ).id;

  assert.equal(ctx.store.thread(threadId)?.placement, 'cloud');
  ctx.activate(workspaceId, threadId);

  const box = ctx.cloud.sandbox(workspaceId, threadId);
  assert.ok(box instanceof CloudSandbox);
  await box.writeFile('README.md', 'hello\n');

  // The project's machine was saved with the project, so every Cloud thread finds it again after a restart.
  assert.ok(ctx.store.workspace(workspaceId)?.cloud?.boxId);
  assert.equal(ctx.store.thread(threadId)?.cloudBoxId, undefined);
  assert.equal(existsSync(join(work, 'README.md')), false);

  const file = await handlers.findFile('README.md');
  assert.deepEqual(file, {folder: 'app', relative: 'README.md'});
  const read = await handlers.readFile('README.md');
  assert.equal(read.type === 'text' && read.text, 'hello\n');

  const state = await handlers.getGitState(threadId, ['README.md']);
  assert.deepEqual(state.uncommittedPaths, ['README.md']);
  const diff = await handlers.getFileDiff(threadId, 'README.md');
  assert.equal(diff.additions, 1);

  const committed = await handlers.commitChanges(
    threadId,
    ['README.md'],
    'Add readme',
  );

  assert.equal(committed.uncommitted, 0);
  assert.equal(committed.unpushed, 1);
  const pushed = await handlers.pushChanges(threadId, ['README.md']);
  assert.equal(pushed.unpushed, 0);

  // Cloud is on the remote's branch, as Local would be, and pushes there; the laptop's checkout is untouched.
  assert.match(git(origin, 'log', '--oneline', 'main'), /Add readme/);
  assert.equal(git(work, 'status', '--porcelain'), '');

  // Snapshots run against the box too.
  const repos = await ctx.threadRepos(threadId);
  assert.equal(repos.length, 1);
  assert.equal(repos[0]!.dir, box.mounts[0]!.path);
  assert.equal(
    await repos[0]!.host.readFile(`${repos[0]!.dir}/README.md`),
    'hello\n',
  );

  // Deleting a thread keeps the project's machine; resetting Cloud removes it.
  handlers.deleteThread(threadId);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(boxes.boxes.size, 1);
  await ctx.cloud.destroyMachine(workspaceId);
  assert.equal(boxes.boxes.size, 0);
  assert.equal(
    readFileSync(join(work, '.git', 'HEAD'), 'utf8').trim(),
    'ref: refs/heads/main',
  );

  host.dispose();
});

test('without a cloud sandbox set up, new threads stay on this computer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const host = await createHost({
    env: {...testEnv(join(dir, 'data')), featureFlags: {cloud: true}},
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  await host.handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = host.context.store.activeWorkspaceId!;
  assert.deepEqual(host.context.appState().placements, ['local']);
  assert.throws(
    () => host.handlers.newThread(workspaceId, null, 'cloud'),
    /need a cloud sandbox provider\. Add one in Settings/,
  );

  host.dispose();
});

test('without a GitHub token, nothing touches a cloud machine: no placement, thread, setup, sandbox or project', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  const {handlers, context: ctx} = host;
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = ctx.store.activeWorkspaceId!;
  const noToken = /need a GitHub token.*Settings → Cloud/;

  assert.deepEqual(ctx.appState().placements, ['local']);
  assert.match(ctx.cloud.setupProblem()!, noToken);
  assert.throws(() => handlers.newThread(workspaceId, null, 'cloud'), noToken);
  assert.throws(() => handlers.setupCloud(workspaceId, []), noToken);
  assert.throws(() => ctx.cloud.machine(workspaceId), noToken);
  assert.throws(() => ctx.cloud.sandbox(workspaceId, 't-1'), noToken);
  assert.equal(boxes.boxes.size, 0);

  // The token alone makes it available; taking it away again closes it.
  ctx.settings.update({gitToken: 'ghp_test'});
  assert.deepEqual(ctx.appState().placements, ['local', 'cloud']);
  ctx.settings.update({gitToken: null});
  assert.deepEqual(ctx.appState().placements, ['local']);
  host.dispose();

  // A host that runs everything in the cloud won't even make the project.
  const cloudOnly = await createHost({
    env: {
      ...testEnv(join(dir, 'data-cloud')),
      cloudProvider: localBoxes(join(dir, 'boxes-cloud')),
      cloudOnly: true,
    },
    loadCatalog: false,
  });

  await assert.rejects(
    async () =>
      cloudOnly.handlers.createWorkspace({
        name: 'Remote',
        sources: [{kind: 'repo', url: 'https://example.com/acme/app.git'}],
      }),
    noToken,
  );

  assert.equal(cloudOnly.context.store.workspaces.length, 0);
  cloudOnly.dispose();
});

test('with the cloud flag off, cloud stays hidden even with a sandbox set up, until the flag is turned on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  await host.handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const ctx = host.context;
  const workspaceId = ctx.store.activeWorkspaceId!;
  assert.equal(ctx.settings.featureFlags.cloud, false);
  assert.deepEqual(ctx.appState().placements, ['local']);
  assert.throws(
    () => host.handlers.newThread(workspaceId, null, 'cloud'),
    /Cloud is turned off/,
  );

  host.handlers.updateSettings({featureFlags: {cloud: true}});
  assert.equal(ctx.settings.featureFlags.cloud, true);
  assert.deepEqual(ctx.appState().placements, ['local', 'cloud']);

  host.handlers.updateSettings({featureFlags: {cloud: false}});
  assert.deepEqual(ctx.appState().placements, ['local']);

  host.dispose();
});

test('turning the cloud flag off stops the machine and hides cloud threads everywhere, until it is on again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  const {handlers, context: ctx} = host;
  await handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = ctx.store.activeWorkspaceId!;
  const local = ctx.store.createThread(workspaceId, 'On the laptop').id;
  handlers.newThread(workspaceId, null, 'cloud');
  const cloud = ctx.store.createThread(
    workspaceId,
    'In the cloud',
    undefined,
    undefined,
    'cloud',
  ).id;

  ctx.activate(workspaceId, cloud);
  await ctx.cloud.sandbox(workspaceId, cloud).writeFile('README.md', 'hi\n');
  assert.deepEqual([...boxes.boxes.values()], ['running']);

  handlers.updateSettings({featureFlags: {cloud: false}});
  await new Promise(r => setTimeout(r, 50));

  // The machine is stopped, not left running until it idles out.
  assert.deepEqual([...boxes.boxes.values()], ['stopped']);
  // The open cloud thread gives way to a blank one on this computer.
  assert.equal(ctx.store.activeThreadId, null);
  assert.equal(ctx.appState().activePlacement, 'local');
  // No list is sent the cloud thread, and opening it by id says why.
  const ids = ctx.appState().threads.map(t => t.id);
  assert.ok(ids.includes(local));
  assert.ok(!ids.includes(cloud));
  await assert.rejects(
    async () => handlers.openThread(cloud),
    /Cloud is turned off/,
  );

  // Archiving the local thread doesn't open the hidden one next.
  ctx.activate(workspaceId, local);
  await handlers.archiveThreads([local], true);
  assert.notEqual(ctx.store.activeThreadId, cloud);

  // Its data was kept: it's back with the flag.
  handlers.updateSettings({featureFlags: {cloud: true}});
  assert.ok(ctx.appState().threads.some(t => t.id === cloud));
  await handlers.openThread(cloud);
  assert.equal(ctx.store.activeThreadId, cloud);

  await host.dispose();
});

test('quitting stops the cloud machines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {work} = checkout(dir);
  const boxes = localBoxes(join(dir, 'boxes'));
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: boxes,
      featureFlags: {cloud: true},
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  await host.handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const workspaceId = host.context.store.activeWorkspaceId!;
  await host.context.cloud.machine(workspaceId).ready();
  assert.deepEqual([...boxes.boxes.values()], ['running']);

  await host.dispose();
  assert.deepEqual([...boxes.boxes.values()], ['stopped']);
});

test('a repository known only by URL is a project for cloud threads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-'));
  const {origin} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});

  const ctx = host.context;
  await host.handlers.createWorkspace({
    name: 'Remote',
    sources: [{kind: 'repo', url: `https://example.com/acme/app.git`}],
  });

  const project = ctx.store.workspace(ctx.store.activeWorkspaceId)!;
  assert.equal(project.sources[0]!.name, 'app');
  assert.deepEqual(ctx.appState().placements, ['cloud']);
  assert.equal(ctx.appState().activePlacement, 'cloud');
  assert.throws(
    () => host.handlers.newThread(project.id, null, 'local'),
    /run in the cloud/,
  );

  // The URL is cloned in the box (a local path stands in for the remote here).
  const source = project.sources[0]!;
  assert.equal(source.kind, 'repo');
  if (source.kind === 'repo') source.url = origin;
  const box = ctx.cloud.sandbox(project.id, 't-1');
  const res = await box.exec('git rev-parse --abbrev-ref HEAD');
  assert.match(res.output, /main/);
  // Direct box creation outside setupCloud must mark project.cloud.state as 'ready', not stuck in 'setting-up'.
  assert.equal(ctx.store.workspace(project.id)?.cloud?.state, 'ready');
  host.dispose();
});

test('project with legacy stuck setting-up box (no setupThreadId) self-heals to ready in public workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-heal-'));
  const {origin} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
    },
    loadCatalog: false,
  });

  host.context.settings.update({gitToken: 'ghp_test'});
  await host.handlers.createWorkspace({
    name: 'Legacy',
    sources: [{kind: 'repo', url: origin}],
  });

  const ctx = host.context;
  const workspaceId = ctx.store.activeWorkspaceId!;
  // Simulate a previously persisted broken record: boxId set, state 'setting-up', no setupThreadId.
  ctx.store.updateCloud(workspaceId, {
    state: 'setting-up',
    boxId: 'box-legacy-1',
    setupThreadId: undefined,
  });

  const pub = ctx.appState().workspaces.find(p => p.id === workspaceId);
  assert.equal(pub?.cloud?.state, 'ready');
  host.dispose();
});

test('cloud sandbox progress does not leak to an active local thread on the same project', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-progress-'));
  const {work} = checkout(dir);
  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
    },
    loadCatalog: false,
  });

  host.context.settings.update({
    gitToken: 'ghp_test',
    featureFlags: {cloud: true},
  });

  const ctx = host.context;
  const project = ctx.store.createWorkspace({
    name: 'LocalAndCloud',
    sources: [{kind: 'folder', path: work}],
  });

  const localThread = ctx.store.createThread(
    project.id,
    'local work',
    undefined,
    undefined,
    'local',
  );

  ctx.activate(project.id, localThread.id);

  const seen: {threadId: string; message: string | null}[] = [];
  ctx.events.subscribe((name, payload) => {
    if (name === 'cloudProgress') {
      seen.push(payload as {threadId: string; message: string | null});
    }
  });

  // Trigger cloud sandbox preparation for a background cloud call (e.g. git status) while localThread is active.
  await ctx.cloud
    .sandbox(project.id, 'bg-thread')
    .exec('git rev-parse --abbrev-ref HEAD');

  assert.equal(
    seen.some(e => e.threadId === localThread.id),
    false,
    'active local thread must not receive cloudProgress events',
  );

  host.dispose();
});

test('cloud-only claim clears local-only worktreeId, blocks active remote lease, and desktop can reclaim ownership', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-cloud-claim-'));
  const {work} = checkout(dir);
  const sharedStorage = memoryStorage();

  // 1. Desktop creates a project with a local worktree and a local thread in it.
  const desktop = await createHost({
    env: {
      ...testEnv(join(dir, 'desktop-data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
    },
    storage: sharedStorage,
    loadCatalog: false,
  });

  const project = desktop.context.store.createWorkspace({
    name: 'Shared',
    sources: [{kind: 'folder', path: work}],
  });

  const wtId = 'wt-local-1';
  desktop.context.store.workspaceRepo.addWorktree(project.id, {
    id: wtId,
    name: 'feat-local',
    repos: [{repoRoot: work, path: work, branch: 'main', baseBranch: 'main'}],
    createdAt: Date.now(),
  });

  const thread = desktop.context.store.createThread(
    project.id,
    'started locally',
    undefined,
    wtId,
    'local',
  );

  assert.equal(desktop.context.store.thread(thread.id)?.worktreeId, wtId);
  await desktop.context.store.flush();

  // 2. Cloud-only host shares the same storage (different hostId). While the desktop runs the thread, a message from the web waits for it.
  const cloud = await createHost({
    env: {
      ...testEnv(join(dir, 'cloud-data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
    },
    storage: sharedStorage,
    loadCatalog: false,
  });

  assert.notEqual(cloud.context.store.hostId, desktop.context.store.hostId);
  cloud.context.activate(project.id, thread.id);

  const {store} = desktop.context;
  const run = await runBy(store, thread.id);
  await cloud.handlers.queueMessage({
    text: 'hello from web',
    attachments: [],
  });

  // Neither host is set up to run cloud threads, so the turn can't start: its message is kept, and the thread is free.
  const kept = async ({context}: typeof cloud, text: string) => {
    while (
      context.isStartingTurn(thread.id) ||
      (await store.runs.run(thread.id))?.state !== 'idle'
    )
      await new Promise(resolve => setTimeout(resolve, 5));

    assert.deepEqual(
      context.queue.list(thread.id).map(m => m.text),
      [text],
    );
  };

  let [waiting] = await store.runs.inbox(thread.id);

  while (!waiting) {
    await new Promise(resolve => setTimeout(resolve, 5));
    [waiting] = await store.runs.inbox(thread.id);
  }

  assert.match(JSON.stringify(waiting.body), /hello from web/);

  // Thread metadata must be untouched meanwhile.
  assert.equal(cloud.context.store.thread(thread.id)?.placement, 'local');
  assert.equal(cloud.context.store.thread(thread.id)?.worktreeId, wtId);

  // 3. Once the desktop is done, the cloud-only host claims it: placement -> cloud, local worktreeId -> null.
  await store.runs.withdraw(thread.id, waiting.messageId, run.owner);
  await run.finish();
  await cloud.handlers.queueMessage({text: 'hello from web', attachments: []});
  await cloud.context.store.flush();
  const promoted = cloud.context.store.thread(thread.id)!;
  assert.equal(promoted.placement, 'cloud');
  assert.equal(promoted.worktreeId, null);
  await kept(cloud, 'hello from web');
  await cloud.context.store.saveThread(thread.id, {history: [], events: []});

  // 4. Desktop reloads from storage: without reclaiming, desktop cannot write; messaging reclaims ownership cleanly.
  await desktop.context.syncFromDisk();
  await assert.rejects(
    () =>
      desktop.context.store.saveThread(thread.id, {history: [], events: []}),
    /owned by another host|NotThreadOwner/i,
  );

  desktop.context.activate(project.id, thread.id);
  await desktop.handlers.queueMessage({
    text: 'hello back from desktop',
    attachments: [],
  });

  await kept(desktop, 'hello back from desktop');
  await desktop.context.store.saveThread(thread.id, {history: [], events: []});

  cloud.dispose();
  desktop.dispose();
});

test('a synced non-git folder project like Personal runs in a cloud scratch folder without git errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-personal-cloud-'));
  const personalDir = join(dir, 'Personal');
  mkdirSync(personalDir);
  const sharedStorage = memoryStorage();

  const desktop = await createHost({
    env: testEnv(join(dir, 'desktop-data')),
    storage: sharedStorage,
    loadCatalog: false,
  });

  const project = desktop.context.store.createWorkspace({
    name: 'Personal',
    sources: [{kind: 'folder', path: personalDir}],
  });

  await desktop.context.store.flush();

  const cloud = await createHost({
    env: {
      ...testEnv(join(dir, 'cloud-data')),
      cloudProvider: localBoxes(join(dir, 'boxes')),
      cloudOnly: true,
    },
    storage: sharedStorage,
    loadCatalog: false,
  });

  cloud.context.settings.update({gitToken: 'ghp_test'});

  const threadId = cloud.context.store.createThread(
    project.id,
    'Initial connection test',
    undefined,
    undefined,
    'cloud',
  ).id;

  cloud.context.activate(project.id, threadId);

  // Before the cloud box exists, git status reports non-git.
  const statusBefore = await cloud.handlers.getWorktreeStatus(
    project.id,
    'cloud',
  );

  assert.equal(statusBefore.git, false);

  // Writing, reading and executing commands in the cloud sandbox works without an origin remote.
  const box = cloud.context.cloud.sandbox(project.id, threadId);
  await box.writeFile('note.txt', 'from phone\n');
  assert.equal(await box.readFile('note.txt'), 'from phone\n');
  const res = await box.exec('cat note.txt');
  assert.equal(res.exitCode, 0);
  assert.equal(res.output, 'from phone\n');
  assert.ok(cloud.context.store.workspace(project.id)?.cloud?.boxId);

  // Turn git snapshots and worktree status skip non-git scratch mounts cleanly.
  assert.deepEqual(await cloud.context.threadRepos(threadId), []);
  const statusAfter = await cloud.handlers.getWorktreeStatus(
    project.id,
    'cloud',
  );

  assert.equal(statusAfter.git, false);

  cloud.dispose();
  desktop.dispose();
});
