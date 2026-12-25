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
  await handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const projectId = ctx.store.activeProjectId!;
  assert.deepEqual(ctx.workspace().placements, ['local', 'cloud']);

  handlers.newThread(projectId, null, 'cloud');
  assert.equal(ctx.workspace().activePlacement, 'cloud');
  const threadId = ctx.store.createThread(
    projectId,
    'Add a readme',
    undefined,
    undefined,
    ctx.store.draftPlacement,
  ).id;

  assert.equal(ctx.store.thread(threadId)?.placement, 'cloud');
  ctx.activate(projectId, threadId);

  const box = ctx.cloud.sandbox(projectId, threadId);
  assert.ok(box instanceof CloudSandbox);
  await box.writeFile('README.md', 'hello\n');

  // The project's machine was saved with the project, so every Cloud thread finds it again after a restart.
  assert.ok(ctx.store.project(projectId)?.cloud?.boxId);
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
  assert.equal(diff.stamp, state.stamps['README.md']);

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
  await ctx.cloud.destroyMachine(projectId);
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

  await host.handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const projectId = host.context.store.activeProjectId!;
  assert.deepEqual(host.context.workspace().placements, ['local']);
  assert.throws(
    () => host.handlers.newThread(projectId, null, 'cloud'),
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
  await handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const projectId = ctx.store.activeProjectId!;
  const noToken = /need a GitHub token.*Settings → Cloud/;

  assert.deepEqual(ctx.workspace().placements, ['local']);
  assert.match(ctx.cloud.setupProblem()!, noToken);
  assert.throws(() => handlers.newThread(projectId, null, 'cloud'), noToken);
  assert.throws(() => handlers.setupCloud(projectId, []), noToken);
  assert.throws(() => ctx.cloud.machine(projectId), noToken);
  assert.throws(() => ctx.cloud.sandbox(projectId, 't-1'), noToken);
  assert.equal(boxes.boxes.size, 0);

  // The token alone makes it available; taking it away again closes it.
  ctx.settings.update({gitToken: 'ghp_test'});
  assert.deepEqual(ctx.workspace().placements, ['local', 'cloud']);
  ctx.settings.update({gitToken: null});
  assert.deepEqual(ctx.workspace().placements, ['local']);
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
      cloudOnly.handlers.createProject({
        name: 'Remote',
        sources: [{kind: 'repo', url: 'https://example.com/acme/app.git'}],
      }),
    noToken,
  );

  assert.equal(cloudOnly.context.store.projects.length, 0);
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

  await host.handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const ctx = host.context;
  const projectId = ctx.store.activeProjectId!;
  assert.equal(ctx.settings.featureFlags.cloud, false);
  assert.deepEqual(ctx.workspace().placements, ['local']);
  assert.throws(
    () => host.handlers.newThread(projectId, null, 'cloud'),
    /Cloud is turned off/,
  );

  host.handlers.updateSettings({featureFlags: {cloud: true}});
  assert.equal(ctx.settings.featureFlags.cloud, true);
  assert.deepEqual(ctx.workspace().placements, ['local', 'cloud']);

  host.handlers.updateSettings({featureFlags: {cloud: false}});
  assert.deepEqual(ctx.workspace().placements, ['local']);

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
  await handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const projectId = ctx.store.activeProjectId!;
  const local = ctx.store.createThread(projectId, 'On the laptop').id;
  handlers.newThread(projectId, null, 'cloud');
  const cloud = ctx.store.createThread(
    projectId,
    'In the cloud',
    undefined,
    undefined,
    'cloud',
  ).id;

  ctx.activate(projectId, cloud);
  await ctx.cloud.sandbox(projectId, cloud).writeFile('README.md', 'hi\n');
  assert.deepEqual([...boxes.boxes.values()], ['running']);

  handlers.updateSettings({featureFlags: {cloud: false}});
  await new Promise(r => setTimeout(r, 50));

  // The machine is stopped, not left running until it idles out.
  assert.deepEqual([...boxes.boxes.values()], ['stopped']);
  // The open cloud thread gives way to a blank one on this computer.
  assert.equal(ctx.store.activeThreadId, null);
  assert.equal(ctx.workspace().activePlacement, 'local');
  // No list is sent the cloud thread, and opening it by id says why.
  const ids = ctx.workspace().threads.map(t => t.id);
  assert.ok(ids.includes(local));
  assert.ok(!ids.includes(cloud));
  await assert.rejects(
    async () => handlers.openThread(cloud),
    /Cloud is turned off/,
  );

  // Archiving the local thread doesn't open the hidden one next.
  ctx.activate(projectId, local);
  await handlers.archiveThreads([local], true);
  assert.notEqual(ctx.store.activeThreadId, cloud);

  // Its data was kept: it's back with the flag.
  handlers.updateSettings({featureFlags: {cloud: true}});
  assert.ok(ctx.workspace().threads.some(t => t.id === cloud));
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

  await host.handlers.createProject({
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const projectId = host.context.store.activeProjectId!;
  await host.context.cloud.machine(projectId).ready();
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
  await host.handlers.createProject({
    name: 'Remote',
    sources: [{kind: 'repo', url: `https://example.com/acme/app.git`}],
  });

  const project = ctx.store.project(ctx.store.activeProjectId)!;
  assert.equal(project.sources[0]!.name, 'app');
  assert.deepEqual(ctx.workspace().placements, ['cloud']);
  assert.equal(ctx.workspace().activePlacement, 'cloud');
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
  assert.equal(ctx.store.project(project.id)?.cloud?.state, 'ready');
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
  await host.handlers.createProject({
    name: 'Legacy',
    sources: [{kind: 'repo', url: origin}],
  });

  const ctx = host.context;
  const projectId = ctx.store.activeProjectId!;
  // Simulate a previously persisted broken record: boxId set, state 'setting-up', no setupThreadId.
  ctx.store.updateCloud(projectId, {
    state: 'setting-up',
    boxId: 'box-legacy-1',
    setupThreadId: undefined,
  });

  const pub = ctx.workspace().projects.find(p => p.id === projectId);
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
  const project = ctx.store.createProject({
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

  const project = desktop.context.store.createProject({
    name: 'Shared',
    sources: [{kind: 'folder', path: work}],
  });

  const wtId = 'wt-local-1';
  desktop.context.store.projectRepo.addWorktree(project.id, {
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

  // 2. Cloud-only host shares the same storage (different hostId). If desktop holds an active turn lease, cloud refuses.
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

  await desktop.context.store.acquireThreadLease(thread.id, 30_000);
  await assert.rejects(async () => {
    await cloud.handlers.queueMessage({
      text: 'hello from web',
      attachments: [],
    });
  }, /currently running on another device/);

  // Thread metadata must be untouched when refused.
  assert.equal(cloud.context.store.thread(thread.id)?.placement, 'local');
  assert.equal(cloud.context.store.thread(thread.id)?.worktreeId, wtId);

  // 3. Once desktop releases its lease, cloud-only host claims it: placement -> cloud, local worktreeId -> null.
  await desktop.context.store.releaseThreadLease(thread.id);
  await cloud.handlers.queueMessage({text: 'hello from web', attachments: []});
  await cloud.context.store.flush();
  const promoted = cloud.context.store.thread(thread.id)!;
  assert.equal(promoted.placement, 'cloud');
  assert.equal(promoted.worktreeId, null);
  await cloud.context.store.saveThread(thread.id, {history: [], events: []});

  // The cloud turn can't start without a GitHub token, and gives its lease back.
  const deadline = Date.now() + 10_000;

  while (
    cloud.context.isStartingTurn(thread.id) ||
    (await cloud.context.store.threadLeaseOwner(thread.id))
  ) {
    assert.ok(Date.now() < deadline, 'the cloud turn still holds its lease');
    await new Promise(resolve => setImmediate(resolve));
  }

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

  const project = desktop.context.store.createProject({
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
  assert.ok(cloud.context.store.project(project.id)?.cloud?.boxId);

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
