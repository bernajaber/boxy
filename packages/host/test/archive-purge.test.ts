import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, it} from 'node:test';

import {threadPagesRoot} from '../src/canvas/preview-files.ts';
import {stagedDir} from '../src/canvas/preview.ts';
import {createHost} from '../src/create-host.ts';
import {MemoryBlobStore} from '../src/data/blob-store.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {openStorage} from '../src/data/pg/open-storage.ts';
import {
  buildSyncManifest,
  diffSyncManifests,
  exportSyncMeta,
  importSyncMeta,
} from '../src/data/sync.ts';
import {passthroughImages, type HostEnv} from '../src/env.ts';
import {GitLocks} from '../src/git/git-locks.ts';
import {plainCipher} from '../src/key-cipher.ts';
import {
  ARCHIVE_RETENTION_MS,
  ArchivePurger,
  purgeExpiredArchivedThreads,
  STORAGE_GC_DOC,
  STORAGE_GC_VERSION,
  sweepOrphanedStorage,
} from '../src/threads/archive-purge.ts';
import {VIEW_STATE_DOC} from '../src/view-state.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

function testEnv(dataDir: string): HostEnv {
  return {
    dataDir,
    homeDir: dataDir,
    cipher: plainCipher,
    images: passthroughImages,
    sandboxes: () => {
      throw new Error('Sandbox not used in archive-purge test');
    },
  };
}

/** Waits for cleanup that runs in the background; the assertions after it say what's missing when it never comes. */
async function eventually(done: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200 && !(await done()); i++)
    await new Promise(resolve => setTimeout(resolve, 25));
}

describe('archived thread auto-purge', () => {
  it('purges threads archived > 3 days along with DB rows, leases, local/legacy files, blobs, pages, drafts, and dirty worktrees', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-archive-purge-'));
    const dataDir = join(root, 'data');
    const folderA = join(root, 'repo-a');
    const folderB = join(root, 'repo-b');
    mkdirSync(dataDir, {recursive: true});
    mkdirSync(folderA, {recursive: true});
    mkdirSync(folderB, {recursive: true});

    const opened = await openStorage(dataDir, true);
    const blobs = new MemoryBlobStore();
    let compacted = 0;
    const origCompact = opened.storage.compact;
    const storage = {
      ...opened.storage,
      blobs,
      async compact() {
        compacted++;
        await origCompact?.();
      },
    };

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage,
    });

    try {
      const {store} = host.context;
      const project = store.createProject({
        name: 'Test Project',
        sources: [
          {kind: 'folder', path: folderA},
          {kind: 'folder', path: folderB},
        ],
      });

      const wtExpiredDir = join(dataDir, 'worktrees', project.id, 'wt-expired');
      const wtKeptDir = join(dataDir, 'worktrees', project.id, 'wt-kept');
      mkdirSync(wtExpiredDir, {recursive: true});
      mkdirSync(wtKeptDir, {recursive: true});
      // Dirty uncommitted file inside the worktree to confirm force removal.
      writeFileSync(join(wtExpiredDir, 'dirty.txt'), 'uncommitted');

      store.addWorktree(project.id, {
        id: 'wt-expired',
        createdAt: 1,
        repos: [
          {
            repoRoot: folderA,
            path: wtExpiredDir,
            branch: 'feat/expired',
            baseBranch: 'main',
          },
        ],
      });

      store.addWorktree(project.id, {
        id: 'wt-kept',
        createdAt: 1,
        repos: [
          {
            repoRoot: folderA,
            path: wtKeptDir,
            branch: 'feat/kept',
            baseBranch: 'main',
          },
        ],
      });

      const now = 1_800_000_000_000;
      const expiredAt = now - ARCHIVE_RETENTION_MS - 86_400_000;
      const oneDayAgo = now - 86_400_000;

      const expiredMain = store.createThread(project.id, 'Old archived main');
      const expiredWt = store.createThread(
        project.id,
        'Old archived in worktree',
        undefined,
        'wt-expired',
      );

      const recentArchived = store.createThread(
        project.id,
        'Recent archived',
        undefined,
        'wt-kept',
      );

      const activeThread = store.createThread(project.id, 'Active thread');

      store.updateThread(expiredMain.id, {archivedAt: expiredAt});
      store.updateThread(expiredWt.id, {archivedAt: expiredAt});
      store.updateThread(recentArchived.id, {archivedAt: oneDayAgo});

      // Seed DB conversation + lease for expired thread.
      await store.saveThread(expiredMain.id, {
        history: [{role: 'user', content: [{type: 'text', text: 'old'}]}],
        events: [],
      });

      await opened.storage.threadLog.acquireLease?.(
        expiredMain.id,
        'host-test',
        60_000,
      );

      // Seed local attachments, turns, agents, legacy JSON, pages across both folders, and cloud blobs.
      const threadsDir = join(dataDir, 'threads');
      mkdirSync(join(threadsDir, expiredMain.id, 'previews', 'p1'), {
        recursive: true,
      });

      writeFileSync(
        join(threadsDir, expiredMain.id, 'previews', 'p1', 'index.html'),
        '<h1>old</h1>',
      );

      mkdirSync(join(threadsDir, `${expiredMain.id}.agents`), {
        recursive: true,
      });

      writeFileSync(
        join(threadsDir, `${expiredMain.id}.agents`, 'a1.json'),
        '{}',
      );

      mkdirSync(join(threadsDir, `${expiredMain.id}.turns`), {recursive: true});
      writeFileSync(
        join(threadsDir, `${expiredMain.id}.turns`, '1.patch'),
        'diff',
      );

      writeFileSync(join(threadsDir, `${expiredMain.id}.json`), '{}');
      writeFileSync(join(threadsDir, `${expiredMain.id}.journal.jsonl`), '');

      mkdirSync(threadPagesRoot(folderA, expiredMain.id), {recursive: true});
      mkdirSync(threadPagesRoot(folderB, expiredMain.id), {recursive: true});

      await blobs.put(
        `threads/${expiredMain.id}/previews/p1/index.html`,
        Buffer.from('<h1>old</h1>'),
      );

      await blobs.put(
        `threads/${expiredMain.id}.agents/a1.json`,
        Buffer.from('{}'),
      );

      await blobs.put(
        `threads/${recentArchived.id}/keep.txt`,
        Buffer.from('keep'),
      );

      // Seed view-state drafts.
      await storage.documents.write(
        VIEW_STATE_DOC,
        JSON.stringify({
          drafts: {
            [expiredMain.id]: 'unsent old draft',
            [activeThread.id]: 'keep active draft',
          },
          draftsAt: {
            [expiredMain.id]: expiredAt,
            [activeThread.id]: now,
          },
        }),
      );

      const res = await purgeExpiredArchivedThreads(host.context, {now});

      assert.deepEqual(
        res.deletedThreads.sort(),
        [expiredMain.id, expiredWt.id].sort(),
      );

      assert.deepEqual(res.removedWorktrees, ['wt-expired']);
      assert.equal(compacted, 1);

      // Expired threads gone; recent archived and active threads kept.
      assert.equal(store.thread(expiredMain.id), undefined);
      assert.equal(store.thread(expiredWt.id), undefined);
      assert.ok(store.thread(recentArchived.id));
      assert.ok(store.thread(activeThread.id));

      // Lease & DB rows removed.
      assert.equal(
        await opened.storage.threadLog.leaseOwner?.(expiredMain.id),
        null,
      );

      // Local & legacy files removed.
      assert.equal(existsSync(join(threadsDir, expiredMain.id)), false);
      assert.equal(
        existsSync(join(threadsDir, `${expiredMain.id}.agents`)),
        false,
      );

      assert.equal(
        existsSync(join(threadsDir, `${expiredMain.id}.turns`)),
        false,
      );

      assert.equal(
        existsSync(join(threadsDir, `${expiredMain.id}.json`)),
        false,
      );

      assert.equal(
        existsSync(join(threadsDir, `${expiredMain.id}.journal.jsonl`)),
        false,
      );

      // Pages removed from BOTH project folders.
      assert.equal(existsSync(threadPagesRoot(folderA, expiredMain.id)), false);
      assert.equal(existsSync(threadPagesRoot(folderB, expiredMain.id)), false);

      // Cloud blobs removed for expired thread, kept for recent archived thread.
      assert.deepEqual(await blobs.list(`threads/${expiredMain.id}`), []);
      assert.deepEqual(await blobs.list(`threads/${recentArchived.id}`), [
        `threads/${recentArchived.id}/keep.txt`,
      ]);

      // Dirty orphaned worktree removed; worktree with recent archived thread kept.
      assert.equal(existsSync(wtExpiredDir), false);
      assert.equal(existsSync(wtKeptDir), true);
      const updatedProject = store.project(project.id);
      assert.deepEqual(
        updatedProject?.worktrees?.map(w => w.id),
        ['wt-kept'],
      );

      // View-state drafts pruned for expired thread only.
      const viewState = JSON.parse(
        (await storage.documents.read(VIEW_STATE_DOC)) ?? '{}',
      ) as {drafts: Record<string, string>; draftsAt: Record<string, number>};

      assert.equal(viewState.drafts[expiredMain.id], undefined);
      assert.equal(viewState.draftsAt[expiredMain.id], undefined);
      assert.equal(viewState.drafts[activeThread.id], 'keep active draft');
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('manual deleteThread also deletes cloud blobs and view-state draft', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-manual-delete-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, {recursive: true});

    const opened = await openStorage(dataDir, true);
    const blobs = new MemoryBlobStore();

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: {...opened.storage, blobs},
    });

    try {
      const project = host.context.store.createProject({
        name: 'Manual',
        sources: [],
      });

      const thread = host.context.store.createThread(project.id, 'Delete me');

      await blobs.put(
        `threads/${thread.id}/shot.png`,
        Buffer.from('fake-png-bytes'),
      );

      await host.context.storage.documents.write(
        VIEW_STATE_DOC,
        JSON.stringify({drafts: {[thread.id]: 'bye'}}),
      );

      host.handlers.deleteThread(thread.id);

      // Wait briefly for fire-and-forget async cleanup.
      await eventually(async () => {
        const viewState =
          await host.context.storage.documents.read(VIEW_STATE_DOC);

        return (
          (await blobs.list(`threads/${thread.id}`)).length === 0 &&
          !viewState?.includes(thread.id)
        );
      });

      assert.equal(host.context.store.thread(thread.id), undefined);
      assert.deepEqual(await blobs.list(`threads/${thread.id}`), []);

      const viewState = JSON.parse(
        (await host.context.storage.documents.read(VIEW_STATE_DOC)) ?? '{}',
      ) as {drafts: Record<string, string>};

      assert.equal(viewState.drafts[thread.id], undefined);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('sweeps orphaned local threads, worktrees, staged files, and cloud blobs while respecting grace period', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-orphan-sweep-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, {recursive: true});

    const opened = await openStorage(dataDir, true);
    const blobs = new MemoryBlobStore();

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: {...opened.storage, blobs},
    });

    try {
      const {store} = host.context;
      const project = store.createProject({name: 'Sweep', sources: []});
      const liveThread = store.createThread(project.id, 'Live');

      const orphanOldId = randomUUID();
      const orphanFreshId = randomUUID();
      const now = Date.now();
      const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
      const twoDaysAgo = new Date(now - 2 * 24 * 60 * 60 * 1000);

      const threadsDir = join(dataDir, 'threads');
      mkdirSync(join(threadsDir, liveThread.id), {recursive: true});
      mkdirSync(join(threadsDir, orphanOldId), {recursive: true});
      writeFileSync(join(threadsDir, `${orphanOldId}.json`), '{}');
      mkdirSync(join(threadsDir, orphanFreshId), {recursive: true});
      utimesSync(join(threadsDir, orphanOldId), twoHoursAgo, twoHoursAgo);
      utimesSync(
        join(threadsDir, `${orphanOldId}.json`),
        twoHoursAgo,
        twoHoursAgo,
      );

      // Orphaned worktree dir vs live worktree dir
      const liveWtDir = join(dataDir, 'worktrees', project.id, 'wt-live');
      const orphanWtDir = join(dataDir, 'worktrees', 'deleted-proj', 'wt-dead');
      mkdirSync(liveWtDir, {recursive: true});
      mkdirSync(orphanWtDir, {recursive: true});
      utimesSync(orphanWtDir, twoHoursAgo, twoHoursAgo);
      store.addWorktree(project.id, {
        id: 'wt-live',
        createdAt: 1,
        repos: [
          {
            repoRoot: root,
            path: liveWtDir,
            branch: 'feat/live',
            baseBranch: 'main',
          },
        ],
      });

      // Stale staged file vs fresh staged file
      const staged = stagedDir(dataDir);
      mkdirSync(staged, {recursive: true});
      const staleStage = join(staged, 'stale.png');
      const freshStage = join(staged, 'fresh.png');
      writeFileSync(staleStage, 'old');
      writeFileSync(freshStage, 'new');
      utimesSync(staleStage, twoDaysAgo, twoDaysAgo);

      // Orphaned cloud blob vs live cloud blob
      await blobs.put(`threads/${orphanOldId}/pic.png`, Buffer.from('x'));
      await blobs.put(`threads/${liveThread.id}/pic.png`, Buffer.from('y'));

      const sweep = await sweepOrphanedStorage(host.context, {now});

      assert.equal(sweep.removedThreadEntries, 2);
      assert.equal(sweep.removedWorktreeDirs, 1);
      assert.equal(sweep.removedStagedEntries, 1);
      assert.equal(sweep.removedCloudBlobThreads, 1);

      assert.equal(existsSync(join(threadsDir, liveThread.id)), true);
      assert.equal(existsSync(join(threadsDir, orphanOldId)), false);
      assert.equal(existsSync(join(threadsDir, `${orphanOldId}.json`)), false);
      // Fresh orphan within 1h grace period is kept.
      assert.equal(existsSync(join(threadsDir, orphanFreshId)), true);
      assert.equal(existsSync(liveWtDir), true);
      assert.equal(existsSync(orphanWtDir), false);
      assert.equal(existsSync(staleStage), false);
      assert.equal(existsSync(freshStage), true);
      assert.deepEqual(await blobs.list(`threads/${orphanOldId}`), []);
      assert.deepEqual(await blobs.list(`threads/${liveThread.id}`), [
        `threads/${liveThread.id}/pic.png`,
      ]);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('sweeps orphaned worktree folders only when there is nothing in them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-orphan-files-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, {recursive: true});

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: memoryStorage(),
    });

    try {
      const now = Date.now();
      const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
      const folder = (id: string) => join(dataDir, 'worktrees', 'project', id);

      for (const id of ['empty', 'checkout', 'ignored', 'fresh'])
        mkdirSync(join(folder(id), 'app', 'src'), {recursive: true});
      mkdirSync(join(folder('ignored'), 'app', 'empty'));
      writeFileSync(join(folder('checkout'), 'app', '.git'), 'gitdir: /gone');
      writeFileSync(join(folder('ignored'), 'app', 'src', '.env'), 'KEY=1');
      for (const id of ['empty', 'checkout', 'ignored'])
        utimesSync(folder(id), twoHoursAgo, twoHoursAgo);

      // Elsewhere, with nothing in it but folders.
      const outside = join(root, 'outside');
      mkdirSync(join(outside, 'kept'), {recursive: true});
      utimesSync(outside, twoHoursAgo, twoHoursAgo);
      symlinkSync(outside, folder('link'));

      const sweep = await sweepOrphanedStorage(host.context, {now});

      assert.equal(sweep.removedWorktreeDirs, 1);
      assert.equal(existsSync(folder('empty')), false);
      assert.ok(existsSync(join(outside, 'kept')), 'a link is not followed');
      assert.ok(existsSync(join(folder('checkout'), 'app', '.git')));
      assert.ok(existsSync(join(folder('ignored'), 'app', 'src', '.env')));
      assert.ok(existsSync(join(folder('ignored'), 'app', 'empty')));
      assert.ok(existsSync(folder('fresh')), 'still in its first hour');
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('runs standard VACUUM when multiple threads are purged and prevents tombstone resurrection on merge sync', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-tombstone-sync-'));
    const cloudDir = join(root, 'cloud');
    const desktopDir = join(root, 'desktop');
    mkdirSync(cloudDir, {recursive: true});
    mkdirSync(desktopDir, {recursive: true});

    const cloudOpened = await openStorage(cloudDir, true);
    const desktopOpened = await openStorage(desktopDir, true);

    const compactModes: string[] = [];
    const origCompact = cloudOpened.storage.compact;
    const cloudStorage = {
      ...cloudOpened.storage,
      async compact(mode?: 'standard' | 'full') {
        compactModes.push(mode ?? 'standard');
        await origCompact?.(mode);
      },
    };

    const cloudHost = await createHost({
      env: testEnv(cloudDir),
      loadCatalog: false,
      storage: cloudStorage,
    });

    try {
      const project = cloudHost.context.store.createProject({
        name: 'SyncProj',
        sources: [],
      });

      const now = Date.now();
      const oldArchived = now - ARCHIVE_RETENTION_MS - 86_400_000;
      const expiredIds: string[] = [];

      for (let i = 0; i < 5; i++) {
        const t = cloudHost.context.store.createThread(project.id, `Old ${i}`);
        cloudHost.context.store.updateThread(t.id, {archivedAt: oldArchived});
        await cloudHost.context.store.saveThread(t.id, {
          history: [{role: 'user', content: [{type: 'text', text: `m${i}`}]}],
          events: [],
        });

        expiredIds.push(t.id);
      }

      const kept = cloudHost.context.store.createThread(project.id, 'Kept');
      await cloudHost.context.store.flush();

      // Copy initial state to desktop BEFORE cloud purges the expired threads.
      const initialMeta = await exportSyncMeta(cloudStorage);
      await importSyncMeta(desktopOpened.storage, initialMeta, 'replace');

      for (const id of expiredIds) {
        const data = await cloudStorage.threadLog.read(id);
        await desktopOpened.storage.threadLog.write(id, data);
      }

      // Now cloud purges the 5 expired archived threads -> triggers standard VACUUM + records tombstones.
      const res = await purgeExpiredArchivedThreads(cloudHost.context, {now});
      assert.equal(res.deletedThreads.length, 5);
      assert.deepEqual(compactModes, ['standard']);

      // Desktop re-signs in and merges against cloud: tombstoned threads must NOT be uploaded or resurrected.
      const desktopManifest = await buildSyncManifest(desktopOpened.storage);
      const cloudManifest = await buildSyncManifest(cloudStorage);
      const diff = diffSyncManifests(desktopManifest, cloudManifest, 'merge');

      assert.deepEqual(diff.threadIds, []);

      const desktopMeta = await exportSyncMeta(desktopOpened.storage);
      await importSyncMeta(cloudStorage, desktopMeta, 'merge');
      const cloudThreadsAfter = (await cloudStorage.workspace.load(
        'threads',
      )) as {id: string}[];

      assert.deepEqual(
        cloudThreadsAfter.map(t => t.id),
        [kept.id],
      );

      // Pruning tombstones with a future cutoff clears them cleanly.
      const pruned = await cloudStorage.pruneTombstones?.(Date.now() + 1000);
      assert.equal(pruned, 5);
    } finally {
      await cloudHost.dispose();
      await desktopOpened.storage.close();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('runs a one-time upgrade GC pass (standard VACUUM and orphaned DB thread_logs sweep) once per installation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-upgrade-gc-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, {recursive: true});

    const opened = await openStorage(dataDir, true);
    const compactModes: string[] = [];
    const origCompact = opened.storage.compact;
    const storage = {
      ...opened.storage,
      async compact(mode?: 'standard' | 'full') {
        compactModes.push(mode ?? 'standard');
        await origCompact?.(mode);
      },
    };

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage,
    });

    try {
      // Seed an orphaned thread_logs row that is not referenced in workspace records.
      const orphanDbId = randomUUID();
      await storage.threadLog.write(orphanDbId, {
        history: [{role: 'user', content: [{type: 'text', text: 'ghost'}]}],
        events: [],
      });

      const threadLogWithIds = storage.threadLog as typeof storage.threadLog & {
        ids: () => Promise<string[]>;
      };

      assert.equal((await threadLogWithIds.ids()).includes(orphanDbId), true);

      const purger = new ArchivePurger(host.context);

      // First run after upgrade: triggers one-time standard compaction + sweeps orphaned DB row.
      await purger.runOnce();
      assert.deepEqual(compactModes, ['standard']);
      assert.equal((await threadLogWithIds.ids()).includes(orphanDbId), false);

      const stateRaw = await storage.documents.read(STORAGE_GC_DOC);
      assert.ok(stateRaw);
      assert.equal(
        (JSON.parse(stateRaw) as {version: number}).version,
        STORAGE_GC_VERSION,
      );

      // Exported sync meta must NOT include per-installation storage-gc.json.
      const exported = await exportSyncMeta(storage);
      assert.equal(exported.documents[STORAGE_GC_DOC], undefined);

      // Second run with nothing new to delete: does NOT re-run compaction.
      await purger.runOnce();
      assert.deepEqual(compactModes, ['standard']);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('deleteProject deletes only its own worktrees, and only when no work is lost', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-delete-worktrees-'));
    const dataDir = join(root, 'data');
    const repo = join(root, 'app');
    mkdirSync(dataDir, {recursive: true});
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
        {
          cwd,
          encoding: 'utf8',
        },
      );

    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'a.txt'), 'one');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: memoryStorage(),
    });

    try {
      const {store} = host.context;
      const project = store.createProject({name: 'Doomed', sources: []});
      const other = store.createProject({name: 'Stays', sources: []});
      const at = (id: string) =>
        join(dataDir, 'worktrees', project.id, id, 'app');

      const add = (id: string, extra: {adopted?: true} = {}) => {
        git(repo, 'worktree', 'add', '-q', '-b', id, at(id));
        const repos = [
          {repoRoot: repo, path: at(id), branch: id, baseBranch: 'main'},
        ];

        store.addWorktree(project.id, {id, createdAt: 1, repos, ...extra});

        return repos;
      };

      add('dirty');
      writeFileSync(join(at('dirty'), 'new.txt'), 'only copy');
      add('detached');
      git(at('detached'), 'checkout', '-q', '--detach');
      git(at('detached'), 'commit', '-q', '--allow-empty', '-m', 'no branch');
      add('merging');
      git(at('merging'), 'commit', '-q', '--allow-empty', '-m', 'ahead');
      git(repo, 'commit', '-q', '--allow-empty', '-m', 'main moves on');
      git(at('merging'), 'merge', '-q', '--no-commit', '--no-ff', 'main');
      add('adopted', {adopted: true});
      store.addWorktree(other.id, {
        id: 'shared-there',
        createdAt: 1,
        repos: add('shared'),
      });

      // Recorded twice, once as added from disk.
      store.addWorktree(project.id, {
        id: 'again',
        createdAt: 1,
        repos: add('twice'),
        adopted: true,
      });

      add('hidden');
      writeFileSync(join(at('hidden'), 'a.txt'), 'edited');
      git(at('hidden'), 'update-index', '--assume-unchanged', 'a.txt');

      // Last, so that it's gone only once the others were looked at.
      add('clean');

      const kept = [
        'dirty',
        'detached',
        'merging',
        'adopted',
        'shared',
        'twice',
        'hidden',
      ];

      host.handlers.deleteProject(project.id);
      for (let i = 0; i < 100 && existsSync(at('clean')); i++)
        await new Promise(resolve => setTimeout(resolve, 50));

      assert.deepEqual(
        ['clean', ...kept].filter(id => existsSync(at(id))),
        kept,
      );

      assert.ok(existsSync(join(at('dirty'), 'new.txt')));
      assert.doesNotMatch(git(repo, 'worktree', 'list'), /\[clean\]/);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('deleteProject waits for a worktree operation that is under way, and neither blocks the other', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-delete-locks-'));
    const dataDir = join(root, 'data');
    const repo = join(root, 'app');
    mkdirSync(dataDir, {recursive: true});
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: memoryStorage(),
    });

    try {
      const {gitLocks, store} = host.context;
      const project = store.createProject({name: 'Busy', sources: []});
      const path = join(dataDir, 'worktrees', project.id, 'wt', 'app');
      store.addWorktree(project.id, {
        id: 'wt',
        createdAt: 1,
        repos: [{repoRoot: repo, path, branch: 'wt', baseBranch: 'main'}],
      });

      // It has the project's lock, and asks for the repository's once it knows which ones it needs.
      let resolved = () => {};

      const roots = new Promise<void>(resolve => (resolved = resolve));
      const operation = gitLocks.exclusive(
        GitLocks.project(project.id, 'local'),
        async () => {
          await roots;

          return [GitLocks.repo(repo)];
        },
        async () => 'done',
      );

      host.handlers.deleteProject(project.id);
      await new Promise(resolve => setTimeout(resolve, 50));
      resolved();

      const stuck = new Promise(resolve => {
        setTimeout(() => resolve('stuck'), 3_000).unref();
      });

      assert.equal(await Promise.race([operation, stuck]), 'done');
      for (let i = 0; i < 100 && gitLocks.anyBusy(); i++)
        await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(gitLocks.anyBusy(), false);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('deleteProject cleans up cloud blobs, and drafts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-delete-project-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, {recursive: true});

    const opened = await openStorage(dataDir, true);
    const blobs = new MemoryBlobStore();

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: {...opened.storage, blobs},
    });

    try {
      const {store} = host.context;
      const project = store.createProject({name: 'Doomed', sources: []});
      const thread = store.createThread(project.id, 'Child');

      await blobs.put(`threads/${thread.id}/shot.png`, Buffer.from('png'));
      await host.context.storage.documents.write(
        VIEW_STATE_DOC,
        JSON.stringify({drafts: {[thread.id]: 'unsent'}}),
      );

      host.handlers.deleteProject(project.id);
      // Wait briefly for fire-and-forget async blob/draft cleanup in deleteProject.
      await eventually(async () => {
        const viewState =
          await host.context.storage.documents.read(VIEW_STATE_DOC);

        return (
          (await blobs.list(`threads/${thread.id}`)).length === 0 &&
          !viewState?.includes(thread.id)
        );
      });

      assert.deepEqual(await blobs.list(`threads/${thread.id}`), []);

      const viewState = JSON.parse(
        (await host.context.storage.documents.read(VIEW_STATE_DOC)) ?? '{}',
      ) as {drafts: Record<string, string>};

      assert.equal(viewState.drafts[thread.id], undefined);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('respects settings.archiveRetentionDays (including 0 to disable auto-purge)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-archive-setting-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, {recursive: true});

    const opened = await openStorage(dataDir, true);
    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: opened.storage,
    });

    try {
      const {store, settings} = host.context;
      const project = store.createProject({name: 'Setting Test', sources: []});
      const now = 1_800_000_000_000;
      const fiveDaysAgo = now - 5 * 86_400_000;

      const t = store.createThread(project.id, 'Archived 5 days ago');
      store.updateThread(t.id, {archivedAt: fiveDaysAgo});

      // Default is 3 days -> kept if configured to 7 days
      settings.update({archiveRetentionDays: 7});
      let res = await purgeExpiredArchivedThreads(host.context, {now});
      assert.deepEqual(res.deletedThreads, []);
      assert.ok(store.thread(t.id));

      // 0 disables auto-purge altogether
      settings.update({archiveRetentionDays: 0});
      res = await purgeExpiredArchivedThreads(host.context, {now});
      assert.deepEqual(res.deletedThreads, []);
      assert.ok(store.thread(t.id));

      // Switching to 3 days purges the 5-day-old archived thread
      settings.update({archiveRetentionDays: 3});
      res = await purgeExpiredArchivedThreads(host.context, {now});
      assert.deepEqual(res.deletedThreads, [t.id]);
      assert.equal(store.thread(t.id), undefined);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });
});
