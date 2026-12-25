import {randomUUID} from 'node:crypto';

import type {Schedule} from '@n8n-werk/protocol/host-api/schedule';
import {
  MAX_THREAD_ROUTINES,
  type ThreadRoutine,
} from '@n8n-werk/protocol/host-api/thread-routines';

import {advanceAfterRun, isDue, plannedRun} from '../bots/routine-runs';
import {JsonDoc} from '../data/json-doc';
import type {DocumentStore} from '../data/storage';
import type {OutgoingMessage} from './message-queue';

/** How often the scheduler looks for schedules that are due, as for bots' routines. */
const TICK_MS = 30_000;

const DOC = 'thread-routines.json';

interface ThreadRoutinesFile {
  routines: ThreadRoutine[];
}

export interface ThreadRoutinesDeps {
  /** Where `thread-routines.json` is kept, next to `bots.json`. */
  documents: DocumentStore;
  /** Whether the thread has a turn running or waiting on the user: a due schedule waits for a later tick. */
  busy(threadId: string): boolean;
  /** Whether the thread's last turn ended in context-full: schedules wait until it's condensed. */
  contextFull?(threadId: string): boolean;
  /** Whether the thread is archived: its schedules are paused, kept for when it's unarchived. */
  paused?(threadId: string): boolean;
  /**
   * Starts a turn in the thread with the schedule's message, marks it unread, and resolves once the turn runs. Throws,
   * saying why, when it can't.
   */
  send(threadId: string, message: OutgoingMessage): void | Promise<void>;
  /** Tells clients a thread's schedules changed. */
  changed(): void;
  now?(): number;
}

/** A schedule to add, or to change by `id`. */
export interface ThreadRoutineInput {
  id?: string;
  prompt: string;
  schedule: Schedule;
  enabled?: boolean;
}

/**
 * A thread's own schedules: reminders (`once`) and recurring asks that post into the thread itself, so a one-off
 * "remind me to come back to this" doesn't need a bot. Kept in `thread-routines.json` and run like bots' routines: a
 * tick every 30 seconds, a due one waits while its thread is busy, and a one-off is removed once it fires.
 */
export class ThreadRoutines {
  private readonly doc: JsonDoc<Partial<ThreadRoutinesFile>>;
  private cache: ThreadRoutinesFile = {routines: []};
  private pendingWrite: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  private ticking = false;

  private constructor(private readonly deps: ThreadRoutinesDeps) {
    this.doc = new JsonDoc<Partial<ThreadRoutinesFile>>(
      deps.documents,
      DOC,
      {},
      {onError: err => void deps.documents.setAside(DOC, String(err))},
    );
  }

  static async open(deps: ThreadRoutinesDeps): Promise<ThreadRoutines> {
    const routines = new ThreadRoutines(deps);
    const data = await routines.doc.read();
    routines.cache = {
      routines: Array.isArray(data.routines) ? data.routines : [],
    };

    return routines;
  }

  async flush(): Promise<void> {
    await this.pendingWrite;
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    this.first = setTimeout(() => void this.tick(), 5_000);
    this.first.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.first);
    this.timer = undefined;
    this.first = undefined;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private update<T>(change: (data: ThreadRoutinesFile) => T): T {
    const data = structuredClone(this.cache);
    const result = change(data);
    this.cache = data;
    const snapshot = structuredClone(data);
    this.pendingWrite = this.pendingWrite
      .then(() => this.doc.write(snapshot, 2))
      .catch(err => console.warn('[thread-routines] save failed:', err));

    return result;
  }

  /** A thread's schedules, soonest first; ones that are off last. */
  list(threadId: string): ThreadRoutine[] {
    const last = Number.MAX_SAFE_INTEGER;

    return structuredClone(
      this.cache.routines.filter(r => r.threadId === threadId),
    ).sort(
      (a, b) =>
        (a.nextRunAt ?? last) - (b.nextRunAt ?? last) ||
        a.createdAt - b.createdAt,
    );
  }

  /** Throws when the thread has as many schedules as it may, so a new one is refused before anyone approves it. */
  checkRoom(threadId: string): void {
    const count = this.cache.routines.filter(
      r => r.threadId === threadId,
    ).length;

    if (count >= MAX_THREAD_ROUTINES)
      throw new Error(
        `A thread can have at most ${MAX_THREAD_ROUTINES} schedules. Remove one first.`,
      );
  }

  /** Adds a schedule to a thread, or changes one it has. Throws when it's full or a one-off's time has passed. */
  save(threadId: string, input: ThreadRoutineInput): ThreadRoutine {
    const now = this.now();
    const mine = this.cache.routines.filter(r => r.threadId === threadId);
    const had = input.id ? mine.find(r => r.id === input.id) : undefined;
    if (input.id && !had)
      throw new Error(`This thread has no schedule with id ${input.id}.`);
    if (!had) this.checkRoom(threadId);

    const enabled = input.enabled ?? true;
    const run = plannedRun(input.schedule, enabled, had, now);
    if (enabled && !run.enabled && input.schedule.kind === 'once')
      throw new Error(
        `That time (${input.schedule.date} ${input.schedule.time}) has already passed. Pick a later one, or pass inMinutes.`,
      );

    const routine: ThreadRoutine = {
      id: had?.id ?? randomUUID(),
      threadId,
      prompt: input.prompt,
      schedule: input.schedule,
      ...run,
      lastRunAt: had?.lastRunAt ?? null,
      createdAt: had?.createdAt ?? now,
    };

    this.update(data => {
      data.routines = had
        ? data.routines.map(r => (r.id === had.id ? routine : r))
        : [...data.routines, routine];
    });

    this.deps.changed();

    return routine;
  }

  /** Removes one of a thread's schedules; false when it had no such schedule. */
  remove(threadId: string, id: string): boolean {
    if (!this.cache.routines.some(r => r.id === id && r.threadId === threadId))
      return false;
    this.update(data => {
      data.routines = data.routines.filter(r => r.id !== id);
    });

    this.deps.changed();

    return true;
  }

  /** A thread was deleted: its schedules go with it. */
  removeThread(threadId: string): void {
    if (!this.cache.routines.some(r => r.threadId === threadId)) return;
    this.update(data => {
      data.routines = data.routines.filter(r => r.threadId !== threadId);
    });

    this.deps.changed();
  }

  /** Sends a schedule now, whatever its time; a one-off is then done. Throws, saying why, when it can't start. */
  async runNow(threadId: string, id: string): Promise<void> {
    const routine = this.cache.routines.find(
      r => r.id === id && r.threadId === threadId,
    );

    if (!routine) throw new Error('Schedule not found.');
    if (this.deps.paused?.(threadId))
      throw new Error(
        'This thread is archived, so its schedules are paused. Unarchive it first.',
      );
    if (this.deps.busy(threadId))
      throw new Error("This thread is busy. Try again when it's done.");
    await this.startRoutine(routine);
  }

  /** Starts the schedule's turn, and only then counts it as run: one that can't start stays due. */
  private async startRoutine(routine: ThreadRoutine): Promise<void> {
    const now = this.now();
    await this.deps.send(routine.threadId, routineMessage(routine));

    this.update(data => {
      const r = data.routines.find(x => x.id === routine.id);
      // Moved to another time while its turn was starting: that run is still to come.
      if (r?.nextRunAt !== routine.nextRunAt) return;
      if (advanceAfterRun(r, now) === 'remove')
        data.routines = data.routines.filter(x => x !== r);
    });

    this.deps.changed();
  }

  /**
   * Sends every schedule that's due. One whose thread is busy (or context-full) waits for a later tick; one whose thread
   * is archived waits until it's unarchived; one due while the app was closed runs once when it opens. Resolves once
   * the turns it started are under way.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    const starts: Promise<void>[] = [];

    try {
      const now = this.now();
      const sentThreads = new Set<string>();
      const ordered = [...this.cache.routines].sort(
        (a, b) =>
          (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) -
            (b.nextRunAt ?? Number.MAX_SAFE_INTEGER) ||
          a.createdAt - b.createdAt,
      );

      for (const routine of ordered) {
        if (
          !isDue(routine, now) ||
          sentThreads.has(routine.threadId) ||
          this.deps.paused?.(routine.threadId) ||
          this.deps.busy(routine.threadId) ||
          this.deps.contextFull?.(routine.threadId)
        )
          continue;

        sentThreads.add(routine.threadId);
        starts.push(
          this.startRoutine(routine).catch(err =>
            console.error("[thread-routines] a schedule couldn't start:", err),
          ),
        );
      }
    } finally {
      this.ticking = false;
    }

    await Promise.all(starts);
  }
}

/** The message a schedule sends into its thread: its prompt, as a routine's, so it runs unattended. */
function routineMessage(routine: ThreadRoutine): OutgoingMessage {
  return {
    text: routine.prompt,
    attachments: [],
    intent: {
      kind: 'routine',
      routineId: routine.id,
      ...(routine.schedule.kind === 'once' && {reminder: true}),
    },
  };
}
