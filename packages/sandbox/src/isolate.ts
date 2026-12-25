import {type ChildProcess, spawn} from 'node:child_process';
import type {Socket} from 'node:net';
import path from 'node:path';

import type {IsolatedProgram, IsolatedProgramEvents} from '@n8n-werk/protocol';

import {bubblewrapAvailable, spawnBubblewrap} from './bubblewrap.ts';
import {machineEnv} from './env.ts';
import {isolatedProfile, SEATBELT_BIN, seatbeltAvailable} from './seatbelt.ts';

/** The longest line read from a program: parsed, a hostile one can take many times its length in memory. */
const MAX_LINE = 64 * 1024 * 1024;
/** The most kept for a program that doesn't read what it's sent. */
const MAX_UNREAD = 256 * 1024 * 1024;

const running = new Set<ChildProcess>();

// A program ends by itself when its input closes, but not while it's stuck in a loop.
process.on('exit', () => {
  for (const child of running) child.kill('SIGKILL');
});

/**
 * See `Sandbox.isolate`. Seatbelt or Bubblewrap encloses the program, inside Node's own permission model, which is all
 * there is on a machine with neither: there it still has no files or other programs, but can reach the network.
 */
export function isolate(
  source: string,
  on: IsolatedProgramEvents,
  bubblewrap = false,
): IsolatedProgram {
  const child = spawnIsolated(source, bubblewrap);
  const {stdin, stdout, stderr} = child as ChildProcess & {
    stdin: Socket;
    stdout: Socket;
    stderr: Socket;
  };

  let ended = false;
  let printed = '';

  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    child.kill('SIGKILL');
    on.exit(reason);
  };

  running.add(child);
  child.on('error', err => end(err.message));
  child.on('close', (code, signal) => {
    running.delete(child);
    end([`it exited (${signal ?? code})`, printed.trim()].join(' ').trim());
  });

  // Writing to a program that just ended fails; its exit says so.
  stdin.on('error', () => {});
  stderr.setEncoding('utf8').on('data', (text: string) => {
    printed = (printed + text).slice(-500);
  });

  let line: string[] = [];
  let size = 0;

  stdout.setEncoding('utf8').on('data', (text: string) => {
    const pieces = text.split('\n');

    for (const [i, piece] of pieces.entries()) {
      if (ended) return;
      line.push(piece);
      size += piece.length;
      if (size > MAX_LINE) return end('it sent too much at once');
      if (i === pieces.length - 1) return;

      let message: unknown;

      try {
        message = JSON.parse(line.join(''));
      } catch {
        return end('it sent something other than JSON');
      }

      line = [];
      size = 0;
      on.message(message);
    }
  });

  child.unref();
  for (const stream of [stdin, stdout, stderr]) stream.unref();

  return {
    send: message => {
      stdin.write(`${JSON.stringify(message)}\n`);
      if (stdin.writableLength > MAX_UNREAD) end('it stopped reading');
    },
    kill: () => {
      ended = true;
      child.kill('SIGKILL');
    },
    ref: () => child.ref(),
    unref: () => child.unref(),
  };
}

function spawnIsolated(source: string, bubblewrap: boolean): ChildProcess {
  const node = process.execPath;
  const args = ['--permission', '--no-warnings', '-e', source];

  // Set, the variable says which Bubblewrap was seen to work here, also for threads whose commands don't use it.
  if ((bubblewrap || process.env.LOOP_BWRAP) && bubblewrapAvailable())
    return spawnBubblewrap(
      ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', node, ...args],
      {mounts: [], readOnly: [path.dirname(node)]},
      '/',
      'off',
      'pipe',
    );

  const seatbelt = seatbeltAvailable();
  const file = seatbelt ? SEATBELT_BIN : node;
  const prefix = seatbelt ? ['-p', isolatedProfile(node), node] : [];

  return spawn(file, [...prefix, ...args], {
    cwd: '/',
    // OpenSSL refuses to start when it can't read its configuration.
    env: machineEnv(process.env, {
      ELECTRON_RUN_AS_NODE: '1',
      OPENSSL_CONF: '/dev/null',
    }),
    // Out of the terminal's process group, so Ctrl-C reaches the host alone.
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}
