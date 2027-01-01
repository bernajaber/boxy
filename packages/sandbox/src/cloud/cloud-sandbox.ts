import {randomUUID} from 'node:crypto';
import path from 'node:path';

import {CappedBuffer} from '../capped-buffer.ts';
import type {
  DirEntry,
  ExecOptions,
  ExecResult,
  FileStat,
  Location,
  Mount,
  Platform,
  RunOptions,
  RunResult,
  Sandbox,
} from '../types.ts';
import {
  type BoxPty,
  type BoxPtyOptions,
  type CloudProgress,
  type CloudProvider,
  SandboxError,
  shq,
} from './provider.ts';

const posix = path.posix;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT = 64 * 1024;

/** Where a workspace folder is cloned from. */
export interface CloudOrigin {
  /** An https or ssh URL; ssh is cloned over https. */
  url: string;
  /** What the thread's branch starts at: a commit or branch on the remote; the remote's default branch when absent. */
  ref?: string;
}

/** A workspace folder on a cloud machine: cloned from a git repository, or an empty persistent folder when `origin` returns `null`. */
export interface CloudRepo {
  /** The folder's name in the workspace, as on the laptop. */
  name: string;
  /** Looked up when the box is first set up, e.g. from the laptop's checkout; `null` creates an empty folder instead of cloning. */
  origin: () => Promise<CloudOrigin | null>;
}

/** The same calls as the host's `GitHost`, so snapshots, turn diffs and commits run in the box. */
export interface BoxGit {
  git(
    cwd: string,
    args: readonly string[],
    env?: Record<string, string>,
    options?: {timeoutMs?: number},
  ): Promise<string>;
  gitRaw(
    cwd: string,
    args: readonly string[],
    env?: Record<string, string>,
    options?: {timeoutMs?: number},
  ): Promise<string>;
  exists(abs: string): Promise<boolean>;
  realpath(abs: string): Promise<string>;
  mkdir(abs: string): Promise<void>;
  readFile(abs: string): Promise<string>;
  size(abs: string): Promise<number | undefined>;
  tempPath(): string;
  writeFile(abs: string, data: string): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
  remove(abs: string): Promise<void>;
}

/** A file put on the machine each time it starts, e.g. a `.env` from this computer. Never committed. */
export interface MachineFile {
  /** Absolute, inside the machine. */
  abs: string;
  data: string;
}

/** A cloud worktree that should exist on the machine when it starts or is replaced. */
export interface CloudWorktree {
  /** The repository folder name in the workspace (matches `CloudRepo.name`). */
  repoName: string;
  /** Absolute path on the machine where the worktree should live. */
  path: string;
  /** Branch checked out in the worktree. */
  branch: string;
  /** Base branch to cut from if `branch` isn't on the remote yet. */
  baseBranch?: string | null;
}

export interface CloudSandboxOptions {
  provider: CloudProvider;
  repos: readonly CloudRepo[];
  /**
   * The branch each clone is put on, e.g. `loop/<thread>`. Absent keeps the remote's branch (`ref`, or its default),
   * as a project machine's main checkout does.
   */
  branch?: string;
  /** Cloud worktrees to ensure exist on the machine after cloning (e.g. when a box is replaced). */
  worktrees?: () => readonly CloudWorktree[];
  /** Read each time the machine starts and written into it, after the clones. */
  files?: () => Promise<MachineFile[]>;
  /** The box this thread already has, to reuse. */
  boxId?: string;
  /** Called with a new box's id so the host can save it with the thread. */
  onBox?: (id: string) => void;
  /** For cloning and pushing private repositories. Sent with each git call; never written into the repository. */
  gitToken?: string | (() => string | undefined);
  labels?: Record<string, string>;
  /** Machine size tier (`small` | `medium` | `large`) used when creating a new box. */
  size?: 'small' | 'medium' | 'large';
  /** Structured progress while the box is created, woken, connected, cloned or prepared; null when finished or cleared. */
  onProgress?: (progress: CloudProgress | null) => void;
  maxOutputBytes?: number;
  /** Override base delay (ms) before retrying a transient wake failure (primarily for tests). */
  wakeRetryDelayMs?: number;
}

/**
 * A thread's workspace in a box rented from a cloud provider: the agent's `Sandbox`, plus `git` for the host's own git
 * work on the thread's files. Nothing touches this computer's disk. The box is made, or woken, on first use.
 */
export class CloudSandbox implements Sandbox {
  mounts: readonly Mount[];
  readonly description =
    'cloud sandbox: a separate Linux machine; commands cannot reach this computer, network allowed';
  readonly platform: Platform = {os: 'linux', release: '', shell: 'zsh'};
  readonly remote = true;
  readonly git: BoxGit;
  readonly longRunning: boolean;

  private boxId: string | undefined;
  private origins: string[] = [];
  private starting: Promise<string> | undefined;
  private readonly maxOutputBytes: number;
  private readonly restoredWorktrees = new Set<string>();
  private readonly restoringWorktrees = new Map<string, Promise<void>>();

  /** The machine this is a view of, when it works in another checkout on the same machine (a cloud worktree). */
  private readonly parent: CloudSandbox | undefined;

  constructor(
    private readonly opts: CloudSandboxOptions,
    view?: {parent: CloudSandbox; mounts: readonly Mount[]},
  ) {
    if (opts.repos.length === 0)
      throw new Error('A cloud sandbox needs at least one repository');
    this.parent = view?.parent;
    this.boxId = opts.boxId;
    this.longRunning = opts.provider.longRunning === true;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    this.mounts =
      view?.mounts ??
      opts.repos.map(r => ({
        name: r.name,
        path: posix.join(opts.provider.workdir, r.name),
      }));

    if (view) {
      const parent = view.parent;

      this.git = {
        git: async (cwd, args, env, options) => {
          const deadlineAt =
            options?.timeoutMs !== undefined &&
            Number.isFinite(options.timeoutMs) &&
            options.timeoutMs > 0
              ? Date.now() + options.timeoutMs
              : undefined;

          await this.raceDeadline(
            () => this.ensureMountsReady(),
            deadlineAt,
            options?.timeoutMs,
          );

          const remaining = this.remainingBudget(
            deadlineAt,
            options?.timeoutMs,
          );

          return parent.git.git(
            cwd,
            args,
            env,
            remaining !== undefined ? {timeoutMs: remaining} : undefined,
          );
        },
        gitRaw: async (cwd, args, env, options) => {
          const deadlineAt =
            options?.timeoutMs !== undefined &&
            Number.isFinite(options.timeoutMs) &&
            options.timeoutMs > 0
              ? Date.now() + options.timeoutMs
              : undefined;

          await this.raceDeadline(
            () => this.ensureMountsReady(),
            deadlineAt,
            options?.timeoutMs,
          );

          const remaining = this.remainingBudget(
            deadlineAt,
            options?.timeoutMs,
          );

          return parent.git.gitRaw(
            cwd,
            args,
            env,
            remaining !== undefined ? {timeoutMs: remaining} : undefined,
          );
        },
        exists: async abs => {
          await this.ensureMountsReady();

          return parent.git.exists(abs);
        },
        realpath: async abs => {
          await this.ensureMountsReady();

          return parent.git.realpath(abs);
        },
        mkdir: async abs => {
          await this.ensureMountsReady();

          return parent.git.mkdir(abs);
        },
        readFile: async abs => {
          await this.ensureMountsReady();

          return parent.git.readFile(abs);
        },
        size: async abs => {
          await this.ensureMountsReady();

          return parent.git.size(abs);
        },
        tempPath: () => parent.git.tempPath(),
        writeFile: async (abs, data) => {
          await this.ensureMountsReady();

          return parent.git.writeFile(abs, data);
        },
        copyFile: async (from, to) => {
          await this.ensureMountsReady();

          return parent.git.copyFile(from, to);
        },
        remove: async abs => {
          await this.ensureMountsReady();

          return parent.git.remove(abs);
        },
      };

      return;
    }

    const provider = opts.provider;

    const gitRaw = async (
      cwd: string,
      args: readonly string[],
      env: Record<string, string> = {},
      options?: {timeoutMs?: number},
    ) => {
      const res = await this.withBox(
        (id, remainingMs) =>
          provider.exec(id, gitCommand(args), {
            cwd,
            env: {...this.gitEnv(), ...env},
            ...(remainingMs !== undefined && {timeoutMs: remainingMs}),
          }),
        options?.timeoutMs,
      );

      if (res.exitCode !== 0)
        throw new Error(
          `git ${args.join(' ')} failed: ${(res.stderr || res.stdout).trim()}`,
        );

      return res.stdout;
    };

    this.git = {
      git: async (cwd, args, env, options) =>
        (await gitRaw(cwd, args, env, options)).trim(),
      gitRaw,
      exists: async abs =>
        (await this.withBox(id => provider.stat(id, abs))) !== undefined,
      realpath: async abs => {
        const res = await this.withBox(id =>
          provider.exec(id, `realpath -q ${shq(abs)}`),
        );

        return res.exitCode === 0 ? res.stdout.trim() || abs : abs;
      },
      mkdir: async abs => {
        await this.withBox(id => provider.exec(id, `mkdir -p ${shq(abs)}`));
      },
      readFile: async abs => this.withBox(id => provider.readFile(id, abs)),
      size: async abs =>
        (await this.withBox(id => provider.stat(id, abs)))?.size,
      tempPath: () => `/tmp/n8n-werk-${randomUUID()}`,
      writeFile: async (abs, data) =>
        this.withBox(id => provider.writeFile(id, abs, data)),
      copyFile: async (from, to) => {
        const res = await this.withBox(id =>
          provider.exec(
            id,
            `mkdir -p ${shq(posix.dirname(to))} && cp -n ${shq(from)} ${shq(to)}`,
          ),
        );

        if (res.exitCode !== 0)
          throw new Error(`Couldn't copy ${from}: ${res.stderr.trim()}`);
      },
      remove: async abs => {
        await this.withBox(id => provider.exec(id, `rm -rf ${shq(abs)}`));
      },
    };
  }

  /** The box's id once it has one. */
  get box(): string | undefined {
    return this.parent ? this.parent.box : this.boxId;
  }

  /** The machine's main checkouts, one per repository: Cloud's own, which `view`s of worktrees sit beside. */
  get checkouts(): readonly Mount[] {
    return this.opts.repos.map(r => ({
      name: r.name,
      path: posix.join(this.opts.provider.workdir, r.name),
    }));
  }

  /** Where cloud worktrees go on the machine. */
  get worktreesDir(): string {
    return posix.join(this.opts.provider.workdir, '.worktrees');
  }

  /** The same machine working in other folders on it, e.g. a cloud worktree's. Stopping it is the machine's job. */
  view(mounts: readonly Mount[]): CloudSandbox {
    return new CloudSandbox(this.opts, {parent: this.parent ?? this, mounts});
  }

  /** Points this sandbox at other folders on the same machine, for a thread moving to another worktree mid-turn. */
  retarget(mounts: readonly Mount[]): void {
    if (mounts.length === 0)
      throw new Error('A cloud sandbox needs at least one folder.');
    this.mounts = mounts;
  }

  /** Makes or wakes the box and clones what's missing; every call waits for it, so callers needn't. */
  ready(): Promise<string> {
    if (this.parent) return this.parent.ready();
    this.starting ??= this.prepare()
      .then(id => {
        this.opts.onProgress?.(null);

        return id;
      })
      .catch(err => {
        this.starting = undefined;
        this.opts.onProgress?.(null);
        throw err;
      });

    return this.starting;
  }

  /** Clears the cached ready promise so the next call re-checks/wakes the box. */
  invalidate(): void {
    if (this.parent) {
      this.parent.invalidate();

      return;
    }

    this.starting = undefined;
    this.restoredWorktrees.clear();
  }

  /** Lazily restores any missing cloud worktree matching this sandbox's current mounts. */
  async ensureMountsReady(id?: string): Promise<void> {
    const root = this.parent ?? this;
    const boxId = id ?? (await root.ready());
    const worktrees = root.opts.worktrees?.() ?? [];
    if (worktrees.length === 0) return;

    const mountPaths = new Set(this.mounts.map(m => m.path));
    const needed = worktrees.filter(wt => mountPaths.has(wt.path));
    if (needed.length === 0) return;

    for (const wt of needed) {
      if (root.restoredWorktrees.has(wt.path)) continue;

      let pending = root.restoringWorktrees.get(wt.path);

      if (!pending) {
        pending = (async () => {
          if (
            !(await root.opts.provider.stat(boxId, posix.join(wt.path, '.git')))
          ) {
            const checkoutRoot = root.checkouts.find(
              c => c.name === wt.repoName,
            )?.path;

            if (checkoutRoot) {
              root.opts.onProgress?.({
                stage: 'worktrees',
                message: `Restoring worktree ${wt.branch}…`,
              });

              try {
                await root.restoreWorktree(boxId, checkoutRoot, wt);
              } finally {
                root.opts.onProgress?.(null);
              }
            }
          }

          root.restoredWorktrees.add(wt.path);
        })().finally(() => {
          root.restoringWorktrees.delete(wt.path);
        });

        root.restoringWorktrees.set(wt.path, pending);
      }

      await pending;
    }
  }

  private remainingBudget(
    deadlineAt: number | undefined,
    originalTimeoutMs?: number,
  ): number | undefined {
    if (deadlineAt === undefined) return undefined;
    const left = deadlineAt - Date.now();

    if (left <= 0) {
      throw new Error(
        `Cloud git command timed out after ${originalTimeoutMs ?? 0}ms.`,
      );
    }

    return left;
  }

  private async raceDeadline<T>(
    start: () => Promise<T>,
    deadlineAt: number | undefined,
    originalTimeoutMs?: number,
  ): Promise<T> {
    if (deadlineAt === undefined) return start();
    const left = this.remainingBudget(deadlineAt, originalTimeoutMs)!;
    const inner = start();
    // Prevent an unobserved rejection if the timer wins and `inner` rejects later.
    inner.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      return await Promise.race([
        inner,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(
                `Cloud git command timed out after ${originalTimeoutMs ?? left}ms.`,
              ),
            );
          }, left);

          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Runs a provider call against the ready box, waking/replacing the box and retrying once if it auto-stopped. */
  private async withBox<T>(
    fn: (id: string, remainingMs?: number) => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    const deadlineAt =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Date.now() + timeoutMs
        : undefined;

    const root = this.parent ?? this;
    const id = await this.raceDeadline(
      () => root.ready(),
      deadlineAt,
      timeoutMs,
    );

    await this.raceDeadline(
      () => this.ensureMountsReady(id),
      deadlineAt,
      timeoutMs,
    );

    try {
      // Check expiry before launching provider.exec, and await provider.exec directly (with remaining timeoutMs)
      // so shared-fetch callers keep ownership until the provider call settles instead of overlapping it.
      const rem = this.remainingBudget(deadlineAt, timeoutMs);

      return await fn(id, rem);
    } catch (err) {
      if (!isBoxStoppedError(err, root.opts.provider)) throw err;
      this.remainingBudget(deadlineAt, timeoutMs);
      root.invalidate();
      const nextId = await this.raceDeadline(
        () => root.ready(),
        deadlineAt,
        timeoutMs,
      );

      await this.raceDeadline(
        () => this.ensureMountsReady(nextId),
        deadlineAt,
        timeoutMs,
      );

      const rem = this.remainingBudget(deadlineAt, timeoutMs);

      return fn(nextId, rem);
    }
  }

  /** An interactive shell on the machine, for a terminal tab; wakes the machine first. */
  async openPty(opts: BoxPtyOptions): Promise<BoxPty> {
    const {provider} = this.opts;
    const open = provider.openPty;
    if (!open) throw new Error(`${provider.name} machines have no terminal.`);

    return this.withBox(id => open(id, opts));
  }

  /** Stops the box; the next call wakes it. */
  async stop(): Promise<void> {
    if (this.parent) return;
    const id = this.boxId;
    this.starting = undefined;
    if (id) await this.opts.provider.stop(id);
  }

  /** Deletes the box and everything in it. */
  async destroy(): Promise<void> {
    if (this.parent) return;
    const id = this.boxId;
    this.starting = undefined;
    this.boxId = undefined;
    if (id) await this.opts.provider.delete(id);
  }

  resolve(workspacePath: string): string {
    if (this.mounts.length > 1 && isRootPath(workspacePath))
      throw new Error(
        `The workspace root only holds folders. Start the path with one of: ${this.folderList()}`,
      );

    return this.locateOne(workspacePath).abs;
  }

  locate(workspacePath: string): Location[] {
    if (this.mounts.length > 1 && isRootPath(workspacePath))
      return this.mounts.map(mount => ({mount, abs: mount.path}));

    return [this.locateOne(workspacePath)];
  }

  async readFile(workspacePath: string): Promise<string> {
    const abs = this.resolve(workspacePath);

    return this.withBox(id => this.opts.provider.readFile(id, abs));
  }

  async readBytes(workspacePath: string): Promise<Uint8Array> {
    const abs = this.resolve(workspacePath);

    return this.withBox(id => this.opts.provider.readBytes(id, abs));
  }

  async writeFile(workspacePath: string, data: string): Promise<void> {
    const abs = this.resolve(workspacePath);
    await this.withBox(id => this.opts.provider.writeFile(id, abs, data));
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const cwd =
      opts.cwd === undefined ? this.mounts[0]!.path : this.resolve(opts.cwd);

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let streamed = false;
    let output = new CappedBuffer(this.maxOutputBytes);

    // Agents write commands for bash; zsh, where the machine has it, drops one whose glob matches nothing.
    const script = `[ -z "$ZSH_VERSION" ] || setopt no_nomatch; ${command}`;

    const res = await this.withBox(id => {
      streamed = false;
      output = new CappedBuffer(this.maxOutputBytes);

      const onChunk = (chunk: string) => {
        streamed = true;
        output.append(chunk);
        opts.onChunk?.(chunk);
      };

      return this.opts.provider.exec(id, script, {
        cwd,
        timeoutMs,
        shell: 'zsh',
        onChunk: opts.onChunk ? onChunk : undefined,
        signal: opts.signal,
        maxOutputBytes: this.maxOutputBytes,
      });
    });

    if (!streamed) {
      const text = res.stdout + res.stderr;
      output.append(text);
      if (text) opts.onChunk?.(text);
    }

    const timedOut = res.timedOut === true;

    return {
      exitCode: timedOut ? null : res.exitCode,
      output: output.toString(),
      timedOut,
      truncated: output.truncated,
    };
  }

  async run(
    file: string,
    args: readonly string[],
    opts: RunOptions,
  ): Promise<RunResult> {
    const res = await this.withBox(id =>
      this.opts.provider.exec(
        id,
        `command -v ${shq(file)} >/dev/null || exit 127; ${[file, ...args].map(shq).join(' ')}`,
        {cwd: opts.cwd, timeoutMs: opts.timeoutMs},
      ),
    );

    if (res.exitCode === 127 && !res.stdout)
      throw Object.assign(new Error(`${file} is not installed`), {
        code: 'ENOENT',
      });

    return res;
  }

  async readDir(abs: string): Promise<DirEntry[]> {
    return this.withBox(id => this.opts.provider.list(id, abs));
  }

  async stat(abs: string): Promise<FileStat | undefined> {
    return this.withBox(id => this.opts.provider.stat(id, abs));
  }

  async readAbsolute(abs: string): Promise<string> {
    return this.withBox(id => this.opts.provider.readFile(id, abs));
  }

  async readAbsoluteBytes(abs: string): Promise<Uint8Array> {
    return this.withBox(id => this.opts.provider.readBytes(id, abs));
  }

  private async prepare(): Promise<string> {
    const {provider, onProgress, onBox} = this.opts;
    let id = this.boxId;

    const emit = (p: CloudProgress) => onProgress?.(p);

    const origins = await Promise.all(this.opts.repos.map(r => r.origin()));
    this.origins = origins.flatMap(o => (o ? [o.url] : []));

    if (id) {
      emit({
        stage: 'waking',
        message: 'Waking cloud sandbox…',
      });

      const baseDelay = this.opts.wakeRetryDelayMs ?? 500;
      const maxAttempts = 3;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await provider.start(id, {onProgress: emit});
          break;
        } catch (err) {
          if (isBoxGoneError(err)) {
            console.warn(
              `Cloud sandbox ${id} no longer exists (${(err as Error).message}); making a new one.`,
            );

            id = undefined;
            break;
          }

          if (err instanceof SandboxError && err.unauthorized) {
            throw err;
          }

          if (attempt < maxAttempts) {
            emit({
              stage: 'waking',
              message: 'Waking cloud sandbox…',
              detail: `Temporary wake error, retrying (${attempt}/${maxAttempts - 1})…`,
            });

            await new Promise(r => setTimeout(r, baseDelay * attempt));
            continue;
          }

          // Transient failure persisted: surface it instead of silently creating a new box and stranding dirty work.
          throw err;
        }
      }
    }

    if (!id) {
      emit({
        stage: 'creating',
        message: 'Starting cloud sandbox…',
      });

      id = await provider.create({
        labels: this.opts.labels ?? {},
        ...(this.opts.size && {size: this.opts.size}),
        onProgress: emit,
      });

      this.boxId = id;
      onBox?.(id);
    }

    const totalClones = origins.filter(Boolean).length;
    let cloneStep = 0;

    for (const [i, repo] of this.opts.repos.entries()) {
      const dir = this.mounts[i]!.path;
      const origin = origins[i];

      if (!origin) {
        if (!(await provider.stat(id, dir))) {
          const res = await provider.exec(id, `mkdir -p ${shq(dir)}`);
          if (res.exitCode !== 0)
            throw new Error(
              `Couldn't create ${repo.name} in the cloud sandbox: ${(res.stderr || res.stdout).trim()}`,
            );
        }

        continue;
      }

      if (await provider.stat(id, posix.join(dir, '.git'))) continue;
      cloneStep++;
      emit({
        stage: 'cloning',
        message: `Cloning ${repo.name}…`,
        detail:
          totalClones > 1
            ? `Repository ${cloneStep} of ${totalClones}`
            : undefined,
        step: cloneStep,
        totalSteps: totalClones,
      });

      await this.clone(id, repo.name, origin, dir);
    }

    // Worktrees are restored lazily on demand by `ensureMountsReady` when a thread/view
    // actually touches them, so accounts with dozens of worktrees wake in seconds.

    // Secrets and the like come fresh from this computer on every start, so they're never kept in the machine's image.
    const files = (await this.opts.files?.()) ?? [];

    if (files.length) {
      emit({
        stage: 'secrets',
        message: 'Copying secret files…',
        detail: files.length === 1 ? '1 file' : `${files.length} files`,
      });
    }

    for (const f of files) await provider.writeFile(id, f.abs, f.data);

    return id;
  }

  private async restoreWorktree(
    id: string,
    root: string,
    wt: CloudWorktree,
  ): Promise<void> {
    const {provider} = this.opts;
    const run = (args: string[], cwd = root) =>
      provider.exec(id, gitCommand(args), {
        cwd,
        env: this.gitEnv(),
        timeoutMs: 300_000,
      });

    await provider.exec(id, `mkdir -p ${shq(posix.dirname(wt.path))}`);
    await run(['worktree', 'prune']).catch(() => undefined);
    await run(['fetch', 'origin', wt.branch]).catch(() => undefined);

    const hasLocal =
      (
        await run([
          'show-ref',
          '--verify',
          '--quiet',
          `refs/heads/${wt.branch}`,
        ])
      ).exitCode === 0;

    const hasRemote =
      (
        await run([
          'show-ref',
          '--verify',
          '--quiet',
          `refs/remotes/origin/${wt.branch}`,
        ])
      ).exitCode === 0;

    let res: Awaited<ReturnType<typeof run>>;

    if (hasLocal) {
      res = await run(['worktree', 'add', wt.path, wt.branch]);
    } else if (hasRemote) {
      res = await run([
        'worktree',
        'add',
        '-b',
        wt.branch,
        wt.path,
        `origin/${wt.branch}`,
      ]);
    } else {
      const baseShort = wt.baseBranch?.startsWith('origin/')
        ? wt.baseBranch.slice('origin/'.length)
        : wt.baseBranch;

      const base = baseShort
        ? (
            await run([
              'show-ref',
              '--verify',
              '--quiet',
              `refs/remotes/origin/${baseShort}`,
            ])
          ).exitCode === 0
          ? `origin/${baseShort}`
          : wt.baseBranch!
        : 'HEAD';

      res = await run([
        'worktree',
        'add',
        ...(base.startsWith('origin/') ? ['--no-track'] : []),
        '-b',
        wt.branch,
        wt.path,
        base,
      ]);
    }

    if (res.exitCode !== 0) {
      // Fallback: if the branch is already checked out in the main checkout, attach detached at HEAD
      // so the worktree folder still exists rather than failing every file/git call with ENOENT.
      const fallback = await run([
        'worktree',
        'add',
        '--detach',
        wt.path,
        'HEAD',
      ]);

      if (fallback.exitCode !== 0)
        throw new Error(
          `Couldn't restore worktree ${wt.branch} in the cloud sandbox: ${(res.stderr || res.stdout).trim()}`,
        );
    }
  }

  private async clone(
    id: string,
    name: string,
    origin: CloudOrigin,
    dir: string,
  ) {
    const {provider, branch} = this.opts;

    const run = async (args: string[], cwd?: string) => {
      const res = await provider.exec(id, gitCommand(args), {
        cwd,
        env: this.gitEnv(),
        timeoutMs: 600_000,
      });

      if (res.exitCode !== 0)
        throw new Error(
          `Couldn't set up ${name} in the cloud sandbox: git ${args[0]} failed: ${(res.stderr || res.stdout).trim()}`,
        );

      return res.stdout.trim();
    };

    await run(['clone', httpsRemote(origin.url), dir]);
    const ref = origin.ref;

    if (ref) {
      // A commit the default clone lacks (another branch's) is fetched on its own.
      await run(['fetch', 'origin', ref], dir).catch(() => '');
      const name = branch ?? ref;
      await run(['checkout', '-B', name, `origin/${ref}`], dir).catch(() =>
        run(['checkout', '-B', name, ref], dir),
      );

      if (!branch)
        await run(
          ['branch', '--set-upstream-to', `origin/${ref}`, name],
          dir,
        ).catch(() => '');
    } else if (branch) await run(['checkout', '-B', branch], dir);
    await run(['config', 'user.name', 'Boxy'], dir);
    await run(['config', 'user.email', 'agent@n8n-werk.local'], dir);
  }

  /** Auth for the clone's host, given as git config through the environment so it's never saved in the repo. */
  private gitEnv(): Record<string, string> {
    const token =
      typeof this.opts.gitToken === 'function'
        ? this.opts.gitToken()
        : this.opts.gitToken;

    if (!token) return {GIT_TERMINAL_PROMPT: '0'};
    const origins = [
      ...new Set(
        this.origins.flatMap(url => {
          try {
            return [new URL(httpsRemote(url)).origin];
          } catch {
            return [];
          }
        }),
      ),
    ];

    if (origins.length === 0) return {GIT_TERMINAL_PROMPT: '0'};

    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    const env: Record<string, string> = {
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: String(origins.length),
    };

    origins.forEach((origin, i) => {
      env[`GIT_CONFIG_KEY_${i}`] = `http.${origin}/.extraheader`;
      env[`GIT_CONFIG_VALUE_${i}`] = `Authorization: Basic ${basic}`;
    });

    return env;
  }

  private locateOne(workspacePath: string): Location {
    let abs: string;
    let candidates: readonly Mount[];

    if (this.mounts.length === 1) {
      candidates = this.mounts;
      abs = posix.resolve(this.mounts[0]!.path, workspacePath);
    } else if (posix.isAbsolute(workspacePath)) {
      candidates = this.mounts;
      abs = posix.resolve(workspacePath);
    } else {
      const norm = posix.normalize(workspacePath);
      const cut = norm.indexOf('/');
      const head = cut === -1 ? norm : norm.slice(0, cut);
      const mount = this.mounts.find(m => m.name === head);
      if (head === '..')
        throw new Error(`Path is outside the workspace: ${workspacePath}`);
      if (!mount)
        throw new Error(
          `Path must start with a workspace folder (${this.folderList()}): ${workspacePath}`,
        );
      candidates = [mount];
      abs = posix.resolve(mount.path, cut === -1 ? '.' : norm.slice(cut + 1));
    }

    const mount = candidates.find(
      m => abs === m.path || abs.startsWith(m.path + '/'),
    );

    if (!mount)
      throw new Error(`Path is outside the workspace: ${workspacePath}`);

    return {mount, abs};
  }

  private folderList(): string {
    return this.mounts.map(m => `${m.name}/`).join(', ');
  }
}

function gitCommand(args: readonly string[]): string {
  // Normalize locale on internal cloud git commands so messages stay in C/English even when the provider
  // inherits LC_ALL, while preserving any LC_ALL character locale in LC_CTYPE and leaving agent commands alone.
  return (
    'if [ -n "${LC_ALL:-}" ]; then export LC_CTYPE="$LC_ALL"; fi; unset LC_ALL; export LC_MESSAGES=C LANGUAGE=C; ' +
    ['git', ...args].map(shq).join(' ')
  );
}

/** `git@host:owner/repo.git` as `https://host/owner/repo.git`, since the box authenticates over https. */
export function httpsRemote(url: string): string {
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(url);
  if (scp) return `https://${scp[1]}/${scp[2]}`;
  const ssh = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(url);
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`;

  return url;
}

function isRootPath(p: string): boolean {
  const norm = posix.normalize(p);

  return norm === '.' || norm === './' || norm === '';
}

function isBoxGoneError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof SandboxError && err.unauthorized) return false;
  const code = (err as {code?: unknown}).code;
  if (code === 'ENOENT') return true;
  if (err instanceof SandboxError && err.status === 404) return true;
  const msg = err instanceof Error ? err.message : String(err);

  return /not found|no box\b|no such (box|sandbox)|no longer exists|sandbox.*deleted|\(404\)/i.test(
    msg,
  );
}

function isBoxStoppedError(err: unknown, provider?: CloudProvider): boolean {
  if (!err || typeof err !== 'object') return false;

  const code = (err as {code?: unknown}).code;
  if (code === 'ENOENT') return false;

  if (provider?.isBoxStoppedError?.(err)) return true;

  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH'
  )
    return true;

  const cause = (err as {cause?: unknown}).cause;

  if (cause && typeof cause === 'object') {
    const causeCode = (cause as {code?: unknown}).code;
    if (
      causeCode === 'ECONNREFUSED' ||
      causeCode === 'ECONNRESET' ||
      causeCode === 'EHOSTUNREACH'
    )
      return true;
  }

  if (err instanceof SandboxError) {
    if (err.unauthorized || err.status === 404) return false;
    if (err.status === 502 || err.status === 503 || err.status === 504)
      return true;
    if (
      err.status === 400 &&
      /stop|not[_ ]running|inactive|archived|dead|unavailable|gone|failed to resolve container ip|is the sandbox started/i.test(
        err.message,
      )
    )
      return true;
  }

  const msg = err instanceof Error ? err.message : String(err);

  return /not[_ ]running|sandbox is stopped|box .* stopped|failed to resolve container ip|is the sandbox started|ECONNREFUSED|ECONNRESET|socket hang up|fetch failed|\((502|503|504)\)|Couldn't reach the machine's shell|The machine refused the shell/i.test(
    msg,
  );
}
