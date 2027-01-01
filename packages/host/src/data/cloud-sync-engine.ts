import {createHash, randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {gzip} from 'node:zlib';

import {API_ROUTES} from '@n8n-werk/protocol/constants';
import type {AccountSyncProgress} from '@n8n-werk/protocol/host-api/types';
import {
  API_VERSION_HEADER,
  HOST_API_VERSION,
  refuseHostVersion,
} from '@n8n-werk/protocol/host-api/wire';

import {plainCipher} from '../key-cipher';
import type {ThreadData} from '../stores/workspace/types';
import {EAGER_BLOB_PREFIXES} from './blob-sync';
import {
  DOC_SYNC_META,
  filterDocSyncMeta,
  parseDocSyncMeta,
  serializeDocSyncMeta,
} from './doc-sync-meta';
import {RemoteSyncWatcher, type RemoteSyncScope} from './remote-sync-watcher';
import {ThreadMovedError, type ThreadRuns} from './runs/thread-runs';
import type {Storage} from './storage';
import {
  blobExistsOnDisk,
  blobsMatch,
  type BlobStatCache,
  buildSyncManifest,
  diffSyncManifests,
  exportSyncMeta,
  findDirtyLocalBlobs,
  foldOlderTurn,
  hasTurnsOf,
  importSyncMeta,
  importSyncThreadBatch,
  readSyncBlob,
  SYNC_BLOB_BATCH_BYTES,
  SYNC_SMALL_BLOB_BYTES,
  SYNC_THREAD_BATCH_BYTES,
  type SyncBlobBatch,
  type SyncFetchedThreads,
  type SyncManifest,
  type SyncMeta,
  type SyncThreadBatchResult,
  type SyncThreadMarks,
  turnsMark,
  writeSyncBlob,
} from './sync';

const gzipAsync = promisify(gzip);

/** A thread as it was when both sides last had the same. */
interface SyncedThread {
  events: number;
  /** Its `turnsMark`. */
  turns?: string;
  /** Its versions on this computer and in Cloud; a side without one is told by its events alone. */
  here?: number;
  there?: number;
}

/** Debounce window for coalescing bursty local writes before pushing incremental deltas to Cloud. */
const FLUSH_DEBOUNCE_MS = 2_500;
/** Number of threads compared per request when it isn't known what was last synced. */
const THREAD_MARKS_BATCH_SIZE = 200;
/** Number of threads fetched per `POST /api/sync/threads/fetch` batch. */
const THREAD_FETCH_BATCH_SIZE = 25;
/** Concurrent thread upload batches (matches server's 3-slot semaphore). */
const THREAD_UPLOAD_CONCURRENCY = 3;
/** Concurrent small-blob batch uploads. */
const SMALL_BLOB_BATCH_CONCURRENCY = 2;
/** Concurrent large-blob uploads/downloads. */
const LARGE_BLOB_CONCURRENCY = 4;
/** Initial retry delay (ms) when offline or encountering transient server errors. */
const PENDING_CONFLICTS_DOC = 'sync-pending-conflicts.json';
const SYNCED_THREADS_DOC = 'sync-synced-threads.json';
const RETRY_BASE_MS = 15_000;
/** Max retry delay (ms) when offline. */
const RETRY_MAX_MS = 60_000;

export type CloudSyncState = 'idle' | 'syncing' | 'offline' | 'error';

export type LocalStorageChange =
  | {kind: 'meta'; doc?: string}
  | {kind: 'thread'; threadId: string};

interface CloudSyncAccount {
  serverUrl: string;
  token: string;
  onUnauthorized?: () => void;
}

export interface CloudSyncEngineOptions {
  storage: Storage;
  dataDir: string;
  hostId: string;
  account: CloudSyncAccount;
  onProgress: (progress: AccountSyncProgress | undefined) => void;
  onState: (state: CloudSyncState, error?: string) => void;
  onRemoteApplied: (scope: RemoteSyncScope) => Promise<void>;
  /** Logs that sync replaced with the server's longer copy, e.g. a month of usage; called before `onRemoteApplied`. */
  onLogsApplied?: (streams: string[]) => Promise<void>;
  fetch?: typeof fetch;
  /** Override the local-write flush debounce window (ms); defaults to `FLUSH_DEBOUNCE_MS` (2_500). */
  flushDebounceMs?: number;
  /** Override the initial retry delay (ms); defaults to `RETRY_BASE_MS` (15_000). */
  retryBaseMs?: number;
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.includes('aborted'))
  );
}

function isLikelyOfflineError(err: unknown): boolean {
  if (err instanceof HttpStatusError) return false;
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();

  return (
    err.name === 'TypeError' ||
    msg.includes('fetch failed') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('enetunreach') ||
    msg.includes('etimedout') ||
    msg.includes('network')
  );
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let next = 0;

  const runners = Array.from(
    {length: Math.min(limit, items.length)},
    async () => {
      while (next < items.length) {
        if (signal?.aborted) return;
        const item = items[next++]!;
        await worker(item);
      }
    },
  );

  await Promise.all(runners);
}

/**
 * Wraps a local `Storage` with a zero-overhead read pass-through and a write listener so `CloudSyncEngine`
 * knows which metadata or thread IDs changed locally without polling or scanning manifests.
 */
export function observeStorage(
  storage: Storage,
  getListener: () => ((change: LocalStorageChange) => void) | undefined,
): Storage {
  const notify = (change: LocalStorageChange) => {
    try {
      getListener()?.(change);
    } catch {
      // Never let sync bookkeeping disrupt a local write.
    }
  };

  // A turn's steps stay here until it ends; that puts them in the conversation, which is what syncs.
  const {runs: base} = storage.threadLog;
  const runs = Object.assign(Object.create(base) as ThreadRuns, {
    append: async (...args: Parameters<ThreadRuns['append']>) => {
      const result = await base.append(...args);
      if (result === 'saved' && args[3].release === 'finish')
        notify({kind: 'thread', threadId: args[0]});

      return result;
    },
    appendIdle: async (...args: Parameters<ThreadRuns['appendIdle']>) => {
      const changed = await base.appendIdle(...args);
      if (changed) notify({kind: 'thread', threadId: args[0]});

      return changed;
    },
  });

  return {
    ...storage,
    // Not a copy of its fields: the app picks up what sync brings in only from what is still a `WorkspaceFile`.
    workspace: new Proxy(storage.workspace, {
      get(target, prop) {
        if (prop === 'write') {
          return async (
            batch: Parameters<Storage['workspace']['write']>[0],
          ) => {
            await target.write(batch);
            if (Object.keys(batch).some(kind => kind !== 'selection'))
              notify({kind: 'meta'});
          };
        }

        const value = Reflect.get(target, prop, target);

        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    documents: new Proxy(storage.documents, {
      get(target, prop) {
        if (prop === 'write') {
          return async (name: string, text: string) => {
            await target.write(name, text);

            if (
              name !== DOC_SYNC_META &&
              name !== 'storage-gc.json' &&
              !name.startsWith('linear-cache/')
            ) {
              notify({kind: 'meta', doc: name});
            }
          };
        }

        const value = Reflect.get(target, prop, target);

        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    threadLog: new Proxy(storage.threadLog, {
      get(target, prop, receiver) {
        if (prop === 'runs') return runs;

        if (prop === 'write') {
          return async (...args: Parameters<Storage['threadLog']['write']>) => {
            await target.write(...args);
            notify({kind: 'thread', threadId: args[0]});
          };
        }

        if (prop === 'writePatch' && target.writePatch) {
          return async (
            ...args: Parameters<NonNullable<Storage['threadLog']['writePatch']>>
          ) => {
            const res = await target.writePatch!(...args);
            if (res.applied) notify({kind: 'thread', threadId: args[0]});

            return res;
          };
        }

        if (prop === 'writeBatch' && target.writeBatch) {
          return async (
            entries: Parameters<
              NonNullable<Storage['threadLog']['writeBatch']>
            >[0],
          ) => {
            await target.writeBatch!(entries);

            for (const entry of entries) {
              notify({kind: 'thread', threadId: entry.id});
            }
          };
        }

        if (prop === 'recover' && target.recover) {
          return async (
            id: string,
            opts?: Parameters<NonNullable<Storage['threadLog']['recover']>>[1],
          ) => {
            const res = await target.recover!(id, opts);
            if (res.recovered) notify({kind: 'thread', threadId: id});

            return res;
          };
        }

        if (prop === 'remove') {
          return async (id: string) => {
            await target.remove(id);
            notify({kind: 'meta'});
          };
        }

        const value = Reflect.get(target, prop, receiver);

        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
  };
}

/**
 * Local-first background cloud sync engine.
 *
 * Keeps the desktop's local Postgres/file storage as the live source of truth while continuously
 * reconciling with the user's cloud account:
 * - Immediate (<1s) non-blocking sync of workspaces, settings, bots, API keys, and recent threads on sign-in.
 * - Background, newest-first chunked upload/download of remaining thread history and blobs with per-thread
 *   `syncingThreadIds` reporting so the UI can show minimal sync indicators on importing threads.
 * - Debounced incremental delta pushes on local writes and live SSE pulls (`/api/sync/events`) for remote writes.
 * - Instant, clean cancellation on sign-out with zero host restarts or local data loss.
 */
export class CloudSyncEngine {
  private readonly base: string;
  private readonly origin = randomUUID();
  private readonly fetchImpl: typeof fetch;
  private readonly ac = new AbortController();
  private watcher: RemoteSyncWatcher | undefined;
  private stopped = false;
  private initialSyncDone = false;
  private initialSyncRunning = false;
  private blobBatchSupported = true;
  private dirtyMeta = false;
  /** Exact document paths modified locally since last flush, so unrelated workspace edits never overwrite newer remote settings/credentials. */
  private readonly dirtyDocs = new Set<string>();
  private readonly dirtyThreads = new Set<string>();
  /** Documents and threads currently being uploaded so concurrent remote updates never overwrite in-flight local edits. */
  private readonly inflightDocs = new Set<string>();
  private readonly inflightThreads = new Set<string>();
  /** Threads whose shorter local revision was rejected by Cloud because another device changed the thread; protected from remote overwrite without retry-looping. */
  private readonly conflictedThreads = new Set<string>();
  /** Threads whose upload waits for a turn in Cloud to end; their base is in `pendingConflictBases`, which keeps them safe until then. */
  private readonly busyInCloud = new Set<string>();
  /** Durable map of threadId -> Cloud base event count for conflicts whose Cloud copy was forked locally and whose local revision is awaiting upload. */
  private readonly pendingConflictBases = new Map<string, number>();
  /** Monotonic per-thread upload generation so a stale remote fetch started before an upload completed is discarded. */
  private readonly threadUploadGen = new Map<string, number>();
  /** In-flight remote-change promises so flushDirty waits for any active re-fetch before uploading. */
  private readonly activeRemoteChanges = new Set<Promise<void>>();
  /** Specific thread IDs whose single-thread remote fetch was deferred while local edits were active (drains even when event counts match). */
  private readonly pendingRefetchThreads = new Set<string>();
  private pendingRemoteResync = false;
  private remoteChangeErrored = false;
  /** What was last synced of each thread, kept across restarts, so edits of earlier messages sync without erasing the other side's. */
  private readonly synced = new Map<string, SyncedThread>();
  /** Tracks local SHA-256 hashes of blobs known to match Cloud so unchanged local files are never treated as conflicts. */
  private readonly syncedBlobHashes = new Map<string, string>();
  /** Stat cache (`mtimeMs` + `size`) populated during hashing so incremental sync never re-reads unchanged attachments. */
  private readonly blobStatCache: BlobStatCache = new Map();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushRunning = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private remoteRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private watcherRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly flushDebounceMs: number;
  private readonly retryBaseMs: number;
  private retryDelayMs: number;
  private remoteRetryDelayMs: number;

  constructor(private readonly opts: CloudSyncEngineOptions) {
    this.base = opts.account.serverUrl.replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.flushDebounceMs = opts.flushDebounceMs ?? FLUSH_DEBOUNCE_MS;
    this.retryBaseMs = opts.retryBaseMs ?? RETRY_BASE_MS;
    this.retryDelayMs = this.retryBaseMs;
    this.remoteRetryDelayMs = this.retryBaseMs;
  }

  start(): void {
    if (this.stopped) return;
    void this.runInitialSync();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.ac.abort();
    this.watcher?.stop();
    this.watcher = undefined;

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }

    if (this.remoteRetryTimer) {
      clearTimeout(this.remoteRetryTimer);
      this.remoteRetryTimer = undefined;
    }

    if (this.watcherRetryTimer) {
      clearTimeout(this.watcherRetryTimer);
      this.watcherRetryTimer = undefined;
    }

    this.opts.onProgress(undefined);
  }

  /**
   * Called by `observeStorage` whenever local storage mutates.
   * Remote imports write directly to the underlying unobserved storage, so every
   * notification arriving here is a genuine local write (even during a concurrent import).
   */
  notifyLocalWrite(change: LocalStorageChange): void {
    if (this.stopped) return;

    if (change.kind === 'meta') {
      this.dirtyMeta = true;
      if (change.doc) this.dirtyDocs.add(change.doc);
    } else {
      this.dirtyThreads.add(change.threadId);
    }

    if (this.initialSyncDone) {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.stopped || this.flushTimer) return;

    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flushDirty();
    }, this.flushDebounceMs);

    this.flushTimer.unref?.();
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_MAX_MS);

    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.stopped) return;

      void (async () => {
        if (!this.initialSyncDone) {
          await this.runInitialSync();

          return;
        }

        if (this.dirtyMeta || this.dirtyThreads.size > 0) {
          await this.flushDirty();
        }

        if (this.pendingRemoteResync && !this.stopped) {
          this.pendingRemoteResync = false;
          await this.handleRemoteChange('all');
        }
      })();
    }, delay);

    this.retryTimer.unref?.();
  }

  private resetRetry(): void {
    this.retryDelayMs = this.retryBaseMs;

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private scheduleRemoteRetry(): void {
    if (this.stopped || this.remoteRetryTimer) return;
    const delay = this.remoteRetryDelayMs;
    this.remoteRetryDelayMs = Math.min(
      this.remoteRetryDelayMs * 2,
      RETRY_MAX_MS,
    );

    this.remoteRetryTimer = setTimeout(() => {
      this.remoteRetryTimer = undefined;
      if (this.stopped) return;

      if (this.pendingRemoteResync) {
        this.pendingRemoteResync = false;
        void this.handleRemoteChange('all');
      }
    }, delay);

    this.remoteRetryTimer.unref?.();
  }

  private resetRemoteRetry(): void {
    this.remoteRetryDelayMs = this.retryBaseMs;

    if (this.remoteRetryTimer) {
      clearTimeout(this.remoteRetryTimer);
      this.remoteRetryTimer = undefined;
    }
  }

  private scheduleWatcherRetry(): void {
    if (this.stopped || this.watcherRetryTimer) return;

    this.watcherRetryTimer = setTimeout(() => {
      this.watcherRetryTimer = undefined;
      if (this.stopped) return;
      this.startWatcher();

      if (!this.initialSyncDone && !this.initialSyncRunning) {
        void this.runInitialSync();
      } else if (this.initialSyncDone) {
        // Start the catch-up pull before flushing local edits so `flushDirty()` awaits it via
        // `waitForActiveRemoteChanges()`, ensuring missed remote changes are fetched and
        // `remoteChangeErrored` clears without racing a freshly uploaded setting.
        void this.handleRemoteChange('all');

        if (this.dirtyMeta || this.dirtyThreads.size > 0) {
          void this.flushDirty();
        }
      }
    }, this.retryBaseMs);

    this.watcherRetryTimer.unref?.();
  }

  private startWatcher(): void {
    if (this.stopped || this.watcher) return;

    this.watcher = new RemoteSyncWatcher({
      serverUrl: this.base,
      token: this.opts.account.token,
      origin: this.origin,
      fetch: this.fetchImpl,
      onUnauthorized: () => {
        // RemoteSyncWatcher stops itself on 401; clear the handle and retry the watcher on its own
        // timer so it cannot start a duplicate initial sync or be cancelled by initialSync finishing.
        this.watcher?.stop();
        this.watcher = undefined;
        this.remoteChangeErrored = true;
        this.opts.onState('error', 'Verifying cloud session…');
        this.opts.account.onUnauthorized?.();
        this.scheduleWatcherRetry();
      },
      onVersionMismatch: message => {
        // RemoteSyncWatcher stops itself on 426 / version skew; surface the error and retry on a timer
        // so live sync recovers automatically once a rolling server deploy completes.
        this.watcher?.stop();
        this.watcher = undefined;
        this.remoteChangeErrored = true;
        this.opts.onState('error', message);
        this.scheduleWatcherRetry();
      },
      onChange: scope => {
        void this.handleRemoteChange(scope);
      },
    });

    this.watcher.start();
  }

  private async runInitialSync(): Promise<void> {
    if (this.stopped || this.initialSyncRunning) return;
    this.initialSyncRunning = true;
    this.opts.onState('syncing');

    try {
      // Restore any conflict recoveries that did not finish uploading before the previous app exit.
      await this.loadSynced();

      // Phase 1 (<1s): Sync workspaces, settings, bots, API keys, MCP servers immediately in both directions.
      const remoteMeta = await this.fetchJson<SyncMeta>(API_ROUTES.syncMeta);
      if (this.stopped) return;

      const remoteDocMeta = remoteMeta.documents[DOC_SYNC_META];
      const cleanInitialDocs: Record<string, string> = {};
      const dirtyInitialDocs: Record<string, string> = {};

      for (const [name, text] of Object.entries(remoteMeta.documents)) {
        if (name === DOC_SYNC_META) continue;

        if (this.dirtyDocs.has(name) || this.inflightDocs.has(name)) {
          dirtyInitialDocs[name] = text;
        } else {
          cleanInitialDocs[name] = text;
        }
      }

      const cleanInitialNames = new Set(Object.keys(cleanInitialDocs));
      const dirtyInitialNames = new Set(Object.keys(dirtyInitialDocs));

      if (remoteDocMeta !== undefined) {
        const parsedRemoteDocMeta = parseDocSyncMeta(remoteDocMeta);
        cleanInitialDocs[DOC_SYNC_META] = serializeDocSyncMeta(
          filterDocSyncMeta(parsedRemoteDocMeta, cleanInitialNames),
        );

        if (dirtyInitialNames.size > 0) {
          dirtyInitialDocs[DOC_SYNC_META] = serializeDocSyncMeta(
            filterDocSyncMeta(parsedRemoteDocMeta, dirtyInitialNames),
          );
        }
      }

      const imported = await importSyncMeta(
        this.opts.storage,
        {...remoteMeta, documents: cleanInitialDocs},
        'merge',
        plainCipher,
      );

      await this.logsApplied(imported.logStreams);

      let dirtyImportedDocuments = 0;

      if (dirtyInitialNames.size > 0 && !this.stopped) {
        const dirtyImported = await importSyncMeta(
          this.opts.storage,
          {version: 1, collections: {}, documents: dirtyInitialDocs, logs: {}},
          'merge',
          plainCipher,
          {preferIncoming: false},
        );

        dirtyImportedDocuments = dirtyImported.documents;
      }

      if (
        imported.records > 0 ||
        imported.documents > 0 ||
        imported.logEntries > 0 ||
        dirtyImportedDocuments > 0
      ) {
        await this.opts.onRemoteApplied('all');
      }

      if (this.stopped) return;

      const localMeta = await exportSyncMeta(this.opts.storage, plainCipher);
      await this.postGzipJson(API_ROUTES.syncMeta, {
        ...localMeta,
        mode: 'merge',
        hostId: this.opts.hostId,
      });

      if (this.stopped) return;

      // Start live SSE listener immediately once metadata is in sync.
      this.startWatcher();

      // Phase 2: Diff manifests to find threads & blobs needing transfer in either direction.
      const [localManifest, remoteManifest] = await Promise.all([
        buildSyncManifest(this.opts.storage, {
          dataDir: this.opts.dataDir,
          blobStatCache: this.blobStatCache,
        }),
        this.fetchJson<SyncManifest>(API_ROUTES.syncManifest),
      ]);

      if (this.stopped) return;

      const toUpload = diffSyncManifests(
        localManifest,
        remoteManifest,
        'merge',
      );

      const toDownload = diffSyncManifests(
        remoteManifest,
        localManifest,
        'merge',
      );

      // Event counts alone don't say which side changed since they last synced; what was synced then does.
      const moved = await this.changedSides(localManifest, remoteManifest);
      if (this.stopped) return;
      const undecided = (id: string) => !moved.has(id);
      toUpload.threadIds = toUpload.threadIds.filter(undecided);
      toDownload.threadIds = toDownload.threadIds.filter(undecided);

      for (const [id, side] of moved) {
        if (side === 'here') toUpload.threadIds.push(id);
        else if (side === 'there') toDownload.threadIds.push(id);
      }

      // Record local SHA-256 hashes for blobs already matching Cloud (using blobsMatch so SHA-256 vs MD5 compares cleanly).
      for (const [key, localMeta] of Object.entries(localManifest.blobs)) {
        const remoteMeta = remoteManifest.blobs[key];

        if (
          remoteMeta &&
          blobsMatch(localMeta, remoteMeta) &&
          localMeta.sha256
        ) {
          this.syncedBlobHashes.set(key, localMeta.sha256);
        }
      }

      // Detect blob conflicts (same path modified on both local and Cloud).
      // Preserve both versions: save the Cloud copy as a `.cloud-conflict` sibling instead of
      // overwriting the local file before upload.
      const uploadBlobSet = new Set(toUpload.blobKeys);
      const conflictBlobKeys = new Set(
        toDownload.blobKeys.filter(k => uploadBlobSet.has(k)),
      );

      const sortNewest = (
        ids: readonly string[],
        manifest: SyncManifest,
      ): string[] =>
        [...ids].sort(
          (a, b) =>
            (manifest.threads[b]?.updatedAt ?? 0) -
            (manifest.threads[a]?.updatedAt ?? 0),
        );

      const downloadThreadIds = sortNewest(
        toDownload.threadIds.filter(id => !this.pendingConflictBases.has(id)),
        remoteManifest,
      );

      const pendingConflictUploadIds = [
        ...this.pendingConflictBases.keys(),
      ].filter(id => !toUpload.threadIds.includes(id));

      const uploadThreadIds = sortNewest(
        [...toUpload.threadIds, ...pendingConflictUploadIds],
        localManifest,
      );

      const syncingThreadIds = new Set<string>([
        ...downloadThreadIds,
        ...uploadThreadIds,
      ]);

      const totalThreads = downloadThreadIds.length + uploadThreadIds.length;
      let doneThreads = 0;

      const emitThreadProgress = (
        label: string,
        direction: 'upload' | 'download' | 'sync',
      ) => {
        if (this.stopped) return;
        this.opts.onProgress({
          direction,
          stage: 'threads',
          label,
          done: doneThreads,
          total: totalThreads,
          bytesDone: 0,
          bytesTotal: 0,
          alreadySynced: toUpload.alreadySyncedThreads,
          syncingThreadIds: [...syncingThreadIds],
        });
      };

      // Phase 3: Eager config blobs (themes, skills, bots) first so UI assets appear right away.
      const eagerPrefixes = EAGER_BLOB_PREFIXES.map(p => `${p}/`);
      const isEager = (k: string) => eagerPrefixes.some(p => k.startsWith(p));

      const eagerUploadBlobs = toUpload.blobKeys.filter(isEager);
      const bgUploadBlobs = toUpload.blobKeys.filter(k => !isEager(k));
      const eagerDownloadBlobs = toDownload.blobKeys.filter(isEager);
      const bgDownloadBlobs = toDownload.blobKeys.filter(k => !isEager(k));

      if (eagerDownloadBlobs.length > 0) {
        await this.downloadBlobs(
          eagerDownloadBlobs,
          conflictBlobKeys,
          new Set(Object.keys(localManifest.blobs)),
        );
      }

      if (eagerUploadBlobs.length > 0 && !this.stopped) {
        await this.uploadBlobsBatched(eagerUploadBlobs, localManifest);
      }

      // Phase 4: Sync threads newest-first (downloads first so cloud/other-device threads open immediately).
      if (totalThreads > 0 && !this.stopped) {
        emitThreadProgress(
          totalThreads === 1
            ? 'Syncing 1 thread…'
            : `Syncing 0 of ${totalThreads} threads…`,
          downloadThreadIds.length > 0 ? 'download' : 'upload',
        );
      }

      if (downloadThreadIds.length > 0 && !this.stopped) {
        for (
          let i = 0;
          i < downloadThreadIds.length;
          i += THREAD_FETCH_BATCH_SIZE
        ) {
          if (this.stopped) return;
          const batchIds = downloadThreadIds.slice(
            i,
            i + THREAD_FETCH_BATCH_SIZE,
          );

          const res = await this.postJson<SyncFetchedThreads>(
            API_ROUTES.syncThreadsFetch,
            {ids: batchIds},
          );

          if (this.stopped) return;

          const imported = await this.importThreads(res);

          for (const id of batchIds) syncingThreadIds.delete(id);
          for (const id of imported)
            await this.opts.onRemoteApplied({threadId: id});
          doneThreads += batchIds.length;
          emitThreadProgress(
            `Syncing ${doneThreads} of ${totalThreads} threads…`,
            'download',
          );
        }
      }

      if (uploadThreadIds.length > 0 && !this.stopped) {
        const conflictUploads = uploadThreadIds.filter(id =>
          this.pendingConflictBases.has(id),
        );

        const regularUploads = uploadThreadIds.filter(
          id => !this.pendingConflictBases.has(id),
        );

        const onUploaded = (sentIds: string[]) => {
          for (const id of sentIds) syncingThreadIds.delete(id);
          doneThreads += sentIds.length;
          emitThreadProgress(
            `Syncing ${doneThreads} of ${totalThreads} threads…`,
            'upload',
          );
        };

        if (conflictUploads.length > 0 && !this.stopped) {
          await this.uploadThreadIds(conflictUploads, onUploaded);
        }

        if (regularUploads.length > 0 && !this.stopped) {
          await this.uploadThreadIds(regularUploads, onUploaded);
        }
      }

      // Phase 5: Background blobs (attachments, previews, subagent logs).
      const totalBgBlobs = bgDownloadBlobs.length + bgUploadBlobs.length;

      if (totalBgBlobs > 0 && !this.stopped) {
        this.opts.onProgress({
          direction: bgDownloadBlobs.length > 0 ? 'download' : 'upload',
          stage: 'blobs',
          label:
            totalBgBlobs === 1
              ? 'Syncing 1 attachment…'
              : `Syncing ${totalBgBlobs} attachments…`,
          done: 0,
          total: totalBgBlobs,
          bytesDone: 0,
          bytesTotal: 0,
          syncingThreadIds: [],
        });
      }

      if (bgDownloadBlobs.length > 0 && !this.stopped) {
        await this.downloadBlobs(
          bgDownloadBlobs,
          conflictBlobKeys,
          new Set(Object.keys(localManifest.blobs)),
        );
      }

      if (bgUploadBlobs.length > 0 && !this.stopped) {
        await this.uploadBlobsBatched(bgUploadBlobs, localManifest);
      }

      if (this.stopped) return;

      await this.compareUnknown(
        [...moved].flatMap(([id, side]) =>
          side === 'neither' && !this.synced.has(id) ? [id] : [],
        ),
        localManifest,
      );

      if (this.stopped) return;

      this.initialSyncDone = true;
      if (!this.watcher) this.startWatcher();
      this.resetRetry();
      this.opts.onProgress(undefined);
      this.opts.onState('idle');

      // Wait for any in-flight live fetches started during initial sync, then drain deferred remote updates once
      // before scheduling any follow-up local flush.
      await this.waitForActiveRemoteChanges();
      await this.drainDeferredRemoteUpdates();

      // Flush any local writes that happened while initial sync was running.
      if (this.dirtyMeta || this.dirtyThreads.size > 0) {
        this.scheduleFlush();
      }
    } catch (err) {
      if (this.stopped || isAbortError(err)) return;

      if (err instanceof HttpStatusError && err.status === 401) {
        this.opts.onProgress(undefined);
        this.opts.onState('error', 'Verifying cloud session…');
        this.opts.account.onUnauthorized?.();
        this.scheduleRetry();

        return;
      }

      this.opts.onProgress(undefined);

      if (isLikelyOfflineError(err)) {
        this.opts.onState('offline');
        this.scheduleRetry();
      } else {
        this.opts.onState(
          'error',
          err instanceof Error ? err.message : String(err),
        );

        this.scheduleRetry();
      }
    } finally {
      this.initialSyncRunning = false;
    }
  }

  private async flushDirty(): Promise<void> {
    if (this.stopped || this.flushRunning) return;
    if (!this.dirtyMeta && this.dirtyThreads.size === 0) return;

    this.flushRunning = true;
    let pushMeta = false;
    let docNames: string[] = [];
    let threadIds: string[] = [];
    let succeeded = false;

    try {
      // Wait for any in-flight remote re-fetch to finish before taking the local edit snapshot.
      await this.waitForActiveRemoteChanges();
      if (this.stopped) return;

      pushMeta = this.dirtyMeta;
      docNames = [...this.dirtyDocs];
      threadIds = [...this.dirtyThreads];
      this.dirtyMeta = false;
      this.dirtyDocs.clear();
      this.dirtyThreads.clear();
      for (const doc of docNames) this.inflightDocs.add(doc);
      for (const id of threadIds) this.inflightThreads.add(id);

      // Upload any newly added or edited local attachments/blobs (stat-cached so unchanged files are never read).
      if (this.opts.dataDir && !this.stopped) {
        const dirtyBlobs = await findDirtyLocalBlobs(
          this.opts.dataDir,
          this.syncedBlobHashes,
          this.blobStatCache,
        );

        const newBlobKeys = Object.keys(dirtyBlobs);

        if (newBlobKeys.length > 0 && !this.stopped) {
          await this.uploadBlobsBatched(newBlobKeys, {
            version: 1,
            threads: {},
            blobs: dirtyBlobs,
            recordCounts: {},
          });
        }
      }

      if (threadIds.length > 0 && !this.stopped) {
        // Merge with preferIncoming: equal-length edits propagate while shorter histories never erase newer events.
        await this.uploadThreadIds(threadIds, () => {});
      }

      if (pushMeta && !this.stopped) {
        const localMeta = await exportSyncMeta(this.opts.storage, plainCipher);
        // Only send documents that were actually modified locally so unrelated workspace edits
        // (e.g. renaming a project) cannot roll back newer remote credentials or settings.
        const dirtyDocSet = new Set(docNames);
        const scopedDocs: Record<string, string> = {};

        for (const [name, text] of Object.entries(localMeta.documents)) {
          if (dirtyDocSet.has(name)) {
            scopedDocs[name] = text;
          }
        }

        const rawDocMeta = localMeta.documents[DOC_SYNC_META];

        if (rawDocMeta !== undefined && dirtyDocSet.size > 0) {
          const filtered = filterDocSyncMeta(
            parseDocSyncMeta(rawDocMeta),
            dirtyDocSet,
          );

          if (Object.keys(filtered.docs).length > 0) {
            scopedDocs[DOC_SYNC_META] = serializeDocSyncMeta(filtered);
          }
        }

        await this.postGzipJson(API_ROUTES.syncMeta, {
          ...localMeta,
          documents: scopedDocs,
          mode: 'merge',
          preferIncoming: true,
          hostId: this.opts.hostId,
        });
      }

      if (!this.stopped) {
        if (!this.watcher) this.startWatcher();
        this.resetRetry();

        if (
          !this.remoteRetryTimer &&
          !this.watcherRetryTimer &&
          !this.remoteChangeErrored
        ) {
          this.opts.onState('idle');
        }

        succeeded = true;
      }
    } catch (err) {
      if (this.stopped || isAbortError(err)) return;

      // Put dirty markers back so the retry pushes them once reconnected/verified.
      if (pushMeta) this.dirtyMeta = true;
      for (const doc of docNames) this.dirtyDocs.add(doc);
      for (const id of threadIds) this.dirtyThreads.add(id);

      if (err instanceof HttpStatusError && err.status === 401) {
        this.opts.onState('error', 'Verifying cloud session…');
        this.opts.account.onUnauthorized?.();
        this.scheduleRetry();

        return;
      }

      if (isLikelyOfflineError(err)) {
        this.opts.onState('offline');
      } else {
        this.opts.onState(
          'error',
          err instanceof Error ? err.message : String(err),
        );
      }

      this.scheduleRetry();
    } finally {
      this.inflightDocs.clear();
      this.inflightThreads.clear();
      this.flushRunning = false;

      // Release upload markers first, then drain any deferred remote updates once before scheduling the next flush.
      if (succeeded && !this.stopped) {
        void this.drainDeferredRemoteUpdates().finally(() => {
          if (
            !this.stopped &&
            (this.dirtyMeta || this.dirtyThreads.size > 0) &&
            !this.retryTimer
          ) {
            this.scheduleFlush();
          }
        });
      } else if (
        !this.stopped &&
        (this.dirtyMeta || this.dirtyThreads.size > 0) &&
        !this.retryTimer
      ) {
        this.scheduleFlush();
      }
    }
  }

  private async waitForActiveRemoteChanges(): Promise<void> {
    while (this.activeRemoteChanges.size > 0 && !this.stopped) {
      await Promise.allSettled(this.activeRemoteChanges);
    }
  }

  /** Processes deferred single-thread refetches (for clean threads) and one deferred full resync. */
  private async drainDeferredRemoteUpdates(): Promise<void> {
    if (this.stopped) return;

    const cleanThreadIds = [...this.pendingRefetchThreads].filter(
      id =>
        !this.conflictedThreads.has(id) &&
        !this.dirtyThreads.has(id) &&
        !this.inflightThreads.has(id) &&
        !this.pendingConflictBases.has(id),
    );

    for (const id of cleanThreadIds) {
      this.pendingRefetchThreads.delete(id);

      if (!this.stopped) {
        await this.handleRemoteChange({threadId: id});
      }
    }

    if (this.pendingRemoteResync && !this.stopped) {
      this.pendingRemoteResync = false;
      await this.handleRemoteChange('all');
    }
  }

  private async logsApplied(streams: string[] | undefined): Promise<void> {
    if (!streams?.length || !this.opts.onLogsApplied) return;
    await this.opts.onLogsApplied(streams).catch(() => {});
  }

  private async handleRemoteChange(scope: RemoteSyncScope): Promise<void> {
    if (this.stopped) return;

    const run = this.runRemoteChange(scope);
    this.activeRemoteChanges.add(run);

    try {
      await run;
    } finally {
      this.activeRemoteChanges.delete(run);
    }
  }

  /** Imports threads from Cloud, and returns those now as Cloud has them. One in the middle of a turn here is left alone, to be fetched again after it. */
  private async importThreads(fetched: SyncFetchedThreads): Promise<string[]> {
    const threads = fetched.threads ?? {};
    const {writtenIds, unchangedIds, conflictedIds, busyIds, versions} =
      await importSyncThreadBatch(this.opts.storage, {
        version: 1,
        mode: 'merge',
        preferIncoming: true,
        ...this.bases(Object.keys(threads)),
        threads,
      });

    for (const id of busyIds) this.pendingRefetchThreads.add(id);
    const same = [...writtenIds, ...unchangedIds];
    for (const id of same)
      this.markSynced(id, threads[id]!, versions[id], fetched.versions?.[id]);
    await this.saveSynced();

    // Both sides went on with the thread.
    const conflicts = conflictedIds.filter(id => !busyIds.includes(id));

    if (conflicts.length > 0) {
      await this.keepBoth(conflicts, fetched);
      if (this.initialSyncDone) this.scheduleFlush();
    }

    return same;
  }

  private markSynced(
    id: string,
    thread: ThreadData,
    here: number | undefined,
    there: number | undefined,
  ): void {
    this.synced.set(id, {
      events: thread.events?.length ?? 0,
      turns: turnsMark(thread),
      ...(here !== undefined && {here}),
      ...(there !== undefined && {there}),
    });
  }

  /** What the other side needs to know of `ids` to tell an edit from a copy that is behind. */
  private bases(ids: readonly string[]) {
    const baseEventCounts: Record<string, number> = {};
    const baseTurns: Record<string, string> = {};

    for (const id of ids) {
      const synced = this.synced.get(id);
      if (!synced) continue;
      baseEventCounts[id] = synced.events;
      if (synced.turns) baseTurns[id] = synced.turns;
    }

    return {baseEventCounts, baseTurns};
  }

  /**
   * Which side changed each thread since they last had the same. Not in the result: a thread that was never synced, or
   * that both went on with.
   */
  private async changedSides(
    local: SyncManifest,
    remote: SyncManifest,
  ): Promise<Map<string, 'here' | 'there' | 'neither'>> {
    const {threadLog} = this.opts.storage;
    const sides = new Map<string, 'here' | 'there' | 'neither'>();
    let learned = false;

    for (const [id, mine] of Object.entries(local.threads)) {
      const theirs = remote.threads[id];
      if (!theirs || this.stopped) continue;
      const synced = this.synced.get(id);

      if (!synced) {
        // As many events may still be other turns: `compareUnknown` tells.
        if (mine.events === theirs.events) sides.set(id, 'neither');
        continue;
      }

      let here = mine.events !== synced.events;

      if (!here && synced.turns && mine.version !== synced.here) {
        here = turnsMark(await threadLog.read(id)) !== synced.turns;

        if (!here) {
          synced.here = mine.version;
          learned = true;
        }
      }

      const there =
        theirs.events !== synced.events ||
        (synced.there !== undefined && theirs.version !== synced.there);

      // Both went on: the longer copy goes to the other side, which tells whether it has all of the other's turns.
      if (here && there && mine.events !== theirs.events) continue;
      sides.set(id, here ? 'here' : there ? 'there' : 'neither');
    }

    if (learned) await this.saveSynced();

    return sides;
  }

  /**
   * Finds out whether both sides have the same of threads with as many events, when what was last synced isn't known:
   * after an update from an app that didn't keep it, or a new sign-in. Where they differ, both copies are kept.
   */
  private async compareUnknown(
    ids: readonly string[],
    local: SyncManifest,
  ): Promise<void> {
    const {threadLog} = this.opts.storage;

    for (let i = 0; i < ids.length; i += THREAD_MARKS_BATCH_SIZE) {
      if (this.stopped) return;
      let marks: SyncThreadMarks['marks'];

      try {
        ({marks} = await this.postJson<SyncThreadMarks>(
          API_ROUTES.syncThreadsFetch,
          {markIds: ids.slice(i, i + THREAD_MARKS_BATCH_SIZE)},
        ));
      } catch (err) {
        // An older server, or one that can't read a thread. Without a record, nothing here or there is replaced by a copy
        // that lacks turns, so the rest of sync goes on.
        if (err instanceof HttpStatusError && err.status !== 401) continue;
        throw err;
      }

      for (const [id, theirs] of Object.entries(marks)) {
        if (this.synced.has(id)) continue;
        const version = await threadLog.version(id);
        const thread = await threadLog.read(id);
        const events = thread.events?.length ?? 0;
        // Either side went on meanwhile, which syncs as any change.
        if (events !== local.threads[id]?.events || events !== theirs.events)
          continue;

        if (turnsMark(thread) === theirs.turns)
          this.markSynced(id, thread, version, theirs.version);
        else this.dirtyThreads.add(id);
      }

      await this.saveSynced();
    }
  }

  /** Cloud changed: uploads that waited for a turn there to end are tried again. */
  private retryBusy(scope: RemoteSyncScope): void {
    const ids = [...this.busyInCloud].filter(
      id =>
        !(typeof scope === 'object' && 'threadId' in scope) ||
        scope.threadId === id,
    );

    if (ids.length === 0) return;

    for (const id of ids) {
      this.busyInCloud.delete(id);
      this.dirtyThreads.add(id);
    }

    if (this.initialSyncDone) this.scheduleFlush();
  }

  private async runRemoteChange(scope: RemoteSyncScope): Promise<void> {
    if (this.stopped) return;
    this.retryBusy(scope);

    try {
      if (typeof scope === 'object' && 'threadId' in scope) {
        if (this.conflictedThreads.has(scope.threadId)) {
          return;
        }

        if (
          this.dirtyThreads.has(scope.threadId) ||
          this.inflightThreads.has(scope.threadId) ||
          this.pendingConflictBases.has(scope.threadId)
        ) {
          this.pendingRefetchThreads.add(scope.threadId);

          return;
        }

        const uploadGenBefore = this.threadUploadGen.get(scope.threadId) ?? 0;

        const res = await this.postJson<SyncFetchedThreads>(
          API_ROUTES.syncThreadsFetch,
          {ids: [scope.threadId]},
        );

        if (this.stopped) return;

        // If an upload or conflict recovery completed during the fetch, or a new local edit arrived,
        // discard this potentially stale response so it cannot overwrite the newer local state.
        if (this.conflictedThreads.has(scope.threadId)) {
          return;
        }

        const uploadCompletedDuringFetch =
          (this.threadUploadGen.get(scope.threadId) ?? 0) !== uploadGenBefore;

        const hasLocalEdit =
          this.dirtyThreads.has(scope.threadId) ||
          this.inflightThreads.has(scope.threadId) ||
          this.pendingConflictBases.has(scope.threadId);

        if (hasLocalEdit) {
          this.pendingRefetchThreads.add(scope.threadId);

          return;
        }

        if (uploadCompletedDuringFetch) {
          // Thread is now clean; await re-fetch immediately so any newer Cloud edit that landed after our upload is applied before a future local write.
          await this.runRemoteChange(scope);

          return;
        }

        const imported = await this.importThreads(res);
        if (imported.length > 0) await this.opts.onRemoteApplied(scope);

        return;
      }

      const remoteMeta = await this.fetchJson<SyncMeta>(API_ROUTES.syncMeta);
      if (this.stopped) return;

      // Protect any document with unsent local edits from being overwritten before flush.
      const remoteDocMeta = remoteMeta.documents[DOC_SYNC_META];
      const cleanRemoteDocs: Record<string, string> = {};
      const dirtyRemoteDocs: Record<string, string> = {};

      for (const [name, text] of Object.entries(remoteMeta.documents)) {
        if (name === DOC_SYNC_META) continue;

        if (this.dirtyDocs.has(name) || this.inflightDocs.has(name)) {
          dirtyRemoteDocs[name] = text;
        } else {
          cleanRemoteDocs[name] = text;
        }
      }

      const cleanRemoteNames = new Set(Object.keys(cleanRemoteDocs));
      const dirtyRemoteNames = new Set(Object.keys(dirtyRemoteDocs));

      if (remoteDocMeta !== undefined) {
        const parsedRemoteDocMeta = parseDocSyncMeta(remoteDocMeta);
        cleanRemoteDocs[DOC_SYNC_META] = serializeDocSyncMeta(
          filterDocSyncMeta(parsedRemoteDocMeta, cleanRemoteNames),
        );

        if (dirtyRemoteNames.size > 0) {
          dirtyRemoteDocs[DOC_SYNC_META] = serializeDocSyncMeta(
            filterDocSyncMeta(parsedRemoteDocMeta, dirtyRemoteNames),
          );
        }
      }

      const imported = await importSyncMeta(
        this.opts.storage,
        {...remoteMeta, documents: cleanRemoteDocs},
        'merge',
        plainCipher,
        {preferIncoming: true},
      );

      await this.logsApplied(imported.logStreams);

      if (dirtyRemoteNames.size > 0 && !this.stopped) {
        await importSyncMeta(
          this.opts.storage,
          {version: 1, collections: {}, documents: dirtyRemoteDocs, logs: {}},
          'merge',
          plainCipher,
          {preferIncoming: false},
        );
      }

      // Multi-thread updates and SSE reconnects emit `all`: diff manifests and pull any changed threads & blobs.
      if (!this.stopped) {
        const [localManifest, remoteManifest] = await Promise.all([
          buildSyncManifest(this.opts.storage, {dataDir: this.opts.dataDir}),
          this.fetchJson<SyncManifest>(API_ROUTES.syncManifest),
        ]);

        if (!this.stopped) {
          const toPull = diffSyncManifests(
            remoteManifest,
            localManifest,
            'merge',
          );

          const moved = await this.changedSides(localManifest, remoteManifest);
          const pullIds = toPull.threadIds.filter(id => !moved.has(id));
          for (const [id, side] of moved)
            if (side === 'there') pullIds.push(id);
          const pullableThreadIds: string[] = [];

          for (const id of pullIds) {
            if (this.conflictedThreads.has(id)) continue;

            if (
              this.dirtyThreads.has(id) ||
              this.inflightThreads.has(id) ||
              this.pendingConflictBases.has(id)
            ) {
              this.pendingRemoteResync = true;
              continue;
            }

            pullableThreadIds.push(id);
          }

          for (
            let i = 0;
            i < pullableThreadIds.length;
            i += THREAD_FETCH_BATCH_SIZE
          ) {
            if (this.stopped) break;
            const batchIds = pullableThreadIds.slice(
              i,
              i + THREAD_FETCH_BATCH_SIZE,
            );

            const gensBefore = new Map(
              batchIds.map(id => [id, this.threadUploadGen.get(id) ?? 0]),
            );

            const res = await this.postJson<SyncFetchedThreads>(
              API_ROUTES.syncThreadsFetch,
              {ids: batchIds},
            );

            if (this.stopped) break;

            // Re-check dirty/in-flight/conflicted and upload generation after the async fetch so stale responses never overwrite newer local state.
            const fetched: Record<string, ThreadData> = {};

            const refetchCleanIds: string[] = [];

            for (const [id, data] of Object.entries(res.threads ?? {})) {
              if (this.conflictedThreads.has(id)) continue;

              const hasLocalEdit =
                this.dirtyThreads.has(id) ||
                this.inflightThreads.has(id) ||
                this.pendingConflictBases.has(id);

              if (hasLocalEdit) {
                this.pendingRemoteResync = true;
                continue;
              }

              if (
                (this.threadUploadGen.get(id) ?? 0) !==
                (gensBefore.get(id) ?? 0)
              ) {
                refetchCleanIds.push(id);
                continue;
              }

              fetched[id] = data;
            }

            // Import clean threads in this batch FIRST before awaiting any individual re-fetches
            // so a local edit arriving during a re-fetch cannot be overwritten by an older batch entry.
            if (Object.keys(fetched).length > 0) {
              for (const id of await this.importThreads({
                ...res,
                threads: fetched,
              }))
                await this.opts.onRemoteApplied({threadId: id});
            }

            for (const id of refetchCleanIds) {
              await this.runRemoteChange({threadId: id});
            }
          }

          if (toPull.blobKeys.length > 0 && !this.stopped) {
            // Preserve any local file modified since its last synced hash by saving the Cloud copy as a conflict sibling.
            const blobConflicts = new Set<string>();

            for (const key of toPull.blobKeys) {
              const localMeta = localManifest.blobs[key];
              if (!localMeta) continue;
              const syncedHash = this.syncedBlobHashes.get(key);

              if (
                localMeta.sha256 &&
                syncedHash !== undefined &&
                syncedHash !== localMeta.sha256
              ) {
                blobConflicts.add(key);
              } else if (syncedHash === undefined) {
                blobConflicts.add(key);
              }
            }

            await this.downloadBlobs(
              toPull.blobKeys,
              blobConflicts,
              new Set(Object.keys(localManifest.blobs)),
            );
          }
        }
      }

      await this.opts.onRemoteApplied(scope);

      if (this.remoteChangeErrored && !this.stopped) {
        this.remoteChangeErrored = false;
        this.resetRemoteRetry();
        if (!this.watcher) this.startWatcher();

        if (
          !this.flushRunning &&
          !this.initialSyncRunning &&
          !this.retryTimer &&
          !this.watcherRetryTimer
        ) {
          this.opts.onState('idle');
        }
      }
    } catch (err) {
      if (this.stopped || isAbortError(err)) return;
      this.pendingRemoteResync = true;

      if (err instanceof HttpStatusError && err.status === 401) {
        this.remoteChangeErrored = true;
        this.opts.onState('error', 'Verifying cloud session…');
        this.opts.account.onUnauthorized?.();
        this.scheduleRemoteRetry();
      } else if (err instanceof HttpStatusError && err.status === 426) {
        this.remoteChangeErrored = true;
        this.opts.onState('error', err.message);
        this.scheduleRemoteRetry();
      } else {
        this.scheduleRetry();
      }
    }
  }

  private async uploadThreadIds(
    threadIds: readonly string[],
    onBatchDone: (sentIds: string[]) => void,
  ): Promise<void> {
    interface Chunk {
      ids: string[];
      threads: Record<string, ThreadData>;
      versions: Record<string, number>;
    }

    const active = new Set<Promise<void>>();
    const allPromises: Promise<void>[] = [];
    let firstError: unknown;

    const enqueue = async (chunk: Chunk) => {
      const p: Promise<void> = (async () => {
        if (this.stopped) return;
        // Only a change that Cloud tells of from here on is newer than its answer.
        for (const id of chunk.ids) this.pendingRefetchThreads.delete(id);

        const result = await this.postGzipJson<Partial<SyncThreadBatchResult>>(
          API_ROUTES.syncThreads,
          {
            version: 1 as const,
            mode: 'merge',
            preferIncoming: true,
            knowsBusy: true,
            ...this.bases(chunk.ids),
            threads: chunk.threads,
          },
        );

        const acceptedIds =
          result?.writtenIds ?? ((result?.skipped ?? 0) === 0 ? chunk.ids : []);

        const unchangedIds = result?.unchangedIds ?? [];

        for (const id of [...acceptedIds, ...unchangedIds]) {
          this.conflictedThreads.delete(id);
          this.threadUploadGen.set(id, (this.threadUploadGen.get(id) ?? 0) + 1);

          this.pendingConflictBases.delete(id);
          this.markSynced(
            id,
            chunk.threads[id]!,
            chunk.versions[id],
            result?.versions?.[id],
          );
        }

        const busyIds = new Set(result?.busyIds);

        for (const id of busyIds) {
          // Cloud changed since it was asked, so the turn there may be over already.
          if (this.pendingRefetchThreads.has(id)) this.dirtyThreads.add(id);
          else this.busyInCloud.add(id);
          this.pendingConflictBases.set(id, this.synced.get(id)?.events ?? 0);
        }

        await this.saveSynced();

        // If Cloud rejected a shorter local revision because another device changed the thread concurrently,
        // durably preserve the local revised copy as its own thread so neither copy is lost across restarts,
        // then fetch the Cloud copy into the original thread id.
        const conflictedIds = (
          result?.conflictedIds ??
          (result?.unchangedIds ? [] : (result?.skippedIds ?? []))
        ).filter(id => !busyIds.has(id));

        if (conflictedIds.length > 0 && !this.stopped) {
          const res = await this.postJson<SyncFetchedThreads>(
            API_ROUTES.syncThreadsFetch,
            {ids: conflictedIds},
          );

          if (this.stopped) return;
          await this.keepBoth(conflictedIds, res);
        }

        if (!this.stopped) onBatchDone(chunk.ids);
      })()
        .catch(err => {
          firstError ??= err;
        })
        .finally(() => {
          active.delete(p);
        });

      active.add(p);
      allPromises.push(p);

      if (active.size >= THREAD_UPLOAD_CONCURRENCY) {
        await Promise.race(active);
      }
    };

    let currentIds: string[] = [];
    let currentThreads: Record<string, ThreadData> = {};
    let currentVersions: Record<string, number> = {};
    let currentBytes = 0;

    try {
      for (const id of threadIds) {
        if (this.stopped || firstError) break;
        const version = await this.opts.storage.threadLog.version(id);
        if (version === 0) continue;
        const data = await this.opts.storage.threadLog.read(id);
        const est = Buffer.byteLength(JSON.stringify(data), 'utf8');

        if (
          currentIds.length > 0 &&
          currentBytes + est > SYNC_THREAD_BATCH_BYTES
        ) {
          await enqueue({
            ids: currentIds,
            threads: currentThreads,
            versions: currentVersions,
          });

          currentIds = [];
          currentThreads = {};
          currentVersions = {};
          currentBytes = 0;
        }

        currentIds.push(id);
        currentThreads[id] = data;
        currentVersions[id] = version;
        currentBytes += est;

        if (currentBytes >= SYNC_THREAD_BATCH_BYTES) {
          await enqueue({
            ids: currentIds,
            threads: currentThreads,
            versions: currentVersions,
          });

          currentIds = [];
          currentThreads = {};
          currentVersions = {};
          currentBytes = 0;
        }
      }

      if (currentIds.length > 0 && !this.stopped && !firstError) {
        await enqueue({
          ids: currentIds,
          threads: currentThreads,
          versions: currentVersions,
        });
      }
    } finally {
      await Promise.all(allPromises);
    }

    if (firstError) throw firstError;
  }

  private async uploadBlobsBatched(
    keys: readonly string[],
    manifest: SyncManifest,
  ): Promise<void> {
    const smallKeys: string[] = [];
    const largeKeys: string[] = [];

    for (const key of keys) {
      const sz = manifest.blobs[key]?.size ?? 0;
      if (sz < SYNC_SMALL_BLOB_BYTES) smallKeys.push(key);
      else largeKeys.push(key);
    }

    const uploadSingle = async (key: string, bytes: Uint8Array) => {
      await this.withRetry(async () => {
        const res = await this.fetchImpl(
          `${this.base}${API_ROUTES.syncBlob}?key=${encodeURIComponent(key)}`,
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${this.opts.account.token}`,
              'content-type': 'application/octet-stream',
              'x-werk-origin': this.origin,
              [API_VERSION_HEADER]: String(HOST_API_VERSION),
            },
            body: Buffer.from(bytes),
            signal: this.ac.signal,
          },
        );

        const hostRefusal = refuseHostVersion(
          res.headers?.get?.(API_VERSION_HEADER),
        );

        if (hostRefusal) throw new HttpStatusError(426, hostRefusal);

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new HttpStatusError(
            res.status,
            `Upload blob ${key} failed (${res.status})${text ? `: ${text}` : ''}.`,
          );
        }
      });
    };

    const smallBatches: string[][] = [];
    let batch: string[] = [];
    let batchBytes = 0;

    for (const key of smallKeys) {
      const sz = Math.max(manifest.blobs[key]?.size ?? 1024, 1);

      if (batch.length > 0 && batchBytes + sz > SYNC_BLOB_BATCH_BYTES) {
        smallBatches.push(batch);
        batch = [];
        batchBytes = 0;
      }

      batch.push(key);
      batchBytes += sz;
    }

    if (batch.length > 0) smallBatches.push(batch);

    await runWithConcurrency(
      smallBatches,
      SMALL_BLOB_BATCH_CONCURRENCY,
      async batchKeys => {
        const loaded: {key: string; bytes: Uint8Array}[] = [];

        for (const key of batchKeys) {
          const bytes = await readSyncBlob(key, {dataDir: this.opts.dataDir});
          if (bytes) loaded.push({key, bytes});
        }

        if (loaded.length === 0) return;

        if (this.blobBatchSupported) {
          const blobs: Record<string, string> = {};

          for (const {key, bytes} of loaded) {
            blobs[key] = Buffer.from(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength,
            ).toString('base64');
          }

          try {
            const payload: SyncBlobBatch = {version: 1, blobs};
            await this.postGzipJson(API_ROUTES.syncBlobsBatch, payload);

            for (const {key} of loaded) {
              const meta = manifest.blobs[key];
              const hash = meta?.sha256 ?? meta?.md5 ?? String(meta?.size ?? 0);
              this.syncedBlobHashes.set(key, hash);
            }

            return;
          } catch (err) {
            if (err instanceof HttpStatusError && err.status === 404) {
              this.blobBatchSupported = false;
            } else {
              throw err;
            }
          }
        }

        for (const {key, bytes} of loaded) {
          if (this.stopped) return;
          await uploadSingle(key, bytes);
          const meta = manifest.blobs[key];
          const hash = meta?.sha256 ?? meta?.md5 ?? String(meta?.size ?? 0);
          this.syncedBlobHashes.set(key, hash);
        }
      },
      this.ac.signal,
    );

    await runWithConcurrency(
      largeKeys,
      LARGE_BLOB_CONCURRENCY,
      async key => {
        const bytes = await readSyncBlob(key, {dataDir: this.opts.dataDir});

        if (bytes) {
          await uploadSingle(key, bytes);
          const meta = manifest.blobs[key];
          const hash = meta?.sha256 ?? meta?.md5 ?? String(meta?.size ?? 0);
          this.syncedBlobHashes.set(key, hash);
        }
      },
      this.ac.signal,
    );
  }

  /**
   * Durably preserves a competing Cloud revision when both sides went on with a thread:
   * saves Cloud's copy under a deterministic fork id (`<id>-cloud-<hash>`) without ever
   * overwriting the local thread (so concurrent local replies cannot be lost and retries never duplicate forks),
   * then takes Cloud's copy as the one last synced, so the next upload reconciles cleanly.
   */
  private async keepBoth(
    ids: readonly string[],
    fetched: SyncFetchedThreads,
  ): Promise<void> {
    const existingRecords = (await this.opts.storage.workspace.load(
      'threads',
    )) as ({id: string; title?: string; updatedAt?: number} & Record<
      string,
      unknown
    >)[];

    const recordById = new Map(existingRecords.map(r => [r.id, r]));
    const threadOrder = existingRecords.map(r => r.id);
    let createdFork = false;

    for (const id of ids) {
      if (this.stopped) break;

      const remoteData = fetched.threads?.[id];

      if (!remoteData) {
        this.conflictedThreads.add(id);
        continue;
      }

      const version = await this.opts.storage.threadLog.version(id);
      const local = await this.opts.storage.threadLog.read(id);
      const there = fetched.versions?.[id];
      const remoteEventsJson = JSON.stringify(remoteData.events ?? []);
      const localEventsJson = JSON.stringify(local.events ?? []);
      const remoteLen = remoteData.events?.length ?? 0;

      // Exact same history: mark synced without creating a conflict fork.
      if (localEventsJson === remoteEventsJson) {
        this.conflictedThreads.delete(id);
        this.markSynced(id, remoteData, version, there);
        continue;
      }

      const synced = this.synced.get(id);

      // Only Cloud went on: what was sent from here had nothing new.
      if (
        synced?.turns === turnsMark(local) &&
        synced.events === local.events?.length
      ) {
        try {
          await this.opts.storage.threadLog.write(id, remoteData, {
            version,
            betweenTurns: true,
          });
        } catch (err) {
          if (!(err instanceof ThreadMovedError)) throw err;
          this.pendingRefetchThreads.add(id);
          continue;
        }

        this.conflictedThreads.delete(id);
        this.pendingConflictBases.delete(id);
        this.markSynced(
          id,
          remoteData,
          await this.opts.storage.threadLog.version(id),
          there,
        );

        await this.opts.onRemoteApplied({threadId: id});
        continue;
      }

      // Deterministic fork id keyed on Cloud's content hash so retries reuse the same fork instead of duplicating it.
      const remoteHash = createHash('sha256')
        .update(remoteEventsJson)
        .digest('hex')
        .slice(0, 12);

      const forkId = `${id}-cloud-${remoteHash}`;

      const onlyAhead =
        (local.events?.length ?? 0) > remoteLen &&
        hasTurnsOf(local, remoteData);

      const kept =
        onlyAhead || recordById.has(forkId)
          ? undefined
          : await this.addToCopy(id, remoteData, existingRecords);

      if (kept) {
        // Read again: the user may have renamed or archived it meanwhile.
        const record = (
          (await this.opts.storage.workspace.load(
            'threads',
          )) as typeof existingRecords
        ).find(r => r.id === kept);

        if (record)
          await this.opts.storage.workspace.write({
            threads: {put: [{...record, updatedAt: Date.now()}], delete: []},
          });

        this.dirtyMeta = true;
        this.dirtyThreads.add(kept);
        await this.opts.onRemoteApplied({threadId: kept});
        createdFork = true;
      }

      if (!onlyAhead && !kept && !recordById.has(forkId)) {
        await this.opts.storage.threadLog.write(forkId, remoteData);

        const origRecord = recordById.get(id);

        if (origRecord) {
          const forkRecord = {
            ...origRecord,
            id: forkId,
            title: `${origRecord.title ?? 'Thread'} (cloud conflict)`,
            updatedAt: Date.now(),
          };

          recordById.set(forkId, forkRecord);
          threadOrder.push(forkId);

          await this.opts.storage.workspace.write({
            threads: {
              put: [forkRecord],
              delete: [],
              order: [...threadOrder],
            },
          });
        }

        this.dirtyMeta = true;
        this.dirtyThreads.add(forkId);
        createdFork = true;
      }

      // Local thread stays untouched; durably persist Cloud's current length as the base so even across a restart,
      // startup sync will not overwrite the local revision and the next upload of `id` succeeds.
      this.conflictedThreads.delete(id);
      this.markSynced(id, remoteData, undefined, there);
      this.pendingConflictBases.set(id, remoteLen);
      this.dirtyThreads.add(id);
    }

    await this.saveSynced();

    if (createdFork) {
      await this.opts.onRemoteApplied('all');
    }
  }

  /** Cloud went on from a copy kept of it before: that copy gets the new turns, and its id is returned. */
  private async addToCopy(
    id: string,
    remote: ThreadData,
    records: readonly {id: string; archivedAt?: unknown}[],
  ): Promise<string | undefined> {
    const {threadLog} = this.opts.storage;

    for (const copy of records) {
      if (!copy.id.startsWith(`${id}-cloud-`) || copy.archivedAt) continue;
      if (!(await foldOlderTurn(threadLog, copy.id))) continue;
      const version = await threadLog.version(copy.id);
      const data = await threadLog.read(copy.id);
      const events = data.events?.length ?? 0;

      if (
        events === 0 ||
        events > (remote.events?.length ?? 0) ||
        !hasTurnsOf(remote, data)
      )
        continue;

      try {
        await threadLog.write(copy.id, remote, {version, betweenTurns: true});

        return copy.id;
      } catch (err) {
        if (!(err instanceof ThreadMovedError)) throw err;
      }
    }

    return undefined;
  }

  /** What was synced holds for one sign-in only: another account can have other copies of the same threads. */
  private signIn(): string {
    return createHash('sha256')
      .update(`${this.base} ${this.opts.account.token}`)
      .digest('hex');
  }

  private async loadSynced(): Promise<void> {
    const load = async (doc: string): Promise<Record<string, unknown>> => {
      try {
        const raw = await this.opts.storage.documents.read(doc);

        return (JSON.parse(raw ?? '{}') ?? {}) as Record<string, unknown>;
      } catch {
        return {};
      }
    };

    const {signIn, threads} = await load(SYNCED_THREADS_DOC);

    if (signIn === this.signIn())
      for (const [id, synced] of Object.entries(threads ?? {}))
        this.synced.set(id, synced as SyncedThread);

    for (const [id, base] of Object.entries(
      await load(PENDING_CONFLICTS_DOC),
    )) {
      if (typeof base !== 'number') continue;
      this.pendingConflictBases.set(id, base);
      if (this.synced.get(id)?.events !== base)
        this.synced.set(id, {events: base});
    }
  }

  private async saveSynced(): Promise<void> {
    const {documents} = this.opts.storage;

    await documents.write(
      PENDING_CONFLICTS_DOC,
      JSON.stringify(Object.fromEntries(this.pendingConflictBases)),
    );

    await documents.write(
      SYNCED_THREADS_DOC,
      JSON.stringify({
        signIn: this.signIn(),
        threads: Object.fromEntries(this.synced),
      }),
    );
  }

  private async downloadBlobs(
    keys: readonly string[],
    conflictKeys: ReadonlySet<string>,
    localManifestKeys: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    await runWithConcurrency(
      keys,
      LARGE_BLOB_CONCURRENCY,
      async key => {
        const bytes = await this.withRetry(async () => {
          const res = await this.fetchImpl(
            `${this.base}${API_ROUTES.syncBlob}?key=${encodeURIComponent(key)}`,
            {
              headers: {
                authorization: `Bearer ${this.opts.account.token}`,
                [API_VERSION_HEADER]: String(HOST_API_VERSION),
              },
              signal: this.ac.signal,
            },
          );

          const hostRefusal = refuseHostVersion(
            res.headers?.get?.(API_VERSION_HEADER),
          );

          if (hostRefusal) throw new HttpStatusError(426, hostRefusal);

          if (res.status === 404) return undefined;

          if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new HttpStatusError(
              res.status,
              `Download blob ${key} failed (${res.status})${text ? `: ${text}` : ''}.`,
            );
          }

          return new Uint8Array(await res.arrayBuffer());
        });

        if (bytes && !this.stopped) {
          // Also preserve any existing on-disk file excluded from the local manifest (e.g. local file grown past 25 MiB, even in the same session).
          const existsUnmanifested =
            !conflictKeys.has(key) &&
            !localManifestKeys.has(key) &&
            Boolean(this.opts.dataDir) &&
            (await blobExistsOnDisk(key, this.opts.dataDir));

          if (conflictKeys.has(key) || existsUnmanifested) {
            // Preserve both versions when the same blob path was edited locally and on Cloud.
            const dot = key.lastIndexOf('.');
            const slash = key.lastIndexOf('/');
            const conflictKey =
              dot > slash
                ? `${key.slice(0, dot)}.cloud-conflict${key.slice(dot)}`
                : `${key}.cloud-conflict`;

            await writeSyncBlob(conflictKey, bytes, {
              dataDir: this.opts.dataDir,
            });
          } else {
            await writeSyncBlob(key, bytes, {dataDir: this.opts.dataDir});
            const sha256 = createHash('sha256').update(bytes).digest('hex');
            this.syncedBlobHashes.set(key, sha256);
          }
        }
      },
      this.ac.signal,
    );
  }

  private async fetchJson<T>(path: string): Promise<T> {
    return this.withRetry(async () => {
      const res = await this.fetchImpl(`${this.base}${path}`, {
        headers: {
          authorization: `Bearer ${this.opts.account.token}`,
          [API_VERSION_HEADER]: String(HOST_API_VERSION),
          // Lets the server answer with this computer's own folder and worktree paths.
          'x-werk-host-id': this.opts.hostId,
        },
        signal: this.ac.signal,
      });

      const hostRefusal = refuseHostVersion(
        res.headers?.get?.(API_VERSION_HEADER),
      );

      if (hostRefusal) throw new HttpStatusError(426, hostRefusal);

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new HttpStatusError(
          res.status,
          `GET ${path} failed (${res.status})${text ? `: ${text}` : ''}.`,
        );
      }

      return (await res.json()) as T;
    });
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    return this.withRetry(async () => {
      const res = await this.fetchImpl(`${this.base}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.opts.account.token}`,
          'content-type': 'application/json',
          'x-werk-origin': this.origin,
          [API_VERSION_HEADER]: String(HOST_API_VERSION),
        },
        body: JSON.stringify(body),
        signal: this.ac.signal,
      });

      const hostRefusal = refuseHostVersion(
        res.headers?.get?.(API_VERSION_HEADER),
      );

      if (hostRefusal) throw new HttpStatusError(426, hostRefusal);

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new HttpStatusError(
          res.status,
          `POST ${path} failed (${res.status})${text ? `: ${text}` : ''}.`,
        );
      }

      return (await res.json()) as T;
    });
  }

  private async postGzipJson<T = unknown>(
    path: string,
    body: unknown,
  ): Promise<T | undefined> {
    const gz = await gzipAsync(Buffer.from(JSON.stringify(body), 'utf8'));

    return this.withRetry(async () => {
      const res = await this.fetchImpl(`${this.base}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.opts.account.token}`,
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'x-werk-origin': this.origin,
          [API_VERSION_HEADER]: String(HOST_API_VERSION),
        },
        body: gz,
        signal: this.ac.signal,
      });

      const hostRefusal = refuseHostVersion(
        res.headers?.get?.(API_VERSION_HEADER),
      );

      if (hostRefusal) throw new HttpStatusError(426, hostRefusal);

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new HttpStatusError(
          res.status,
          `POST ${path} failed (${res.status})${text ? `: ${text}` : ''}.`,
        );
      }

      return (await res.json().catch(() => undefined)) as T | undefined;
    });
  }

  private async withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
    let lastErr: unknown;

    for (let i = 0; i < attempts; i++) {
      if (this.stopped) throw new Error('Sync stopped.');

      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (this.stopped || isAbortError(err)) throw err;

        // Never retry HTTP 4xx (401 auth errors, 400 validation errors, 404 unsupported endpoint).
        if (
          err instanceof HttpStatusError &&
          err.status >= 400 &&
          err.status < 500
        ) {
          throw err;
        }

        if (i + 1 < attempts) {
          await new Promise(resolve => setTimeout(resolve, 400 * (i + 1)));
        }
      }
    }

    throw lastErr;
  }
}
