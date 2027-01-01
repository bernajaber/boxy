import {execFile, spawn} from 'node:child_process';
import {
  constants,
  existsSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {mkdir, readdir, readFile, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {LINUX_HELP, spawnBubblewrap} from './bubblewrap.ts';
import {CappedBuffer} from './capped-buffer.ts';
import {commandEnv} from './env.ts';
import {killTree} from './kill-tree.ts';
import {
  CATALOG_LOAD_TIMEOUT_MS,
  extractInlineLocaleDiscovery,
  loadLocalizedDenialCatalogBounded,
  type LocalizedDenialCatalog,
  matchesProtectedGitConfigLock,
} from './localized-errno.ts';
import {
  type NetworkMode,
  privateRules,
  SEATBELT_BIN,
  seatbeltArgs,
  seatbeltAvailable,
} from './seatbelt.ts';
import type {
  DirEntry,
  ExecOptions,
  ExecResult,
  FileStat,
  LocalSandboxOptions,
  Location,
  Mount,
  Platform,
  RunOptions,
  RunResult,
  Sandbox,
} from './types.ts';
import {
  spawnWindowsSandbox,
  windowsSandboxAvailable,
} from './windows-sandbox.ts';
import {prepareWindowsShellCommand} from './windows-shell.ts';

/**
 * Agents write commands for bash. zsh drops a whole command when one of its globs matches nothing (an unquoted
 * `--include=*.ts`), and reads startup files that may replace PATH (nix-darwin's /etc/zshenv does). When they lose a
 * folder of the app's PATH (`:|` lists those not in `path`), it goes back in front. It comes through a variable, not in
 * the command, so that `pkill -f` and `ps` don't find program names in every shell.
 */
const ZSH_START =
  'setopt no_nomatch; (( ${#${(s.:.)WERK_APP_PATH}:|path} )) && PATH="$WERK_APP_PATH:$PATH"; unset WERK_APP_PATH; ';

/** What `sandbox-exec` says in place of the error that starting a program that isn't there gives without it. */
const NOT_INSTALLED = /^sandbox-exec: execvp\(\) of .* failed: No such file/;

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT = 64 * 1024;

/**
 * A command can swap a folder for a link after a path was checked. macOS can refuse a path with a link anywhere in it
 * (O_NOFOLLOW_ANY, which Node has no name for).
 */
const WRITE_FLAGS =
  process.platform === 'darwin'
    ? constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | 0x20000000
    : 'w';

export class LocalSandbox implements Sandbox {
  /** Read live on every call, so `retarget` moves everything that uses the sandbox at once. */
  mounts: readonly Mount[];
  readonly description: string;
  readonly platform: Platform;
  private readonly backend: 'seatbelt' | 'bubblewrap' | 'windows' | 'none';
  readonly canEscalate: boolean;
  readonly longRunning = true;
  private readonly network: NetworkMode;
  private readonly maxOutputBytes: number;
  /** Folders outside the mounts the user allowed, absolute and symlink-resolved. */
  private readonly allowed = new Set<string>();
  /** Extra folders mounted read-only inside the Linux sandbox. */
  private readonly readOnly: readonly string[];
  private readonly privatePaths: readonly string[];
  /** Host-created outputs for this sandbox only, never the shared temp directory. */
  readonly toolOutputFiles?: Set<string>;
  /** Folders a retarget moved away from, each with the folder that took its place. */
  private moved: {from: string; to: string}[] = [];

  constructor(opts: LocalSandboxOptions) {
    const mounts =
      opts.mounts ??
      (opts.root
        ? [{name: path.basename(path.resolve(opts.root)), path: opts.root}]
        : []);

    this.mounts = checkMounts(mounts);

    const net = opts.allowNetwork ?? 'off';
    this.network = typeof net === 'boolean' ? (net ? 'full' : 'off') : net;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

    const isolation = opts.isolation ?? 'auto';

    const isWslMount =
      process.platform === 'win32' &&
      Boolean(parseWslUnc(this.mounts[0]?.path));

    if (isolation === 'seatbelt' && !seatbeltAvailable()) {
      throw new Error(
        'Seatbelt isolation requested but sandbox-exec is not available',
      );
    }

    if (isolation === 'windows' && !windowsSandboxAvailable()) {
      throw new Error(
        'Windows sandbox isolation requested but helper/csc.exe is not available',
      );
    }

    if (isolation === 'none') this.backend = 'none';
    else if (isolation === 'bubblewrap') this.backend = 'bubblewrap';
    else if (isolation === 'windows') this.backend = 'windows';
    else if (seatbeltAvailable()) this.backend = 'seatbelt';
    else if (!isWslMount && windowsSandboxAvailable()) this.backend = 'windows';
    else this.backend = 'none';
    this.canEscalate = this.backend !== 'none';
    this.readOnly = (opts.readOnly ?? []).map(resolveRealPath);
    this.privatePaths = opts.privatePaths ?? [];

    this.platform = {
      os: isWslMount ? 'linux' : process.platform,
      release: os.release(),
      shell: isWslMount
        ? '/bin/sh'
        : process.platform === 'win32'
          ? 'cmd.exe'
          : this.backend === 'bubblewrap'
            ? '/bin/bash'
            : (process.env.SHELL ?? '/bin/sh'),
    };

    if (this.backend === 'bubblewrap') {
      this.toolOutputFiles = opts.toolOutputFiles ?? new Set();
      const network = {
        full: 'allowed',
        git: 'blocked (Git-only filtering unavailable)',
        off: 'blocked',
      }[this.network];

      this.description = `Linux Bubblewrap required: workspace and approved folders writable (except .git), private home and temp dirs, network ${network}`;
    } else if (this.backend === 'seatbelt') {
      this.description = `macOS seatbelt: writes limited to workspace (except git config and hooks) and temp dirs, network ${{off: 'blocked', git: 'limited to SSH, HTTP(S) and git ports', full: 'allowed'}[this.network]}`;
    } else if (this.backend === 'windows') {
      this.description =
        'Windows restricted sandbox: privileges dropped, job-object process containment, low-integrity read-only mode (writable mode does not isolate filesystem or network)';
    } else {
      this.description =
        "no OS isolation: commands run with your user's full permissions";
    }
  }

  /**
   * Points the sandbox at other folders, e.g. a worktree of the same repository, without rebuilding it. Everything
   * checked first: a bad list changes nothing. Commands already running keep the folder they started in.
   */
  retarget(mounts: readonly Mount[], opts: {unrelated?: boolean} = {}): void {
    const next = checkMounts(mounts);
    // Paths the agent already holds into the old folders would otherwise count as "outside the workspace", and an
    // approval would let them write the checkout the thread just left. They're refused, naming the new path. Another
    // project's folders aren't copies of these, whatever their names.
    const moved = (opts.unrelated ? [] : this.mounts)
      .map(m => ({from: m.path, to: next.find(n => n.name === m.name)?.path}))
      .filter(
        (m): m is {from: string; to: string} => !!m.to && m.to !== m.from,
      );

    this.moved = [
      ...this.moved.filter(m => !next.some(n => n.path === m.from)),
      ...moved,
    ];

    this.mounts = next;
  }

  resolve(workspacePath: string): string {
    if (this.mounts.length > 1 && isRootPath(workspacePath)) {
      throw new Error(
        `The workspace root only holds folders. Start the path with one of: ${this.folderList()}`,
      );
    }

    return this.locateOne(workspacePath).abs;
  }

  locate(workspacePath: string): Location[] {
    if (this.mounts.length > 1 && isRootPath(workspacePath))
      return this.mounts.map(mount => ({mount, abs: mount.path}));

    return [this.locateOne(workspacePath)];
  }

  async readFile(workspacePath: string): Promise<string> {
    return readFile(this.resolve(workspacePath), 'utf8');
  }

  async readBytes(workspacePath: string): Promise<Uint8Array> {
    return readFile(this.resolve(workspacePath));
  }

  async writeFile(workspacePath: string, data: string): Promise<void> {
    const {mount, abs} = this.locateOne(workspacePath);

    // This runs outside the OS sandbox, which keeps commands from choosing what git runs.
    if (
      this.canEscalate &&
      /(^|[\\/])\.git([\\/]|$)/i.test(path.relative(mount.path, abs))
    )
      throw new Error(
        `File tools can't write in .git: ${workspacePath}. Use a git command.`,
      );

    await mkdir(path.dirname(abs), {recursive: true});
    await writeFile(abs, data, {encoding: 'utf8', flag: WRITE_FLAGS});
  }

  run(
    file: string,
    args: readonly string[],
    opts: RunOptions,
  ): Promise<RunResult> {
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(abortError(signal));

    // A search gives back what is in the files, also of a link when the user's ripgrep settings say to follow it.
    const wrapped = this.backend === 'seatbelt' && this.privatePaths.length > 0;

    if (wrapped) {
      const rules = ['(version 1)', '(allow default)'];
      rules.push(...privateRules(this.privatePaths));
      args = ['-p', rules.join('\n'), file, ...args];
      file = SEATBELT_BIN;
    }

    return new Promise((resolve, reject) => {
      // Abort is handled here rather than via execFile's `signal` option: when the binary is missing (ENOENT),
      // Node's abort path kills pid 0 and sends SIGTERM to this process's whole group, ending the turn.
      const child = execFile(
        file,
        [...args],
        {
          cwd: opts.cwd,
          timeout: opts.timeoutMs,
          maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
          encoding: 'utf8',
          // Same scrubbed env as `exec`: a repo's git config can run programs (fsmonitor, diff.external), so keep
          // model keys and Boxy's database URLs out of their environment too.
          env: commandEnv(process.env),
        },
        (err, stdout, stderr) => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted)
            return reject(Object.assign(abortError(signal), {stderr}));
          if (!err) return resolve({exitCode: 0, stdout, stderr});
          const code = (err as {code?: unknown}).code;
          if (wrapped && NOT_INSTALLED.test(stderr))
            return reject(Object.assign(err, {code: 'ENOENT', stderr}));
          if (typeof code === 'number')
            return resolve({exitCode: code, stdout, stderr});
          reject(Object.assign(err, {stderr}));
        },
      );

      function onAbort() {
        if (child.pid !== undefined && child.exitCode === null) child.kill();
      }

      signal?.addEventListener('abort', onAbort, {once: true});
    });
  }

  async readDir(abs: string): Promise<DirEntry[]> {
    const entries = await readdir(abs, {withFileTypes: true});

    return entries.map(e => ({name: e.name, dir: e.isDirectory()}));
  }

  async stat(abs: string): Promise<FileStat | undefined> {
    return stat(abs).then(
      s => ({size: s.size, mtimeMs: s.mtimeMs}),
      () => undefined,
    );
  }

  async readAbsolute(abs: string): Promise<string> {
    this.refusePrivate(abs);

    return readFile(abs, 'utf8');
  }

  private refusePrivate(abs: string): void {
    if (isPrivate(abs, this.privatePaths))
      throw new Error(
        `Boxy keeps its own keys and data in ${abs}, so tools can't open it.`,
      );
  }

  outsideFolder(workspacePath: string): string | undefined {
    let target: {real: string; candidates: readonly Mount[]};

    try {
      target = this.target(workspacePath);
    } catch {
      // Paths that are wrong for other reasons fail with their own error when the tool runs.
      return undefined;
    }

    if (
      target.candidates.some(m => inside(m.path, target.real)) ||
      this.allowedMount(target.real)
    )
      return undefined;

    return folderFor(target.real);
  }

  allowFolder(dir: string): void {
    this.allowed.add(resolveRealPath(dir));
  }

  private allowedMount(real: string): Mount | undefined {
    for (const dir of this.allowed)
      if (inside(dir, real)) return {name: dir, path: dir};

    return undefined;
  }

  private locateOne(workspacePath: string): Location {
    const {real, candidates} = this.target(workspacePath);
    const mount =
      candidates.find(m => inside(m.path, real)) ?? this.allowedMount(real);

    if (!mount)
      throw new Error(`Path is outside the workspace: ${workspacePath}`);

    return {mount, abs: real};
  }

  /** Where a workspace path points, symlinks resolved, and the mounts it may be in. */
  private target(workspacePath: string): {
    real: string;
    candidates: readonly Mount[];
  } {
    workspacePath = expandHome(workspacePath);
    let abs: string;
    let candidates: readonly Mount[];

    if (this.mounts.length === 1) {
      candidates = this.mounts;
      abs = path.resolve(this.mounts[0]!.path, workspacePath);
    } else if (path.isAbsolute(workspacePath)) {
      candidates = this.mounts;
      abs = path.resolve(workspacePath);
    } else {
      const norm = path.normalize(workspacePath);
      const cut = norm.indexOf(path.sep);
      const head = cut === -1 ? norm : norm.slice(0, cut);
      const mount = this.mounts.find(m => m.name === head);
      if (head === '..')
        throw new Error(`Path is outside the workspace: ${workspacePath}`);
      if (!mount)
        throw new Error(
          `Path must start with a workspace folder (${this.folderList()}): ${workspacePath}`,
        );
      candidates = [mount];
      abs = path.resolve(mount.path, cut === -1 ? '.' : norm.slice(cut + 1));
    }

    const real = followLinks(abs);
    this.refusePrivate(real);

    const left = this.moved.find(
      m => inside(m.from, real) && !this.mounts.some(n => inside(n.path, real)),
    );

    if (left)
      throw new Error(
        `This thread moved out of ${left.from}. Use ${path.join(left.to, path.relative(left.from, real))} instead.`,
      );

    return {real, candidates};
  }

  private folderList(): string {
    return this.mounts.map(m => `${m.name}/`).join(', ');
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    if (opts.signal?.aborted) throw abortError(opts.signal);
    const sandboxed = this.canEscalate && !opts.unsandboxed;
    const cwd =
      opts.cwd === undefined ? this.mounts[0]!.path : this.resolve(opts.cwd);

    const linux = sandboxed && this.backend === 'bubblewrap';
    const winSandboxed = sandboxed && this.backend === 'windows';
    const wsl = process.platform === 'win32' ? parseWslUnc(cwd) : null;

    if (wsl && winSandboxed) {
      throw new Error(
        'Cannot run sandboxed commands in a WSL folder while the Windows sandbox is active: WSL execution runs outside the Windows restricted token and job object. Approve running this command unsandboxed to continue.',
      );
    }

    const child = linux
      ? spawnBubblewrap(
          command,
          {
            mounts: this.mounts.map(m => m.path),
            allowed: [...this.allowed],
            noWrites: opts.readOnly,
            readOnly: this.readOnly,
            readOnlyFiles: [...(this.toolOutputFiles ?? [])],
          },
          cwd,
          this.network,
        )
      : wsl
        ? spawn(
            'wsl.exe',
            [
              '-d',
              wsl.distro,
              '--cd',
              wsl.linuxPath,
              '--exec',
              'sh',
              '-lc',
              command,
            ],
            {
              env: commandEnv(process.env),
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            },
          )
        : winSandboxed
          ? spawnWindowsSandbox(command, {
              cwd,
              env: commandEnv(process.env),
              readOnlyMounts: false,
            })
          : (() => {
              if (process.platform === 'win32') {
                const prepared = prepareWindowsShellCommand(command);
                const proc = spawn(prepared.command, prepared.args, {
                  cwd,
                  env: commandEnv(process.env),
                  stdio: ['ignore', 'pipe', 'pipe'],
                  detached: false,
                  windowsHide: true,
                  windowsVerbatimArguments: true,
                });

                proc.once('close', prepared.cleanup);
                proc.once('error', prepared.cleanup);

                return proc;
              }

              const [file, args, env] = this.buildCommand(
                command,
                sandboxed && this.backend === 'seatbelt',
                opts.readOnly,
              );

              return spawn(file, args, {
                cwd,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
                detached: true,
                windowsHide: true,
              });
            })();

    const output = new CappedBuffer(this.maxOutputBytes);
    let timedOut = false;

    const kill = () => killTree(child);
    const limit = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer =
      limit > 0
        ? setTimeout(() => {
            timedOut = true;
            kill();
          }, limit)
        : undefined;

    opts.signal?.addEventListener('abort', kill, {once: true});

    const onData = (text: string) => {
      output.append(text);
      opts.onChunk?.(text);
    };

    child.stdout?.setEncoding('utf8').on('data', onData);
    child.stderr?.setEncoding('utf8').on('data', onData);

    return new Promise((resolve, reject) => {
      child.on('error', err => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', kill);
        reject(err);
      });

      child.on('close', (code, signal) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', kill);
        const raw = output.toString();
        const text =
          linux && code !== 0 && raw.startsWith('bwrap:')
            ? LINUX_HELP + '\n' + raw
            : raw;

        const finish = (sandboxDenied: boolean) => {
          resolve({
            exitCode: code,
            output: text,
            timedOut,
            truncated: output.truncated,
            ...(sandboxDenied && {sandboxDenied: true}),
          });
        };

        if (!sandboxed || timedOut || code === 0) {
          finish(false);

          return;
        }

        if (
          isSandboxDenied(code, signal, text) ||
          (linux &&
            (isLinuxSandboxDeniedOutput(text) ||
              (!text && runsGitStash(command))))
        ) {
          finish(true);

          return;
        }

        if (!text) {
          finish(false);

          return;
        }

        void loadLocalizedDenialCatalogBounded(
          CATALOG_LOAD_TIMEOUT_MS,
          extractInlineLocaleDiscovery(command),
        )
          .then(catalog =>
            finish(
              isSandboxDenied(code, signal, text, catalog) ||
                (linux && isLinuxSandboxDeniedOutput(text, catalog)),
            ),
          )
          .catch(() => finish(false));
      });
    });
  }

  private buildCommand(
    command: string,
    sandboxed: boolean,
    readOnly?: boolean,
  ): [string, string[], NodeJS.ProcessEnv] {
    const env = commandEnv(process.env);

    if (process.platform === 'win32') {
      return [
        process.env.ComSpec ?? 'cmd.exe',
        ['/d', '/s', '/c', `"${command}"`],
        env,
      ];
    }

    const shell =
      process.env.SHELL && existsSync(process.env.SHELL)
        ? process.env.SHELL
        : '/bin/sh';

    if (path.basename(shell) === 'zsh') {
      command = ZSH_START + command;
      env.WERK_APP_PATH = env.PATH;
    }

    if (!sandboxed) return [shell, ['-c', command], env];

    return [
      SEATBELT_BIN,
      seatbeltArgs(
        shell,
        command,
        [...this.mounts, ...[...this.allowed].map(d => ({name: d, path: d}))],
        this.network,
        readOnly,
        this.privatePaths,
      ),
      env,
    ];
  }
}

/** How a write or nested-sandbox restriction refused by Seatbelt shows up in a command's output (git's own words too). */
const DENIED =
  /operation not permitted|\bEPERM\b|read-only file system|\bEROFS\b|sandbox-exec|sandbox_init|could not lock config file (?:['"`]?[^'"`\r\n]*[/\\])?\.git[/\\](?:config(?:\.worktree)?|worktrees[/\\][^/\\]+[/\\]config\.worktree)(?:['"`]?)\s*(?:$|\r?\n)|cannot apply sandbox|deny\(\d+\)|Bootstrap look up|kCGErrorFailure|mach_port|Seatbelt/im;

const LINUX_DENIED =
  /Permission denied|EACCES|Network is unreachable|Device or resource busy|EBUSY/i;

/** Signals commonly raised when Chromium/Electron or another nested sandbox crashes inside macOS Seatbelt. */
const NESTED_SANDBOX_SIGNALS = new Set<NodeJS.Signals>(['SIGTRAP', 'SIGABRT']);

function matchesAnyLocalized(
  lowerOutput: string,
  phrases: readonly string[],
): boolean {
  return phrases.some(phrase => lowerOutput.includes(phrase));
}

export function isLinuxSandboxDeniedOutput(
  output: string,
  catalog?: LocalizedDenialCatalog,
): boolean {
  if (LINUX_DENIED.test(output)) return true;
  if (!output || !catalog || catalog.linux.length === 0) return false;

  return matchesAnyLocalized(output.toLowerCase(), catalog.linux);
}

/** Older versions of `git stash` say nothing when they can't write. A listing, or a search for the word, writes nothing. */
function runsGitStash(command: string): boolean {
  return command.split(/[|;&\n]/).some(part => {
    const words = part.split(/\s+/);
    const next = words[words.indexOf('stash') + 1] ?? '';

    return (
      words.includes('git') &&
      words.includes('stash') &&
      !words.includes('grep') &&
      !['list', 'show'].includes(next)
    );
  });
}

export function isSandboxDenied(
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  output: string,
  catalog?: LocalizedDenialCatalog,
): boolean {
  if (exitCode === 0) return false;
  if (DENIED.test(output)) return true;

  if (
    output &&
    catalog &&
    (catalog.base.length > 0 || catalog.gitConfigLock.length > 0)
  ) {
    const lower = output.toLowerCase();

    if (
      matchesAnyLocalized(lower, catalog.base) ||
      matchesProtectedGitConfigLock(lower, catalog.gitConfigLock)
    ) {
      return true;
    }
  }

  // Shell exits with 128 + signo (SIGTRAP=5 -> 133, SIGABRT=6 -> 134) when a child dies from that signal.
  return (
    (signal !== null && NESTED_SANDBOX_SIGNALS.has(signal)) ||
    exitCode === 133 ||
    exitCode === 134
  );
}

function resolveRealPath(p: string): string {
  const abs = path.resolve(p);
  let existing = abs;

  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }

  try {
    return path.join(realpathSync(existing), path.relative(existing, abs));
  } catch {
    return abs;
  }
}

export const inside = (dir: string, p: string) => {
  const wslDir = parseWslUnc(dir);
  const wslP = parseWslUnc(p);

  if (wslDir || wslP) {
    if (!wslDir || !wslP) return false;
    if (wslDir.distro.toLowerCase() !== wslP.distro.toLowerCase()) return false;
    const a = wslDir.linuxPath.replace(/\/+$/, '') || '/';
    const b = wslP.linuxPath.replace(/\/+$/, '') || '/';

    return b === a || (a === '/' ? b.startsWith('/') : b.startsWith(`${a}/`));
  }

  const a = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const b = process.platform === 'win32' ? p.toLowerCase() : p;

  return b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
};

function parseWslUnc(
  p: string | undefined,
): {distro: string; linuxPath: string} | null {
  if (!p) return null;
  const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(p);
  if (!match) return null;
  const distro = match[1]!;
  const rest = (match[2] ?? '').replace(/\\+/g, '/').replace(/^\/+/, '');

  return {distro, linuxPath: rest ? `/${rest}` : '/'};
}

function expandHome(p: string): string {
  const home = os.homedir();
  if (p === '~') return home;

  return p.startsWith('~/') || p.startsWith('~\\')
    ? path.join(home, p.slice(2))
    : p;
}

/** The folder to allow for a path outside the workspace: the git repository it's in, else the folder that holds it. */
function folderFor(real: string): string {
  let dir = real;

  while (!existsSync(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  try {
    if (!statSync(dir).isDirectory()) dir = path.dirname(dir);
  } catch {}

  const home = os.homedir();

  for (let d = dir; ; d = path.dirname(d)) {
    if (d === home || d === path.dirname(d)) break;
    if (existsSync(path.join(d, '.git'))) return d;
  }

  return dir;
}

/**
 * Where a path really is, one part at a time as the system does it, so links can't point outside the mount. That
 * includes a link to something that doesn't exist yet: writing through it makes the file there.
 */
function followLinks(abs: string): string {
  let at = path.parse(abs).root;
  let links = 0;
  const parts = abs.slice(at.length).split(path.sep);

  while (parts.length > 0) {
    const next = path.join(at, parts.shift()!);
    let link: string;

    try {
      link = readlinkSync(next);
    } catch {
      // Not a link, or nothing there.
      at = next;
      continue;
    }

    if (++links > 40) throw new Error(`Too many links in a path: ${abs}`);
    // On Windows a link may leave out the drive, and use either separator.
    const {root} = path.parse(link);
    if (root) at = path.resolve(at, root);
    parts.unshift(
      ...link.slice(root.length).split(path.sep === '/' ? '/' : /[\\/]/),
    );
  }

  return at;
}

/**
 * A path as the disk has it. On macOS a file goes by many names: in any case, with letters that count as others (`ſ` as
 * `s`), and in the folder where the data volume is. What isn't there yet stays as given.
 */
function trueName(abs: string): string {
  for (let there = abs; ; there = path.dirname(there)) {
    try {
      return path
        .join(realpathSync.native(there), path.relative(there, abs))
        .replace(/^\/System\/Volumes\/Data(?=\/)/, '')
        .toLowerCase();
    } catch {
      if (there === path.dirname(there)) return abs.toLowerCase();
    }
  }
}

/** Whether a path leads to, or into, what starts with one of `starts`, whatever name it uses. */
export function isPrivate(abs: string, starts: readonly string[]): boolean {
  if (!starts.length) return false;
  const name = trueName(abs);

  // Folders such as `/.vol` give any file on the disk another name, by its number.
  return (
    name.startsWith('/.') ||
    starts.some(start => name.startsWith(trueName(start)))
  );
}

/** Validated, symlink-resolved folders; throws on an empty list, a bad or repeated name, or a missing folder. */
function checkMounts(mounts: readonly Mount[]): Mount[] {
  if (mounts.length === 0)
    throw new Error('A sandbox needs at least one folder');
  const names = new Set<string>();

  return mounts.map(({name, path: dir}) => {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name))
      throw new Error(`Invalid folder name: "${name}"`);
    if (names.has(name)) throw new Error(`Duplicate folder name: "${name}"`);
    names.add(name);

    return {name, path: realpathSync(path.resolve(dir))};
  });
}

function isRootPath(p: string): boolean {
  const norm = path.normalize(p);

  return norm === '.' || norm === './' || norm === '';
}

function abortError(signal: AbortSignal): Error {
  return Object.assign(
    new Error('The operation was aborted', {cause: signal.reason}),
    {
      name: 'AbortError',
      code: 'ABORT_ERR',
    },
  );
}
