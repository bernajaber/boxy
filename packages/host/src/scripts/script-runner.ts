import type {ChildProcess} from 'node:child_process';

import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import type {
  HookTrigger,
  ScriptRunState,
} from '@n8n-werk/protocol/host-api/scripts';
import {withoutDatabaseUrls} from '@n8n-werk/sandbox';

import {osPlatform} from '../platform';
import type {WorkspaceStore} from '../stores/workspace-store';

/** Max lines kept in memory per script/hook output buffer. */
const MAX_OUTPUT_LINES = 500;
/** Max characters kept for any single output line. */
const MAX_LINE_LENGTH = 4096;
/** Max total characters kept across all lines of a single run. */
const MAX_OUTPUT_CHARS = 256 * 1024;
/** Suffix appended to lines that exceed MAX_LINE_LENGTH. */
const TRUNCATED_SUFFIX = '… [truncated]';
/** Throttle interval (ms) for streaming output change pushes. */
const STREAM_PUSH_MS = 80;
/** Max wait (ms) for a worktree:archive hook before proceeding with removal. */
const ARCHIVE_HOOK_TIMEOUT_MS = 60_000;
/** Max pending event-driven hook runs queued per (place, hookId). */
const MAX_QUEUED_HOOK_RUNS = 32;

/** Strips ANSI CSI/OSC escape sequences so output renders cleanly in plain text. */
const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function capLine(line: string): string {
  const cr = line.lastIndexOf('\r');
  const clean = cr >= 0 ? line.slice(cr + 1) : line;
  if (clean.length <= MAX_LINE_LENGTH) return clean;

  return `${clean.slice(0, MAX_LINE_LENGTH)}${TRUNCATED_SUFFIX}`;
}

function placeKey(place: Place): string {
  return `${place.projectId}:${place.worktreeId ?? 'local'}`;
}

interface ActiveRun {
  state: ScriptRunState;
  child: ChildProcess | null;
  partial: string;
  partialTruncated: boolean;
  outputChars: number;
  done: Promise<ScriptRunState>;
}

interface QueuedHookRun {
  place: Place;
  hookId: string;
  trigger: HookTrigger;
  command: string;
  env: Record<string, string>;
  resolve: () => void;
}

/**
 * Runs project scripts and lifecycle hooks in local checkouts, streaming their output and letting callers stop or
 * inspect them.
 */
export class ScriptRunner {
  /** Keyed by `${placeKey}::${itemId}`. */
  private readonly runs = new Map<string, ActiveRun>();
  /** Pending FIFO event-driven hook runs keyed by `${placeKey}::${hookId}`. */
  private readonly hookQueues = new Map<string, QueuedHookRun[]>();
  /** Pending throttled change notifications keyed by projectId. */
  private readonly pendingPush = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly store: WorkspaceStore;
  private readonly onChanged: (projectId: string) => void;

  constructor(store: WorkspaceStore, onChanged: (projectId: string) => void) {
    this.store = store;
    this.onChanged = onChanged;
  }

  /** All known run states for a checkout, keyed by script or hook id. */
  runsForPlace(place: Place): Record<string, ScriptRunState> {
    const prefix = `${placeKey(place)}::`;
    const result: Record<string, ScriptRunState> = {};

    for (const [key, entry] of this.runs) {
      if (!key.startsWith(prefix)) continue;
      result[entry.state.id] = {
        ...entry.state,
        output: [...entry.state.output],
      };
    }

    return result;
  }

  /** Starts (or restarts) a script or hook in `place` and returns its initial running state. */
  run(
    place: Place,
    input: {id: string; kind: 'script' | 'hook'},
  ): ScriptRunState {
    const project = this.store.project(place.projectId);
    if (!project) throw new Error('Project not found.');

    const command =
      input.kind === 'script'
        ? project.scripts?.find(s => s.id === input.id)?.command
        : project.hooks?.find(h => h.id === input.id)?.command;

    if (!command) {
      throw new Error(
        input.kind === 'script' ? 'Script not found.' : 'Hook not found.',
      );
    }

    const key = `${placeKey(place)}::${input.id}`;
    this.clearHookQueue(key);

    const active = this.startCommand(place, input.id, input.kind, command);

    if (input.kind === 'hook') {
      void active.done.finally(() => this.drainHookQueue(key));
    }

    return active.state;
  }

  /** Stops a running script or hook in `place`. Returns whether a running process was signalled. */
  stop(place: Place, id: string): boolean {
    const key = `${placeKey(place)}::${id}`;
    this.clearHookQueue(key);
    const entry = this.runs.get(key);
    if (!entry?.child || entry.state.status !== 'running') return false;

    this.killChild(entry.child);
    entry.child = null;
    entry.state.status = 'stopped';
    entry.state.finishedAt = Date.now();
    this.notifyNow(place.projectId);

    return true;
  }

  /** Stops any running instances of `id` across all places of `projectId` and clears their state. */
  removeItem(projectId: string, id: string): void {
    const suffix = `::${id}`;
    const prefix = `${projectId}:`;

    this.clearHookQueuesMatching(
      key => key.startsWith(prefix) && key.endsWith(suffix),
    );

    for (const [key, entry] of this.runs) {
      if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
      if (entry.child) this.killChild(entry.child);
      this.runs.delete(key);
    }

    this.notifyNow(projectId);
  }

  /** Stops all running scripts/hooks in `place` and drops their run history (e.g. when removing a worktree). */
  stopPlace(place: Place): void {
    const prefix = `${placeKey(place)}::`;
    let changed = false;

    this.clearHookQueuesMatching(key => key.startsWith(prefix));

    for (const [key, entry] of this.runs) {
      if (!key.startsWith(prefix)) continue;

      if (entry.child) {
        this.killChild(entry.child);
        entry.child = null;
      }

      this.runs.delete(key);
      changed = true;
    }

    if (changed) this.notifyNow(place.projectId);
  }

  /** Stops all running scripts/hooks across every checkout of `projectId` and clears their state. */
  stopProject(projectId: string): void {
    const existingPush = this.pendingPush.get(projectId);

    if (existingPush) {
      clearTimeout(existingPush);
      this.pendingPush.delete(projectId);
    }

    const prefix = `${projectId}:`;

    this.clearHookQueuesMatching(key => key.startsWith(prefix));

    for (const [key, entry] of this.runs) {
      if (!key.startsWith(prefix)) continue;

      if (entry.child) {
        this.killChild(entry.child);
        entry.child = null;
      }

      this.runs.delete(key);
    }
  }

  /**
   * Runs every enabled hook on `place.projectId` matching `trigger`.
   * Event-driven runs for the same `(place, hookId)` are queued FIFO rather than killing an in-flight run.
   * For `worktree:archive`, awaits completion (bounded by timeout) so cleanup finishes before the folder disappears.
   */
  async runHooksForTrigger(
    place: Place,
    trigger: HookTrigger,
    extraEnv?: Record<string, string>,
  ): Promise<void> {
    const project = this.store.project(place.projectId);
    const matching = (project?.hooks ?? []).filter(
      h => h.enabled && h.trigger === trigger && h.command.trim().length > 0,
    );

    if (matching.length === 0) return;

    const dones: Promise<void>[] = [];
    const hookEnv: Record<string, string> = {
      WERK_HOOK_TRIGGER: trigger,
      LOOP_HOOK_TRIGGER: trigger,
      ...extraEnv,
    };

    for (const hook of matching) {
      dones.push(
        new Promise<void>(resolve => {
          const item: QueuedHookRun = {
            place,
            hookId: hook.id,
            trigger,
            command: hook.command,
            env: hookEnv,
            resolve,
          };

          const key = `${placeKey(place)}::${hook.id}`;
          const existing = this.runs.get(key);
          const busy =
            existing?.state.status === 'running' || this.hookQueues.has(key);

          if (busy) {
            const queue = this.hookQueues.get(key) ?? [];

            if (queue.length >= MAX_QUEUED_HOOK_RUNS) {
              const dropped = queue.shift();
              dropped?.resolve();
            }

            queue.push(item);
            this.hookQueues.set(key, queue);

            return;
          }

          this.startQueuedHook(key, item);
        }),
      );
    }

    if (trigger === 'worktree:archive' && dones.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        await Promise.race([
          Promise.allSettled(dones),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, ARCHIVE_HOOK_TIMEOUT_MS);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  /** Kills every running script/hook and clears timers on host shutdown. */
  shutdown(): void {
    for (const timer of this.pendingPush.values()) clearTimeout(timer);
    this.pendingPush.clear();

    this.clearHookQueuesMatching(() => true);

    for (const entry of this.runs.values()) {
      if (entry.child) {
        this.killChild(entry.child);
        entry.child = null;
      }
    }

    this.runs.clear();
  }

  private startQueuedHook(key: string, item: QueuedHookRun): void {
    let active: ActiveRun;

    try {
      active = this.startCommand(
        item.place,
        item.hookId,
        'hook',
        item.command,
        item.env,
      );
    } catch (err) {
      console.error(
        `Hook ${item.hookId} (${item.trigger}) failed to start:`,
        err,
      );

      item.resolve();
      this.drainHookQueue(key);

      return;
    }

    void active.done.finally(() => {
      item.resolve();
      this.drainHookQueue(key);
    });
  }

  private drainHookQueue(key: string): void {
    if (this.runs.get(key)?.state.status === 'running') return;
    const queue = this.hookQueues.get(key);
    if (!queue || queue.length === 0) return;

    const next = queue.shift();
    if (queue.length === 0) this.hookQueues.delete(key);
    if (next) this.startQueuedHook(key, next);
  }

  private clearHookQueue(key: string): void {
    const queue = this.hookQueues.get(key);
    if (!queue) return;
    this.hookQueues.delete(key);
    for (const item of queue) item.resolve();
  }

  private clearHookQueuesMatching(predicate: (key: string) => boolean): void {
    for (const key of this.hookQueues.keys()) {
      if (predicate(key)) this.clearHookQueue(key);
    }
  }

  private startCommand(
    place: Place,
    id: string,
    kind: 'script' | 'hook',
    command: string,
    extraEnv?: Record<string, string>,
  ): ActiveRun {
    const mounts = this.store.checkoutMounts(place);
    const cwd = mounts[0]?.path;
    if (!cwd)
      throw new Error('No local folder is available for this workspace.');

    const project = this.store.project(place.projectId);
    const rootFolder = project?.sources.find(s => s.kind === 'folder')?.path;

    const key = `${placeKey(place)}::${id}`;
    const existing = this.runs.get(key);

    if (existing?.child) {
      this.killChild(existing.child);
      existing.child = null;
    }

    const child = osPlatform.spawnShell(command, {
      cwd,
      // Workspace scripts keep the user's environment (a script may need their own API key), but never Boxy's own
      // database URL: the workspace is agent-editable and a hook runs on agent turns.
      env: osPlatform.mergeEnv(withoutDatabaseUrls(process.env), {
        WERK_WORKSPACE_PATH: cwd,
        LOOP_WORKSPACE_PATH: cwd,
        ...(rootFolder && {
          WERK_PROJECT_PATH: rootFolder,
          LOOP_PROJECT_PATH: rootFolder,
        }),
        ...(place.worktreeId && {
          WERK_WORKTREE_ID: place.worktreeId,
          LOOP_WORKTREE_ID: place.worktreeId,
        }),
        ...extraEnv,
      }),
    });

    const headerLine = capLine(`$ ${command}`);
    const state: ScriptRunState = {
      id,
      kind,
      status: 'running',
      startedAt: Date.now(),
      output: [headerLine],
    };

    let resolveDone!: (s: ScriptRunState) => void;
    const done = new Promise<ScriptRunState>(resolve => {
      resolveDone = resolve;
    });

    const entry: ActiveRun = {
      state,
      child,
      partial: '',
      partialTruncated: false,
      outputChars: headerLine.length,
      done,
    };

    this.runs.set(key, entry);

    const pushLine = (line: string) => {
      entry.state.output.push(line);
      entry.outputChars += line.length;

      while (
        entry.state.output.length > MAX_OUTPUT_LINES ||
        (entry.outputChars > MAX_OUTPUT_CHARS && entry.state.output.length > 1)
      ) {
        const removed = entry.state.output.shift();
        if (removed !== undefined) entry.outputChars -= removed.length;
      }
    };

    const appendToPartial = (segment: string) => {
      const cr = segment.lastIndexOf('\r');

      if (cr >= 0) {
        const tail = segment.slice(cr + 1);

        if (tail.length > MAX_LINE_LENGTH) {
          entry.partial = tail.slice(0, MAX_LINE_LENGTH);
          entry.partialTruncated = true;
        } else {
          entry.partial = tail;
          entry.partialTruncated = false;
        }

        return;
      }

      if (entry.partialTruncated) return;

      const remaining = MAX_LINE_LENGTH - entry.partial.length;

      if (segment.length > remaining) {
        entry.partial += segment.slice(0, remaining);
        entry.partialTruncated = true;
      } else {
        entry.partial += segment;
      }
    };

    const appendChunk = (chunk: Buffer) => {
      // Ignore chunks if a newer run replaced this entry.
      if (this.runs.get(key) !== entry) return;
      const text = stripAnsi(chunk.toString('utf8')).replace(/\r\n/g, '\n');
      const parts = text.split('\n');

      appendToPartial(parts[0] ?? '');

      if (parts.length > 1) {
        pushLine(
          entry.partialTruncated
            ? `${entry.partial}${TRUNCATED_SUFFIX}`
            : entry.partial,
        );

        entry.partial = '';
        entry.partialTruncated = false;

        for (let i = 1; i < parts.length - 1; i++) {
          pushLine(capLine(parts[i] ?? ''));
        }

        appendToPartial(parts[parts.length - 1] ?? '');
      }

      this.notifyThrottled(place.projectId);
    };

    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);

    const finish = (code: number | null, err?: Error) => {
      if (this.runs.get(key) !== entry) {
        resolveDone(entry.state);

        return;
      }

      if (entry.partial.length > 0) {
        pushLine(
          entry.partialTruncated
            ? `${entry.partial}${TRUNCATED_SUFFIX}`
            : entry.partial,
        );

        entry.partial = '';
        entry.partialTruncated = false;
      }

      if (err) {
        pushLine(capLine(`Error: ${err.message}`));
      }

      entry.child = null;

      if (entry.state.status === 'running') {
        entry.state.status = !err && code === 0 ? 'succeeded' : 'failed';
        entry.state.exitCode = code;
        entry.state.finishedAt = Date.now();
      }

      this.notifyNow(place.projectId);
      resolveDone(entry.state);
    };

    child.on('error', err => finish(null, err));
    child.on('close', code => finish(code));

    this.notifyNow(place.projectId);

    return entry;
  }

  private killChild(child: ChildProcess): void {
    const pid = child.pid;
    if (!pid || child.exitCode !== null || child.signalCode !== null) return;

    const send = (signal: NodeJS.Signals) => {
      osPlatform.killProcessTree(pid, signal);
    };

    send('SIGTERM');

    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      send('SIGKILL');
    }, 3000);

    timer.unref();

    const clear = () => clearTimeout(timer);
    child.once('exit', clear);
    child.once('close', clear);
  }

  private notifyThrottled(projectId: string): void {
    if (this.pendingPush.has(projectId)) return;
    const timer = setTimeout(() => {
      this.pendingPush.delete(projectId);
      this.onChanged(projectId);
    }, STREAM_PUSH_MS);

    timer.unref();
    this.pendingPush.set(projectId, timer);
  }

  private notifyNow(projectId: string): void {
    const existing = this.pendingPush.get(projectId);

    if (existing) {
      clearTimeout(existing);
      this.pendingPush.delete(projectId);
    }

    this.onChanged(projectId);
  }
}
