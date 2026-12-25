import {randomUUID} from 'node:crypto';

import type {
  GitJob,
  GitJobOutcome,
  Placement,
  WorktreeResult,
} from '@n8n-werk/protocol/host-api/types';

/** A checkout git changes run in: a worktree, or a machine's main checkout (`worktreeId` null). */
export interface GitPlace {
  projectId: string;
  worktreeId: string | null;
  placement: Placement;
}

export interface GitQueueDeps {
  /** The place's threads that are mid-turn (or waiting on the user), which a job waits for. */
  busy(place: GitPlace): string[];
  /** Where a thread works. */
  placeOf(threadId: string): GitPlace | undefined;
  /** Stops a thread's running turn. */
  cancel(threadId: string): void;
  /** The queue changed: a job was added, started, removed or finished. */
  onChanged(): void;
  onFinished(outcome: GitJobOutcome): void;
  /** A place's last job finished: messages its threads held back can go out. */
  onReleased(place: GitPlace): void;
  /** Nothing holds the thread's messages any more. */
  onFree(threadId: string): void;
}

interface Entry {
  job: GitJob;
  run: () => Promise<WorktreeResult>;
}

const placeOf = ({projectId, worktreeId, placement}: GitPlace): GitPlace => ({
  projectId,
  worktreeId,
  placement,
});

const samePlace = (a: GitPlace, b: GitPlace) =>
  a.projectId === b.projectId &&
  a.worktreeId === b.worktreeId &&
  (a.worktreeId !== null || a.placement === b.placement);

/** Every place a job touches: its primary place plus any extras in `also`. */
function jobPlaces(
  job: Pick<GitJob, 'projectId' | 'worktreeId' | 'placement' | 'also'>,
): GitPlace[] {
  const out: GitPlace[] = [placeOf(job)];

  for (const worktreeId of job.also ?? []) {
    const p: GitPlace = {
      projectId: job.projectId,
      worktreeId,
      placement: job.placement,
    };

    if (!out.some(x => samePlace(x, p))) out.push(p);
  }

  return out;
}

const jobTouches = (job: GitJob, place: GitPlace) =>
  jobPlaces(job).some(p => samePlace(p, place));

/**
 * Git changes asked for while threads in their place were working. A job waits until every thread in its place(s) has
 * finished its turn, so no files change under an agent, then runs; jobs touching a place run in the order they were
 * asked for. Meanwhile those places' threads hold any new message until the last job touching them is done.
 */
export class GitQueue {
  private entries: Entry[] = [];
  /** The places of each change that runs without having waited in line. */
  private readonly direct = new Set<GitPlace[]>();
  /** The threads with a message that waits for a git change, wherever they are moved meanwhile. */
  private readonly held = new Set<string>();

  constructor(private readonly deps: GitQueueDeps) {}

  list(): GitJob[] {
    return this.entries.map(e => ({...e.job}));
  }

  /** Whether a git change waits or runs in the place the thread works in. */
  covers(threadId: string): boolean {
    const place = this.deps.placeOf(threadId);

    return !!place && this.pending(place);
  }

  /** `covers`, asked for a message that would go out now: when it has to wait, `onFree` says once it can go. */
  holds(threadId: string): boolean {
    const held = this.covers(threadId);
    if (held) this.held.add(threadId);

    return held;
  }

  /** Whether a git change waits or runs in the place, so another one there joins the line rather than running now. */
  pending(place: GitPlace): boolean {
    return (
      this.entries.some(e => jobTouches(e.job, place)) ||
      [...this.direct].flat().some(p => samePlace(p, place))
    );
  }

  /** Holds quiet places for a git change that runs at once, until the returned function is called. */
  hold(places: GitPlace[]): () => void {
    this.direct.add(places);

    return () => {
      this.direct.delete(places);
      this.goOn();
    };
  }

  /** First waiting (not yet running) job of this kind for the exact place, so repeat pulls don't stack up. */
  findWaiting(place: GitPlace, kind: GitJob['kind']): GitJob | undefined {
    const entry = this.entries.find(
      e =>
        !e.job.running &&
        e.job.kind === kind &&
        !e.job.also?.length &&
        samePlace(e.job, place),
    );

    return entry ? {...entry.job} : undefined;
  }

  /** Queues a git change for its place(s); it runs once their threads have all finished. */
  add(
    job: Omit<GitJob, 'id' | 'running'>,
    run: () => Promise<WorktreeResult>,
  ): GitJob {
    const entry: Entry = {job: {...job, id: randomUUID(), running: false}, run};
    this.entries.push(entry);
    this.deps.onChanged();
    // The place may have gone quiet between the caller's check and now.
    this.check();

    return {...entry.job};
  }

  /** Takes a waiting job off the queue; one already running carries on. */
  remove(id: string): void {
    const entry = this.entries.find(e => e.job.id === id);
    if (!entry || entry.job.running) return;
    this.entries = this.entries.filter(e => e !== entry);
    this.deps.onChanged();

    for (const place of jobPlaces(entry.job))
      if (!this.pending(place)) this.deps.onReleased(place);
    this.goOn();
  }

  /** Stops every turn the job waits for, so it runs as soon as they have wound down. */
  runNow(id: string): void {
    const entry = this.entries.find(e => e.job.id === id);
    if (!entry || entry.job.running) return;
    const seen = new Set<string>();

    for (const place of jobPlaces(entry.job)) {
      for (const threadId of this.deps.busy(place)) {
        if (seen.has(threadId)) continue;
        seen.add(threadId);
        this.deps.cancel(threadId);
      }
    }
  }

  /** A git change is over or off: the next ones start, and then the messages that nothing holds any more go out. */
  private goOn(): void {
    this.check();

    for (const threadId of this.held) {
      if (this.covers(threadId)) continue;
      this.held.delete(threadId);
      this.deps.onFree(threadId);
    }
  }

  /** Starts the first job whose places have no earlier job ahead of it and whose threads have all gone quiet. */
  check(): void {
    const blocked: GitPlace[] = [...this.direct].flat();

    for (const entry of this.entries) {
      const places = jobPlaces(entry.job);
      const behindEarlier = places.some(p =>
        blocked.some(b => samePlace(b, p)),
      );

      blocked.push(...places);
      if (behindEarlier || entry.job.running) continue;
      if (places.some(p => this.deps.busy(p).length > 0)) continue;
      void this.start(entry);
    }
  }

  private async start(entry: Entry): Promise<void> {
    entry.job.running = true;
    this.deps.onChanged();
    let result: WorktreeResult | null = null;
    let error: string | null = null;

    try {
      result = await entry.run();
    } catch (err) {
      error = (err as Error).message;
    }

    this.entries = this.entries.filter(e => e !== entry);
    this.deps.onFinished({job: {...entry.job, running: false}, result, error});
    this.deps.onChanged();

    for (const place of jobPlaces(entry.job))
      if (!this.pending(place)) this.deps.onReleased(place);
    this.goOn();
  }
}
