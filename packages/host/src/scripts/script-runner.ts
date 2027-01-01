import type {ChildProcess} from 'node:child_process';

import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import type {
  ActiveSetupHook,
  HookTrigger,
  ScriptRunState,
} from '@n8n-werk/protocol/host-api/scripts';
import {killTree, withoutDatabaseUrls} from '@n8n-werk/sandbox';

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
/** Max wait (ms) for a worktree:create hook before proceeding to the first agent turn. */
const CREATE_HOOK_TIMEOUT_MS = 5 * 60_000;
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
  return `${place.workspaceId}:${place.worktreeId ?? 'local'}`;
}

interface ActiveRun {
  place: Place;
  command: string;
  trigger?: HookTrigger;
  stopping: boolean;
  state: ScriptRunState;
  child: ChildProcess | null;
  partial: string;
  partialTruncated: boolean;
  outputChars: number;
  done: Promise<ScriptRunState>;
  resolveDone: (state: ScriptRunState) => void;
}

export interface HookTriggerResult {
  ok: boolean;
  status: 'succeeded' | 'failed' | 'stopped' | 'timed-out';
  failedHooks: string[];
}

interface QueuedHookRun {
  place: Place;
  hookId: string;
  trigger: HookTrigger;
  command: string;
  env: Record<string, string>;
  resolve: (state: ScriptRunState | null) => void;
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
  /** Places currently closing/removing: no new scripts or hooks may start in them while processes drain. */
  private readonly closingPlaces = new Set<string>();
  /** Replaced children still exiting, keyed by `${placeKey}::${itemId}` so stopPlaceAndWait and setup readiness await them too. */
  private readonly retiring = new Map<string, Set<ActiveRun>>();
  /** Pending throttled change notifications keyed by workspaceId. */
  private readonly pendingPush = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly store: WorkspaceStore;
  private readonly onChanged: (workspaceId: string) => void;

  constructor(store: WorkspaceStore, onChanged: (workspaceId: string) => void) {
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

  /** Currently running or retiring `worktree:create` hooks across any worktree in `workspaceId`. */
  runningCreateHooks(workspaceId: string): ActiveSetupHook[] {
    const out: ActiveSetupHook[] = [];
    const seen = new Set<string>();
    const workspace = this.store.workspace(workspaceId);

    const pushEntry = (entry: ActiveRun) => {
      if (
        entry.place.workspaceId !== workspaceId ||
        !entry.place.worktreeId ||
        entry.trigger !== 'worktree:create'
      )
        return;

      const dedupKey = `${entry.place.worktreeId}::${entry.state.id}`;
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);

      const wt = workspace?.worktrees?.find(
        w => w.id === entry.place.worktreeId,
      );

      const worktreeName = wt?.name ?? wt?.repos[0]?.branch;
      const lastOutput = [...entry.state.output]
        .reverse()
        .find(line => line.trim().length > 0 && !line.startsWith('$ '));

      out.push({
        worktreeId: entry.place.worktreeId,
        ...(worktreeName ? {worktreeName} : {}),
        hookId: entry.state.id,
        command: entry.command,
        ...(lastOutput ? {lastLine: lastOutput} : {}),
      });
    };

    for (const entry of this.runs.values()) {
      if (entry.state.status !== 'running' && !entry.stopping) continue;
      pushEntry(entry);
    }

    for (const set of this.retiring.values()) {
      for (const entry of set) pushEntry(entry);
    }

    return out;
  }

  /** Starts (or restarts) a script or hook in `place` and returns its initial running state. */
  run(
    place: Place,
    input: {id: string; kind: 'script' | 'hook'},
  ): ScriptRunState {
    if (this.closingPlaces.has(placeKey(place))) {
      throw new Error('This worktree is being removed.');
    }

    const project = this.store.workspace(place.workspaceId);
    if (!project) throw new Error('Project not found.');

    const hook =
      input.kind === 'hook'
        ? project.hooks?.find(h => h.id === input.id)
        : undefined;

    const command =
      input.kind === 'script'
        ? project.scripts?.find(s => s.id === input.id)?.command
        : hook?.command;

    if (!command) {
      throw new Error(
        input.kind === 'script' ? 'Script not found.' : 'Hook not found.',
      );
    }

    const key = `${placeKey(place)}::${input.id}`;
    this.clearHookQueue(key);

    const active = this.startCommand(
      place,
      input.id,
      input.kind,
      command,
      undefined,
      hook?.trigger,
    );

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
    if (!entry?.child || entry.state.status !== 'running' || entry.stopping)
      return false;

    entry.stopping = true;
    entry.state.status = 'stopped';
    entry.state.finishedAt = Date.now();
    this.killChild(entry.child);
    this.notifyNow(place.workspaceId);

    return true;
  }

  /** Stops any running instances of `id` across all places of `workspaceId` and clears their state. */
  removeItem(workspaceId: string, id: string): void {
    const suffix = `::${id}`;
    const prefix = `${workspaceId}:`;

    this.clearHookQueuesMatching(
      key => key.startsWith(prefix) && key.endsWith(suffix),
    );

    for (const [key, entry] of this.runs) {
      if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;

      if (entry.child) {
        entry.stopping = true;
        entry.state.status = 'stopped';
        entry.state.finishedAt = Date.now();
        this.killChild(entry.child);
        this.trackRetiring(key, entry);
      }

      this.runs.delete(key);
    }

    this.notifyNow(workspaceId);
  }

  private trackRetiring(key: string, entry: ActiveRun): void {
    let set = this.retiring.get(key);
    if (!set) this.retiring.set(key, (set = new Set()));
    set.add(entry);
    void entry.done.finally(() => {
      set?.delete(entry);
      if (set?.size === 0) this.retiring.delete(key);

      if (entry.trigger === 'worktree:create') {
        this.maybeClearSetupError(entry.place);
        this.notifyNow(entry.place.workspaceId);
      }
    });
  }

  /** Waits until every displaced/retiring `worktree:create` writer for `place` has exited. */
  async awaitRetiringCreateHooks(place: Place): Promise<void> {
    const prefix = `${placeKey(place)}::`;

    for (;;) {
      const pending: Promise<ScriptRunState>[] = [];

      for (const [k, set] of this.retiring) {
        if (!k.startsWith(prefix)) continue;

        for (const entry of set) {
          if (entry.trigger === 'worktree:create') pending.push(entry.done);
        }
      }

      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  /**
   * Single shared readiness predicate for both automatic setup/draft retry and manual Scripts Run:
   * true only when no retiring writers remain and every enabled `worktree:create` hook has succeeded.
   */
  isCreateSetupComplete(place: Place): boolean {
    if (!place.worktreeId) return true;
    const prefix = `${placeKey(place)}::`;

    for (const [k, set] of this.retiring) {
      if (!k.startsWith(prefix)) continue;

      for (const entry of set) {
        if (entry.trigger === 'worktree:create') return false;
      }
    }

    const ws = this.store.workspace(place.workspaceId);
    const requiredHooks = (ws?.hooks ?? []).filter(
      h =>
        h.enabled &&
        h.trigger === 'worktree:create' &&
        h.command.trim().length > 0,
    );

    return requiredHooks.every(h => {
      const run = this.runs.get(`${prefix}${h.id}`);

      return run?.state.status === 'succeeded' && !run.stopping;
    });
  }

  /**
   * Clears persisted `setupError` for a worktree ONLY when `isCreateSetupComplete(place)` holds.
   */
  private maybeClearSetupError(place: Place): void {
    if (!place.worktreeId) return;

    if (this.isCreateSetupComplete(place)) {
      this.store.setWorktreeSetupError?.(
        place.workspaceId,
        place.worktreeId,
        undefined,
      );
    }
  }

  /** Stops all running scripts/hooks in `place` and drops their run history (e.g. when removing a worktree). */
  stopPlace(place: Place): void {
    void this.stopPlaceAndWait(place);
  }

  /** Stops all running scripts/hooks in `place`, blocks new starts while draining, and drops their run history.
   * Pass `holdClosed: true` to keep the place closed until `releaseClosedPlace(place)` is called after removal finishes.
   */
  async stopPlaceAndWait(
    place: Place,
    options?: {holdClosed?: boolean},
  ): Promise<void> {
    const pKey = placeKey(place);
    const prefix = `${pKey}::`;
    this.closingPlaces.add(pKey);
    let changed = false;

    try {
      for (;;) {
        this.clearHookQueuesMatching(key => key.startsWith(prefix));
        const exiting: Promise<ScriptRunState>[] = [];

        for (const [key, entry] of this.runs) {
          if (!key.startsWith(prefix)) continue;

          if (entry.child) {
            entry.stopping = true;
            this.killChild(entry.child);
            exiting.push(entry.done);
          }

          changed = true;
        }

        for (const [key, set] of this.retiring) {
          if (!key.startsWith(prefix)) continue;
          for (const entry of set) exiting.push(entry.done);
        }

        if (exiting.length === 0) break;
        await Promise.allSettled(exiting);
      }

      for (const key of this.runs.keys()) {
        if (key.startsWith(prefix)) this.runs.delete(key);
      }

      if (changed) this.notifyNow(place.workspaceId);
    } finally {
      if (!options?.holdClosed) this.closingPlaces.delete(pKey);
    }
  }

  /** Releases a closing guard previously held via `stopPlaceAndWait(place, {holdClosed: true})`. */
  releaseClosedPlace(place: Place): void {
    this.closingPlaces.delete(placeKey(place));
  }

  /** Stops all running scripts/hooks across every checkout of `workspaceId` and clears their state. */
  stopProject(workspaceId: string): void {
    const existingPush = this.pendingPush.get(workspaceId);

    if (existingPush) {
      clearTimeout(existingPush);
      this.pendingPush.delete(workspaceId);
    }

    const prefix = `${workspaceId}:`;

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
   * Runs every enabled hook on `place.workspaceId` matching `trigger`.
   * Event-driven runs for the same `(place, hookId)` are queued FIFO rather than killing an in-flight run.
   * For `worktree:create` and `worktree:archive`, awaits completion (bounded by timeout) so setup finishes before
   * the first turn and cleanup finishes before the folder disappears.
   */
  async runHooksForTrigger(
    place: Place,
    trigger: HookTrigger,
    extraEnv?: Record<string, string>,
    options?: {timeoutMs?: number},
  ): Promise<HookTriggerResult> {
    if (this.closingPlaces.has(placeKey(place))) {
      return {ok: false, status: 'stopped', failedHooks: []};
    }

    const project = this.store.workspace(place.workspaceId);
    const matching = (project?.hooks ?? []).filter(
      h => h.enabled && h.trigger === trigger && h.command.trim().length > 0,
    );

    if (matching.length === 0) {
      return {ok: true, status: 'succeeded', failedHooks: []};
    }

    const dones: Promise<ScriptRunState | null>[] = [];
    const hookEnv: Record<string, string> = {
      WERK_HOOK_TRIGGER: trigger,
      LOOP_HOOK_TRIGGER: trigger,
      ...extraEnv,
    };

    for (const hook of matching) {
      dones.push(
        new Promise<ScriptRunState | null>(resolve => {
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
              dropped?.resolve(null);
            }

            queue.push(item);
            this.hookQueues.set(key, queue);

            return;
          }

          this.startQueuedHook(key, item);
        }),
      );
    }

    if (
      (trigger === 'worktree:archive' || trigger === 'worktree:create') &&
      dones.length > 0
    ) {
      const timeoutMs =
        options?.timeoutMs ??
        (trigger === 'worktree:archive'
          ? ARCHIVE_HOOK_TIMEOUT_MS
          : CREATE_HOOK_TIMEOUT_MS);

      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;

      const allDone = Promise.all(dones);
      let states: (ScriptRunState | null)[] = [];

      try {
        const outcome = await Promise.race([
          allDone.then(res => ({timedOut: false as const, res})),
          new Promise<{timedOut: true}>(resolve => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve({timedOut: true});
            }, timeoutMs);

            timer.unref();
          }),
        ]);

        if (outcome.timedOut) {
          // Stop any still-running hooks and wait for confirmed child exit so no background writer races the first turn.
          for (const hook of matching) this.stop(place, hook.id);
          await allDone;

          return {
            ok: false,
            status: 'timed-out',
            failedHooks: matching.map(h => h.command),
          };
        }

        states = outcome.res;
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (timedOut) {
        return {
          ok: false,
          status: 'timed-out',
          failedHooks: matching.map(h => h.command),
        };
      }

      const stopped = states.some(s => s?.status === 'stopped');
      const missingOrFailed = states.filter(
        s => !s || s.status !== 'succeeded',
      );

      if (stopped) {
        return {
          ok: false,
          status: 'stopped',
          failedHooks: matching.map(h => h.command),
        };
      }

      if (missingOrFailed.length > 0) {
        return {
          ok: false,
          status: 'failed',
          failedHooks: missingOrFailed.map(
            s =>
              (s && matching.find(h => h.id === s.id)?.command) ??
              s?.id ??
              'worktree:create',
          ),
        };
      }
    }

    return {ok: true, status: 'succeeded', failedHooks: []};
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
        item.trigger,
      );
    } catch (err) {
      console.error(
        `Hook ${item.hookId} (${item.trigger}) failed to start:`,
        err,
      );

      item.resolve(null);
      this.drainHookQueue(key);

      return;
    }

    void active.done.then(state => {
      item.resolve(state);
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
    for (const item of queue) item.resolve(null);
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
    trigger?: HookTrigger,
  ): ActiveRun {
    const mounts = this.store.checkoutMounts(place);
    const cwd = mounts[0]?.path;
    if (!cwd)
      throw new Error('No local folder is available for this workspace.');

    const project = this.store.workspace(place.workspaceId);
    const rootFolder = project?.sources.find(s => s.kind === 'folder')?.path;

    const key = `${placeKey(place)}::${id}`;
    const existing = this.runs.get(key);

    if (existing?.child) {
      existing.stopping = true;
      existing.state.status = 'stopped';
      existing.state.finishedAt = Date.now();
      this.killChild(existing.child);
      this.trackRetiring(key, existing);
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
      place,
      command,
      trigger,
      stopping: false,
      state,
      child,
      partial: '',
      partialTruncated: false,
      outputChars: headerLine.length,
      done,
      resolveDone,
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

    const appendChunk = (chunk: string) => {
      // Ignore chunks if a newer run replaced this entry.
      if (this.runs.get(key) !== entry) return;
      const text = stripAnsi(chunk).replace(/\r\n/g, '\n');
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

      this.notifyThrottled(place.workspaceId);
    };

    child.stdout?.setEncoding('utf8').on('data', appendChunk);
    child.stderr?.setEncoding('utf8').on('data', appendChunk);

    const finish = (code: number | null, err?: Error) => {
      if (this.runs.get(key) !== entry) {
        entry.child = null;

        if (entry.state.status === 'running') {
          entry.state.status = 'stopped';
          entry.state.finishedAt = Date.now();
        }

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
      const wasStopping = entry.stopping;
      entry.stopping = false;

      if (entry.state.status === 'running') {
        entry.state.status = wasStopping
          ? 'stopped'
          : !err && code === 0
            ? 'succeeded'
            : 'failed';

        entry.state.exitCode = wasStopping ? undefined : code;
        entry.state.finishedAt = Date.now();
      }

      if (
        entry.state.status === 'succeeded' &&
        entry.trigger === 'worktree:create' &&
        entry.place.worktreeId
      ) {
        this.maybeClearSetupError(entry.place);
      }

      this.notifyNow(place.workspaceId);
      resolveDone(entry.state);
    };

    child.on('error', err => finish(null, err));
    child.on('close', code => finish(code));

    this.notifyNow(place.workspaceId);

    return entry;
  }

  private killChild(child: ChildProcess): void {
    killTree(child, 'SIGTERM');
    const timer = setTimeout(() => killTree(child), 3000);
    timer.unref();
    child.once('close', () => clearTimeout(timer));
  }

  private notifyThrottled(workspaceId: string): void {
    if (this.pendingPush.has(workspaceId)) return;
    const timer = setTimeout(() => {
      this.pendingPush.delete(workspaceId);
      this.onChanged(workspaceId);
    }, STREAM_PUSH_MS);

    timer.unref();
    this.pendingPush.set(workspaceId, timer);
  }

  private notifyNow(workspaceId: string): void {
    const existing = this.pendingPush.get(workspaceId);

    if (existing) {
      clearTimeout(existing);
      this.pendingPush.delete(workspaceId);
    }

    this.onChanged(workspaceId);
  }
}
