import {closeSync, fsyncSync, openSync, readFileSync, writeSync} from 'node:fs';
import {mkdir, open, rename, rm} from 'node:fs/promises';
import {dirname} from 'node:path';

// Lives in core so @n8n-werk/mcp, which can't import host, writes its files the same way.
export {writeFileAtomic} from '@n8n-werk/core/durable-file';

const pathQueues = new Map<string, Promise<unknown>>();
let tmpSeq = 0;

/** Serializes async writes to the same file path so concurrent callers never race on temp files or appends. */
function enqueuePath<T>(path: string, task: () => Promise<T>): Promise<T> {
  const prev = pathQueues.get(path) ?? Promise.resolve();
  const next = prev.then(task, task);

  const cleanup = () => {
    if (pathQueues.get(path) === tail) pathQueues.delete(path);
  };

  const tail = next.then(cleanup, cleanup);
  pathQueues.set(path, tail);

  return next;
}

/** Waits for any in-flight async write to `path` to settle (no-op when idle). */
export async function waitForPath(path: string): Promise<void> {
  const pending = pathQueues.get(path);
  if (pending) await pending;
}

/**
 * Async version of `writeFileAtomic`: writes to a sibling temp file, flushes data with `fdatasync`, and renames over
 * `path`, serialized per path so concurrent writes never race.
 */
export function writeFileAtomicAsync(
  path: string,
  data: string | Uint8Array,
  mode = 0o600,
): Promise<void> {
  return enqueuePath(path, async () => {
    await mkdir(dirname(path), {recursive: true, mode: 0o700});
    const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;

    try {
      const fh = await open(tmp, 'w', mode);

      try {
        await fh.writeFile(data);
        await fh.datasync();
      } finally {
        await fh.close();
      }

      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, {force: true}).catch(() => {});
      throw err;
    }
  });
}

/**
 * Async version of `appendLinesDurable`, serialized per path. Flushes to disk with `fdatasync` by default; pass
 * `{sync: false}` to coalesce flushes during high-frequency streaming.
 */
export function appendLinesDurableAsync(
  path: string,
  lines: readonly string[],
  options: {sync?: boolean} = {},
): Promise<void> {
  if (!lines.length) return Promise.resolve();
  const sync = options.sync ?? true;
  const payload = lines.map(l => `${l}\n`).join('');

  return enqueuePath(path, async () => {
    await mkdir(dirname(path), {recursive: true, mode: 0o700});
    const fh = await open(path, 'a', 0o600);

    try {
      await fh.writeFile(payload);
      if (sync) await fh.datasync();
    } finally {
      await fh.close();
    }
  });
}

/** Adds a line to a log file and flushes it to disk before returning. */
export function appendLineDurable(path: string, line: string): void {
  appendLinesDurable(path, [line]);
}

/**
 * Adds lines to a log file in one write and flushes it to disk once. Each flush waits on the disk, so adding many lines
 * one at a time can take seconds.
 */
export function appendLinesDurable(path: string, lines: string[]): void {
  if (!lines.length) return;
  const fd = openSync(path, 'a', 0o600);

  try {
    writeSync(fd, lines.map(l => `${l}\n`).join(''));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * The parsed lines of a log written with `appendLineDurable`. A crash can cut the last line short; it and anything after
 * it are dropped, since nothing written later can be trusted to follow on from what was lost.
 */
export function readLines<T>(path: string): T[] {
  let text: string;

  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }

  return parseLines<T>(text).entries;
}

/** The lines `readLines` can trust, and whether that's all of `text`, ending in a finished line. */
export function parseLines<T>(text: string): {entries: T[]; whole: boolean} {
  const entries: T[] = [];

  for (const line of text.split('\n')) {
    if (!line) continue;

    try {
      entries.push(JSON.parse(line) as T);
    } catch {
      return {entries, whole: false};
    }
  }

  return {entries, whole: text === '' || text.endsWith('\n')};
}
