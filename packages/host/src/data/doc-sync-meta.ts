import type {DocumentStore} from './storage';

/** Dedicated document storing per-key/per-item timestamps and deletion tombstones for synced JSON documents. */
export const DOC_SYNC_META = 'doc-sync-meta.json';

/** Keep deletion tombstones for 30 days, matching workspace record tombstone retention. */
export const DOC_TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

interface DocSyncEntry {
  /** Key/item path -> monotonic epoch ms when it was last written. */
  updatedAt?: Record<string, number>;
  /** Key/item path -> monotonic epoch ms when it was deleted. */
  deletedAt?: Record<string, number>;
}

export interface DocSyncMetaFile {
  version: 1;
  docs: Record<string, DocSyncEntry>;
}

export interface DocSyncPair {
  existing?: DocSyncEntry;
  incoming?: DocSyncEntry;
  /**
   * True when the incoming peer tracks `doc-sync-meta.json`. When true, a missing per-key timestamp on the
   * incoming side means the sender did not edit that key (so an existing timestamped value wins even if
   * `preferIncoming` is true). When false/absent and `incoming` is undefined, legacy peer fallback applies.
   */
  incomingTracked?: boolean;
}

export const MERGEABLE_COLLECTION_DOCS = new Set([
  'bots.json',
  'todos.json',
  'mcp/servers.json',
  'mods.json',
  'thread-routines.json',
  'memory/memory.json',
]);

/** Documents whose key/item diffs and tombstones are tracked in `doc-sync-meta.json`. */
const TRACKED_SYNC_DOCS = new Set<string>([
  'settings.json',
  'auth.json',
  'mod-secrets.json',
  'view-state.json',
  'mcp/follows.json',
  ...MERGEABLE_COLLECTION_DOCS,
]);

/** Known array-of-id fields in collection documents (so even an empty array is treated as an id-array). */
const KNOWN_ID_ARRAY_FIELDS = new Set([
  'bots',
  'localTasks',
  'groups',
  'routines',
  'entries',
  'proposals',
]);

const RAW_WRITE_SYMBOL = Symbol.for('n8n-werk.documents.writeUntracked');
const TRACKED_MARKER = Symbol.for('n8n-werk.documents.tracked');
const DOC_LOCK_SYMBOL = Symbol.for('n8n-werk.documents.lock');

interface TrackedDocumentStore extends DocumentStore {
  [TRACKED_MARKER]?: true;
  [RAW_WRITE_SYMBOL]?: (name: string, text: string) => Promise<void>;
  [DOC_LOCK_SYMBOL]?: <T>(
    fn: (docs: DocumentStore) => Promise<T>,
  ) => Promise<T>;
}

const fallbackLocks = new WeakMap<DocumentStore, Promise<void>>();

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deterministic key for a `mcp/follows.json` entry. */
export function followSyncKey(item: unknown): string | null {
  if (!isPlainObject(item)) return null;

  if (
    typeof item.threadId !== 'string' ||
    typeof item.name !== 'string' ||
    typeof item.event !== 'string'
  ) {
    return null;
  }

  return `${item.threadId}\0${item.name}\0${item.event}\0${JSON.stringify(item.arguments ?? {})}`;
}

export function isIdArrayField(
  key: string,
  value: unknown,
): value is unknown[] {
  if (!Array.isArray(value)) return false;
  if (KNOWN_ID_ARRAY_FIELDS.has(key)) return true;

  return value.some(item => isPlainObject(item) && typeof item.id === 'string');
}

export function parseDocSyncMeta(text: string | undefined): DocSyncMetaFile {
  if (!text) return {version: 1, docs: {}};

  try {
    const parsed = JSON.parse(text) as unknown;

    if (!isPlainObject(parsed) || !isPlainObject(parsed.docs)) {
      return {version: 1, docs: {}};
    }

    const docs: Record<string, DocSyncEntry> = {};

    for (const [docName, rawEntry] of Object.entries(parsed.docs)) {
      if (!isPlainObject(rawEntry)) continue;
      const entry: DocSyncEntry = {};

      if (isPlainObject(rawEntry.updatedAt)) {
        const updatedAt: Record<string, number> = {};

        for (const [k, v] of Object.entries(rawEntry.updatedAt)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            updatedAt[k] = v;
          }
        }

        if (Object.keys(updatedAt).length > 0) entry.updatedAt = updatedAt;
      }

      if (isPlainObject(rawEntry.deletedAt)) {
        const deletedAt: Record<string, number> = {};

        for (const [k, v] of Object.entries(rawEntry.deletedAt)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            deletedAt[k] = v;
          }
        }

        if (Object.keys(deletedAt).length > 0) entry.deletedAt = deletedAt;
      }

      if (entry.updatedAt || entry.deletedAt) docs[docName] = entry;
    }

    return {version: 1, docs};
  } catch {
    return {version: 1, docs: {}};
  }
}

export function serializeDocSyncMeta(meta: DocSyncMetaFile): string {
  return JSON.stringify(meta, null, 2);
}

/** Filters a `DocSyncMetaFile` down to only the named documents (for scoped incremental sync uploads). */
export function filterDocSyncMeta(
  meta: DocSyncMetaFile,
  docNames: ReadonlySet<string>,
): DocSyncMetaFile {
  const docs: Record<string, DocSyncEntry> = {};

  for (const name of docNames) {
    const entry = meta.docs[name];
    if (entry) docs[name] = entry;
  }

  return {version: 1, docs};
}

function maxEntryTimestamp(entry: DocSyncEntry | undefined): number {
  let max = 0;

  if (entry?.updatedAt) {
    for (const v of Object.values(entry.updatedAt)) {
      if (v > max) max = v;
    }
  }

  if (entry?.deletedAt) {
    for (const v of Object.values(entry.deletedAt)) {
      if (v > max) max = v;
    }
  }

  return max;
}

function pruneDocSyncEntry(
  entry: DocSyncEntry,
  now = Date.now(),
): DocSyncEntry {
  const cutoff = now - DOC_TOMBSTONE_MAX_AGE_MS;
  const out: DocSyncEntry = {};

  if (entry.updatedAt && Object.keys(entry.updatedAt).length > 0) {
    out.updatedAt = {...entry.updatedAt};
  }

  if (entry.deletedAt) {
    const kept: Record<string, number> = {};

    for (const [k, ts] of Object.entries(entry.deletedAt)) {
      if (ts >= cutoff) kept[k] = ts;
    }

    if (Object.keys(kept).length > 0) out.deletedAt = kept;
  }

  return out;
}

/** Merges two `DocSyncMetaFile`s by taking the newest timestamp per key and pruning expired tombstones. */
export function mergeDocSyncMeta(
  existing: DocSyncMetaFile,
  incoming: DocSyncMetaFile,
  now = Date.now(),
): {merged: DocSyncMetaFile; changed: boolean} {
  const docs: Record<string, DocSyncEntry> = {};
  const names = new Set([
    ...Object.keys(existing.docs),
    ...Object.keys(incoming.docs),
  ]);

  let changed = false;

  for (const name of names) {
    const ex = existing.docs[name];
    const inc = incoming.docs[name];

    if (!inc) {
      const pruned = pruneDocSyncEntry(ex!, now);
      if (pruned.updatedAt || pruned.deletedAt) docs[name] = pruned;
      continue;
    }

    const updatedAt: Record<string, number> = {...ex?.updatedAt};
    const deletedAt: Record<string, number> = {...ex?.deletedAt};

    if (inc.updatedAt) {
      for (const [k, ts] of Object.entries(inc.updatedAt)) {
        if ((updatedAt[k] ?? 0) < ts) {
          updatedAt[k] = ts;
          changed = true;
        }
      }
    }

    if (inc.deletedAt) {
      for (const [k, ts] of Object.entries(inc.deletedAt)) {
        if ((deletedAt[k] ?? 0) < ts) {
          deletedAt[k] = ts;
          changed = true;
        }
      }
    }

    const pruned = pruneDocSyncEntry(
      {
        ...(Object.keys(updatedAt).length > 0 ? {updatedAt} : {}),
        ...(Object.keys(deletedAt).length > 0 ? {deletedAt} : {}),
      },
      now,
    );

    if (pruned.updatedAt || pruned.deletedAt) docs[name] = pruned;
  }

  return {merged: {version: 1, docs}, changed};
}

/**
 * Extracts canonical `key -> serializedValue` units for a tracked document so writes can be diffed
 * without storing any secret values in `doc-sync-meta.json`.
 */
function extractDocumentUnits(
  name: string,
  text: string | undefined,
): Map<string, string> | null {
  if (text === undefined) return new Map();

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  const units = new Map<string, string>();

  if (name === 'settings.json') {
    if (!isPlainObject(parsed)) return null;

    for (const [k, v] of Object.entries(parsed)) {
      if (v === undefined) continue;

      if (k === 'credentials' || k === 'models') {
        if (!Array.isArray(v)) continue;

        for (const item of v) {
          if (isPlainObject(item) && typeof item.id === 'string') {
            units.set(`${k}.${item.id}`, JSON.stringify(item));
          }
        }
      } else if (k === 'featureFlags') {
        if (!isPlainObject(v)) continue;

        for (const [flag, flagVal] of Object.entries(v)) {
          if (typeof flagVal === 'boolean') {
            units.set(`featureFlags.${flag}`, JSON.stringify(flagVal));
          }
        }
      } else {
        units.set(k, JSON.stringify(v));
      }
    }

    return units;
  }

  if (name === 'auth.json') {
    if (!isPlainObject(parsed)) return null;

    for (const [k, v] of Object.entries(parsed)) {
      if (v === undefined) continue;

      if (k === 'credentials' || k === 'mcpSecrets' || k === 'mcpAuth') {
        if (!isPlainObject(v)) continue;

        for (const [sk, sv] of Object.entries(v)) {
          if (typeof sv === 'string' && sv.length > 0) {
            units.set(`${k}.${sk}`, sv);
          }
        }
      } else if (k === 'daytona') {
        if (!isPlainObject(v)) continue;

        for (const field of ['apiKey', 'gitToken'] as const) {
          const sv = v[field];

          if (typeof sv === 'string' && sv.length > 0) {
            units.set(`daytona.${field}`, sv);
          }
        }
      } else {
        units.set(k, JSON.stringify(v));
      }
    }

    return units;
  }

  if (name === 'mod-secrets.json') {
    if (!isPlainObject(parsed)) return null;

    for (const [modId, entries] of Object.entries(parsed)) {
      if (!isPlainObject(entries)) continue;

      for (const [sk, sv] of Object.entries(entries)) {
        if (typeof sv === 'string') {
          units.set(`${modId}\0${sk}`, sv);
        }
      }
    }

    return units;
  }

  if (name === 'view-state.json') {
    if (!isPlainObject(parsed)) return null;

    for (const [k, v] of Object.entries(parsed)) {
      if (v !== undefined) units.set(k, JSON.stringify(v));
    }

    return units;
  }

  if (name === 'mcp/follows.json') {
    if (!Array.isArray(parsed)) return null;

    for (const item of parsed) {
      const fk = followSyncKey(item);
      if (fk) units.set(fk, JSON.stringify(item));
    }

    return units;
  }

  if (MERGEABLE_COLLECTION_DOCS.has(name)) {
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isPlainObject(item) && typeof item.id === 'string') {
          units.set(`items.${item.id}`, JSON.stringify(item));
        }
      }

      return units;
    }

    if (!isPlainObject(parsed)) return null;

    for (const [k, v] of Object.entries(parsed)) {
      if (v === undefined) continue;

      if (isIdArrayField(k, v)) {
        for (const item of v) {
          if (isPlainObject(item) && typeof item.id === 'string') {
            units.set(`${k}.${item.id}`, JSON.stringify(item));
          }
        }
      } else if (isPlainObject(v)) {
        for (const [mk, mv] of Object.entries(v)) {
          if (mv !== undefined) units.set(`${k}.${mk}`, JSON.stringify(mv));
        }
      } else {
        units.set(`field.${k}`, JSON.stringify(v));
      }
    }

    return units;
  }

  return null;
}

/**
 * Computes updated `DocSyncEntry` after a local write from `prevText` to `nextText`.
 * When `prevText === undefined` (initial file creation), returns `null` so default boilerplate
 * created on a fresh device never clobbers an existing cloud account's settings on first sign-in.
 */
function recordDocumentDiff(
  name: string,
  prevText: string | undefined,
  nextText: string,
  existingEntry: DocSyncEntry | undefined,
  now = Date.now(),
): DocSyncEntry | null {
  if (prevText === undefined || prevText === nextText) return null;

  const prevUnits = extractDocumentUnits(name, prevText);
  const nextUnits = extractDocumentUnits(name, nextText);
  if (!prevUnits || !nextUnits) return null;

  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];

  for (const [k, nextVal] of nextUnits) {
    if (prevUnits.get(k) !== nextVal) updatedKeys.push(k);
  }

  for (const k of prevUnits.keys()) {
    if (!nextUnits.has(k)) deletedKeys.push(k);
  }

  if (updatedKeys.length === 0 && deletedKeys.length === 0) return null;

  const ts = Math.max(now, maxEntryTimestamp(existingEntry) + 1);
  const updatedAt: Record<string, number> = {...existingEntry?.updatedAt};
  const deletedAt: Record<string, number> = {...existingEntry?.deletedAt};

  for (const k of updatedKeys) {
    updatedAt[k] = ts;
    delete deletedAt[k];
  }

  for (const k of deletedKeys) {
    deletedAt[k] = ts;
  }

  return pruneDocSyncEntry(
    {
      ...(Object.keys(updatedAt).length > 0 ? {updatedAt} : {}),
      ...(Object.keys(deletedAt).length > 0 ? {deletedAt} : {}),
    },
    ts,
  );
}

/**
 * Decides whether the incoming value for `key` should overwrite the existing value.
 * Honors per-key timestamps when present, and falls back to `preferIncoming` for legacy peers.
 */
export function shouldTakeIncomingField(
  key: string,
  existingVal: unknown,
  incomingVal: unknown,
  preferIncoming: boolean,
  sync?: DocSyncPair,
): boolean {
  const exTs = sync?.existing?.updatedAt?.[key];
  const incTs = sync?.incoming?.updatedAt?.[key];

  if (incTs !== undefined && exTs !== undefined) {
    if (incTs > exTs) return true;
    if (exTs > incTs) return false;

    return preferIncoming;
  }

  if (incTs !== undefined) return true;

  if (exTs !== undefined) {
    // Only apply legacy peer fallback when the sender does not track doc-sync-meta for this document.
    const incomingLegacy = !(
      sync?.incomingTracked ?? sync?.incoming !== undefined
    );

    if (
      incomingLegacy &&
      preferIncoming &&
      JSON.stringify(existingVal) !== JSON.stringify(incomingVal)
    ) {
      return true;
    }

    return false;
  }

  return existingVal === undefined || preferIncoming;
}

/** Returns the winning deletion timestamp if `key` is deleted (tombstone newer than both sides' `updatedAt`), else 0. */
export function isTombstoned(
  key: string,
  sync?: DocSyncPair,
  extraUpdatedAt = 0,
): boolean {
  const exDel = sync?.existing?.deletedAt?.[key] ?? 0;
  const incDel = sync?.incoming?.deletedAt?.[key] ?? 0;
  const delTs = Math.max(exDel, incDel);
  if (delTs === 0) return false;

  const exUpd = sync?.existing?.updatedAt?.[key] ?? 0;
  const incUpd = sync?.incoming?.updatedAt?.[key] ?? 0;

  return delTs > Math.max(exUpd, incUpd, extraUpdatedAt);
}

/** Writes directly to the underlying `DocumentStore` without recording a local diff in `doc-sync-meta.json`. */
export async function writeDocumentUntracked(
  docs: DocumentStore,
  name: string,
  text: string,
): Promise<void> {
  const tracked = docs as TrackedDocumentStore;

  if (tracked[RAW_WRITE_SYMBOL]) {
    await tracked[RAW_WRITE_SYMBOL](name, text);

    return;
  }

  await docs.write(name, text);
}

/**
 * Runs `fn` under an exclusive lock for `docs` (using `PgDocuments.withLock` transaction advisory locks on
 * Postgres, or an in-process mutex for file/memory stores). The callback receives an untracked `DocumentStore`
 * bound to that lock/transaction so document merges and `doc-sync-meta.json` updates cannot clobber each other.
 */
export async function withDocSyncLock<T>(
  docs: DocumentStore,
  fn: (rawDocs: DocumentStore) => Promise<T>,
): Promise<T> {
  const tracked = docs as TrackedDocumentStore;

  if (tracked[DOC_LOCK_SYMBOL]) {
    return tracked[DOC_LOCK_SYMBOL](fn);
  }

  if (typeof docs.withLock === 'function') {
    return docs.withLock(fn);
  }

  const prev = fallbackLocks.get(docs) ?? Promise.resolve();
  let release!: () => void;

  const gate = new Promise<void>(resolve => {
    release = resolve;
  });

  fallbackLocks.set(
    docs,
    prev.then(() => gate),
  );

  await prev;

  try {
    return await fn(docs);
  } finally {
    release();
  }
}

/**
 * Wraps any `DocumentStore` (preserving extra methods such as `PgDocuments.forget/names`) so local writes to
 * tracked documents automatically record per-field/per-item timestamps and tombstones in `doc-sync-meta.json`.
 */
export function withDocSyncTracking<T extends DocumentStore>(docs: T): T {
  if ((docs as TrackedDocumentStore)[TRACKED_MARKER]) return docs;

  let lockChain: Promise<void> = Promise.resolve();

  const runSerialized = async <R>(
    fn: (rawDocs: DocumentStore) => Promise<R>,
  ): Promise<R> => {
    if (typeof docs.withLock === 'function') {
      return docs.withLock(fn);
    }

    const prev = lockChain;
    let release!: () => void;

    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    lockChain = prev.then(() => gate);
    await prev;

    try {
      return await fn(docs);
    } finally {
      release();
    }
  };

  const rawWrite = async (name: string, text: string): Promise<void> => {
    await docs.write(name, text);
  };

  return new Proxy(docs, {
    get(target, prop) {
      if (prop === TRACKED_MARKER) return true;
      if (prop === RAW_WRITE_SYMBOL) return rawWrite;
      if (prop === DOC_LOCK_SYMBOL) return runSerialized;

      if (prop === 'write') {
        return async (name: string, text: string): Promise<void> => {
          if (!TRACKED_SYNC_DOCS.has(name)) {
            await target.write(name, text);

            return;
          }

          await runSerialized(async rawDocs => {
            const prevText = await rawDocs.read(name);
            await rawDocs.write(name, text);

            if (prevText === undefined || prevText === text) return;

            const rawMeta = await rawDocs.read(DOC_SYNC_META);
            const meta = parseDocSyncMeta(rawMeta);
            const nextEntry = recordDocumentDiff(
              name,
              prevText,
              text,
              meta.docs[name],
            );

            if (!nextEntry) return;
            meta.docs[name] = nextEntry;
            await rawDocs.write(DOC_SYNC_META, serializeDocSyncMeta(meta));
          });
        };
      }

      const value = Reflect.get(target, prop, target);

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
