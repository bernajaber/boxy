import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {uptime} from 'node:os';
import {join} from 'node:path';

/**
 * One copy of the app per data folder. Two hosts on one folder each keep their own idea of the threads and overwrite
 * each other's files; a database refuses it outright. The lock is a file naming the process that holds it, so it
 * works from Electron's main process, a utility process or the server alike.
 */
export interface DataLock {
  readonly dir: string;
  release(): void;
}

const FILE = 'host.lock';

interface Holder {
  pid: number;
  /** When the computer started, to the minute: after a restart the same pid is some other process. */
  boot: number;
}

const bootMinute = () => Math.round((Date.now() / 1000 - uptime()) / 60);

const WINDOWS_HOLDER_IMAGE = /^"(?:n8n werk|electron|node)\.exe",/i;

/** Whether a Windows `tasklist /FO CSV /NH` line names a process that could hold `host.lock`. */
export function isWindowsHolderImage(csvLine: string): boolean {
  return WINDOWS_HOLDER_IMAGE.test(csvLine.trim());
}

function isWindowsPidHeldByApp(pid: number): boolean {
  try {
    const out = execFileSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      {encoding: 'utf8', windowsHide: true, timeout: 3000},
    );

    return isWindowsHolderImage(out);
  } catch {
    return true;
  }
}

function alive(holder: Holder): boolean {
  // Two readings of the boot time differ by rounding; a restart moves it by far more.
  if (Math.abs(holder.boot - bootMinute()) > 2) return false;

  try {
    process.kill(holder.pid, 0);

    // On Windows, PIDs are aggressively reused even within the same user session;
    // verify the process image name so a recycled PID never locks the user out.
    if (process.platform === 'win32') return isWindowsPidHeldByApp(holder.pid);

    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;

    // On Windows, a standard user hitting EPERM on a PID recycled by a SYSTEM/admin
    // process shouldn't be locked out of its own data folder.
    if (process.platform === 'win32' && code === 'EPERM') {
      return isWindowsPidHeldByApp(holder.pid);
    }

    // EPERM on POSIX: it runs, as another user. Only "no such process" frees the lock.
    return true;
  }
}

function read(file: string): Holder | undefined {
  try {
    const h = JSON.parse(readFileSync(file, 'utf8')) as Partial<Holder>;

    return typeof h.pid === 'number' && typeof h.boot === 'number'
      ? {pid: h.pid, boot: h.boot}
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Takes the folder's lock, or returns the pid of the live process holding it. A lock left by a process that died, or
 * by any process before the computer restarted, is taken over.
 */
export function tryLockDataDir(dir: string): DataLock | {heldBy: number} {
  const file = join(dir, FILE);
  const mine: Holder = {pid: process.pid, boot: bootMinute()};
  mkdirSync(dir, {recursive: true});

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(file, JSON.stringify(mine), {flag: 'wx'});

      return lockOf(dir, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const holder = read(file);
    if (holder?.pid === process.pid) return lockOf(dir, file);
    if (holder && alive(holder)) return {heldBy: holder.pid};

    // Dead, or a half-written file from a crash between create and write.
    try {
      unlinkSync(file);
    } catch {
      // Another copy took it over first; the next attempt sees who.
    }
  }

  return {heldBy: read(file)?.pid ?? 0};
}

/** Waits up to `waitMs` for the folder's lock: a dev build restarting overlaps with its own exit for a moment. */
export async function lockDataDir(
  dir: string,
  waitMs = 0,
): Promise<DataLock | {heldBy: number}> {
  const until = Date.now() + waitMs;

  for (;;) {
    const got = tryLockDataDir(dir);
    if ('release' in got || Date.now() >= until) return got;
    await new Promise(r => setTimeout(r, 100));
  }
}

function lockOf(dir: string, file: string): DataLock {
  let held = true;

  const release = () => {
    if (!held) return;
    held = false;
    process.off('exit', release);

    // Only our own: a copy that took it over after we were judged dead keeps its lock.
    if (read(file)?.pid === process.pid) {
      try {
        unlinkSync(file);
      } catch {
        // Already gone.
      }
    }
  };

  process.on('exit', release);

  return {dir, release};
}
