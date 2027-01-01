import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  BINDINGS,
  BindingBackend,
  type HostBinding,
} from '../src/data/host-bindings.ts';
import {MemoryBackend} from '../src/data/memory-backend.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {exportSyncMeta, importSyncMeta} from '../src/data/sync.ts';

// Two computers on one account: the cloud server keeps every computer's paths in its own host binding.
const DESKTOP = 'host_desktop';
const SERVER = 'host_server';

const worktree = {
  id: 'w1',
  createdAt: 2,
  repos: [
    {
      repoRoot: '/Users/me/rokura',
      path: '/data/worktrees/p1/w1/rokura',
      branch: 'feat/x',
    },
  ],
};

const project = (withWorktree: boolean, path = '/Users/me/rokura') => ({
  id: 'p1',
  name: 'Loop',
  createdAt: 1,
  sources: [{id: 's1', kind: 'folder', name: 'rokura', path}],
  ...(withWorktree && {worktrees: [worktree]}),
});

const bindingOf = async (rows: MemoryBackend, host: string) =>
  ((await rows.load(BINDINGS)) as HostBinding[]).find(b => b.hostId === host);

const storageFor = (rows: MemoryBackend, host: string) => ({
  ...memoryStorage(),
  workspace: new BindingBackend(rows, host),
});

/**
 * The cloud has a worktree this desktop made while it kept its data on the server; the desktop's local database
 * predates it.
 */
async function setup(localPath = '/Users/me/rokura') {
  const cloud = new MemoryBackend();
  await new BindingBackend(cloud, DESKTOP).write({
    workspaces: {put: [project(true)], delete: []},
  });

  const local = new MemoryBackend();
  await new BindingBackend(local, DESKTOP).write({
    workspaces: {put: [project(false, localPath)], delete: []},
  });

  return {cloud, local};
}

test('server-side export joined with its own binding sends blank paths for desktop worktrees', async () => {
  const {cloud} = await setup();
  const meta = await exportSyncMeta(storageFor(cloud, SERVER));
  const [sent] = meta.collections.workspaces as {
    worktrees?: {repos: unknown[]}[];
  }[];

  assert.deepEqual(sent?.worktrees?.[0]?.repos[0], {
    repoRoot: '',
    path: '',
    branch: 'feat/x',
  });
});

test('export for the requesting desktop keeps its worktree paths through a sync round trip', async () => {
  const {cloud, local} = await setup();

  const meta = await exportSyncMeta(storageFor(cloud, DESKTOP));
  await importSyncMeta(storageFor(local, DESKTOP), meta, 'merge');

  assert.deepEqual((await bindingOf(local, DESKTOP))?.worktrees.w1, [
    {repoRoot: '/Users/me/rokura', path: '/data/worktrees/p1/w1/rokura'},
  ]);

  const back = await exportSyncMeta(storageFor(local, DESKTOP));
  await importSyncMeta(storageFor(cloud, DESKTOP), back, 'merge');

  assert.deepEqual((await bindingOf(cloud, DESKTOP))?.worktrees.w1, [
    {repoRoot: '/Users/me/rokura', path: '/data/worktrees/p1/w1/rokura'},
  ]);
});

test('a desktop whose paths were already blanked gets them back on the next host-aware sync', async () => {
  // State left by the bad sync: the worktree and folder are known locally, but with empty paths.
  const {cloud, local} = await setup('');
  const blanked = await exportSyncMeta(storageFor(cloud, SERVER));
  await importSyncMeta(storageFor(local, DESKTOP), blanked, 'merge');
  assert.deepEqual((await bindingOf(local, DESKTOP))?.worktrees.w1, [
    {repoRoot: '', path: ''},
  ]);

  const healed = await exportSyncMeta(storageFor(cloud, DESKTOP));
  await importSyncMeta(storageFor(local, DESKTOP), healed, 'merge');

  const binding = await bindingOf(local, DESKTOP);
  assert.deepEqual(binding?.worktrees.w1, [
    {repoRoot: '/Users/me/rokura', path: '/data/worktrees/p1/w1/rokura'},
  ]);

  assert.equal(binding?.sources.s1, '/Users/me/rokura');
});

test('another computer syncing does not overwrite this desktop paths on the server', async () => {
  const {cloud} = await setup();
  const other = new MemoryBackend();
  await new BindingBackend(other, 'host_other').write({
    workspaces: {put: [project(true, '/home/other/rokura')], delete: []},
  });

  // The other computer has never seen this worktree on disk: its copy has blank worktree paths.
  const otherMeta = await exportSyncMeta(storageFor(cloud, 'host_other'));
  await importSyncMeta(storageFor(other, 'host_other'), otherMeta, 'merge');
  await importSyncMeta(
    storageFor(cloud, 'host_other'),
    await exportSyncMeta(storageFor(other, 'host_other')),
    'merge',
  );

  assert.deepEqual((await bindingOf(cloud, DESKTOP))?.worktrees.w1, [
    {repoRoot: '/Users/me/rokura', path: '/data/worktrees/p1/w1/rokura'},
  ]);

  assert.equal(
    (await bindingOf(cloud, DESKTOP))?.sources.s1,
    '/Users/me/rokura',
  );
});

const loadProject = async (rows: MemoryBackend, host: string) =>
  (
    (await new BindingBackend(rows, host).load('workspaces')) as {
      sources: {id: string; path?: string}[];
      worktrees?: {id: string}[];
    }[]
  )[0];

/** Pushes the desktop's local state up, then pulls the cloud's back down, the way a sync does. */
async function roundTrip(cloud: MemoryBackend, local: MemoryBackend) {
  await importSyncMeta(
    storageFor(cloud, DESKTOP),
    await exportSyncMeta(storageFor(local, DESKTOP)),
    'merge',
    undefined,
    {ownPaths: true},
  );

  await importSyncMeta(
    storageFor(local, DESKTOP),
    await exportSyncMeta(storageFor(cloud, DESKTOP)),
    'merge',
  );
}

test('a folder removed on this computer stays removed after it syncs', async () => {
  const twoFolders = {
    ...project(false),
    sources: [
      ...project(false).sources,
      {id: 's2', kind: 'folder', name: 'docs', path: '/Users/me/docs'},
    ],
  };

  const cloud = new MemoryBackend();
  const local = new MemoryBackend();

  for (const rows of [cloud, local]) {
    await new BindingBackend(rows, DESKTOP).write({
      workspaces: {put: [twoFolders], delete: []},
    });
  }

  await new BindingBackend(local, DESKTOP).write({
    workspaces: {put: [project(false)], delete: []},
  });

  await roundTrip(cloud, local);

  assert.deepEqual(
    (await loadProject(local, DESKTOP))?.sources.map(s => s.id),
    ['s1'],
  );

  assert.deepEqual(
    (await loadProject(cloud, DESKTOP))?.sources.map(s => s.id),
    ['s1'],
  );

  assert.equal((await bindingOf(cloud, DESKTOP))?.sources.s2, undefined);
});

test('a worktree removed on this computer stays removed after it syncs', async () => {
  const cloud = new MemoryBackend();
  const local = new MemoryBackend();

  for (const rows of [cloud, local]) {
    await new BindingBackend(rows, DESKTOP).write({
      workspaces: {put: [project(true)], delete: []},
    });
  }

  await new BindingBackend(local, DESKTOP).write({
    workspaces: {put: [{...project(false), worktrees: []}], delete: []},
  });

  await roundTrip(cloud, local);

  assert.deepEqual((await loadProject(local, DESKTOP))?.worktrees, []);
  assert.deepEqual((await loadProject(cloud, DESKTOP))?.worktrees, []);
});

test('a folder moved on this computer syncs its new path to the server', async () => {
  const {cloud, local} = await setup();
  await new BindingBackend(local, DESKTOP).write({
    workspaces: {put: [project(true, '/Users/me/code/rokura')], delete: []},
  });

  await roundTrip(cloud, local);

  assert.equal(
    (await bindingOf(cloud, DESKTOP))?.sources.s1,
    '/Users/me/code/rokura',
  );
});

test("a folder or worktree this computer never had a path for isn't removed by its sync", async () => {
  const {cloud} = await setup();
  // Another computer added a folder this desktop hasn't pulled yet.
  await new BindingBackend(cloud, 'host_other').write({
    workspaces: {
      put: [
        {
          ...project(true, '/home/other/rokura'),
          sources: [
            {
              id: 's1',
              kind: 'folder',
              name: 'rokura',
              path: '/home/other/rokura',
            },
            {
              id: 's9',
              kind: 'folder',
              name: 'notes',
              path: '/home/other/notes',
            },
          ],
          worktrees: [worktree, {...worktree, id: 'w9'}],
        },
      ],
      delete: [],
    },
  });

  const local = new MemoryBackend();
  await new BindingBackend(local, DESKTOP).write({
    workspaces: {put: [project(true)], delete: []},
  });

  await importSyncMeta(
    storageFor(cloud, DESKTOP),
    await exportSyncMeta(storageFor(local, DESKTOP)),
    'merge',
    undefined,
    {ownPaths: true},
  );

  const kept = await loadProject(cloud, DESKTOP);
  assert.deepEqual(
    kept?.sources.map(s => s.id),
    ['s1', 's9'],
  );

  assert.deepEqual(
    kept?.worktrees?.map(w => w.id),
    ['w1', 'w9'],
  );
});

test("a computer whose paths were blanked doesn't wipe its paths on the server", async () => {
  const {cloud} = await setup();
  const local = new MemoryBackend();
  const blank = {
    ...project(true, ''),
    worktrees: [
      {...worktree, repos: [{repoRoot: '', path: '', branch: 'feat/x'}]},
    ],
  };

  await new BindingBackend(local, DESKTOP).write({
    workspaces: {put: [blank], delete: []},
  });

  await roundTrip(cloud, local);

  const binding = await bindingOf(local, DESKTOP);
  assert.equal(binding?.sources.s1, '/Users/me/rokura');
  assert.deepEqual(binding?.worktrees.w1, [
    {repoRoot: '/Users/me/rokura', path: '/data/worktrees/p1/w1/rokura'},
  ]);
});

test('dismissing an unbound worktree on a second computer keeps it hidden across sync without deleting it on the first', async () => {
  const {cloud} = await setup();
  const SECOND = 'host_second';
  const second = new MemoryBackend();

  // Second computer syncs down from cloud and sees w1 with blank paths (unbound).
  const initialDown = await exportSyncMeta(storageFor(cloud, SECOND));
  await importSyncMeta(storageFor(second, SECOND), initialDown, 'merge');
  const synced = await loadProject(second, SECOND);
  assert.deepEqual(
    synced?.worktrees?.map(w => w.id),
    ['w1'],
  );

  // User removes the unbound worktree on the second computer, recording a dismissal for this host.
  await new BindingBackend(second, SECOND).write({
    workspaces: {
      put: [
        {
          ...synced!,
          worktrees: [],
          dismissedWorktrees: ['w1'],
        },
      ],
      delete: [],
    },
  });

  // Second computer uploads its state to cloud, then adds a source and uploads again.
  await importSyncMeta(
    storageFor(cloud, SECOND),
    await exportSyncMeta(storageFor(second, SECOND)),
    'merge',
    undefined,
    {ownPaths: true},
  );

  await new BindingBackend(second, SECOND).write({
    workspaces: {
      put: [
        {
          ...synced!,
          sources: [
            ...synced!.sources,
            {
              id: 's2',
              kind: 'folder',
              name: 'extra',
              path: '/Users/second/extra',
            },
          ],
          worktrees: [],
          dismissedWorktrees: ['w1'],
        },
      ],
      delete: [],
    },
  });

  await importSyncMeta(
    storageFor(cloud, SECOND),
    await exportSyncMeta(storageFor(second, SECOND)),
    'merge',
    undefined,
    {ownPaths: true},
  );

  const downAgain = await exportSyncMeta(storageFor(cloud, SECOND));
  await importSyncMeta(storageFor(second, SECOND), downAgain, 'merge');

  // Even a server-joined merge (which still carries w1 with blank paths) must not restore it on SECOND.
  const serverJoined = await exportSyncMeta(storageFor(cloud, SERVER));
  await importSyncMeta(storageFor(second, SECOND), serverJoined, 'merge');

  const afterSecond = await loadProject(second, SECOND);
  assert.deepEqual(afterSecond?.worktrees ?? [], []);
  assert.deepEqual((await bindingOf(second, SECOND))?.dismissedWorktrees, [
    'w1',
  ]);

  // A replace sync (e.g. sign-out copy-down) also keeps w1 hidden on SECOND.
  await importSyncMeta(storageFor(second, SECOND), serverJoined, 'replace');
  const afterReplace = await loadProject(second, SECOND);
  assert.deepEqual(afterReplace?.worktrees ?? [], []);

  // First computer and a brand new third computer still see w1 on the cloud.
  const afterDesktop = await loadProject(cloud, DESKTOP);
  assert.deepEqual(
    afterDesktop?.worktrees?.map(w => w.id),
    ['w1'],
  );

  const afterThird = await loadProject(cloud, 'host_third');
  assert.deepEqual(
    afterThird?.worktrees?.map(w => w.id),
    ['w1'],
  );

  assert.deepEqual((await bindingOf(cloud, DESKTOP))?.worktrees.w1, [
    {repoRoot: '/Users/me/rokura', path: '/data/worktrees/p1/w1/rokura'},
  ]);
});
