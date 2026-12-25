import type {ThreadLog} from '../stores/workspace/thread-log';
import type {ThreadData} from '../stores/workspace/types';
import type {JournalEntry} from '../threads/thread-recovery';
import {linesSince} from './file-documents';
import {MemoryBackend} from './memory-backend';
import {MemoryScratchpadStorage} from './scratchpad-storage';
import type {DocumentStore, EntryLog, LogTail, Storage} from './storage';

/** Documents in memory only. */
export class MemoryDocuments implements DocumentStore {
  readonly docs = new Map<string, {text: string; version: number}>();
  private next = 1;

  async read(name: string): Promise<string | undefined> {
    return this.docs.get(name)?.text;
  }

  async write(name: string, text: string): Promise<void> {
    this.docs.set(name, {text, version: this.next++});
  }

  async version(name: string): Promise<number> {
    return this.docs.get(name)?.version ?? 0;
  }

  names(): string[] {
    return [...this.docs.keys()].filter(n => !n.includes('.corrupt-')).sort();
  }

  async setAside(name: string, reason: string): Promise<void> {
    const doc = this.docs.get(name);
    if (!doc) return;
    console.error(`${name} couldn't be read (${reason}); set it aside.`);
    this.docs.set(`${name}.corrupt-${Date.now()}`, doc);
    this.docs.delete(name);
  }
}

/** Logs in memory only, each entry copied as if it had been written out and read back. */
export class MemoryEntryLog implements EntryLog {
  readonly logs = new Map<string, string[]>();

  async append(stream: string, entries: readonly unknown[]): Promise<void> {
    if (entries.length === 0) return;
    const lines = this.logs.get(stream) ?? [];
    for (const e of entries) lines.push(JSON.stringify(e));
    this.logs.set(stream, lines);
  }

  async replace(stream: string, entries: readonly unknown[]): Promise<void> {
    this.logs.set(
      stream,
      entries.map(e => JSON.stringify(e)),
    );
  }

  async read<T>(stream: string): Promise<T[]> {
    return (this.logs.get(stream) ?? []).map(l => JSON.parse(l) as T);
  }

  async readSince<T>(stream: string, cursor?: string): Promise<LogTail<T>> {
    const lines = this.logs.get(stream) ?? [];

    return linesSince(Buffer.from(lines.map(l => `${l}\n`).join('')), cursor);
  }

  async streams(prefix: string): Promise<string[]> {
    return [...this.logs.keys()].filter(s => s.startsWith(prefix)).sort();
  }
}

/** Threads' conversations in memory only. */
class MemoryThreadLog implements ThreadLog {
  private readonly threads = new Map<string, {data: string; version: number}>();
  private readonly journals = new Map<
    string,
    {lines: string[]; version: number}
  >();
  private next = 1;

  async read(id: string): Promise<ThreadData> {
    const saved = this.threads.get(id);

    return saved
      ? (JSON.parse(saved.data) as ThreadData)
      : {history: [], events: []};
  }

  async write(id: string, data: ThreadData): Promise<void> {
    this.threads.set(id, {data: JSON.stringify(data), version: this.next++});
  }

  async journal(id: string): Promise<JournalEntry[]> {
    return (this.journals.get(id)?.lines ?? []).map(
      l => JSON.parse(l) as JournalEntry,
    );
  }

  async appendJournal(id: string, entry: JournalEntry): Promise<void> {
    const lines = this.journals.get(id)?.lines ?? [];
    lines.push(JSON.stringify(entry));
    this.journals.set(id, {lines, version: this.next++});
  }

  async clearJournal(id: string): Promise<void> {
    this.journals.set(id, {lines: [], version: this.next++});
  }

  private readonly leases = new Map<
    string,
    {owner: string; expiresAt: number}
  >();

  async acquireLease(
    id: string,
    owner: string,
    ttlMs: number,
    now = Date.now(),
  ): Promise<boolean> {
    const existing = this.leases.get(id);
    if (existing && existing.owner !== owner && existing.expiresAt > now)
      return false;
    this.leases.set(id, {owner, expiresAt: now + ttlMs});

    return true;
  }

  async releaseLease(id: string, owner: string): Promise<void> {
    if (this.leases.get(id)?.owner === owner) this.leases.delete(id);
  }

  async leaseOwner(id: string, now = Date.now()): Promise<string | null> {
    const existing = this.leases.get(id);
    if (!existing || existing.expiresAt <= now) return null;

    return existing.owner;
  }

  async writtenElsewhere(id: string): Promise<boolean> {
    return (await this.leaseOwner(id)) !== null;
  }

  async version(id: string): Promise<number> {
    return this.threads.get(id)?.version ?? 0;
  }

  async eventsVersion(id: string): Promise<string> {
    return `${await this.version(id)}:${this.journals.get(id)?.version ?? 0}`;
  }

  async size(id: string): Promise<number> {
    return this.threads.get(id)?.data.length ?? 0;
  }

  async ids(): Promise<string[]> {
    return [
      ...new Set([...this.threads.keys(), ...this.journals.keys()]),
    ].sort();
  }

  async remove(id: string): Promise<void> {
    this.threads.delete(id);
    this.journals.delete(id);
  }
}

/**
 * Everything in memory: the reference the other backends are checked against, and how tests run a host that saves
 * nothing but blobs to its data folder.
 */
export function memoryStorage(): Storage & {
  documents: MemoryDocuments;
  logs: MemoryEntryLog;
} {
  return {
    workspace: new MemoryBackend(),
    threadLog: new MemoryThreadLog(),
    documents: new MemoryDocuments(),
    logs: new MemoryEntryLog(),
    scratchpad: new MemoryScratchpadStorage(),
    close: () => Promise.resolve(),
  };
}
