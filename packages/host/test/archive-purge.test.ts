import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  chmodSync,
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

import {
  deduplicatePreviewDir,
  PREVIEW_ASSETS_DIR,
  PREVIEW_MANIFEST_NAME,
} from '../src/canvas/preview-cas.ts';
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
import {plainCipher} from '../src/key-cipher.ts';
import {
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

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  });

function initRepo(path: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main', path]);
  git(path, 'commit', '-q', '--allow-empty', '-m', 'init');
}

/** The limit these tests set, as archived threads are kept without one. */
const RETENTION_DAYS = 3;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** One pass of the purge, removing worktrees the way the host does. */
const purge = (host: Awaited<ReturnType<typeof createHost>>, now: number) =>
  purgeExpiredArchivedThreads(host.context, {
    now,
    removeWorktree: (workspaceId, worktreeId) =>
      host.handlers.removeWorktree(workspaceId, worktreeId, {
        threads: 'local',
        force: false,
      }),
  });

/** A thread the user deleted: gone from the store, with a deletion record. */
async function deletedThread(
  {context: {store}}: Awaited<ReturnType<typeof createHost>>,
  workspaceId: string,
): Promise<string> {
  const {id} = store.createThread(workspaceId, 'Deleted');
  await store.flush();
  await store.deleteThread(id);
  await store.flush();

  return id;
}

/** Makes a file or folder older than the grace period of the sweeps. */
function age(path: string): void {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(path, twoHoursAgo, twoHoursAgo);
}

describe('archived thread auto-purge', () => {
  it('purges threads archived > 3 days along with DB rows, leases, local/legacy files, blobs, pages, drafts, and worktrees', async () => {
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
      const project = store.createWorkspace({
        name: 'Test Project',
        sources: [
          {kind: 'folder', path: folderA},
          {kind: 'folder', path: folderB},
        ],
      });

      const wtExpiredDir = join(dataDir, 'worktrees', project.id, 'wt-expired');
      const wtKeptDir = join(dataDir, 'worktrees', project.id, 'wt-kept');
      initRepo(folderA);
      git(folderA, 'worktree', 'add', '-q', '-b', 'feat/expired', wtExpiredDir);
      git(folderA, 'worktree', 'add', '-q', '-b', 'feat/kept', wtKeptDir);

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
      host.context.settings.update({archiveRetentionDays: RETENTION_DAYS});
      const expiredAt = now - RETENTION_MS - 86_400_000;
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

      const res = await purge(host, now);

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
      const updatedProject = store.workspace(project.id);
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
      const project = host.context.store.createWorkspace({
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

      // Poll for fire-and-forget async cleanup under CI load.
      const deadline = Date.now() + 2000;
      let viewState: {drafts: Record<string, string>} = {drafts: {}};

      while (Date.now() < deadline) {
        viewState = JSON.parse(
          (await host.context.storage.documents.read(VIEW_STATE_DOC)) ?? '{}',
        ) as {drafts: Record<string, string>};

        const remaining = await blobs.list(`threads/${thread.id}`);

        if (
          remaining.length === 0 &&
          viewState.drafts[thread.id] === undefined
        ) {
          break;
        }

        await new Promise(resolve => setTimeout(resolve, 25));
      }

      assert.equal(host.context.store.thread(thread.id), undefined);
      assert.deepEqual(await blobs.list(`threads/${thread.id}`), []);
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
      const project = store.createWorkspace({name: 'Sweep', sources: []});
      const liveThread = store.createThread(project.id, 'Live');

      const orphanOldId = await deletedThread(host, project.id);
      const orphanFreshId = await deletedThread(host, project.id);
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

  it('keeps everything of a thread without a deletion record, or that exists again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-orphan-unrecorded-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, {recursive: true});
    const {storage: opened} = await openStorage(dataDir, true);
    const blobs = new MemoryBlobStore();

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: {...opened, blobs},
    });

    try {
      const {store, storage} = host.context;
      const project = store.createWorkspace({name: 'Sweep', sources: []});
      const deleted = await deletedThread(host, project.id);
      const restored = store.createThread(project.id, 'Restored').id;
      const unsaved = randomUUID();
      const folder = (id: string) => join(dataDir, 'threads', id);

      const threadLog = storage.threadLog as typeof storage.threadLog & {
        ids: () => Promise<string[]>;
      };

      for (const id of [deleted, restored, unsaved]) {
        await threadLog.write(id, {
          history: [{role: 'user', content: 'Hello'}],
          events: [],
        });

        await blobs.put(`threads/${id}/pic.png`, Buffer.from('x'));
        mkdirSync(folder(id), {recursive: true});
        writeFileSync(join(folder(id), 'notes.txt'), 'only copy');
        age(folder(id));
      }

      const left = async () => {
        const logs = await threadLog.ids();
        const keys = await blobs.list('threads/');

        return Object.entries({deleted, restored, unsaved}).map(
          ([name, id]) => [
            name,
            existsSync(folder(id)),
            logs.includes(id),
            keys.includes(`threads/${id}/pic.png`),
          ],
        );
      };

      const all = [
        ['deleted', true, true, true],
        ['restored', true, true, true],
        ['unsaved', true, true, true],
      ];

      const readTombstones = storage.tombstones!;

      storage.tombstones = () => Promise.reject(new Error('offline'));
      await sweepOrphanedStorage(host.context);
      assert.deepEqual(await left(), all, 'unreadable deletion records');

      storage.tombstones = undefined;
      await sweepOrphanedStorage(host.context);
      assert.deepEqual(await left(), all, 'no deletion records');

      storage.tombstones = async kind => [
        ...(await readTombstones(kind)),
        {kind: 'threads', id: restored, deletedAt: 1},
      ];

      const sweep = await sweepOrphanedStorage(host.context);

      assert.deepEqual(await left(), [
        ['deleted', false, false, false],
        ['restored', true, true, true],
        ['unsaved', true, true, true],
      ]);

      assert.equal(sweep.removedThreadEntries, 1);
      assert.equal(sweep.removedDbThreadLogs, 1);
      assert.equal(sweep.removedCloudBlobThreads, 1);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it("keeps a live conversation's page files when its list is damaged, until that conversation is deleted", async t => {
    t.mock.method(console, 'warn', () => {});
    const root = await mkdtemp(join(tmpdir(), 'loop-orphan-pages-'));
    const dataDir = join(root, 'data');
    const repo = join(root, 'app');
    mkdirSync(dataDir, {recursive: true});
    mkdirSync(repo);

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: memoryStorage(),
    });

    try {
      const {store} = host.context;
      const project = store.createWorkspace({
        name: 'App',
        sources: [{kind: 'folder', path: repo}],
      });

      const threadWithPage = async (title: string) => {
        const {id} = store.createThread(project.id, title);
        const page = join(store.attachmentsDir(id), 'previews', 'page');
        mkdirSync(page, {recursive: true});
        writeFileSync(join(page, 'index.html'), `<p>${title}</p>`);
        const {files} = await deduplicatePreviewDir(page, dataDir);
        const stored = join(
          dataDir,
          PREVIEW_ASSETS_DIR,
          `${files['index.html']!.sha256}.gz`,
        );

        return {id, page, stored};
      };

      const live = await threadWithPage('Live');
      const deleted = await threadWithPage('Deleted');
      writeFileSync(join(live.page, PREVIEW_MANIFEST_NAME), '{"version":1,');
      await store.deleteThread(deleted.id);
      await store.flush();

      const now = Date.now() + 2 * 60 * 60 * 1000;
      const paused = await sweepOrphanedStorage(host.context, {now});
      assert.equal(paused.removedPreviewAssets, 0);
      assert.equal(existsSync(live.stored), true);

      await store.deleteThread(live.id);
      await store.flush();

      const resumed = await sweepOrphanedStorage(host.context, {now});
      assert.equal(resumed.removedPreviewAssets, 2);
      assert.equal(existsSync(live.stored), false);
      assert.equal(existsSync(deleted.stored), false);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('removes only empty folder trees from worktrees, and never follows links', async t => {
    const root = await mkdtemp(join(tmpdir(), 'loop-orphan-empty-'));
    const dataDir = join(root, 'data');
    const repo = join(root, 'app');
    mkdirSync(dataDir, {recursive: true});
    initRepo(repo);
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'ignore');

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: memoryStorage(),
    });

    const worktrees = join(dataDir, 'worktrees');
    const folder = (id: string) => join(worktrees, 'lost', id);
    const locked = join(folder('unreadable'), 'locked');

    try {
      mkdirSync(join(folder('empty'), 'app', 'src'), {recursive: true});

      git(
        repo,
        'worktree',
        'add',
        '-q',
        '-b',
        'x',
        join(folder('ignored'), 'app'),
      );

      writeFileSync(join(folder('ignored'), 'app', '.env'), 'only copy');
      mkdirSync(folder('plain'));
      writeFileSync(join(folder('plain'), 'notes.txt'), 'only copy');

      const outside = join(root, 'outside');
      mkdirSync(join(outside, 'mine'), {recursive: true});
      age(join(outside, 'mine'));
      age(outside);
      // Junctions, as Windows needs no special rights for them.
      symlinkSync(outside, folder('link'), 'junction');
      mkdirSync(folder('link-inside'));
      symlinkSync(outside, join(folder('link-inside'), 'app'), 'junction');
      symlinkSync(outside, join(worktrees, 'linked-workspace'), 'junction');

      const ids = ['empty', 'ignored', 'plain', 'link', 'link-inside'];

      // Windows has no such mode, and root reads every folder.
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        mkdirSync(locked, {recursive: true});
        chmodSync(locked, 0o000);
        ids.push('unreadable');
      } else {
        t.diagnostic('unreadable folder not covered here');
      }

      for (const id of ids) age(folder(id));

      const sweep = await sweepOrphanedStorage(host.context);

      assert.deepEqual(
        ids.filter(id => existsSync(folder(id))),
        ids.filter(id => id !== 'empty'),
      );

      assert.ok(existsSync(join(folder('ignored'), 'app', '.env')));
      assert.ok(existsSync(join(folder('link-inside'), 'app')));
      assert.ok(existsSync(join(outside, 'mine')));
      assert.equal(sweep.removedWorktreeDirs, 1);
    } finally {
      if (existsSync(locked)) chmodSync(locked, 0o700);
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });

  it('keeps orphaned worktrees that hold files or are still in use', async () => {
    const root = await mkdtemp(join(tmpdir(), 'loop-orphan-unsaved-'));
    const dataDir = join(root, 'data');
    const repo = join(root, 'app');
    mkdirSync(dataDir, {recursive: true});
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
        {cwd, encoding: 'utf8'},
      );

    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'a.txt'), 'one');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');

    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage: memoryStorage(),
    });

    try {
      const {store} = host.context;
      const project = store.createWorkspace({name: 'Sweep', sources: []});
      const now = Date.now();
      const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
      const folder = (id: string) => join(dataDir, 'worktrees', project.id, id);

      const add = (id: string) => {
        const checkout = join(folder(id), 'app');
        git(repo, 'worktree', 'add', '-q', '-b', id, checkout);

        return checkout;
      };

      add('clean');
      writeFileSync(join(add('dirty'), 'new.txt'), 'only copy');
      const detached = add('detached');
      git(detached, 'checkout', '-q', '--detach');
      git(detached, 'commit', '-q', '--allow-empty', '-m', 'on no branch');
      writeFileSync(join(add('broken'), '.git'), 'gitdir: /nowhere');
      add('threaded');
      store.createThread(project.id, 'Works there', undefined, 'threaded');
      const adopted = add('adopted');
      store.addWorktree(project.id, {
        id: 'another-id',
        createdAt: 1,
        repos: [
          {
            repoRoot: repo,
            path: adopted,
            branch: 'adopted',
            baseBranch: 'main',
          },
        ],
      });

      // Nothing but being in use keeps this one.
      mkdirSync(join(folder('empty-threaded'), 'app'), {recursive: true});

      store.createThread(
        project.id,
        'Works there',
        undefined,
        'empty-threaded',
      );

      const ids = [
        'clean',
        'dirty',
        'detached',
        'broken',
        'threaded',
        'adopted',
        'empty-threaded',
      ];

      for (const id of ids) utimesSync(folder(id), twoHoursAgo, twoHoursAgo);

      const sweep = await sweepOrphanedStorage(host.context, {now});

      assert.deepEqual(
        ids.filter(id => existsSync(folder(id))),
        ids,
      );

      assert.equal(sweep.removedWorktreeDirs, 0);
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
      const project = cloudHost.context.store.createWorkspace({
        name: 'SyncProj',
        sources: [],
      });

      const now = Date.now();
      cloudHost.context.settings.update({archiveRetentionDays: RETENTION_DAYS});
      const oldArchived = now - RETENTION_MS - 86_400_000;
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
      const res = await purge(cloudHost, now);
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
      // Seed a thread_logs row left behind by a deleted thread.
      const project = host.context.store.createWorkspace({
        name: 'Upgrade',
        sources: [],
      });

      const orphanDbId = await deletedThread(host, project.id);
      await storage.threadLog.write(orphanDbId, {
        history: [{role: 'user', content: [{type: 'text', text: 'ghost'}]}],
        events: [],
      });

      const threadLogWithIds = storage.threadLog as typeof storage.threadLog & {
        ids: () => Promise<string[]>;
      };

      assert.equal((await threadLogWithIds.ids()).includes(orphanDbId), true);

      const purger = new ArchivePurger(host.context, {
        removeWorktree: host.handlers.removeWorktree,
      });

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

  it('deleteProject cleans up cloud blobs, drafts, and local worktree dirs', async () => {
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
      const project = store.createWorkspace({name: 'Doomed', sources: []});
      const thread = store.createThread(project.id, 'Child');
      const wtDir = join(dataDir, 'worktrees', project.id, 'wt-1');
      mkdirSync(wtDir, {recursive: true});
      store.addWorktree(project.id, {
        id: 'wt-1',
        createdAt: 1,
        repos: [
          {
            repoRoot: root,
            path: wtDir,
            branch: 'feat/doomed',
            baseBranch: 'main',
          },
        ],
      });

      await blobs.put(`threads/${thread.id}/shot.png`, Buffer.from('png'));
      await host.context.storage.documents.write(
        VIEW_STATE_DOC,
        JSON.stringify({drafts: {[thread.id]: 'unsent'}}),
      );

      host.handlers.deleteWorkspace(project.id);
      // Wait briefly for fire-and-forget async blob/draft cleanup in deleteProject.
      await new Promise(resolve => setTimeout(resolve, 100));

      assert.equal(existsSync(wtDir), false);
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

  it('keeps archived threads by default, and respects settings.archiveRetentionDays (including 0 to disable auto-purge)', async () => {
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
      const project = store.createWorkspace({
        name: 'Setting Test',
        sources: [],
      });

      const now = 1_800_000_000_000;
      const fiveDaysAgo = now - 5 * 86_400_000;

      const t = store.createThread(project.id, 'Archived 5 days ago');
      store.updateThread(t.id, {archivedAt: fiveDaysAgo});

      // Kept however long ago it was archived, until a limit is set
      let res = await purge(host, now + 10 * 365 * 86_400_000);
      assert.deepEqual(res.deletedThreads, []);
      assert.ok(store.thread(t.id));

      settings.update({archiveRetentionDays: 7});
      res = await purge(host, now);
      assert.deepEqual(res.deletedThreads, []);
      assert.ok(store.thread(t.id));

      // 0 disables auto-purge altogether
      settings.update({archiveRetentionDays: 0});
      res = await purge(host, now);
      assert.deepEqual(res.deletedThreads, []);
      assert.ok(store.thread(t.id));

      // Switching to 3 days purges the 5-day-old archived thread
      settings.update({archiveRetentionDays: 3});
      res = await purge(host, now);
      assert.deepEqual(res.deletedThreads, [t.id]);
      assert.equal(store.thread(t.id), undefined);
    } finally {
      await host.dispose();
      await rm(root, {recursive: true, force: true});
    }
  });
});
