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
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

import {commandEnv} from '@n8n-werk/sandbox';

import {osPlatform} from '../platform';
import {parseWslUncPath, toWslUncPath} from '../wsl/wsl';
import {getWslGitHost} from '../wsl/wsl-git-host';

const run = promisify(execFile);

/** Where the subcommand is in a list of arguments, past any leading `-c key=value` and other options. */
export function subcommandAt(args: readonly string[]): number {
  let at = 0;
  while (args[at]?.startsWith('-'))
    at += /^(-c|-C|--git-dir|--work-tree)$/.test(args[at]!) ? 2 : 1;

  return at;
}

/**
 * A sandboxed command can leave a repository inside this one, or change a submodule's, and git starts itself in there
 * to see what changed, which runs the programs that its config, hooks and filters name. So git here never looks inside
 * one: only the commit it's on counts. A setting isn't enough where there is a flag, as `.gitmodules` overrides it.
 */
const STAY_OUT: Record<string, string> = {
  status: '--ignore-submodules=dirty',
  diff: '--ignore-submodules=dirty',
  // It looks inside only to list what's still uncommitted.
  checkout: '--quiet',
};

const gitArgs = (args: readonly string[]): string[] => {
  const at = subcommandAt(args) + 1;
  const flag = STAY_OUT[args[at - 1] ?? ''];

  return [
    ...osPlatform.gitFlags,
    // A sandboxed command can make a folder look like a bare repository, with a config that names programs to run.
    '-c',
    'safe.bareRepository=explicit',
    // The user's own settings can send git into submodules too. Its autostash does as it puts the work back: `git status`
    // runs at the end, once the marks (`withoutLookingInside`) are gone from what a rebase changed.
    '-c',
    'rebase.autoStash=false',
    '-c',
    'merge.autoStash=false',
    '-c',
    'diff.ignoreSubmodules=dirty',
    '-c',
    'submodule.recurse=false',
    '-c',
    'diff.submodule=short',
    ...args.slice(0, at),
    ...(flag ? [flag] : []),
    ...args.slice(at),
  ];
};

/**
 * Prevents read-only git commands (diff, ls-files, log, rev-parse, etc.) from taking optional locks or rewriting
 * `.git/index`. Calls that opt into git's untracked cache (`core.untrackedCache=true`, i.e. `CACHED_STATUS`) are
 * allowed optional locks so git can persist the untracked cache in `.git/index` and avoid full directory walks.
 */
const gitEnv = (
  args: readonly string[],
  env?: Record<string, string>,
): NodeJS.ProcessEnv =>
  // Scrub model keys and Boxy's database URLs from the base: a repo's own git config can run programs
  // (core.fsmonitor, diff.external), and these commands run in the user's checkout. Explicit `env` overrides
  // (e.g. a token for a push) are applied on top and kept.
  args.includes('core.untrackedCache=true')
    ? osPlatform.mergeEnv(commandEnv(process.env), env)
    : osPlatform.mergeEnv(commandEnv(process.env), {
        GIT_OPTIONAL_LOCKS: '0',
        ...env,
      });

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

const inOneGitSlot = new AsyncLocalStorage<true>();

/** Runs `work` in one slot, which the git commands it runs, one after the other, share without waiting in between. */
export function withOneGitSlot<T>(work: () => Promise<T>): Promise<T> {
  return withGitSlot(() => inOneGitSlot.run(true, work));
}

export async function withGitSlot<T>(work: () => Promise<T>): Promise<T> {
  if (inOneGitSlot.getStore()) return work();
  const high = gitPriority.getStore() === 'high';
  const limit = high
    ? MAX_CONCURRENT_GIT + HIGH_PRIORITY_EXTRA
    : MAX_CONCURRENT_GIT;

  if (activeGit < limit) {
    activeGit++;
  } else {
    await new Promise<void>(resolve =>
      (high ? highGitWaiters : normalGitWaiters).push(resolve),
    );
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
  ): Promise<string>;
  /**
   * Like `git`, but stdout comes back untouched (porcelain output can start with a space), and a failure's message is
   * git's own stderr.
   */
  gitRaw(
    cwd: string,
    args: readonly string[],
    env?: Record<string, string>,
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
 * amounts of data (pull, clone) are intentionally left unbounded.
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
/** Long enough for a big fetch; one whose remote stopped answering would otherwise keep its slot for good. */
const FETCH_TIMEOUT_MS = 10 * 60_000;

export function gitTimeoutMs(args: readonly string[]): number | undefined {
  const at = subcommandAt(args);
  const name = args[at] ?? '';
  if (name === 'fetch') return FETCH_TIMEOUT_MS;

  return READONLY_GIT_CMDS.has(name) ||
    (name === 'worktree' && args[at + 1] === 'list')
    ? READONLY_GIT_TIMEOUT_MS
    : undefined;
}

/** These look inside nested repositories whatever the flags and settings say. */
const LOOKS_INSIDE = new Set([
  'add',
  'commit',
  'merge',
  'pull',
  'rebase',
  'stash',
]);

/**
 * Runs `work`, the git command `args`, with the nested repositories in the index marked as unchanged where git would
 * look inside them. `git add` then passes over them, so their new commits are staged first.
 */
async function withoutLookingInside<T>(
  cwd: string,
  args: readonly string[],
  env: Record<string, string> | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const at = subcommandAt(args);
  if (!LOOKS_INSIDE.has(args[at] ?? '')) return work();

  const git = async (...rest: string[]) => {
    const {stdout} = await run('git', gitArgs(rest), {
      cwd,
      env: gitEnv(rest, env),
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });

    return stdout;
  };

  /** The nested repositories in the index: `h` for those marked as unchanged, `H` for the others. */
  const nested = async (
    tag: 'H' | 'h',
    paths = [':/'],
    options: string[] = [],
  ) =>
    (await git(...options, 'ls-files', '-s', '-v', '-z', '--', ...paths))
      .split('\0')
      .filter(entry => entry.startsWith(`${tag} 160000 `))
      .map(entry => entry.slice(entry.indexOf('\t') + 1));

  const mark = async (flag: string, paths: string[]) => {
    // Another git process, such as an editor refreshing its status, can hold the index for a moment.
    for (const wait of [200, 600]) {
      try {
        return await git('update-index', flag, '--', ...paths);
      } catch {
        await delay(wait);
      }
    }

    return git('update-index', flag, '--', ...paths);
  };

  if (args[at] === 'add') {
    const from = args.indexOf('--');
    const paths =
      from < 0
        ? args.slice(at + 1).filter(arg => !arg.startsWith('-'))
        : args.slice(from + 1);

    const named = await nested(
      'H',
      paths.length ? paths : undefined,
      args.slice(0, at),
    );

    if (named.length) await git('update-index', '--remove', '--', ...named);
  }

  const links = await nested('H');
  if (!links.length) return work();

  await mark('--assume-unchanged', links);

  try {
    return await work();
  } finally {
    const marked = (await nested('h')).filter(link => links.includes(link));

    if (marked.length) await mark('--no-assume-unchanged', marked);
  }
}

function wslHostFor(path: string): GitHost | null {
  const wsl = parseWslUncPath(path);

  return wsl ? getWslGitHost(wsl.distro) : null;
}

export const localGit: GitHost = {
  async git(cwd, args, env = {}) {
    const wsl = wslHostFor(cwd);
    if (wsl) return wsl.git(cwd, args, env);

    return withGitSlot(async () => {
      const {stdout} = await withoutLookingInside(cwd, args, env, () =>
        run('git', gitArgs(['-C', cwd, ...args]), {
          env: gitEnv(args, env),
          maxBuffer: 256 * 1024 * 1024,
          timeout: gitTimeoutMs(args),
          windowsHide: true,
        }),
      );

      return stdout.trim();
    });
  },
  async gitRaw(cwd, args, env) {
    const wsl = wslHostFor(cwd);
    if (wsl) return wsl.gitRaw(cwd, args, env);

    return withGitSlot(async () => {
      try {
        const {stdout} = await withoutLookingInside(cwd, args, env, () =>
          run('git', gitArgs(args), {
            cwd,
            maxBuffer: 20 * 1024 * 1024,
            env: gitEnv(args, env),
            timeout: gitTimeoutMs(args),
            windowsHide: true,
          }),
        );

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
    });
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
 * the only places n8n Werk starts git, so how it's run (environment, buffers, error wording) is decided here.
 */

function wslGitExec(
  cwd: string,
  args: readonly string[],
): {cmd: string; argv: string[]; cwd?: string} {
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
      argv: ['-d', wsl.distro, '--exec', 'git', '-C', wsl.linuxPath, ...mapped],
    };
  }

  return {cmd: 'git', argv: gitArgs(args), cwd};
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
            env: gitEnv(args),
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
          env: gitEnv(args),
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
    ? ['-d', wsl.distro, '--exec', 'git', '-C', wsl.linuxPath, ...args]
    : gitArgs(['-C', cwd, ...args]);

  return withGitSlot(
    () =>
      new Promise(done =>
        execFile(
          cmd,
          argv,
          {timeout: timeoutMs, env: gitEnv(args), windowsHide: true},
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
