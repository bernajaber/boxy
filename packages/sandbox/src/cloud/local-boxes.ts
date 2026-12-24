import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync, rmSync, statSync} from 'node:fs';
import {mkdir, readdir, readFile, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';

import {machineEnv} from '../env.ts';
import {
  type BoxExecResult,
  type BoxPty,
  type BoxPtyOptions,
  type CloudProvider,
  notFound,
  shq,
} from './provider.ts';

/**
 * A stand-in provider whose one box is a folder on this machine, for tests and for trying cloud threads without an
 * account. Commands run unisolated; it's not a sandbox. They get only a plain shell environment (`machineEnv`), so a
 * server running them doesn't hand its own secrets to every command.
 */
export function localBoxes(root: string): CloudProvider & {
  readonly boxes: ReadonlyMap<string, 'running' | 'stopped'>;
} {
  const boxes = new Map<string, 'running' | 'stopped'>();
  const workdir = path.join(root, 'workspace');

  const live = (id: string) => {
    if (boxes.get(id) !== 'running')
      throw new Error(`Box ${id} is not running`);
  };

  return {
    name: 'local',
    longRunning: true,
    workdir,
    boxes,
    async create() {
      const id = randomUUID();
      mkdirSync(workdir, {recursive: true});
      boxes.set(id, 'running');

      return id;
    },
    async start(id) {
      if (!boxes.has(id)) throw new Error(`No box ${id}`);
      boxes.set(id, 'running');
    },
    async stop(id) {
      if (boxes.has(id)) boxes.set(id, 'stopped');
    },
    async delete(id) {
      boxes.delete(id);
      rmSync(workdir, {recursive: true, force: true});
    },
    exec(id, command, opts = {}) {
      live(id);

      return new Promise<BoxExecResult>((resolve, reject) => {
        const shell =
          opts.shell === 'zsh' && existsShell('/bin/zsh')
            ? '/bin/zsh'
            : '/bin/sh';

        const child = spawn(shell, ['-c', command], {
          cwd: opts.cwd ?? workdir,
          env: machineEnv(process.env, opts.env),
          detached: true,
        });

        let stdout = '';
        let stderr = '';
        let timedOut = false;

        const killGroup = () => {
          if (child.pid) {
            try {
              process.kill(-child.pid, 'SIGKILL');

              return;
            } catch {
              // Fall back to direct kill if the group is already gone.
            }
          }

          child.kill('SIGKILL');
        };

        // A concurrent fork can miss the group signal and keep the output pipes
        // open. Sweep once more when the shell can no longer spawn children.
        child.once('exit', (_, signal) => {
          if (signal === 'SIGKILL' && (timedOut || opts.signal?.aborted)) {
            killGroup();
          }
        });

        const timer =
          opts.timeoutMs && opts.timeoutMs > 0
            ? setTimeout(() => {
                timedOut = true;
                killGroup();
              }, opts.timeoutMs)
            : undefined;

        const onAbort = () => killGroup();
        if (opts.signal?.aborted) killGroup();
        else opts.signal?.addEventListener('abort', onAbort, {once: true});

        child.stdout.on('data', (b: Buffer) => {
          const text = b.toString('utf8');
          stdout += text;
          opts.onChunk?.(text);
        });

        child.stderr.on('data', (b: Buffer) => {
          const text = b.toString('utf8');
          stderr += text;
          opts.onChunk?.(text);
        });

        child.on('error', err => {
          if (timer) clearTimeout(timer);
          opts.signal?.removeEventListener('abort', onAbort);
          reject(err);
        });

        child.on('close', code => {
          if (timer) clearTimeout(timer);
          opts.signal?.removeEventListener('abort', onAbort);
          resolve({
            exitCode: code ?? 137,
            stdout,
            stderr,
            timedOut,
          });
        });
      });
    },
    async readFile(id, abs) {
      live(id);

      return readFile(abs, 'utf8').catch(() => {
        throw notFound(abs);
      });
    },
    async readBytes(id, abs) {
      live(id);

      return readFile(abs).catch(() => {
        throw notFound(abs);
      });
    },
    async writeFile(id, abs, data) {
      live(id);
      await mkdir(path.dirname(abs), {recursive: true});
      await writeFile(abs, data, 'utf8');
    },
    async list(id, abs) {
      live(id);

      return (await readdir(abs, {withFileTypes: true})).map(e => ({
        name: e.name,
        dir: e.isDirectory(),
      }));
    },
    async stat(id, abs) {
      live(id);

      return stat(abs).then(
        s => ({size: s.size, mtimeMs: s.mtimeMs}),
        () => undefined,
      );
    },
    async openPty(id, opts) {
      live(id);

      return localPty(opts);
    },
  };
}

/** Marks the line where the stand-in's shell names its terminal, so resizes can reach it; never shown. */
const TTY_MARK = '\x1b]7798;loop-tty=';

/**
 * Runs its argument in a terminal and exits with its code. The Python 3.9 that comes with Apple's tools keeps waiting
 * for input after the shell has ended, so the end of the shell's output is raised as the error `pty.spawn` stops at.
 */
const PTY_SPAWN = `
import os, pty, sys

def read(fd):
    data = os.read(fd, 1024)
    if not data:
        raise OSError("the shell ended")
    return data

sys.exit(pty.spawn(["/bin/sh", "-c", sys.argv[1]], read) >> 8)
`;

/**
 * A shell given a real terminal without a native module (the server's image has no node-pty): Linux's `script`, or on
 * macOS, whose `script` insists its own input is a terminal, Python's `pty`. Neither passes on size changes, so the
 * shell first names its terminal (behind TTY_MARK) and resizes set that terminal's size with `stty`, which also tells
 * the shell and whatever runs in it that the window changed.
 */
function localPty(opts: BoxPtyOptions): BoxPty {
  const shell = existsShell('/bin/zsh')
    ? '/bin/zsh'
    : existsShell('/bin/bash')
      ? '/bin/bash'
      : '/bin/sh';

  const inner =
    `stty cols ${opts.cols} rows ${opts.rows} 2>/dev/null; ` +
    `printf '\\033]7798;loop-tty=%s\\007' "$(tty)"; ` +
    `exec ${shell} -l`;

  const [program, args] =
    process.platform === 'darwin'
      ? ['python3', ['-c', PTY_SPAWN, inner]]
      : ['script', ['-qfec', `/bin/sh -c ${shq(inner)}`, '/dev/null']];

  const child = spawn(program, args, {
    cwd: opts.cwd,
    env: machineEnv(process.env, {TERM: 'xterm-256color', ...opts.env}),
  });

  let killed = false;
  let tty: string | null = null;
  let size: {cols: number; rows: number} | null = null;
  let resizing = false;
  // Output before the terminal is named, held so the mark is taken out whole even when split across chunks.
  let head: string | null = '';

  const setSize = () => {
    if (!tty || !size || killed || resizing) return;
    const {cols, rows} = size;
    size = null;
    resizing = true;
    const proc = spawn(
      '/bin/sh',
      ['-c', `stty cols ${cols} rows ${rows} < ${shq(tty)}`],
      {stdio: 'ignore'},
    );

    let finished = false;

    const done = () => {
      if (finished) return;
      finished = true;
      resizing = false;
      setSize();
    };

    proc.once('error', done);
    proc.once('close', done);
  };

  const fromShell = (s: string) => {
    if (head === null) return opts.onData(s);
    head += s;
    const at = head.indexOf(TTY_MARK);
    const end = at < 0 ? -1 : head.indexOf('\x07', at);

    if (end < 0) {
      // A shell that never names its terminal still shows its output, just without resizing.
      if (head.length > 4096) {
        opts.onData(head);
        head = null;
      }

      return;
    }

    tty = head.slice(at + TTY_MARK.length, end).trim() || null;
    const rest = head.slice(0, at) + head.slice(end + 1);
    head = null;
    if (rest) opts.onData(rest);
    setSize();
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', fromShell);
  child.stderr.on('data', (s: string) => opts.onData(s));
  child.on('error', err => {
    if (!killed) opts.onData(`\x1b[31m${err.message}\x1b[0m\r\n`);
  });

  child.on('close', code => {
    if (!killed) opts.onExit(code ?? -1);
  });

  return {
    write(data) {
      if (!killed && child.stdin.writable) child.stdin.write(data);
    },
    resize(cols, rows) {
      size = {cols: Math.floor(cols), rows: Math.floor(rows)};
      setSize();
    },
    kill() {
      if (killed) return;
      killed = true;
      child.stdin.end();
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }, 500);

      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    },
  };
}

function existsShell(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
