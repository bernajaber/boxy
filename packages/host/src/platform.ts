import {
  type ChildProcess,
  execFile,
  execFileSync,
  spawn,
} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  type RmOptions,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, dirname, join, normalize, resolve} from 'node:path';

import {prepareWindowsShellCommand} from '@n8n-werk/sandbox';
import {rgPath} from '@vscode/ripgrep';

import {parseWslUncPath} from './wsl/wsl';

const PATH_COMMAND = ['-ilc', 'printf "<PATH>%s</PATH>" "$PATH"'];
const SHELL_TIMEOUT_MS = 5_000;
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

interface ShellSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * OS-specific primitives selected once per platform so callers never branch on `process.platform`.
 */
export interface PlatformAdapter {
  readonly pathDelimiter: string;
  /** Canonical path key for hashing, equality, and substring matching (lowercased on Windows). */
  pathKey(p: string): string;
  /** Canonicalizes an arbitrary string (like a process command line) for path matching. */
  matchFold(text: string): string;
  /** Merges `extra` onto `base` (case-insensitively on Windows so `PATH`/`Path` never duplicate). */
  mergeEnv(
    base: NodeJS.ProcessEnv,
    extra?: Record<string, string | undefined>,
  ): NodeJS.ProcessEnv;
  /** Returns the existing key casing in `env` for `key` (e.g. `Path` on Windows), or `key`. */
  envKey(env: NodeJS.ProcessEnv, key: string): string;
  /** Host IPC endpoint lifecycle (Unix domain socket on POSIX, Named Pipe on Windows). */
  readonly ipc: {
    endpoint(dataDir: string): string;
    prepare(endpoint: string): void;
    secure(endpoint: string): void;
    cleanup(endpoint: string): void;
    /** Where process `id` shows in `dir` that it runs, and the file that stays behind when it dies. */
    process(dir: string, id: string): {path: string; marker: string};
  };
  /** Command line for `pid`, `null` if exited, or `undefined` if inspection failed. */
  processCommand(pid: number): string | null | undefined;
  /** Terminates a process and its child tree. */
  killProcessTree(pid: number, signal?: NodeJS.Signals): void;
  /** Spawns a shell command with OS-appropriate shell, quoting, and process-group settings. */
  spawnShell(command: string, opts: ShellSpawnOptions): ChildProcess;
  /** Removes a file or directory (retrying transient lock errors on Windows). */
  rmSync(target: string, options?: RmOptions): void;
  /** Command and args to open a URL in the default browser without shell parsing. */
  openExternalCommand(url: string): {command: string; args: string[]};
  /** Extra global git config flags needed on this OS (e.g. `-c core.longpaths=true` on Windows). */
  readonly gitFlags: readonly string[];
}

/** What macOS allows, the least of all. */
const MAX_SOCKET_PATH = 103;

function makePosixAdapter(openCmd: 'open' | 'xdg-open'): PlatformAdapter {
  return {
    pathDelimiter: ':',
    pathKey: p => resolve(p),
    matchFold: text => text,
    envKey: (_env, key) => key,
    mergeEnv(base, extra) {
      const out: NodeJS.ProcessEnv = {...base};
      if (!extra) return out;

      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) delete out[k];
        else out[k] = v;
      }

      return out;
    },
    ipc: {
      endpoint: dataDir => join(dataDir, 'host.sock'),
      prepare: endpoint => rmSync(endpoint, {force: true}),
      secure: endpoint => chmodSync(endpoint, 0o600),
      cleanup: endpoint => rmSync(endpoint, {force: true}),
      process: (dir, id) => {
        const marker = join(dir, `${id}.sock`);

        return Buffer.byteLength(marker) <= MAX_SOCKET_PATH
          ? {path: marker, marker}
          : {path: join(tmpdir(), `n8n-werk-${id}.sock`), marker};
      },
    },
    processCommand(pid) {
      if (process.platform === 'linux') {
        try {
          const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');

          return raw || null;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ESRCH') return null;

          return undefined;
        }
      }

      try {
        const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
          encoding: 'utf8',
          timeout: 2_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();

        return out || null;
      } catch (err) {
        if ((err as {status?: number}).status === 1) return null;

        return undefined;
      }
    },
    killProcessTree(pid, signal = 'SIGKILL') {
      if (!Number.isInteger(pid) || pid <= 0) return;

      try {
        process.kill(-pid, signal);
      } catch {
        try {
          process.kill(pid, signal);
        } catch {}
      }
    },
    spawnShell(command, {cwd, env}) {
      return spawn(env.SHELL || '/bin/zsh', ['-lc', command], {
        cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    },
    rmSync(target, options = {recursive: true, force: true}) {
      rmSync(target, options);
    },
    openExternalCommand: url => ({command: openCmd, args: [url]}),
    gitFlags: [],
  };
}

const win32Adapter: PlatformAdapter = {
  pathDelimiter: ';',
  pathKey: p => resolve(p).toLowerCase(),
  matchFold: text => text.toLowerCase(),
  envKey(env, key) {
    const lower = key.toLowerCase();

    return Object.keys(env).find(k => k.toLowerCase() === lower) ?? key;
  },
  mergeEnv(base, extra) {
    const out: NodeJS.ProcessEnv = {...base};
    if (!extra) return out;

    const index = new Map<string, string>();
    for (const k of Object.keys(out)) index.set(k.toLowerCase(), k);

    for (const [k, v] of Object.entries(extra)) {
      const existing = index.get(k.toLowerCase());
      if (existing && existing !== k) delete out[existing];

      if (v === undefined) {
        delete out[k];
        index.delete(k.toLowerCase());
      } else {
        out[k] = v;
        index.set(k.toLowerCase(), k);
      }
    }

    return out;
  },
  ipc: {
    endpoint(dataDir) {
      const norm = normalize(dataDir)
        .replace(/[\\/]+$/, '')
        .toLowerCase();

      const hash = createHash('sha256').update(norm).digest('hex').slice(0, 16);

      return `\\\\.\\pipe\\n8n-werk-${hash}`;
    },
    prepare() {},
    secure() {},
    cleanup() {},
    process: (dir, id) => ({
      path: `\\\\.\\pipe\\n8n-werk-process-${id}`,
      marker: join(dir, `${id}.sock`),
    }),
  },
  processCommand(pid) {
    // Query Win32_Process for the full CommandLine so callers can independently verify the executable and
    // arguments (e.g. Postgres -D <dataDir>). Returns null if the process does not exist, or undefined if
    // the command line cannot be read (e.g. elevated/restricted token mismatch).
    try {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction SilentlyContinue; if ($null -eq $p) { 'MISSING' } elseif ($p.CommandLine) { $p.CommandLine } else { 'UNKNOWN' }`,
        ],
        {
          encoding: 'utf8',
          timeout: 5_000,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      ).trim();

      if (!out || out === 'UNKNOWN') return undefined;
      if (out === 'MISSING') return null;

      return out;
    } catch {
      return undefined;
    }
  },
  killProcessTree(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return;

    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
        .on('error', () => {})
        .unref();
    } catch {
      try {
        process.kill(pid);
      } catch {}
    }
  },
  spawnShell(command, {cwd, env}) {
    const wsl = parseWslUncPath(cwd);

    if (wsl) {
      const wslEnv: NodeJS.ProcessEnv = {...env};
      const forwardKeys = new Set<string>();

      for (const [k, v] of Object.entries(wslEnv)) {
        if (v === undefined) continue;

        if (k.startsWith('WERK_') || k.startsWith('LOOP_')) {
          const parsed = parseWslUncPath(v);
          wslEnv[k] =
            parsed && parsed.distro.toLowerCase() === wsl.distro.toLowerCase()
              ? parsed.linuxPath
              : v;

          forwardKeys.add(k);
        }
      }

      if (forwardKeys.size > 0) {
        const existing = (wslEnv.WSLENV ?? '').split(':').filter(Boolean);
        const merged = [
          ...existing,
          ...[...forwardKeys].filter(
            k => !existing.some(e => e === k || e.startsWith(`${k}/`)),
          ),
        ];

        wslEnv.WSLENV = merged.join(':');
      }

      return spawn(
        'wsl.exe',
        [
          '-d',
          wsl.distro,
          '--cd',
          wsl.linuxPath,
          '--exec',
          'sh',
          '-c',
          command,
        ],
        {
          detached: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: wslEnv,
        },
      );
    }

    const prepared = prepareWindowsShellCommand(
      command,
      env.ComSpec || env.COMSPEC || 'cmd.exe',
    );

    const child = spawn(prepared.command, prepared.args, {
      cwd,
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
      env,
    });

    child.once('close', prepared.cleanup);
    child.once('error', prepared.cleanup);

    return child;
  },
  rmSync(target, options = {recursive: true, force: true}) {
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(target, options);

        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (i === 4 || !code || !RETRYABLE_FS_CODES.has(code)) throw err;
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          25 * 2 ** i,
        );
      }
    }
  },
  openExternalCommand: url => ({
    command: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', url],
  }),
  gitFlags: ['-c', 'core.longpaths=true'],
};

const ADAPTERS: Record<string, PlatformAdapter> = {
  darwin: makePosixAdapter('open'),
  win32: win32Adapter,
  linux: makePosixAdapter('xdg-open'),
};

/** Returns the platform adapter for `os` (defaults to the current `process.platform`). */
export function platformFor(
  os: NodeJS.Platform = process.platform,
): PlatformAdapter {
  return ADAPTERS[os] ?? ADAPTERS.linux!;
}

/** The active platform adapter for this process. */
export const osPlatform: PlatformAdapter = platformFor(process.platform);

/** Directory containing the bundled `rg` binary, unpacked outside `app.asar` when packaged. */
export function bundledBinDir(): string | undefined {
  if (!rgPath) return undefined;

  return dirname(rgPath.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked'));
}

/**
 * Appends `dir` (default: the bundled `rg` binary's directory) to `env.PATH` if not already present,
 * so `rg` works even on machines without Homebrew or a system ripgrep install. Appending lets a
 * user's own `rg` take precedence when present.
 */
export function appendBundledBinToPath(
  env: NodeJS.ProcessEnv = process.env,
  dir: string | undefined = bundledBinDir(),
  adapter: PlatformAdapter = osPlatform,
): void {
  if (!dir) return;
  const key = adapter.envKey(env, 'PATH');
  const sep = adapter.pathDelimiter || delimiter;
  const current = env[key] ?? '';
  const parts = current ? current.split(sep) : [];
  const target = adapter.matchFold(dir);
  if (parts.some(p => adapter.matchFold(p) === target)) return;
  env[key] = current ? `${current}${sep}${dir}` : dir;
}

function parsePath(out: string): string | undefined {
  return /<PATH>(.*)<\/PATH>/s.exec(out)?.[1]?.trim() || undefined;
}

function readCache(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

function writeCache(file: string, path: string): void {
  try {
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, path);
  } catch {}
}

/**
 * Hosts started outside a terminal (an app opened from Finder, a service started by launchd or systemd) get a minimal
 * PATH without Homebrew, nvm and the like, so commands such as `npx` aren't found. Takes the PATH the user's login
 * shell sets up. Skip it when the process already has the shell's PATH, e.g. a dev build started from a terminal.
 */
export function adoptLoginShellPath(
  env: NodeJS.ProcessEnv = process.env,
  cacheFile?: string,
): void {
  if (process.platform === 'win32') return;
  const shell = env.SHELL || '/bin/zsh';
  const cached = cacheFile ? readCache(cacheFile) : undefined;

  if (cached) {
    env.PATH = cached;
    appendBundledBinToPath(env);
  }

  execFile(
    shell,
    PATH_COMMAND,
    {encoding: 'utf8', timeout: SHELL_TIMEOUT_MS},
    (error, out) => {
      const path = error ? undefined : parsePath(out);
      if (!path) return;
      env.PATH = path;
      appendBundledBinToPath(env);
      if (cacheFile && path !== cached) writeCache(cacheFile, path);
    },
  );
}
