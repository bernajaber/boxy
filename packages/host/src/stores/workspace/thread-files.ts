import {existsSync, mkdirSync, readFileSync, rmSync} from 'node:fs';
import {cp} from 'node:fs/promises';
import {dirname, join, relative, sep} from 'node:path';
import {gunzipSync, gzipSync} from 'node:zlib';

import type {AgentRecord, AgentStore} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';

import {
  isStaleJournal,
  type JournalEntry,
  recoverThread,
  turnKey,
} from '../../threads/thread-recovery';
import {TurnHistory} from '../../threads/turn-history';
import {writeFileAtomic} from '../durable-file';
import {FileThreadLog, type ThreadLog} from './thread-log';
import type {History, ThreadData} from './types';

/**
 * How often a running subagent's record is written at most. It's saved after every tool result, whole, and a busy one
 * with a long record would otherwise rewrite and flush megabytes many times a second, blocking the main process.
 * The first save and the last (once it has finished) go straight to disk; a crash loses at most this much progress.
 */
const AGENT_SAVE_MS = 1000;

/** Where a thread's attached files are kept in a data folder; for main, which serves them without the host. */
export function threadAttachmentsDir(dataDir: string, id: string): string {
  return join(dataDir, 'threads', id);
}

/** Where a thread's things are kept, by kind. */
export interface ThreadDirs {
  attachments: string;
  agents: string;
  turns: string;
  imported: string;
}

/**
 * Each thread's own things: its conversation and a running turn's journal (in its ThreadLog), and in the threads
 * folder its attachments, subagent records, turn history and what an import brought. Knows nothing of which threads
 * exist; the caller checks.
 */
export class ThreadFiles {
  /** Subagent records waiting for their next write, by file: see AGENT_SAVE_MS. */
  private readonly agentSaves = new Map<
    string,
    {record: AgentRecord | null; timer: NodeJS.Timeout}
  >();

  constructor(
    readonly dir: string,
    /** Where conversations are kept; files in `dir` when absent. */
    readonly log: ThreadLog = new FileThreadLog(dir),
  ) {
    mkdirSync(dir, {recursive: true});
  }

  dirs(id: string): ThreadDirs {
    return {
      attachments: this.attachmentsDir(id),
      agents: this.agentsDir(id),
      turns: this.turnsDir(id),
      imported: this.importedDir(id),
    };
  }

  /** Where a thread's attached files are copied. */
  attachmentsDir(id: string): string {
    return join(this.dir, id);
  }

  /** What an imported thread brought with it: the exporter's manifest, settings and Context snapshot. */
  importedDir(id: string): string {
    return join(this.dir, `${id}.imported`);
  }

  /** Each of the thread's turns' changes to its files, to rebuild them elsewhere. */
  turnHistory(id: string): TurnHistory {
    return new TurnHistory(this.turnsDir(id), id);
  }

  /** Windowed read of a single 1-based turn when backed by Postgres. */
  async readTurnWindow(
    id: string,
    turn: number,
  ): Promise<{messages: History; totalTurns: number} | null> {
    if (!this.log.readTurnWindow) return null;

    return this.log.readTurnWindow(id, turn);
  }

  /** Paged turn summary list when backed by Postgres. */
  async listTurnSummaries(
    id: string,
    offset?: number,
    limit?: number,
  ): Promise<{
    totalTurns: number;
    turns: {turn: number; preview: string; messages: number}[];
  } | null> {
    if (!this.log.listTurnSummaries) return null;

    return this.log.listTurnSummaries(id, offset, limit);
  }

  /** Whether a turn was running when the app last stopped, in this copy of the app: its journal is still there. */
  async interrupted(id: string): Promise<boolean> {
    const journal = await this.log.journal(id);
    if (journal.length === 0 || (await this.log.writtenElsewhere(id, journal)))
      return false;

    const savedEvents = this.log.readEvents
      ? await this.log.readEvents(id)
      : (await this.log.read(id)).events;

    if (isStaleJournal(savedEvents, journal)) {
      await this.clearJournal(id);

      return false;
    }

    return true;
  }

  /** Whether the thread's last saved turn was cut off (unclosed or finished with status `interrupted`). */
  async lastTurnInterrupted(id: string): Promise<boolean> {
    const savedEvents = this.log.readEvents
      ? await this.log.readEvents(id)
      : (await this.log.read(id)).events;

    const lastStart = savedEvents.findLastIndex(e => e.type === 'turn.started');
    const lastFinish = savedEvents.findLastIndex(
      e => e.type === 'turn.finished',
    );

    if (lastStart > lastFinish) return true;
    const finish = lastFinish >= 0 ? savedEvents[lastFinish] : undefined;

    return finish?.type === 'turn.finished' && finish.status === 'interrupted';
  }

  /** A running turn's steps so far. */
  async journal(id: string): Promise<JournalEntry[]> {
    return this.log.journal(id);
  }

  /**
   * The thread as last saved. When a turn was running as the app quit or crashed, its journal is replayed so the steps it
   * finished are kept, the turn is marked interrupted, and the result is saved in place of the journal.
   */
  async load(
    id: string,
    save: (data: ThreadData) => Promise<void> | void = data =>
      this.write(id, data),
    beforeRecover?: () => boolean,
  ): Promise<ThreadData> {
    if (this.log.recover) {
      const journal = await this.log.journal(id);

      if (
        journal.length > 0 &&
        !(await this.log.writtenElsewhere(id, journal)) &&
        (!beforeRecover || beforeRecover())
      ) {
        const res = await this.log.recover(id, {eventsOnly: false});

        return {events: res.events, history: res.history ?? []};
      }

      const saved = await this.log.read(id);
      if (
        journal.length === 0 ||
        (await this.log.writtenElsewhere(id, journal))
      )
        return saved;
      const {recovered, ...data} = recoverThread(saved, journal);
      if (recovered) await save(data);
      await this.clearJournal(id);

      return data;
    }

    const [saved, journal] = await Promise.all([
      this.log.read(id),
      this.log.journal(id),
    ]);

    // Another running copy of the app is writing this turn right now; show what's saved without closing it.
    if (await this.log.writtenElsewhere(id, journal)) return saved;
    const {recovered, ...data} = recoverThread(saved, journal);
    if (recovered) await save(data);
    if (journal.length) await this.clearJournal(id);

    return data;
  }

  /**
   * Replays the journal of a turn that was cut off into the saved thread; false when there's none, or it's of a `known`
   * turn (by `turnKey`). Only for the holder of the thread's lease: `load` recovers nothing while there is one.
   */
  async recoverTurn(
    id: string,
    save: (data: ThreadData) => Promise<void>,
    known?: ReadonlySet<string>,
  ): Promise<boolean> {
    const journal = await this.log.journal(id);
    if (journal.length === 0) return false;
    const events = journal.flatMap(e => e.events);
    if (events.some(e => e.type === 'turn.started' && known?.has(turnKey(e))))
      return false;
    const {recovered, ...data} = recoverThread(
      await this.log.read(id),
      journal,
    );

    if (recovered) await save(data);
    await this.clearJournal(id);

    return true;
  }

  /**
   * Like `load`, but skips reading and unpacking `history` when there's no journal to recover and the log supports
   * reading events alone. Opening a thread to read it only needs events; history loads on demand when a turn starts.
   * When the log supports `readEventsWithMeta`, reads events, journal, version, and size in a single round-trip.
   */
  async loadEvents(
    id: string,
    save: (data: ThreadData) => void | Promise<void> = data =>
      this.write(id, data),
    beforeRecover?: () => boolean,
  ): Promise<{
    events: CoreEvent[];
    history: History | null;
    recovered: boolean;
    /** The journal has a turn that isn't in `events`, as a host holds the thread's lease. */
    missesTurn?: boolean;
    version?: number;
    size?: number;
  }> {
    if (this.log.readEventsWithMeta) {
      const {events, journal, version, size} =
        await this.log.readEventsWithMeta(id);

      if (
        journal.length === 0 ||
        (await this.log.writtenElsewhere(id, journal))
      ) {
        return {
          events,
          history: null,
          recovered: false,
          missesTurn: journal.length > 0,
          version,
          size,
        };
      }

      if (this.log.recover && (!beforeRecover || beforeRecover())) {
        const res = await this.log.recover(id, {eventsOnly: true});

        return {
          events: res.events,
          history: res.history,
          recovered: res.recovered,
          // Not when there was only a stale journal to remove.
          missesTurn:
            !res.recovered && (await this.log.writtenElsewhere(id, journal)),
          version: res.version,
          size: res.size,
        };
      }

      const data = await this.load(id, save, beforeRecover);

      return {events: data.events, history: data.history, recovered: true};
    }

    const [journal, readResult] = await Promise.all([
      this.log.journal(id),
      this.log.readEvents
        ? this.log.readEvents(id).then(events => ({events, history: null}))
        : this.log
            .read(id)
            .then(saved => ({events: saved.events, history: saved.history})),
    ]);

    if (
      journal.length === 0 ||
      (await this.log.writtenElsewhere(id, journal))
    ) {
      return {
        events: readResult.events,
        history: readResult.history,
        recovered: false,
        missesTurn: journal.length > 0,
      };
    }

    if (this.log.recover && (!beforeRecover || beforeRecover())) {
      const res = await this.log.recover(id, {eventsOnly: true});

      return {
        events: res.events,
        history: res.history,
        recovered: res.recovered,
        version: res.version,
        size: res.size,
      };
    }

    const data = await this.load(id, save, beforeRecover);

    return {events: data.events, history: data.history, recovered: true};
  }

  /**
   * Reads only the last `limit` saved events without loading the full log when the backend supports `readEventTail`
   * and the thread has no crash-recovery journal. Returns `null` when unsupported or when recovery is needed.
   */
  async loadEventTail(
    id: string,
    limit: number,
  ): Promise<{
    events: CoreEvent[];
    total: number;
    omittedFinishedTurns: number;
    version?: number;
    size?: number;
  } | null> {
    if (!this.log.readEventTail) return null;
    const res = await this.log.readEventTail(id, limit);
    if (!res || res.hasJournal) return null;

    return {
      events: res.events,
      total: res.total,
      omittedFinishedTurns: res.omittedFinishedTurns ?? 0,
      version: res.version,
      size: res.size,
    };
  }

  /** Reads up to `limit` saved events strictly before `beforeSeq` when backed by Postgres/remote storage. */
  async loadEventsBefore(
    id: string,
    beforeSeq: number,
    limit: number,
  ): Promise<{
    events: CoreEvent[];
    total: number;
    hasMore: boolean;
    omittedFinishedTurns: number;
  } | null> {
    if (!this.log.readEventsBefore) return null;
    const res = await this.log.readEventsBefore(id, beforeSeq, limit);
    if (!res) return null;

    return {
      events: res.events,
      total: res.total,
      hasMore: res.hasMore,
      omittedFinishedTurns: res.omittedFinishedTurns ?? 0,
    };
  }

  /** The thread's events with a running turn's journal, read only: nothing is recovered or saved. */
  async peekEvents(id: string): Promise<CoreEvent[]> {
    const journal = await this.log.journal(id);
    if (journal.length === 0 && this.log.readEvents)
      return this.log.readEvents(id);

    return recoverThread(await this.log.read(id), journal).events;
  }

  /** The thread's history as saved, read only; a running turn's journal isn't replayed. */
  async peekHistory(id: string): Promise<History> {
    return this.log.readHistory
      ? this.log.readHistory(id)
      : (await this.log.read(id)).history;
  }

  /** The version of the saved thread, to tell whether another copy of the app saved it. */
  async version(id: string): Promise<number> {
    return this.log.version(id);
  }

  /** The saved thread's size in bytes, 0 if there's none: roughly how much memory it takes loaded. */
  async size(id: string): Promise<number> {
    return this.log.size(id);
  }

  /** The version of the saved thread and its journal together: what peekEvents reads. */
  async eventsVersion(id: string): Promise<string> {
    return this.log.eventsVersion(id);
  }

  /** Saves the whole thread, atomically. */
  async write(id: string, data: ThreadData): Promise<void> {
    await this.log.write(id, data);
  }

  /** Saves a running turn's progress, kept before it returns. */
  async appendJournal(id: string, entry: JournalEntry): Promise<void> {
    await this.log.appendJournal(id, entry);
  }

  /**
   * Acquires or renews an expiring write lease on thread `id` for this host. Returns `true` when this host holds the
   * lease (or when the backend doesn't use leases); `false` when another host holds an unexpired lease.
   */
  async acquireLease(
    id: string,
    owner: string,
    ttlMs: number,
  ): Promise<boolean> {
    if (!this.log.acquireLease) return true;

    return this.log.acquireLease(id, owner, ttlMs);
  }

  /** Releases this host's write lease on thread `id`. */
  async releaseLease(id: string, owner: string): Promise<void> {
    await this.log.releaseLease?.(id, owner);
  }

  /** Current unexpired lease holder for `id`, or `null`. */
  async leaseOwner(id: string): Promise<string | null> {
    return (await this.log.leaseOwner?.(id)) ?? null;
  }

  async clearJournal(id: string): Promise<void> {
    await this.log.clearJournal(id);
  }

  /** Copies what a fork keeps of its source: attachments and subagents, and an import's files when it was one. */
  async copyForFork(
    sourceId: string,
    id: string,
    imported: boolean,
  ): Promise<void> {
    const copies: Promise<void>[] = [];
    const attachments = this.attachmentsDir(sourceId);

    if (existsSync(attachments)) {
      copies.push(
        cp(attachments, this.attachmentsDir(id), {
          recursive: true,
          filter: src => {
            const rel = relative(attachments, src).split(sep).join('/');
            if (!rel) return true;
            if (rel === 'browser' || rel.startsWith('browser/')) return false;
            if (/^previews\/[^/]+\.thumbs(?:\/|$)/.test(rel)) return false;

            return true;
          },
        }),
      );
    }

    // Subagent transcripts too, so the fork can show them and resume an interrupted one.
    const agents = this.agentsDir(sourceId);
    this.flushAgentSaves(agents);
    if (existsSync(agents))
      copies.push(cp(agents, this.agentsDir(id), {recursive: true}));
    const importedDir = this.importedDir(sourceId);
    if (imported && existsSync(importedDir))
      copies.push(cp(importedDir, this.importedDir(id), {recursive: true}));

    await Promise.all(copies);
  }

  /** Removes everything kept for the thread. */
  async remove(id: string): Promise<void> {
    this.turnHistory(id).remove();
    await this.log.remove(id);
    // Clean any legacy pre-database JSON files left beside the database as well as attachments, subagents, and imports.
    rmSync(join(this.dir, `${id}.json`), {force: true});
    rmSync(join(this.dir, `${id}.journal.jsonl`), {force: true});
    rmSync(this.attachmentsDir(id), {recursive: true, force: true});
    this.dropAgentSaves(this.agentsDir(id));
    rmSync(this.agentsDir(id), {recursive: true, force: true});
    rmSync(this.importedDir(id), {recursive: true, force: true});
  }

  /** Removes what a failed import left behind. */
  async removeImport(id: string): Promise<void> {
    const dirs = this.dirs(id);

    for (const dir of [
      dirs.attachments,
      dirs.agents,
      dirs.turns,
      dirs.imported,
    ])
      rmSync(dir, {recursive: true, force: true});
    await this.log.remove(id);
  }

  /**
   * Everything stored for a thread, as it stands on disk, for exporting it: the saved file and a running turn's journal
   * as they are (nothing is recovered), and its folders.
   */
  async sources(
    id: string,
  ): Promise<ThreadDirs & {saved: ThreadData; journal: JournalEntry[]}> {
    this.flushAgentSaves(this.agentsDir(id));
    const [saved, journal] = await Promise.all([
      this.log.read(id),
      this.log.journal(id),
    ]);

    return {
      saved,
      journal,
      ...this.dirs(id),
    };
  }

  /** Where a thread's subagents keep their records, one gzipped JSON file each (with legacy .json read fallback). */
  agentStore(threadId: string): AgentStore {
    const validate = (agentId: string) => {
      if (!/^[\w-]{1,100}$/.test(agentId))
        throw new Error(`Invalid subagent id "${agentId}".`);
    };

    const gzFile = (agentId: string) => {
      validate(agentId);

      return join(this.agentsDir(threadId), `${agentId}.json.gz`);
    };

    const legacyFile = (agentId: string) => {
      validate(agentId);

      return join(this.agentsDir(threadId), `${agentId}.json`);
    };

    const write = (path: string, record: AgentRecord) => {
      mkdirSync(this.agentsDir(threadId), {recursive: true});
      writeFileAtomic(path, gzipSync(Buffer.from(JSON.stringify(record))));

      if (path.endsWith('.json.gz')) {
        rmSync(path.slice(0, -3), {force: true});
      }
    };

    return {
      load: agentId => {
        const path = gzFile(agentId);
        this.flushAgentSave(path);

        try {
          const raw = readFileSync(path);
          const json =
            raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
              ? gunzipSync(raw).toString('utf8')
              : raw.toString('utf8');

          return JSON.parse(json) as AgentRecord;
        } catch {
          try {
            return JSON.parse(
              readFileSync(legacyFile(agentId), 'utf8'),
            ) as AgentRecord;
          } catch {
            return undefined;
          }
        }
      },
      save: record => {
        const path = gzFile(record.id);
        const waiting = this.agentSaves.get(path);

        // Finished: written now, along with anything waiting.
        if (record.status !== 'running') {
          if (waiting) clearTimeout(waiting.timer);
          this.agentSaves.delete(path);
          write(path, record);

          return;
        }

        // Saved recently: the latest state goes when the wait is over. The caller goes on adding events to the record
        // and replaces its history at each checkpoint, so a shallow copy keeps the two matching.
        if (waiting) {
          waiting.record = {...record, events: [...record.events]};

          return;
        }

        write(path, record);
        const timer = setTimeout(
          () => this.flushAgentSave(path),
          AGENT_SAVE_MS,
        );

        timer.unref?.();
        this.agentSaves.set(path, {record: null, timer});
      },
    };
  }

  /** Writes the subagent records waiting for their turn, all of them (e.g. before the app quits) or those in `dir`. */
  flushAgentSaves(dir?: string): void {
    // Deleting entries while iterating a Map is safe.
    for (const path of this.agentSaves.keys())
      if (!dir || dirname(path) === dir) this.flushAgentSave(path);
  }

  /** Writes a subagent record waiting for its turn, if there is one. */
  private flushAgentSave(path: string): void {
    const waiting = this.agentSaves.get(path);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    this.agentSaves.delete(path);
    if (!waiting.record) return;

    try {
      mkdirSync(dirname(path), {recursive: true});
      writeFileAtomic(
        path,
        gzipSync(Buffer.from(JSON.stringify(waiting.record))),
      );

      if (path.endsWith('.json.gz')) {
        rmSync(path.slice(0, -3), {force: true});
      }
    } catch (err) {
      console.error(`Couldn't save the subagent record ${path}:`, err);
    }
  }

  /** Forgets the subagent records waiting in `dir`, which is being removed. */
  private dropAgentSaves(dir: string): void {
    for (const [path, waiting] of this.agentSaves) {
      if (dirname(path) !== dir) continue;
      clearTimeout(waiting.timer);
      this.agentSaves.delete(path);
    }
  }

  private turnsDir(id: string): string {
    return join(this.dir, `${id}.turns`);
  }

  private agentsDir(id: string): string {
    return join(this.dir, `${id}.agents`);
  }
}
