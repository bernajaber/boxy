import {randomBytes} from 'node:crypto';
import {
  createWriteStream,
  mkdirSync,
  openSync,
  type WriteStream,
} from 'node:fs';
import path from 'node:path';

import type {CoreEventInput, ExecResult} from '@n8n-werk/protocol';

import {errorMessage} from '../shared/errors.ts';
import {safeSlice} from '../shared/text.ts';
import type {Sandbox} from './sandbox.ts';
import {TOOL_OUTPUT_DIR} from './tool-output.ts';

/**
 * Commands that outlive the tool call that started them: a dev server, a release, a long test run. The app owns each
 * one (it has an id, a status and a log, and can be stopped), its output keeps streaming to the call's row, and the
 * agent waits on it with `command_output` instead of detaching it with `nohup` and polling a log file.
 *
 * A thread has one `Jobs`, kept by the host across the sessions it builds, so changing settings mid-job doesn't lose it.
 */

export type JobState = 'running' | 'exited' | 'stopped' | 'ended';
export type StoppedBy = 'user' | 'agent';

/**
 * Most background jobs a thread can have running at once. A command its call is still waiting on doesn't count, so a
 * script can run many short commands in parallel; it counts once it keeps running after its call returns.
 */
const MAX_RUNNING_JOBS = 4;
/** How long a job can print nothing before a wait on it returns early: it may be stuck on a prompt it can't answer. */
export const QUIET_MS = 120_000;
/** Most of a command's output kept in memory while it runs in the foreground, to save whole when it ends. */
const MAX_KEPT_CHARS = 16 * 1024 * 1024;
/** Most unread output kept for the agent's next read; beyond it, the middle is dropped (the log file has it all). */
const MAX_UNREAD_CHARS = 1_000_000;
/** How much of the output's end goes with the event that ends a job, so the row still shows it after a reload. */
const TAIL_CHARS = 50_000;
/**
 * How far past their limits the unread output and the tail may grow before they're cut back. Cutting on every chunk
 * once they're full copies them whole each time, which a fast command does thousands of times a second.
 */
const UNREAD_SLACK = 256_000;
const TAIL_SLACK = 50_000;

/** Why a wait on a job returned. */
export type WaitResult = 'ended' | 'timeout' | 'quiet' | 'woken' | 'aborted';

export interface StartJob {
  /** The tool call that started it; its row shows the job. */
  callId: string;
  command: string;
  cwd?: string;
  unsandboxed?: boolean;
  readOnly?: boolean;
  /** True when the caller is explicitly starting a background job (checked against MAX_RUNNING_JOBS). */
  background?: boolean;
  /** Formats cap errors with script-mode tool names (`bg.stop` / `bg.wait`) when true. */
  scriptMode?: boolean;
  /** Gets its output while its call is still running; after that it goes to the thread as `tool.output`. */
  onOutput?: (chunk: string) => void;
}

export class Job {
  readonly id: string;
  readonly callId: string;
  readonly command: string;
  readonly startedAt = Date.now();
  /** The file holding all of its output. */
  readonly logFile: string;
  state: JobState = 'running';
  exitCode: number | null = null;
  stoppedBy: StoppedBy | undefined;
  endedAt: number | undefined;
  /** The sandbox's result, once it ended. */
  result: ExecResult | undefined;
  /** Its call returned while it kept running. */
  background = false;
  /** The agent was told how it ended. */
  reported = false;
  lastOutputAt = Date.now();
  /** Settles when the command ends. */
  readonly done: Promise<void>;

  private full = '';
  private overflow = false;
  private unread = '';
  private unreadDropped = 0;
  private tail = '';
  private readonly log: WriteStream | undefined;
  private readonly toolOutputFiles?: Set<string>;
  private readonly abort = new AbortController();
  private readonly waiters = new Set<{
    resolve: (r: WaitResult) => void;
    wake: boolean;
  }>();

  constructor(
    private readonly owner: Jobs,
    sandbox: Sandbox,
    opts: StartJob,
  ) {
    this.id = `job_${randomBytes(3).toString('hex')}`;
    this.callId = opts.callId;
    this.command = opts.command;
    this.logFile = path.join(
      TOOL_OUTPUT_DIR,
      `${this.id}-${randomBytes(12).toString('hex')}.log`,
    );

    let onOutput = opts.onOutput;

    try {
      mkdirSync(TOOL_OUTPUT_DIR, {recursive: true});
      this.log = createWriteStream(this.logFile, {
        fd: openSync(this.logFile, 'wx', 0o600),
      });

      this.toolOutputFiles = sandbox.toolOutputFiles;
      this.log.on('error', () => {});
    } catch {
      this.log = undefined;
    }

    this.forward = chunk =>
      this.background
        ? owner.emit({type: 'tool.output', callId: this.callId, chunk})
        : onOutput?.(chunk);

    const onChunk = (chunk: string) => {
      this.lastOutputAt = Date.now();
      this.log?.write(chunk);

      if (!this.background) {
        if (this.full.length + chunk.length <= MAX_KEPT_CHARS)
          this.full += chunk;
        else this.overflow = true;
      }

      this.unread += chunk;
      if (this.unread.length > MAX_UNREAD_CHARS + UNREAD_SLACK)
        this.trimUnread();

      this.tail += chunk;
      if (this.tail.length > TAIL_CHARS + TAIL_SLACK)
        this.tail = safeSlice(this.tail, -TAIL_CHARS);
      this.forward(chunk);
    };

    this.done = sandbox
      .exec(opts.command, {
        cwd: opts.cwd,
        timeoutMs: 0,
        signal: this.abort.signal,
        onChunk,
        ...(opts.unsandboxed && {unsandboxed: true}),
        ...(opts.readOnly && {readOnly: true}),
      })
      .then(
        r => {
          this.result = r;
          this.exitCode = r.exitCode;
        },
        (err: unknown) => {
          const text = `\n${errorMessage(err)}\n`;
          onChunk(text);
          this.result = {
            exitCode: null,
            output: text,
            timedOut: false,
            truncated: false,
          };
        },
      )
      .then(() => {
        onOutput = undefined;
        this.state = this.stoppedBy ? 'stopped' : 'exited';
        this.endedAt = Date.now();
        this.log?.end();
        this.notify('ended');
        owner.ended(this);
      });
  }

  private readonly forward: (chunk: string) => void;

  get running(): boolean {
    return this.state === 'running';
  }

  /** Everything it printed while it ran in the foreground, when that fit in memory. */
  get whole(): string | undefined {
    return this.overflow ? undefined : this.full;
  }

  /** Its output since the last read, as the agent should get it: colours removed, progress lines at their last state. */
  read(): string {
    this.trimUnread();
    const dropped = this.unreadDropped;
    const text = forModel(this.unread);
    this.unread = '';
    this.unreadDropped = 0;

    return dropped
      ? `[... ${dropped} earlier characters omitted; they're in ${this.logFile}]\n${text}`
      : text;
  }

  /** The end of its output, for a short look at how it ended. */
  last(chars: number): string {
    return forModel(safeSlice(this.tail, -Math.min(chars, TAIL_CHARS)));
  }

  /** @internal Releases large in-memory output buffers once a job is no longer needed. */
  releaseBuffers(): void {
    this.full = '';
    this.unread = '';
    this.unreadDropped = 0;
    this.result = undefined;
  }

  /** Drops the start of the unread output past MAX_UNREAD_CHARS. */
  private trimUnread(): void {
    if (this.unread.length <= MAX_UNREAD_CHARS) return;
    const before = this.unread.length;
    this.unread = safeSlice(this.unread, before - MAX_UNREAD_CHARS);
    this.unreadDropped += before - this.unread.length;
  }

  /** Leaves it running after its call returns: from now on its output goes to the thread on its own. */
  detach(): void {
    if (this.background) return;
    this.background = true;
    // Foreground calls return their output directly. Only background jobs advertise a log path.
    this.toolOutputFiles?.add(this.logFile);
    this.full = '';
    this.owner.update(this);
  }

  /**
   * Waits for it to end, at most `ms`; returns early when it's been quiet for `QUIET_MS` (unless `quiet` is false), when
   * the user sends a message (`Jobs.wake`, unless `wake` is false) or when `signal` aborts.
   */
  wait(
    ms: number,
    signal?: AbortSignal,
    {
      quiet: watchQuiet = true,
      wake = true,
    }: {quiet?: boolean; wake?: boolean} = {},
  ): Promise<WaitResult> {
    if (!this.running) return Promise.resolve('ended');
    if (signal?.aborted) return Promise.resolve('aborted');

    return new Promise(resolve => {
      const waiter = {
        wake,
        resolve: (r: WaitResult) => {
          clearTimeout(timer);
          clearInterval(quiet);
          signal?.removeEventListener('abort', onAbort);
          this.waiters.delete(waiter);
          resolve(r);
        },
      };

      const onAbort = () => waiter.resolve('aborted');
      const timer = setTimeout(() => waiter.resolve('timeout'), ms);
      const since = Date.now();
      const quiet = setInterval(() => {
        if (!watchQuiet) return;
        // Quiet only counts from when the wait began, so a wait right after a long silence still gets its time.
        if (Date.now() - Math.max(this.lastOutputAt, since) >= QUIET_MS)
          waiter.resolve('quiet');
      }, 1000);

      signal?.addEventListener('abort', onAbort, {once: true});
      this.waiters.add(waiter);
    });
  }

  /** Ends the command and everything it started. */
  stop(by?: StoppedBy): void {
    if (!this.running) return;
    if (by) this.stoppedBy = by;
    this.abort.abort();
  }

  /** @internal */
  notify(r: WaitResult): void {
    // Each waiter removes itself; deleting the current entry doesn't disturb a Set's iteration.
    for (const waiter of this.waiters) {
      if (r === 'woken' && !waiter.wake) continue;
      waiter.resolve(r);
    }
  }
}

/** A job of an earlier run of the app, which ended when it closed. */
export interface LostJob {
  id: string;
  command: string;
  logFile?: string;
}

/** A thread's jobs. */
export class Jobs {
  /** Where job events go; the thread's current session points it at itself. */
  onEvent: (event: CoreEventInput) => void = () => {};
  private readonly jobs = new Map<string, Job>();
  private readonly lostJobs = new Map<string, LostJob & {reported: boolean}>();
  private readonly wakeListeners = new Set<() => void>();

  /** Running jobs currently detached in the background. */
  runningBackground(): Job[] {
    return this.running().filter(j => j.background);
  }

  /** Whether the thread has reached the `MAX_RUNNING_JOBS` background cap. */
  atBackgroundLimit(): boolean {
    return this.runningBackground().length >= MAX_RUNNING_JOBS;
  }

  /** Explains why another background job cannot be kept running. */
  backgroundLimitMessage(scriptMode = false): string {
    const running = this.runningBackground();
    const stopHint = scriptMode
      ? 'Stop one with bg.stop(id), or wait for one to end with bg.wait(id),'
      : 'Stop one with command_stop, or wait for one to end,';

    return `${running.length} commands are already running in the background:\n${describeJobs(running)}\n${stopHint} before starting another.`;
  }

  /**
   * Starts a command as a job. Foreground commands are always allowed so short checks aren't blocked by background
   * jobs; explicit background starts throw when `MAX_RUNNING_JOBS` are already running in the background.
   */
  start(sandbox: Sandbox, opts: StartJob): Job {
    if (opts.background && this.atBackgroundLimit()) {
      throw new Error(this.backgroundLimitMessage(opts.scriptMode));
    }

    const job = new Job(this, sandbox, opts);
    this.jobs.set(job.id, job);

    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** A job of an earlier run of the app, when `id` names one. */
  lost(id: string): LostJob | undefined {
    return this.lostJobs.get(id);
  }

  running(): Job[] {
    return [...this.jobs.values()].filter(j => j.running);
  }

  /** The job started last, running or not. */
  latest(): Job | undefined {
    return [...this.jobs.values()].at(-1);
  }

  /** Stops a job; false when there's no such job running. */
  stop(id: string, by: StoppedBy): boolean {
    const job = this.jobs.get(id);
    if (!job?.running) return false;
    job.stop(by);

    return true;
  }

  /** Stops every running job, e.g. when the thread is deleted or the app quits. */
  stopAll(): void {
    for (const job of this.running()) job.stop();
  }

  /** Subscribes to user-steer wake signals (used by `bg.wait` on background scripts). Returns an unsubscribe fn. */
  onWake(fn: () => void): () => void {
    this.wakeListeners.add(fn);

    return () => {
      this.wakeListeners.delete(fn);
    };
  }

  /** Ends the waits on every job and background-script waiter early, because the user sent a message. */
  wake(): void {
    for (const job of this.running()) job.notify('woken');
    for (const fn of this.wakeListeners) fn();
  }

  /** Records a job of an earlier run that ended when the app closed, so the agent is told at its next turn. */
  markLost(job: LostJob): void {
    if (!this.jobs.has(job.id))
      this.lostJobs.set(job.id, {...job, reported: false});
  }

  /** Whether any job is still running or has an unreported ending/loss waiting for the next turn. */
  hasPending(): boolean {
    for (const j of this.jobs.values()) {
      if (j.running || (j.background && !j.reported)) return true;
    }

    for (const l of this.lostJobs.values()) {
      if (!l.reported) return true;
    }

    return false;
  }

  /** Background jobs that ended without the agent being told, which it is then told about once. */
  takeUnreported(): {jobs: Job[]; lost: LostJob[]} {
    const jobs = [...this.jobs.values()].filter(
      j => j.background && !j.running && !j.reported,
    );

    const lost = [...this.lostJobs.values()].filter(j => !j.reported);
    for (const j of jobs) j.reported = true;
    for (const j of lost) j.reported = true;
    if (jobs.length > 0) this.pruneFinished(new Set(jobs.map(j => j.id)));

    return {jobs, lost};
  }

  /** Tells the thread a job's state, if it's in the background (a foreground command is its call's business). */
  update(job: Job, extra: {waiting?: boolean} = {}): void {
    if (!job.background) return;
    const ended = !job.running;

    this.emit({
      type: 'job.updated',
      callId: job.callId,
      jobId: job.id,
      command: job.command,
      startedAt: job.startedAt,
      state: job.state,
      logFile: job.logFile,
      ...(ended && {
        exitCode: job.exitCode,
        endedAt: job.endedAt,
        output: job.last(TAIL_CHARS),
        ...(job.stoppedBy && {stoppedBy: job.stoppedBy}),
      }),
      ...(extra.waiting !== undefined && {waiting: extra.waiting}),
    });
  }

  /** @internal */
  emit(event: CoreEventInput): void {
    try {
      this.onEvent(event);
    } catch (err) {
      console.error('Job event error:', err);
    }
  }

  /** @internal */
  ended(job: Job): void {
    this.update(job);

    // Reclaim finished foreground job buffers shortly after completion so long sessions don't retain 16+ MB per command.
    if (!job.background) {
      setTimeout(() => {
        if (!job.background && !job.running) {
          job.releaseBuffers();
          this.jobs.delete(job.id);
        }
      }, 5_000).unref();
    } else {
      this.pruneFinished();
    }
  }

  private pruneFinished(exclude?: ReadonlySet<string>): void {
    const MAX_FINISHED_JOBS = 32;
    let finished = 0;

    for (const j of this.jobs.values()) {
      if (!j.running) finished++;
    }

    if (finished <= MAX_FINISHED_JOBS) return;

    for (const [id, j] of this.jobs) {
      if (finished <= MAX_FINISHED_JOBS) break;

      if (exclude?.has(id) || j.running || (j.background && !j.reported)) {
        continue;
      }

      j.releaseBuffers();
      this.jobs.delete(id);
      finished--;
    }
  }
}

/** One line per job: its id, command and when it started, e.g. "- job_89a76a: `pnpm dev` (since 14:02)". */
export function describeJobs(jobs: readonly Job[]): string {
  return jobs
    .map(j => `- ${j.id}: \`${j.command}\` (since ${timeOfDay(j.startedAt)})`)
    .join('\n');
}

function timeOfDay(ms: number): string {
  const d = new Date(ms);

  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** Output as the model should read it: no colour codes, and lines redrawn with \r at their last state. */
export function forModel(text: string): string {
  return text
    .replace(ANSI, '')
    .split('\n')
    .map(line => {
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
      const at = trimmed.lastIndexOf('\r');

      return at === -1 ? trimmed : trimmed.slice(at + 1);
    })
    .join('\n');
}

/** "3:25", "1:02:07": how long `ms` is, for the agent and the user. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');

  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** How a job ended, in a few words, e.g. "exited 1 after 3:25". */
export function jobEnding(job: Job): string {
  const after = `after ${clock((job.endedAt ?? Date.now()) - job.startedAt)}`;
  // A stopped job whose pipes a leftover daemon holds open is still `running`, but it was stopped all the same.
  if (job.state === 'stopped' || job.stoppedBy)
    return job.stoppedBy === 'user'
      ? `was stopped by the user ${after}`
      : `was stopped ${after}`;

  return `exited ${job.exitCode ?? '(killed)'} ${after}`;
}
