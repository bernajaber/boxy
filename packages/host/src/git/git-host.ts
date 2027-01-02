import {AsyncLocalStorage} from 'node:async_hooks';
import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, posix} from 'node:path';
import {promisify} from 'node:util';

import {commandEnv, killTree} from '@n8n-werk/sandbox';

import {osPlatform} from '../platform';
import {parseWslUncPath, toWslUncPath, wslLocaleGitArgs} from '../wsl/wsl';
import {getWslGitHost} from '../wsl/wsl-git-host';

const run = promisify(execFile);

/**
 * Runs `git` with a real deadline that kills the entire child process tree (`git` + `ssh`/`uploadpack`/helpers)
 * on timeout so a stalled fetch cannot leave orphan children running after its budget expires.
 */
function runGitCommand(
  args: readonly string[],
  opts: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    maxBuffer: number;
    timeout?: number;
  },
): Promise<{stdout: string; stderr: string}> {
  if (opts.timeout === undefined) {
    return run('git', args, {
      cwd: opts.cwd,
      env: opts.env,
      maxBuffer: opts.maxBuffer,
      windowsHide: true,
    });
  }

  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let timedOut = false;
    let overflowed = false;
    let settled = false;
    let killEscalation: ReturnType<typeof setTimeout> | undefined;

    const killAll = () => {
      killTree(child, 'SIGTERM');
      killEscalation = setTimeout(() => killTree(child), 500);
      killEscalation.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killAll();
    }, opts.timeout);

    timer.unref();

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (err) reject(err);
      else resolve({stdout, stderr});
    };

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      outBytes += Buffer.byteLength(chunk);

      if (outBytes > opts.maxBuffer) {
        overflowed = true;
        killAll();

        return;
      }

      stdout += chunk;
    });

    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', err => finish(err));

    child.on('close', (code, signal) => {
      if (!timedOut && !overflowed && code === 0) {
        finish();

        return;
      }

      const err = new Error(
        timedOut
          ? `git ${args.slice(0, 2).join(' ')} timed out after ${opts.timeout}ms`
          : overflowed
            ? `git ${args.slice(0, 2).join(' ')} stdout maxBuffer exceeded`
            : stderr.trim() ||
              stdout.trim() ||
              `git exited with ${code ?? signal ?? 'unknown'}`,
      ) as Error & {
        code?: number | null;
        signal?: string | null;
        stdout?: string;
        stderr?: string;
      };

      err.code = code;
      err.signal = signal;
      err.stdout = stdout;
      err.stderr = stderr;
      finish(err);
    });
  });
}

const gitArgs = (args: readonly string[]): string[] => [
  ...osPlatform.gitFlags,
  // A sandboxed command can make a folder look like a bare repository, with a config that names programs to run.
  '-c',
  'safe.bareRepository=explicit',
  ...args,
];

/**
 * Prevents read-only git commands (diff, ls-files, log, rev-parse, etc.) from taking optional locks or rewriting
 * `.git/index`. Calls that opt into git's untracked cache (`core.untrackedCache=true`, i.e. `CACHED_STATUS`) are
 * allowed optional locks so git can persist the untracked cache in `.git/index` and avoid full directory walks.
 */
const gitEnv = (
  args: readonly string[],
  env?: Record<string, string>,
): NodeJS.ProcessEnv => {
  // Scrub model keys and Boxy's database URLs from the base: a repo's own git config can run programs
  // (core.fsmonitor, diff.external), and these commands run in the user's checkout. Explicit `env` overrides
  // (e.g. a token for a push) are applied on top and kept.
  const base = commandEnv(process.env);
  // Pin git's messages to English so internal parsers (revListCount, isRefLockError, reflogBase) stay
  // locale-independent, while preserving UTF-8 LC_CTYPE for accented paths. Unset LC_ALL because it
  // overrides LC_MESSAGES; promote its value to LC_CTYPE first when present.
  const lcAll = base[osPlatform.envKey(base, 'LC_ALL')];

  return osPlatform.mergeEnv(base, {
    ...(lcAll ? {LC_CTYPE: lcAll} : {}),
    LC_ALL: undefined,
    LC_MESSAGES: 'C',
    LANGUAGE: 'C',
    ...(args.includes('core.untrackedCache=true')
      ? {}
      : {GIT_OPTIONAL_LOCKS: '0'}),
    ...env,
  });
};

/** Caps concurrent local `git` child processes so a multi-hook refresh burst cannot saturate CPU/I/O on large repos. */
export const MAX_CONCURRENT_GIT = 8;
/** Extra slots reserved for user-initiated git operations so background status/commit polling cannot starve them. */
const HIGH_PRIORITY_EXTRA = 2;
const gitPriority = new AsyncLocalStorage<'high' | 'normal'>();

/** Runs `work` with interactive git priority (reserved slots + queued ahead of background git calls). */
export function withGitPriority<T>(
  priority: 'high' | 'normal',
  work: () => Promise<T>,
): Promise<T> {
  return gitPriority.run(priority, work);
}

let activeGit = 0;
const highGitWaiters: (() => void)[] = [];
const normalGitWaiters: (() => void)[] = [];

export async function withGitSlot<T>(
  work: () => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  const high = gitPriority.getStore() === 'high';
  const limit = high
    ? MAX_CONCURRENT_GIT + HIGH_PRIORITY_EXTRA
    : MAX_CONCURRENT_GIT;

  if (activeGit < limit) {
    activeGit++;
  } else {
    const queue = high ? highGitWaiters : normalGitWaiters;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const waiter = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };

      queue.push(waiter);

      if (
        timeoutMs !== undefined &&
        Number.isFinite(timeoutMs) &&
        timeoutMs > 0
      ) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const idx = queue.indexOf(waiter);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new Error(`Git slot wait timed out after ${timeoutMs}ms.`));
        }, timeoutMs);

        timer.unref();
      }
    });
  }

  try {
    return await work();
  } finally {
    // High-priority waiters can take any freed slot; normal waiters only take slots within MAX_CONCURRENT_GIT.
    const next =
      highGitWaiters.shift() ??
      (activeGit <= MAX_CONCURRENT_GIT ? normalGitWaiters.shift() : undefined);

    if (next) {
      // Hand the slot directly to the next waiter without decrementing `activeGit`, so a synchronous
      // caller arriving in the microtask gap cannot steal the slot and exceed the cap.
      next();
    } else {
      activeGit--;
    }
  }
}

/**
 * The machine a repository lives on, as far as snapshots, turn diffs and rebuilds need it: git, file sizes and scratch
 * files. The laptop's is `localGit`; a cloud sandbox supplies its own, so the same code snapshots and rebuilds there.
 */
export interface GitHost {
  /** Runs git in `cwd` and returns its trimmed stdout; rejects when git exits non-zero. */
  git(
    cwd: string,
    args: readonly string[],
    env?: Record<string, string>,
    options?: {timeoutMs?: number},
  ): Promise<string>;
  /**
   * Like `git`, but stdout comes back untouched (porcelain output can start with a space), and a failure's message is
   * git's own stderr.
   */
  gitRaw(
    cwd: string,
    args: readonly string[],
    env?: Record<string, string>,
    options?: {timeoutMs?: number},
  ): Promise<string>;
  exists(abs: string): Promise<boolean>;
  /** The path with symlinks resolved, or the path itself when it can't be. */
  realpath(abs: string): Promise<string>;
  mkdir(abs: string): Promise<void>;
  /** A file's text, as UTF-8. */
  readFile(abs: string): Promise<string>;
  /** The size in bytes of a file, or undefined when nothing is there. */
  size(abs: string): Promise<number | undefined>;
  /** A path for a scratch file that nothing else uses, scoped to `forDir` when given. */
  tempPath(forDir?: string): string;
  writeFile(abs: string, data: string): Promise<void>;
  /** Copies a file byte for byte, making the folders it goes in; one already at `to` is left alone. */
  copyFile(from: string, to: string): Promise<void>;
  remove(abs: string): Promise<void>;
}

/**
 * Short read-only git subcommands that are safe to bound with a timeout.
 * Commands that run user hooks (commit, push, rebase, merge, checkout) or transfer large
 * amounts of data (fetch, pull, clone) are intentionally left unbounded.
 */
const READONLY_GIT_CMDS = new Set([
  'status',
  'rev-parse',
  'symbolic-ref',
  'show-ref',
  'for-each-ref',
  'diff',
  'diff-index',
  'diff-tree',
  'log',
  'show',
  'ls-files',
  'ls-tree',
  'branch',
  'tag',
  'config',
  'merge-base',
  'rev-list',
  'cat-file',
  'check-ignore',
  'remote',
  'describe',
  'shortlog',
]);

const READONLY_GIT_TIMEOUT_MS = 60_000;

export function gitTimeoutMs(args: readonly string[]): number | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;

    if (a === '-c' || a === '-C' || a === '--git-dir' || a === '--work-tree') {
      i++;
      continue;
    }

    if (!a.startsWith('-')) {
      if (a === 'worktree') {
        return args[i + 1] === 'list' ? READONLY_GIT_TIMEOUT_MS : undefined;
      }

      return READONLY_GIT_CMDS.has(a) ? READONLY_GIT_TIMEOUT_MS : undefined;
    }
  }

  return undefined;
}

function wslHostFor(path: string): GitHost | null {
  const wsl = parseWslUncPath(path);

  return wsl ? getWslGitHost(wsl.distro) : null;
}

export const localGit: GitHost = {
  async git(cwd, args, env = {}, options) {
    const wsl = wslHostFor(cwd);
    if (wsl) return wsl.git(cwd, args, env, options);

    const deadline = options?.timeoutMs ?? gitTimeoutMs(args);
    const startedAt = Date.now();

    return withGitSlot(async () => {
      const remaining =
        deadline !== undefined
          ? Math.max(1, deadline - (Date.now() - startedAt))
          : undefined;

      const {stdout} = await runGitCommand(gitArgs(['-C', cwd, ...args]), {
        env: gitEnv(args, env),
        maxBuffer: 256 * 1024 * 1024,
        timeout: remaining,
      });

      return stdout.trim();
    }, options?.timeoutMs);
  },
  async gitRaw(cwd, args, env, options) {
    const wsl = wslHostFor(cwd);
    if (wsl) return wsl.gitRaw(cwd, args, env, options);

    const deadline = options?.timeoutMs ?? gitTimeoutMs(args);
    const startedAt = Date.now();

    return withGitSlot(async () => {
      try {
        const remaining =
          deadline !== undefined
            ? Math.max(1, deadline - (Date.now() - startedAt))
            : undefined;

        const {stdout} = await runGitCommand(gitArgs(args), {
          cwd,
          maxBuffer: 20 * 1024 * 1024,
          env: gitEnv(args, env),
          timeout: remaining,
        });

        return stdout;
      } catch (err) {
        const e = err as {
          stderr?: string;
          stdout?: string;
          code?: number | string;
          signal?: string;
        };

        // Some git failures print nothing, so say which command failed and how rather than repeating Node's own wording.
        const how = e.signal
          ? `was stopped by ${e.signal}`
          : `failed (exit ${e.code ?? 'unknown'})`;

        throw new Error(
          e.stderr?.trim() ||
            e.stdout?.trim() ||
            `git ${args.slice(0, 2).join(' ')} ${how} without saying why.`,
        );
      }
    }, options?.timeoutMs);
  },
  exists: async abs => {
    const wsl = wslHostFor(abs);

    return wsl ? wsl.exists(abs) : existsSync(abs);
  },
  async realpath(abs) {
    const wsl = wslHostFor(abs);
    if (wsl) return wsl.realpath(abs);

    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  },
  async mkdir(abs) {
    const wsl = wslHostFor(abs);
    if (wsl) return wsl.mkdir(abs);
    mkdirSync(abs, {recursive: true});
  },
  readFile: async abs => {
    const wsl = wslHostFor(abs);

    return wsl ? wsl.readFile(abs) : readFileSync(abs, 'utf8');
  },
  async size(abs) {
    const wsl = wslHostFor(abs);
    if (wsl) return wsl.size(abs);

    try {
      return statSync(abs).size;
    } catch {
      return undefined;
    }
  },
  tempPath: forDir => {
    const wsl = forDir ? parseWslUncPath(forDir) : null;

    return wsl
      ? toWslUncPath(wsl.distro, posix.join('/tmp', `n8n-werk-${randomUUID()}`))
      : join(tmpdir(), `n8n-werk-${randomUUID()}`);
  },
  async writeFile(abs, data) {
    const wsl = wslHostFor(abs);
    if (wsl) return wsl.writeFile(abs, data);
    mkdirSync(dirname(abs), {recursive: true});
    writeFileSync(abs, data);
  },
  async copyFile(from, to) {
    const wsl = wslHostFor(to) ?? wslHostFor(from);
    if (wsl) return wsl.copyFile(from, to);
    mkdirSync(dirname(to), {recursive: true});

    try {
      copyFileSync(from, to, constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  },
  async remove(abs) {
    const wsl = wslHostFor(abs);
    if (wsl) return wsl.remove(abs);
    osPlatform.rmSync(abs, {recursive: true, force: true});
  },
};

/*
 * The few git calls GitHost's string-in, string-out shape can't carry, all on this computer. With localGit they are
 * the only places Boxy starts git, so how it's run (environment, buffers, error wording) is decided here.
 */

/**
 * Environment for Windows `wsl.exe` git launchers: scrubs secrets and sets `GIT_OPTIONAL_LOCKS=0` when
 * appropriate, while leaving `LC_ALL`/`LC_CTYPE`/`LC_MESSAGES`/`LANGUAGE` untouched so `WSLENV` forwarding
 * reaches the in-distro `wslLocaleGitArgs` wrapper intact.
 */
export function wslHostEnv(
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const base = commandEnv(baseEnv);

  return args.includes('core.untrackedCache=true')
    ? osPlatform.mergeEnv(base)
    : osPlatform.mergeEnv(base, {GIT_OPTIONAL_LOCKS: '0'});
}

function wslGitExec(
  cwd: string,
  args: readonly string[],
): {cmd: string; argv: string[]; cwd?: string; wsl: boolean} {
  const wsl = process.platform === 'win32' ? parseWslUncPath(cwd) : null;

  if (wsl) {
    const mapped = args.map(a => {
      const u = parseWslUncPath(a);

      return u && u.distro.toLowerCase() === wsl.distro.toLowerCase()
        ? u.linuxPath
        : a;
    });

    return {
      cmd: 'wsl.exe',
      argv: [
        '-d',
        wsl.distro,
        '--exec',
        ...wslLocaleGitArgs(['-C', wsl.linuxPath, ...mapped]),
      ],
      wsl: true,
    };
  }

  return {cmd: 'git', argv: gitArgs(args), cwd, wsl: false};
}

/** git's stdout as bytes, for binary output such as bundles and binary diffs. Fails with git's stderr. */
export function localGitBuffer(
  cwd: string,
  args: readonly string[],
): Promise<Buffer> {
  const spec = wslGitExec(cwd, args);

  return withGitSlot(
    () =>
      new Promise((resolve, reject) =>
        execFile(
          spec.cmd,
          spec.argv,
          {
            ...(spec.cwd ? {cwd: spec.cwd} : {}),
            encoding: 'buffer',
            maxBuffer: 512 * 1024 * 1024,
            env: spec.wsl ? wslHostEnv(args) : gitEnv(args),
            windowsHide: true,
          },
          (err, stdout, stderr) =>
            err
              ? reject(new Error(stderr.toString().trim() || err.message))
              : resolve(stdout),
        ),
      ),
  );
}

/** git with `input` on its stdin, e.g. `cat-file --batch`; resolves with its stdout as bytes once it exits cleanly. */
export function localGitWithInput(
  cwd: string,
  args: readonly string[],
  input: string,
): Promise<Buffer> {
  const spec = wslGitExec(cwd, args);

  return withGitSlot(
    () =>
      new Promise((resolve, reject) => {
        const child = spawn(spec.cmd, spec.argv, {
          ...(spec.cwd ? {cwd: spec.cwd} : {}),
          env: spec.wsl ? wslHostEnv(args) : gitEnv(args),
          windowsHide: true,
        });

        const chunks: Buffer[] = [];

        child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
        // Outside a repository git exits before reading its input; the exit code reports that, not the broken pipe.
        child.stdin.on('error', () => {});
        child.on('error', reject);
        child.on('close', code =>
          code === 0
            ? resolve(Buffer.concat(chunks))
            : reject(new Error(`git ${args[0]} exited with ${code}`)),
        );

        child.stdin.end(input);
      }),
  );
}

/**
 * git run for its exit code as well as its output, for commands where a non-zero exit is an answer (git grep's 1 is
 * "no match"). `code` is null when git couldn't be run or didn't finish in time.
 */
export function localGitProbe(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{code: number | null; stdout: string}> {
  const wsl = process.platform === 'win32' ? parseWslUncPath(cwd) : null;
  const cmd = wsl ? 'wsl.exe' : 'git';
  const argv = wsl
    ? [
        '-d',
        wsl.distro,
        '--exec',
        ...wslLocaleGitArgs(['-C', wsl.linuxPath, ...args]),
      ]
    : gitArgs(['-C', cwd, ...args]);

  return withGitSlot(
    () =>
      new Promise(done =>
        execFile(
          cmd,
          argv,
          {
            timeout: timeoutMs,
            env: wsl ? wslHostEnv(args) : gitEnv(args),
            windowsHide: true,
          },
          (error, stdout) => {
            if (!error) return done({code: 0, stdout});
            const code = typeof error.code === 'number' ? error.code : null;

            done({code: error.killed ? null : code, stdout});
          },
        ),
      ),
  );
}

export async function tryGit(
  host: GitHost,
  cwd: string,
  args: readonly string[],
): Promise<string | null> {
  try {
    return await host.git(cwd, args);
  } catch {
    return null;
  }
}
