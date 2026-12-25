import {createHash, randomUUID} from 'node:crypto';
import {gzipSync} from 'node:zlib';

import {
  type CoreEvent,
  ScratchpadAppendEntryInput,
  ScratchpadEntryKey,
  ScratchpadPadId,
  ScratchpadReadQuery,
  ScratchpadUpsertEntryInput,
  ScratchpadUpsertPadInput,
} from '@n8n-werk/protocol';
import {API_ROUTES} from '@n8n-werk/protocol/constants';
import {decodeWire, encodeWire} from '@n8n-werk/protocol/host-api/wire';

import {packHistory} from '../stores/thread-packing';
import {
  compactEvents,
  type ThreadLog,
  type ThreadLogPatch,
  type ThreadLogPatchResult,
  type ThreadLogRecoverResult,
} from '../stores/workspace/thread-log';
import type {ThreadData} from '../stores/workspace/types';
import {type JournalEntry, recoverThread} from '../threads/thread-recovery';
import type {Batch} from './backend';
import type {BlobStore} from './blob-store';
import {
  computeMessageOccurredAt,
  computeMessageTurnNumbers,
  extractMessageSearchText,
  type ThreadSearchHit,
  type ThreadSearchOptions,
} from './pg/search-text';
import {RevConflict} from './record';
import {
  ScratchpadConflictError,
  type ScratchpadStorage,
} from './scratchpad-storage';
import type {LogTail, Storage} from './storage';

/**
 * Storage RPC read ops whose return values are pure JSON (sourced from JSONB/JSON) and never contain `Uint8Array`.
 * Skipping `encodeWire`/`decodeWire` avoids deep-cloning megabytes of event objects on both server and client.
 */
export const JSON_ONLY_STORAGE_RPC_OPS = new Set<string>([
  'threadLog.readEventTail',
  'threadLog.readEventsBefore',
  'threadLog.readEvents',
  'threadLog.readEventsWithMeta',
  'threadLog.readHistory',
  'threadLog.read',
]);

/** Minimum JSON request size before gzip-compressing outbound storage RPCs. */
const GZIP_REQUEST_THRESHOLD = 16 * 1024;
/** Default HTTP timeout for a single storage RPC call. */
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
/** Max estimated uncompressed bytes per `threadLog.writeBatch` RPC chunk. */
const WRITE_BATCH_CHUNK_BYTES = 4 * 1024 * 1024;
/** Max threads tracked in the client-side incremental patch hash cache. */
const MAX_PATCH_STATE_ENTRIES = 64;

const hashJson = (item: unknown): string =>
  createHash('sha1').update(JSON.stringify(item)).digest('base64');

function isUnknownRpcOp(err: unknown, op: string): boolean {
  return (
    err instanceof Error &&
    err.message.includes(`Unknown storage RPC operation: ${op}`)
  );
}

/** HTTP path on the account server exposing authenticated `Storage` RPC operations. */
export const STORAGE_RPC_PATH = API_ROUTES.storage;

export type StorageRpcResponse =
  | {ok: true; value: unknown}
  | {
      ok: false;
      error: string;
      code?: 'REV_CONFLICT' | 'SCRATCHPAD_VERSION_CONFLICT';
      padId?: string;
      key?: string;
      kind?: string;
      id?: string;
      expected?: number;
      actual?: number | null;
    };

/** Serializes an error thrown by `dispatchStorageRpc`, preserving conflict metadata across HTTP. */
export function serializeStorageRpcError(err: unknown): StorageRpcResponse {
  if (err instanceof ScratchpadConflictError) {
    return {
      ok: false,
      error: err.message,
      code: err.code,
      padId: err.padId,
      key: err.key,
      expected: err.expectedVersion,
      actual: err.actualVersion,
    };
  }

  if (err instanceof RevConflict) {
    return {
      ok: false,
      error: err.message,
      code: 'REV_CONFLICT',
      kind: err.kind,
      id: err.id,
      expected: err.expected,
      actual: err.actual,
    };
  }

  return {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Executes a single `Storage` RPC operation against a local/Postgres `Storage` instance.
 * Used by the cloud account server (`POST /api/storage`) so signed-in desktop hosts can read and write directly to
 * Cloud SQL as their single source of truth while running local threads on the user's machine.
 */
export async function dispatchStorageRpc(
  storage: Storage,
  op: string,
  args: unknown[],
): Promise<unknown> {
  if (op.startsWith('scratchpad.')) {
    const store = storage.scratchpad;
    if (!store) throw new Error('Scratchpad storage is unavailable.');
    // Retention uses the server clock. Snapshot restore is local migration only.

    switch (op) {
      case 'scratchpad.listPads':
        return store.listPads();
      case 'scratchpad.getPad':
        return store.getPad(ScratchpadPadId.parse(args[0]));
      case 'scratchpad.upsertPad':
        return store.upsertPad(ScratchpadUpsertPadInput.parse(args[0]));
      case 'scratchpad.deletePad':
        return store.deletePad(ScratchpadPadId.parse(args[0]));
      case 'scratchpad.readEntries':
        return store.readEntries(ScratchpadReadQuery.parse(args[0]));
      case 'scratchpad.upsertEntry':
        return store.upsertEntry(ScratchpadUpsertEntryInput.parse(args[0]));
      case 'scratchpad.appendEntry':
        return store.appendEntry(ScratchpadAppendEntryInput.parse(args[0]));
      case 'scratchpad.deleteEntry':
        return store.deleteEntry(
          ScratchpadPadId.parse(args[0]),
          ScratchpadEntryKey.parse(args[1]),
        );
      case 'scratchpad.pruneExpired':
        return store.pruneExpired();
      case 'scratchpad.snapshot':
        return store.snapshot();
    }
  }

  switch (op) {
    // --- workspace: DataBackend ---
    case 'workspace.load':
      return storage.workspace.load(String(args[0]));
    case 'workspace.write':
      await storage.workspace.write(args[0] as Batch);

      return null;
    case 'workspace.collectionVersion':
      return storage.workspace.collectionVersion
        ? storage.workspace.collectionVersion(String(args[0]))
        : 0;
    case 'workspace.nextEpoch':
      return storage.workspace.nextEpoch
        ? storage.workspace.nextEpoch()
        : String(Date.now());
    case 'workspace.flush':
      await storage.workspace.flush();

      return null;

    // --- threadLog: ThreadLog ---
    case 'threadLog.read':
      return storage.threadLog.read(String(args[0]));
    case 'threadLog.readEvents':
      return storage.threadLog.readEvents
        ? storage.threadLog.readEvents(String(args[0]))
        : (await storage.threadLog.read(String(args[0]))).events;
    case 'threadLog.readHistory':
      return storage.threadLog.readHistory
        ? storage.threadLog.readHistory(String(args[0]))
        : (await storage.threadLog.read(String(args[0]))).history;
    case 'threadLog.write':
      await storage.threadLog.write(String(args[0]), args[1] as ThreadData);

      return null;

    case 'threadLog.writePatch': {
      if (!storage.threadLog.writePatch) {
        throw new Error('Unknown storage RPC operation: threadLog.writePatch');
      }

      return storage.threadLog.writePatch(
        String(args[0]),
        args[1] as ThreadLogPatch,
      );
    }

    case 'threadLog.recover': {
      if (!storage.threadLog.recover) {
        throw new Error('Unknown storage RPC operation: threadLog.recover');
      }

      return storage.threadLog.recover(
        String(args[0]),
        args[1] as {eventsOnly?: boolean} | undefined,
      );
    }

    case 'threadLog.writeBatch': {
      const entries = args[0] as readonly {id: string; data: ThreadData}[];

      if (storage.threadLog.writeBatch) {
        await storage.threadLog.writeBatch(entries);
      } else {
        for (const e of entries) await storage.threadLog.write(e.id, e.data);
      }

      return null;
    }

    case 'threadLog.journal':
      return storage.threadLog.journal(String(args[0]));
    case 'threadLog.appendJournal':
      await storage.threadLog.appendJournal(
        String(args[0]),
        args[1] as JournalEntry,
      );

      return null;
    case 'threadLog.clearJournal':
      await storage.threadLog.clearJournal(String(args[0]));

      return null;
    case 'threadLog.writtenElsewhere':
      return storage.threadLog.writtenElsewhere(
        String(args[0]),
        args[1] as JournalEntry[],
      );
    case 'threadLog.version':
      return storage.threadLog.version(String(args[0]));
    case 'threadLog.eventsVersion':
      return storage.threadLog.eventsVersion(String(args[0]));
    case 'threadLog.size':
      return storage.threadLog.size(String(args[0]));
    case 'threadLog.remove':
      await storage.threadLog.remove(String(args[0]));

      return null;
    case 'threadLog.ids':
      return storage.threadLog.ids ? storage.threadLog.ids() : [];
    case 'threadLog.journalIds':
      return storage.threadLog.journalIds
        ? storage.threadLog.journalIds()
        : null;

    case 'threadLog.readEventTail': {
      const id = String(args[0]);
      const limit = Number(args[1]);
      if (storage.threadLog.readEventTail)
        return storage.threadLog.readEventTail(id, limit);

      return null;
    }

    case 'threadLog.readEventsBefore': {
      const id = String(args[0]);
      const beforeSeq = Number(args[1]);
      const limit = Number(args[2]);
      if (storage.threadLog.readEventsBefore)
        return storage.threadLog.readEventsBefore(id, beforeSeq, limit);

      return null;
    }

    case 'threadLog.readEventsWithMeta': {
      const id = String(args[0]);
      if (storage.threadLog.readEventsWithMeta)
        return storage.threadLog.readEventsWithMeta(id);
      const [events, journal, version, size] = await Promise.all([
        storage.threadLog.readEvents
          ? storage.threadLog.readEvents(id)
          : storage.threadLog.read(id).then(d => d.events),
        storage.threadLog.journal(id),
        storage.threadLog.version(id),
        storage.threadLog.size(id),
      ]);

      return {events, journal, version, size};
    }

    case 'threadLog.acquireLease':
      return storage.threadLog.acquireLease
        ? storage.threadLog.acquireLease(
            String(args[0]),
            String(args[1]),
            Number(args[2]),
            args[3] !== undefined ? Number(args[3]) : undefined,
          )
        : true;
    case 'threadLog.releaseLease':
      if (storage.threadLog.releaseLease) {
        await storage.threadLog.releaseLease(String(args[0]), String(args[1]));
      }

      return null;
    case 'threadLog.leaseOwner':
      return storage.threadLog.leaseOwner
        ? storage.threadLog.leaseOwner(
            String(args[0]),
            args[1] !== undefined ? Number(args[1]) : undefined,
          )
        : null;
    case 'threadLog.search':
      return storage.threadLog.search
        ? storage.threadLog.search(args[0] as ThreadSearchOptions)
        : [];
    case 'threadLog.backfillSearchText':
      return storage.threadLog.backfillSearchText
        ? storage.threadLog.backfillSearchText(
            args[0] !== undefined ? Number(args[0]) : undefined,
          )
        : 0;

    // --- documents: DocumentStore ---
    case 'documents.read':
      return storage.documents.read(String(args[0]));
    case 'documents.write':
      await storage.documents.write(String(args[0]), String(args[1]));

      return null;
    case 'documents.version':
      return storage.documents.version(String(args[0]));
    case 'documents.setAside':
      await storage.documents.setAside(String(args[0]), String(args[1]));

      return null;

    // --- logs: EntryLog ---
    case 'logs.append':
      await storage.logs.append(String(args[0]), args[1] as readonly unknown[]);

      return null;
    case 'logs.replace':
      await storage.logs.replace(
        String(args[0]),
        args[1] as readonly unknown[],
      );

      return null;
    case 'logs.read':
      return storage.logs.read(String(args[0]));
    case 'logs.readSince':
      return storage.logs.readSince(
        String(args[0]),
        typeof args[1] === 'string' ? args[1] : undefined,
      );
    case 'logs.streams':
      return storage.logs.streams(String(args[0]));

    // --- blobs: BlobStore ---
    case 'blobs.get': {
      if (!storage.blobs) return undefined;
      const bytes = await storage.blobs.get(String(args[0]));

      return bytes ? new Uint8Array(bytes) : undefined;
    }

    case 'blobs.put': {
      if (!storage.blobs) return null;
      await storage.blobs.put(
        String(args[0]),
        args[1] as Uint8Array,
        args[2] !== undefined ? String(args[2]) : undefined,
      );

      return null;
    }

    case 'blobs.delete':
      if (storage.blobs) await storage.blobs.delete(String(args[0]));

      return null;
    case 'blobs.list':
      return storage.blobs ? storage.blobs.list(String(args[0])) : [];
    case 'blobs.deletePrefix':
      if (storage.blobs) await storage.blobs.deletePrefix(String(args[0]));

      return null;

    // --- tombstones & maintenance ---
    case 'tombstones':
      return storage.tombstones
        ? storage.tombstones(
            args[0] !== undefined ? String(args[0]) : undefined,
          )
        : [];
    case 'pruneTombstones':
      return storage.pruneTombstones
        ? storage.pruneTombstones(Number(args[0]))
        : 0;
    case 'compact':
      if (storage.compact) {
        await storage.compact(args[0] as 'standard' | 'full' | undefined);
      }

      return null;

    default:
      throw new Error(`Unknown storage RPC operation: ${op}`);
  }
}

export interface RemoteStorageOptions {
  /** Base URL of the account server (e.g. `https://app.n8nloop.com`). */
  serverUrl: string;
  /** Bearer session token authenticating the signed-in account. */
  token: string;
  /** Optional custom fetch implementation (useful in tests). */
  fetch?: typeof fetch;
  /** Called if the server returns 401 Unauthorized. */
  onUnauthorized?: () => void;
  /** Whether to expose a remote `BlobStore` via `blobs.*` RPC operations (default: true). */
  blobs?: boolean;
  /** Short TTL (ms) for read-cache entries; 0 disables TTL caching (default: 2000). */
  cacheTtlMs?: number;
  /** Maximum cached read entries before LRU eviction (default: 256). */
  maxCacheEntries?: number;
  /** Max retries for transient 5xx/network errors on idempotent reads (default: 2). */
  readRetries?: number;
  /** Stable client origin id sent via `x-loop-origin` so the sync watcher ignores self-echoes. */
  origin?: string;
  /** Whether to gzip-compress outbound JSON payloads over 16 KiB (default: true). */
  compress?: boolean;
  /** Per-request timeout in ms; 0 disables timeouts (default: 60000). */
  timeoutMs?: number;
}

export interface RemoteStorage extends Storage {
  readonly scratchpad: ScratchpadStorage;
  /** Stable client origin id attached to outbound storage RPC writes. */
  readonly origin: string;
  /** Clears cached remote reads (called when cloud SSE push signals another device wrote). */
  invalidateCache(
    scope?: 'all' | 'workspace' | 'documents' | {threadId: string},
  ): void;
}

function cloneValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  return structuredClone(value);
}

function isTransientReadError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const msg = err instanceof Error ? err.message : String(err);

  return /\((502|503|504)\)|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|timed out|AbortError|TimeoutError/i.test(
    msg,
  );
}

/**
 * A `Storage` implementation backed by a remote cloud account server's Cloud SQL database via `POST /api/storage`.
 * Gives a signed-in desktop host direct, single-source-of-truth access to Cloud SQL while keeping local execution
 * (local files, git, worktrees, terminals, stdio MCPs) on the user's machine.
 *
 * Includes in-flight read coalescing, bounded short-TTL read caching (invalidated on local writes or SSE push),
 * and automatic transient retries for idempotent read operations.
 */
export function createRemoteStorage(
  options: RemoteStorageOptions,
): RemoteStorage {
  const base = options.serverUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const cacheTtlMs = options.cacheTtlMs ?? 2_000;
  const maxCacheEntries = options.maxCacheEntries ?? 256;
  const readRetries = options.readRetries ?? 2;
  const origin = options.origin ?? randomUUID();
  const compress = options.compress ?? true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

  const inflight = new Map<
    string,
    {promise: Promise<unknown>; shared: boolean}
  >();

  const cache = new Map<string, {value: unknown; expiresAt: number}>();
  let cacheGen = 0;

  /** Tracks the last written row hashes per thread so subsequent `threadLog.write` calls send only deltas. */
  const writtenState = new Map<
    string,
    {version: number; messageHashes: string[]; eventHashes: string[]}
  >();

  let supportsWritePatch = true;
  let supportsRecover = true;
  let supportsReadSince = true;

  const setWrittenState = (
    id: string,
    state: {version: number; messageHashes: string[]; eventHashes: string[]},
  ) => {
    if (writtenState.has(id)) writtenState.delete(id);
    writtenState.set(id, state);

    while (writtenState.size > MAX_PATCH_STATE_ENTRIES) {
      const oldest = writtenState.keys().next().value;
      if (oldest === undefined) break;
      writtenState.delete(oldest);
    }
  };

  const cacheGet = <T>(key: string): {hit: true; value: T} | {hit: false} => {
    if (cacheTtlMs <= 0) return {hit: false};
    const entry = cache.get(key);
    if (!entry) return {hit: false};

    if (Date.now() > entry.expiresAt) {
      cache.delete(key);

      return {hit: false};
    }

    // Touch for LRU ordering.
    cache.delete(key);
    cache.set(key, entry);

    return {hit: true, value: cloneValue(entry.value as T)};
  };

  const cacheSet = (key: string, value: unknown, gen: number): void => {
    if (cacheTtlMs <= 0 || gen !== cacheGen) return;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, {
      value: cloneValue(value),
      expiresAt: Date.now() + cacheTtlMs,
    });

    while (cache.size > maxCacheEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const invalidateByPrefix = (prefixes: readonly string[]): void => {
    cacheGen++;

    for (const key of cache.keys()) {
      if (prefixes.some(p => key.startsWith(p))) cache.delete(key);
    }
  };

  const invalidateThreadReadCache = (threadId: string) => {
    const threadNeedle = JSON.stringify(threadId);

    for (const key of cache.keys()) {
      if (
        key.startsWith('threadLog.ids:') ||
        (key.startsWith('threadLog.') && key.includes(threadNeedle))
      ) {
        cache.delete(key);
      }
    }
  };

  const invalidateCache: RemoteStorage['invalidateCache'] = (scope = 'all') => {
    cacheGen++;

    if (scope === 'all') {
      cache.clear();
      writtenState.clear();

      return;
    }

    if (scope === 'workspace') {
      invalidateByPrefix(['workspace.', 'tombstones:']);

      return;
    }

    if (scope === 'documents') {
      invalidateByPrefix(['documents.']);

      return;
    }

    writtenState.delete(scope.threadId);
    invalidateThreadReadCache(scope.threadId);
  };

  const rawCall = async <T>(op: string, args: unknown[]): Promise<T> => {
    const rawJson = JSON.stringify({op, args: encodeWire(args)});
    const useGzip = compress && rawJson.length >= GZIP_REQUEST_THRESHOLD;
    const reqBody = useGzip
      ? gzipSync(Buffer.from(rawJson, 'utf8'), {level: 6})
      : rawJson;

    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token}`,
      'content-type': 'application/json',
      'x-loop-origin': origin,
    };

    if (useGzip) headers['content-encoding'] = 'gzip';

    let body: StorageRpcResponse;

    try {
      const res = await fetchImpl(`${base}${STORAGE_RPC_PATH}`, {
        method: 'POST',
        headers,
        body: reqBody,
        ...(timeoutMs > 0 ? {signal: AbortSignal.timeout(timeoutMs)} : {}),
      });

      if (res.status === 401) {
        options.onUnauthorized?.();
        throw new Error('Account session expired. Please sign in again.');
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          `Cloud storage RPC ${op} failed (${res.status})${text ? `: ${text}` : ''}`,
        );
      }

      body = (await res.json()) as StorageRpcResponse;
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === 'TimeoutError' || err.name === 'AbortError')
      ) {
        throw new Error(
          `Cloud storage RPC ${op} timed out after ${timeoutMs}ms`,
        );
      }

      throw err;
    }

    if (!body.ok) {
      if (
        body.code === 'SCRATCHPAD_VERSION_CONFLICT' &&
        typeof body.padId === 'string' &&
        typeof body.key === 'string' &&
        typeof body.expected === 'number' &&
        typeof body.actual === 'number'
      ) {
        throw new ScratchpadConflictError(
          body.padId,
          body.key,
          body.expected,
          body.actual,
        );
      }

      if (
        body.code === 'REV_CONFLICT' &&
        typeof body.kind === 'string' &&
        typeof body.id === 'string' &&
        typeof body.expected === 'number'
      ) {
        throw new RevConflict(
          body.kind,
          body.id,
          body.expected,
          body.actual ?? null,
        );
      }

      throw new Error(body.error || `Cloud storage RPC ${op} failed.`);
    }

    return (
      JSON_ONLY_STORAGE_RPC_OPS.has(op) ? body.value : decodeWire(body.value)
    ) as T;
  };

  const call = <T>(op: string, ...args: unknown[]): Promise<T> =>
    rawCall<T>(op, args);

  const readCall = <T>(
    op: string,
    useCache: boolean,
    ...args: unknown[]
  ): Promise<T> => {
    const key = `${op}:${JSON.stringify(args)}`;

    if (useCache) {
      const cached = cacheGet<T>(key);
      if (cached.hit) return Promise.resolve(cached.value);
    }

    const existing = inflight.get(key);

    if (existing) {
      existing.shared = true;

      return existing.promise.then(v => cloneValue(v as T));
    }

    const startGen = cacheGen;
    const promise = (async () => {
      let lastErr: unknown;

      for (let attempt = 0; attempt <= readRetries; attempt++) {
        try {
          const val = await rawCall<T>(op, args);
          if (useCache) cacheSet(key, val, startGen);

          return val;
        } catch (err) {
          lastErr = err;

          if (attempt < readRetries && isTransientReadError(err)) {
            await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
            continue;
          }

          throw err;
        }
      }

      throw lastErr;
    })().finally(() => {
      inflight.delete(key);
    });

    const entry = {promise, shared: false};
    inflight.set(key, entry);

    // When unshared (common case), `val` is freshly parsed and `cacheSet` stores its own clone, so no extra
    // `structuredClone` is needed. If another caller coalesced onto this request, clone for the first caller too so
    // synchronous mutations by the first caller cannot leak into the second caller's clone microtask.
    return promise.then(v => (entry.shared ? cloneValue(v) : v));
  };

  const blobs: BlobStore | undefined =
    options.blobs === false
      ? undefined
      : {
          get: async key => {
            const bytes = await readCall<Uint8Array | undefined>(
              'blobs.get',
              true,
              key,
            );

            return bytes ? Buffer.from(bytes) : undefined;
          },
          put: async (key, bytes, contentType) => {
            invalidateByPrefix(['blobs.']);
            await call('blobs.put', key, new Uint8Array(bytes), contentType);
          },
          delete: async key => {
            invalidateByPrefix(['blobs.']);
            await call('blobs.delete', key);
          },
          list: prefix => readCall<string[]>('blobs.list', true, prefix),
          deletePrefix: async prefix => {
            invalidateByPrefix(['blobs.']);
            await call('blobs.deletePrefix', prefix);
          },
        };

  const writeThread: ThreadLog['write'] = async (id, data) => {
    const prev = writtenState.get(id);
    invalidateCache({threadId: id});
    invalidateByPrefix(['threadLog.ids:']);

    if (supportsWritePatch) {
      const packed = packHistory(data.history);
      const searchTexts = data.history.map(extractMessageSearchText);
      const turnNums = computeMessageTurnNumbers(data.history);
      const occurredAts = computeMessageOccurredAt(data.history);
      const compacted = compactEvents(data.events);
      const messageHashes = packed.map(hashJson);
      const eventHashes = compacted.map(hashJson);

      const buildPatch = (
        msgFrom: number,
        evtFrom: number,
        baseVersion?: number,
      ): ThreadLogPatch => ({
        ...(baseVersion !== undefined ? {baseVersion} : {}),
        msgFrom,
        messages: packed.slice(msgFrom).map((body, i) => ({
          body,
          searchText: searchTexts[msgFrom + i] ?? '',
          turnNum: turnNums[msgFrom + i] ?? 1,
          occurredAt: occurredAts[msgFrom + i] ?? null,
        })),
        evtFrom,
        events: compacted.slice(evtFrom),
      });

      try {
        if (prev) {
          let msgFrom = 0;

          while (
            msgFrom < messageHashes.length &&
            msgFrom < prev.messageHashes.length &&
            messageHashes[msgFrom] === prev.messageHashes[msgFrom]
          ) {
            msgFrom++;
          }

          let evtFrom = 0;

          while (
            evtFrom < eventHashes.length &&
            evtFrom < prev.eventHashes.length &&
            eventHashes[evtFrom] === prev.eventHashes[evtFrom]
          ) {
            evtFrom++;
          }

          const res = await call<ThreadLogPatchResult>(
            'threadLog.writePatch',
            id,
            buildPatch(msgFrom, evtFrom, prev.version),
          );

          if (res.applied) {
            setWrittenState(id, {
              version: res.version,
              messageHashes,
              eventHashes,
            });

            return;
          }
        }

        const fullRes = await call<ThreadLogPatchResult>(
          'threadLog.writePatch',
          id,
          buildPatch(0, 0),
        );

        if (fullRes.applied) {
          setWrittenState(id, {
            version: fullRes.version,
            messageHashes,
            eventHashes,
          });

          return;
        }
      } catch (err) {
        if (!isUnknownRpcOp(err, 'threadLog.writePatch')) throw err;
        supportsWritePatch = false;
      }
    }

    await call('threadLog.write', id, data);
  };

  return {
    origin,
    invalidateCache,
    ...(blobs && {blobs}),
    workspace: {
      load: kind => readCall<unknown[]>('workspace.load', true, kind),
      write: async batch => {
        invalidateCache('workspace');
        await call('workspace.write', batch);
      },
      collectionVersion: kind =>
        readCall<number>('workspace.collectionVersion', true, kind),
      nextEpoch: () => call<string>('workspace.nextEpoch'),
      flush: async () => {
        await call('workspace.flush');
      },
    },
    threadLog: {
      read: id => readCall<ThreadData>('threadLog.read', true, id),
      readEvents: id => readCall('threadLog.readEvents', true, id),
      readHistory: id => readCall('threadLog.readHistory', true, id),
      write: writeThread,
      writePatch: async (id, patch) => {
        invalidateCache({threadId: id});
        invalidateByPrefix(['threadLog.ids:']);

        return call<ThreadLogPatchResult>('threadLog.writePatch', id, patch);
      },
      writeBatch: async entries => {
        if (entries.length === 0) return;
        invalidateByPrefix(['threadLog.']);
        writtenState.clear();

        let batch: {id: string; data: ThreadData}[] = [];
        let batchBytes = 0;

        const flushBatch = async () => {
          if (batch.length === 0) return;
          const toSend = batch;
          batch = [];
          batchBytes = 0;
          await call('threadLog.writeBatch', toSend);
        };

        for (const entry of entries) {
          const estBytes = JSON.stringify(entry).length;

          if (estBytes >= WRITE_BATCH_CHUNK_BYTES) {
            await flushBatch();
            // Send oversized single threads through `writeThread` (packed + incremental + gzipped).
            await writeThread(entry.id, entry.data);
            continue;
          }

          if (
            batch.length > 0 &&
            batchBytes + estBytes > WRITE_BATCH_CHUNK_BYTES
          ) {
            await flushBatch();
          }

          batch.push(entry);
          batchBytes += estBytes;
        }

        await flushBatch();
      },
      recover: async (id, recoverOptions) => {
        invalidateCache({threadId: id});
        invalidateByPrefix(['threadLog.ids:']);

        if (supportsRecover) {
          try {
            return await call<ThreadLogRecoverResult>(
              'threadLog.recover',
              id,
              recoverOptions,
            );
          } catch (err) {
            if (!isUnknownRpcOp(err, 'threadLog.recover')) throw err;
            supportsRecover = false;
          }
        }

        // Fallback for older servers without `threadLog.recover`.
        const [saved, journal] = await Promise.all([
          readCall<ThreadData>('threadLog.read', false, id),
          readCall<JournalEntry[]>('threadLog.journal', false, id),
        ]);

        if (
          journal.length === 0 ||
          (await call<boolean>('threadLog.writtenElsewhere', id, journal))
        ) {
          const [version, size] = await Promise.all([
            readCall<number>('threadLog.version', false, id),
            readCall<number>('threadLog.size', false, id),
          ]);

          return {
            events: saved.events,
            history: recoverOptions?.eventsOnly ? null : saved.history,
            recovered: false,
            version,
            size,
          };
        }

        const {recovered, ...data} = recoverThread(saved, journal);
        if (recovered) await call('threadLog.write', id, data);
        if (journal.length) await call('threadLog.clearJournal', id);

        const [version, size] = await Promise.all([
          readCall<number>('threadLog.version', false, id),
          readCall<number>('threadLog.size', false, id),
        ]);

        return {
          events: data.events,
          history: recoverOptions?.eventsOnly ? null : data.history,
          recovered,
          version,
          size,
        };
      },
      journal: id => readCall<JournalEntry[]>('threadLog.journal', false, id),
      appendJournal: async (id, entry) => {
        // Journal appends do not alter thread_logs.version, messages, or events; keep writtenState intact
        // so the end-of-turn write can still send an incremental patch.
        cacheGen++;
        invalidateThreadReadCache(id);
        await call('threadLog.appendJournal', id, entry);
      },
      clearJournal: async id => {
        cacheGen++;
        invalidateThreadReadCache(id);
        await call('threadLog.clearJournal', id);
      },
      writtenElsewhere: (id, journal) =>
        call<boolean>('threadLog.writtenElsewhere', id, journal),
      version: id => readCall<number>('threadLog.version', true, id),
      eventsVersion: id =>
        readCall<string>('threadLog.eventsVersion', true, id),
      size: id => readCall<number>('threadLog.size', true, id),
      remove: async id => {
        invalidateCache({threadId: id});
        invalidateByPrefix(['threadLog.ids:']);
        await call('threadLog.remove', id);
      },
      ids: () => readCall<string[]>('threadLog.ids', true),
      journalIds: () => readCall<string[]>('threadLog.journalIds', false),
      readEventTail: (id, limit) =>
        readCall<{
          events: CoreEvent[];
          total: number;
          omittedFinishedTurns?: number;
          hasJournal?: boolean;
          version?: number;
          size?: number;
        }>('threadLog.readEventTail', false, id, limit),
      readEventsBefore: (id, beforeSeq, limit) =>
        readCall<{
          events: CoreEvent[];
          total: number;
          hasMore: boolean;
          omittedFinishedTurns?: number;
        }>('threadLog.readEventsBefore', false, id, beforeSeq, limit),
      readEventsWithMeta: id =>
        readCall<{
          events: CoreEvent[];
          journal: JournalEntry[];
          version: number;
          size: number;
        }>('threadLog.readEventsWithMeta', false, id),
      acquireLease: (id, owner, ttlMs, now) =>
        call<boolean>('threadLog.acquireLease', id, owner, ttlMs, now),
      releaseLease: async (id, owner) => {
        await call('threadLog.releaseLease', id, owner);
      },
      leaseOwner: (id, now) =>
        call<string | null>('threadLog.leaseOwner', id, now),
      search: options =>
        readCall<ThreadSearchHit[]>('threadLog.search', false, options),
      backfillSearchText: batchSize =>
        call<number>('threadLog.backfillSearchText', batchSize),
    },
    // Never cache scratchpad reads: entries expire and other hosts write independently.
    scratchpad: {
      listPads: () => readCall('scratchpad.listPads', false),
      getPad: id => readCall('scratchpad.getPad', false, id),
      upsertPad: input => call('scratchpad.upsertPad', input),
      deletePad: id => call('scratchpad.deletePad', id),
      readEntries: query => readCall('scratchpad.readEntries', false, query),
      upsertEntry: input => call('scratchpad.upsertEntry', input),
      appendEntry: input => call('scratchpad.appendEntry', input),
      deleteEntry: (id, key) => call('scratchpad.deleteEntry', id, key),
      pruneExpired: () => call('scratchpad.pruneExpired'),
      snapshot: () => readCall('scratchpad.snapshot', false),
      restore: async () => {
        throw new Error(
          'Scratchpad restore is only available for local migrations.',
        );
      },
    },
    documents: {
      read: async name =>
        (await readCall<string | null | undefined>(
          'documents.read',
          true,
          name,
        )) ?? undefined,
      write: async (name, text) => {
        invalidateCache('documents');
        await call('documents.write', name, text);
      },
      version: name => readCall<number>('documents.version', true, name),
      setAside: async (name, reason) => {
        invalidateCache('documents');
        await call('documents.setAside', name, reason);
      },
    },
    logs: {
      append: async (stream, entries) => {
        invalidateByPrefix(['logs.']);
        await call('logs.append', stream, entries);
      },
      replace: async (stream, entries) => {
        invalidateByPrefix(['logs.']);
        await call('logs.replace', stream, entries);
      },
      read: stream => readCall('logs.read', true, stream),
      readSince: async <T>(stream: string, cursor?: string) => {
        if (supportsReadSince) {
          try {
            return await readCall<LogTail<T>>(
              'logs.readSince',
              false,
              stream,
              cursor,
            );
          } catch (err) {
            if (!isUnknownRpcOp(err, 'logs.readSince')) throw err;
            supportsReadSince = false;
          }
        }

        // Older servers without `logs.readSince` can only give it all.
        return {
          entries: await readCall<T[]>('logs.read', true, stream),
          resumed: false,
        };
      },
      streams: prefix => readCall<string[]>('logs.streams', true, prefix),
    },
    tombstones: kind => readCall('tombstones', true, kind),
    pruneTombstones: olderThanMs => {
      invalidateCache('workspace');

      return call<number>('pruneTombstones', olderThanMs);
    },
    compact: async mode => {
      invalidateCache('all');
      await call('compact', mode);
    },
    close: async () => {
      cache.clear();
      inflight.clear();
      writtenState.clear();
    },
  };
}
