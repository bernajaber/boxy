import {randomUUID} from 'node:crypto';
import {accessSync, chmodSync, constants, existsSync, statSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';

import type {
  TerminalShellConfig,
  TerminalShellEnvVar,
  TerminalSnapshot,
} from '@n8n-werk/protocol/host-api/types';
import {withoutDatabaseUrls} from '@n8n-werk/sandbox';
import {type IPty, spawn} from 'node-pty';

import {isValidEnvVarKey, parseShellArgs} from './terminal-config';

/** What a shell printed is kept up to this many characters, so a tab shown again later has recent output. */
const MAX_BUFFER = 256 * 1024;
/**
 * How far past MAX_BUFFER the buffer may grow before it's cut back. Cutting on every chunk once it's full copies the
 * whole buffer each time; with slack it's copied once per this many characters.
 */
const BUFFER_SLACK = 64 * 1024;
/** How long output waits to go to the window together: about a frame. A busy shell prints thousands of small chunks. */
const SEND_MS = 16;

interface Shell {
  id: string;
  path: string;
  /** Null until the tab reports its size: see `start`. */
  pty: IPty | null;
  /** Ended by itself; its output stays readable until it's closed. */
  exited: boolean;
  buffer: string;
  /** Characters printed since the shell started; lets the renderer line a snapshot up with pushed output. */
  end: number;
  /** Printed but not yet sent to the window: see SEND_MS. */
  unsent: string;
  /** Typed before the shell started, as by a command run in a new tab; it's sent once the shell starts. */
  typed: string;
  timer: NodeJS.Timeout | null;
}

export interface TerminalEvents {
  onData(id: string, data: string, end: number): void;
  onExit(id: string, exitCode: number): void;
}

/** Interactive shells, each started in a folder and kept until it's closed or the app quits. Terminal tabs own them. */
export class Terminals {
  private readonly shells = new Map<string, Shell>();

  constructor(
    private readonly events: TerminalEvents,
    private readonly getConfig?: () => TerminalShellConfig,
  ) {}

  /**
   * A login shell for `path`, by id. It actually starts on the first `resize`, once its tab knows how big it is: a
   * shell that draws its first prompt at a guessed size and is resized straight after leaves zsh's inverted `%`
   * (its missing-newline mark) on screen.
   */
  start(path: string): string {
    if (!existsSync(path)) throw new Error(`${path} doesn't exist.`);
    const shell: Shell = {
      id: randomUUID(),
      path,
      pty: null,
      exited: false,
      buffer: '',
      end: 0,
      unsent: '',
      typed: '',
      timer: null,
    };

    this.shells.set(shell.id, shell);

    return shell.id;
  }

  private spawn(shell: Shell, cols: number, rows: number): void {
    const config = this.getConfig?.();
    const wslMatch =
      /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(shell.path);

    const useWsl = process.platform === 'win32' && Boolean(wslMatch);
    const wslDistro = wslMatch?.[1];
    const wslLinuxPath = wslMatch
      ? `/${(wslMatch[2] ?? '').replace(/\\+/g, '/').replace(/^\/+/, '')}`
      : undefined;

    const command = useWsl ? 'wsl.exe' : config?.shell.trim() || shellCommand();

    const args = useWsl
      ? ['-d', wslDistro!, '--cd', wslLinuxPath!]
      : config?.args.trim()
        ? parseShellArgs(config.args)
        : process.platform === 'win32'
          ? []
          : ['-l'];

    try {
      ensureSpawnHelper();
      shell.pty = spawn(command, args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: useWsl ? undefined : shell.path,
        env: shellEnv(config?.env, useWsl),
      });
    } catch (err) {
      this.output(
        shell,
        `\x1b[31mCouldn't start the shell: ${(err as Error).message}\x1b[0m\r\n`,
      );

      shell.exited = true;
      this.send(shell);
      this.events.onExit(shell.id, -1);

      return;
    }

    shell.pty.onData(data => this.output(shell, data));
    const startup = config?.startupCommand.trim();
    if (startup) shell.pty.write(`${startup}\r`);
    if (shell.typed) shell.pty.write(shell.typed);
    shell.typed = '';
    shell.pty.onExit(({exitCode}) => {
      // A shell closed on purpose is already gone; only one that ended by itself is reported.
      if (this.shells.get(shell.id) !== shell) return;
      shell.exited = true;
      this.send(shell);
      this.events.onExit(shell.id, exitCode);
    });
  }

  private output(shell: Shell, data: string): void {
    shell.buffer += data;
    if (shell.buffer.length > MAX_BUFFER + BUFFER_SLACK)
      shell.buffer = shell.buffer.slice(-MAX_BUFFER);
    shell.end += data.length;
    shell.unsent += data;
    shell.timer ??= setTimeout(() => this.send(shell), SEND_MS);
  }

  /**
   * Sends what's waiting in one message. Its `end` is the shell's, so a snapshot taken meanwhile (which already has
   * this output) and the message line up.
   */
  private send(shell: Shell): void {
    if (shell.timer) clearTimeout(shell.timer);
    shell.timer = null;
    if (!shell.unsent) return;
    const data = shell.unsent;
    shell.unsent = '';
    this.events.onData(shell.id, data, shell.end);
  }

  /** What a shell has printed so far, or null once it's closed. */
  snapshot(id: string): TerminalSnapshot | null {
    const s = this.shells.get(id);
    if (!s) return null;
    // What's waiting goes first, so no message carries output from both before and after the snapshot.
    this.send(s);

    return {data: s.buffer, end: s.end};
  }

  write(id: string, data: string): void {
    const s = this.shells.get(id);
    if (!s || s.exited) return;
    if (s.pty) s.pty.write(data);
    else s.typed += data;
  }

  /** Forgets what a shell printed, like iTerm's Clear Buffer, keeping only the line being typed on (the prompt). */
  clear(id: string): void {
    const s = this.shells.get(id);
    if (s) s.buffer = s.buffer.slice(s.buffer.lastIndexOf('\n') + 1);
  }

  /** Tells a shell its tab's size in characters; the first call starts it. */
  resize(id: string, cols: number, rows: number): void {
    const s = this.shells.get(id);
    if (!s || s.exited) return;
    if (!s.pty) return this.spawn(s, cols, rows);

    try {
      s.pty.resize(cols, rows);
    } catch {
      // The shell exited between the call and now.
    }
  }

  close(id: string): void {
    const s = this.shells.get(id);
    if (!s) return;
    this.shells.delete(id);
    if (s.timer) clearTimeout(s.timer);

    if (!s.exited) {
      try {
        s.pty?.kill();
      } catch {
        // ConPTY can throw if the process already exited.
      }
    }
  }

  shutdown(): void {
    // close deletes from the map, so iterate a copy
    for (const id of Array.from(this.shells.keys())) this.close(id);
  }
}

let helperChecked = false;

/**
 * node-pty starts shells on macOS through a small `spawn-helper` binary, and its prebuilt one is published without the
 * execute bit, so every spawn fails with "posix_spawnp failed". Sets the bit once per launch, so reinstalls don't
 * bring the problem back.
 */
function ensureSpawnHelper(): void {
  if (helperChecked || process.platform === 'win32') return;
  helperChecked = true;
  let root: string;

  try {
    root = dirname(createRequire(__filename).resolve('node-pty/package.json'));
  } catch {
    return;
  }

  // Packaged builds enforce execute bits in scripts/after-pack.mjs before code signing;
  // never chmod inside a signed .app bundle at runtime (mutating the bundle breaks the seal
  // and can trigger macOS App Management prompts).
  if (root.includes('.app/Contents/') || root.includes('app.asar')) return;

  const candidates = [
    join(root, 'build', 'Release', 'spawn-helper'),
    join(
      root,
      'prebuilds',
      `${process.platform}-${process.arch}`,
      'spawn-helper',
    ),
  ];

  for (const file of candidates) {
    if (!existsSync(file)) continue;

    try {
      accessSync(file, constants.X_OK);
    } catch {
      try {
        chmodSync(file, statSync(file).mode | 0o111);
      } catch (err) {
        console.error(`Couldn't make ${file} executable:`, err);
      }
    }
  }
}

function findOnPath(executable: string): string | undefined {
  const pathKey =
    Object.keys(process.env).find(k => k.toLowerCase() === 'path') ?? 'PATH';

  const raw = process.env[pathKey];
  if (!raw) return undefined;

  for (const dir of raw.split(';')) {
    if (!dir) continue;
    const candidate = join(dir, executable);
    if (existsSync(candidate)) return candidate;
  }

  return undefined;
}

let cachedWinShell:
  | {path: string | undefined; comspec: string | undefined; cmd: string}
  | undefined;

function shellCommand(): string {
  if (process.platform === 'win32') {
    const pathKey =
      Object.keys(process.env).find(k => k.toLowerCase() === 'path') ?? 'PATH';

    const currentPath = process.env[pathKey];
    const currentComspec = process.env.COMSPEC;

    if (
      cachedWinShell &&
      cachedWinShell.path === currentPath &&
      cachedWinShell.comspec === currentComspec
    ) {
      return cachedWinShell.cmd;
    }

    const cmd =
      findOnPath('pwsh.exe') ??
      findOnPath('powershell.exe') ??
      currentComspec ??
      'powershell.exe';

    cachedWinShell = {path: currentPath, comspec: currentComspec, cmd};

    return cmd;
  }

  return process.env.SHELL || '/bin/zsh';
}

/**
 * The app's environment, minus what only makes sense to Electron itself and the address of Boxy's own database, plus any
 * user-configured variables.
 */
function shellEnv(
  extra?: TerminalShellEnvVar[],
  forWsl = false,
): Record<string, string> {
  const env = Object.create(null) as Record<string, string>;
  const isWin = process.platform === 'win32';
  const keyIndex = isWin ? new Map<string, string>() : undefined;

  const setKey = (key: string, value: string) => {
    if (keyIndex) {
      const existing = keyIndex.get(key.toLowerCase());
      if (existing && existing !== key) delete env[existing];
      keyIndex.set(key.toLowerCase(), key);
    }

    env[key] = value;
  };

  for (const [key, value] of Object.entries(withoutDatabaseUrls(process.env))) {
    if (value !== undefined && !key.startsWith('ELECTRON_')) setKey(key, value);
  }

  setKey('TERM', 'xterm-256color');
  setKey('COLORTERM', 'truecolor');

  if (extra) {
    for (const entry of extra) {
      const key = entry.key.trim();
      if (isValidEnvVarKey(key)) setKey(key, entry.value);
    }
  }

  setKey('TERM_PROGRAM', 'Boxy');

  if (forWsl) {
    const keysToForward = ['TERM_PROGRAM', 'COLORTERM'];

    if (extra) {
      for (const entry of extra) {
        const key = entry.key.trim();
        if (isValidEnvVarKey(key)) keysToForward.push(key);
      }
    }

    const existingKey = keyIndex?.get('wslenv') ?? 'WSLENV';
    const existing = (env[existingKey] ?? '').split(':').filter(Boolean);
    const merged = [
      ...existing,
      ...keysToForward.filter(
        k => !existing.some(e => e === k || e.startsWith(`${k}/`)),
      ),
    ];

    setKey('WSLENV', merged.join(':'));
  }

  return env;
}
