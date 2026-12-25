import type {ThreadLog} from '../stores/workspace/thread-log';
import type {DataBackend} from './backend';
import type {BlobStore} from './blob-store';
import type {ScratchpadStorage} from './scratchpad-storage';

/**
 * Whole documents kept by name, such as settings and memory. A name is the document's path in the data folder
 * (`settings.json`, `memory/memory.json`), so the file backend keeps the files exactly where they always were and a
 * database keeps one row per name.
 */
export interface DocumentStore {
  /** The document's text; undefined when there's none. */
  read(name: string): Promise<string | undefined>;
  /** Replaces the document; it's kept before this resolves. */
  write(name: string, text: string): Promise<void>;
  /** Changes whenever the document does; 0 when there's none. */
  version(name: string): Promise<number>;
  /** Keeps a document that couldn't be read under another name, so the next write can't lose what it held. */
  setAside(name: string, reason: string): Promise<void>;
}

/** What a stream holds past a cursor; see `EntryLog.readSince`. */
export interface LogTail<T> {
  /** The entries after the cursor when `resumed`, otherwise all of them. */
  entries: T[];
  resumed: boolean;
  /** Covers everything read so far, for the next `readSince`; absent when the stream can't be resumed from here. */
  cursor?: string;
}

/**
 * Append-only logs of JSON entries, such as the usage ledger and memory's history. A stream is named like a document
 * (`usage/2026-11.jsonl`).
 */
export interface EntryLog {
  /** Adds entries in one write; they're kept before this resolves. */
  append(stream: string, entries: readonly unknown[]): Promise<void>;
  /** Replaces the stream's entries, e.g. to keep only the newest; it's kept before this resolves. */
  replace(stream: string, entries: readonly unknown[]): Promise<void>;
  /** The stream's entries in the order they were added; `[]` when there are none. */
  read<T>(stream: string): Promise<T[]>;
  /**
   * The entries added after `cursor`, read together with the cursor that covers them. When what `cursor` covers isn't
   * exactly the stream's start any more (entries removed, replaced, or committed late among them, or it's another
   * stream's cursor), it isn't resumed: every entry is given, so nothing is counted twice or missed.
   */
  readSince<T>(stream: string, cursor?: string): Promise<LogTail<T>>;
  /** The streams whose names start with `prefix`, sorted. */
  streams(prefix: string): Promise<string[]>;
}

/**
 * Where a host keeps everything it saves, apart from blobs (attachments, skills' files, turn history), which stay
 * files in the data folder. Files are the first backend, memory the reference tests use, and Postgres the next.
 */
export interface Storage {
  /** Projects, thread metadata and what's open. */
  workspace: DataBackend;
  threadLog: ThreadLog;
  documents: DocumentStore;
  logs: EntryLog;
  /** Shared scratchpad / ledger storage (Postgres tables on `PgStorage`, JSON file or in-memory otherwise). */
  scratchpad?: ScratchpadStorage;
  /** Optional remote blob store (e.g. GCS) mirroring thread attachments, previews, and subagent files. */
  blobs?: BlobStore;
  /** Lists sync tombstones (`kind`, `id`, `deletedAt`) recorded for deleted workspace records. */
  tombstones?(
    kind?: string,
  ): Promise<Array<{kind: string; id: string; deletedAt: number}>>;
  /** Removes sync tombstones older than `olderThanMs` (epoch ms). Returns the number pruned. */
  pruneTombstones?(olderThanMs: number): Promise<number>;
  /**
   * Reclaims space after deletions. `'full'` rewrites tables to shrink disk files (only on single-user local Postgres);
   * `'standard'` runs plain `VACUUM` (best-effort).
   */
  compact?(mode?: 'standard' | 'full'): Promise<void>;
  /**
   * Optional Postgres-backed `MemoryStore` factory (present on `PgStorage`). When absent (file/memory/remote storage),
   * callers fall back to `JsonMemoryStore` over `documents` and `logs`.
   */
  memories?(
    knownSecrets?: () => Iterable<string>,
  ): import('@n8n-werk/protocol').MemoryStore & {
    adopt?(
      entries: readonly import('@n8n-werk/protocol').MemoryEntry[],
      reason: string,
    ): Promise<import('@n8n-werk/protocol').MemoryEntry[]>;
    rescope?(
      from: import('@n8n-werk/protocol').MemoryScope,
      to: import('@n8n-werk/protocol').MemoryScope,
      reason: string,
    ): Promise<number>;
    ensureMigrated?(): Promise<void>;
    exportSnapshot?(): Promise<string>;
    forget?(): void;
  };
  /** Saves what's queued and lets go. */
  close(): Promise<void>;
}

/** The parts of Storage a store of documents and logs needs. */
export type DocumentStorage = Pick<Storage, 'documents' | 'logs'>;
