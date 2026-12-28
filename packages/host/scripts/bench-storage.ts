/**
 * Times daily work on the file backend against the database backend, on a copy of a real data folder.
 *
 *   cp -cR "$HOME/Library/Application Support/Boxy/"{workspace.json,settings.json,threads,memory,usage} /tmp/bench/
 *   pnpm --filter @n8n-werk/host bench:storage /tmp/bench files
 *   pnpm --filter @n8n-werk/host bench:storage /tmp/bench database   # the first run copies the files in
 *
 * Run each mode in its own process so the memory figure is that backend's alone. It writes only into the folder given.
 * The app starts the server with --liftoff-only when the database is on; pass it to node to measure the same, and
 * --expose-gc for steadier memory figures.
 */
import {readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';

import {openStorage} from '../src/data/pg/open-storage';
import type {JournalEntry} from '../src/threads/thread-recovery';

const [dir, mode] = process.argv.slice(2);

if (!dir || (mode !== 'files' && mode !== 'database')) {
  console.error('usage: bench-storage.ts <data folder copy> <files|database>');
  process.exit(2);
}

const STEPS = 40;
const results: Record<string, string> = {};

const time = async <T>(
  label: string,
  run: () => Promise<T> | T,
): Promise<T> => {
  const started = performance.now();
  const value = await run();
  results[label] = `${(performance.now() - started).toFixed(1)} ms`;

  return value;
};

const started = performance.now();
const opened = await openStorage(dir, mode === 'database');
results.open = `${(performance.now() - started).toFixed(1)} ms`;
if (opened.copied)
  results.copy = `${opened.copied.direction}, ${Math.round(opened.copied.ms)} ms, ${JSON.stringify(opened.copied.count)}`;
const {storage} = opened;
(globalThis as {gc?: () => void}).gc?.();
results['rss after open'] = `${Math.round(process.memoryUsage().rss / 1e6)} MB`;

const threads = (await time('list threads', () =>
  storage.workspace.load('threads'),
)) as {
  id: string;
}[];

await time('list workspaces', () => storage.workspace.load('workspaces'));
results.threads = String(threads.length);

const sizes = (
  await Promise.all(
    threads.map(async t => ({
      id: t.id,
      size: await storage.threadLog.size(t.id),
    })),
  )
).sort((a, b) => b.size - a.size);

const largest = sizes[0]!;
results['largest thread'] = `${(largest.size / 1e6).toFixed(1)} MB`;

const data = await time('open largest thread', () =>
  storage.threadLog.read(largest.id),
);

results['largest events'] = String(data.events.length);
await time('open largest thread again', () =>
  storage.threadLog.read(largest.id),
);

// A long turn on the largest thread: one journal line per step, then the whole thread saved and the journal cleared.
const sample = data.events.slice(-STEPS * 5);
const history = data.history.slice(-STEPS);
const stepTimes: number[] = [];

for (let step = 0; step < STEPS; step++) {
  const entry: JournalEntry = {
    events: sample.slice(step * 5, step * 5 + 5),
    pid: process.pid,
  };

  const t = performance.now();
  await storage.threadLog.appendJournal(largest.id, entry);
  stepTimes.push(performance.now() - t);
}

stepTimes.sort((a, b) => a - b);
results['step save median'] = `${stepTimes[STEPS >> 1]!.toFixed(2)} ms`;
results['step save worst'] = `${stepTimes.at(-1)!.toFixed(2)} ms`;

await time('end of turn save', async () => {
  await storage.threadLog.write(largest.id, {
    history: [...data.history, ...history],
    events: [...data.events, ...sample],
  });

  await storage.threadLog.clearJournal(largest.id);
});

// Put it back, so runs compare like with like.
await time('save unchanged thread', () =>
  storage.threadLog.write(largest.id, data),
);

const selection = await storage.workspace.load('selection');
await time('turn start (selection saved)', () =>
  storage.workspace.write({selection: {put: selection, delete: []}}),
);

await time('read settings', () => storage.documents.read('settings.json'));
await time('read usage this month', async () => {
  const stream = (await storage.logs.streams('usage/')).at(-1);

  return stream ? storage.logs.read(stream) : [];
});

await storage.workspace.flush();
(globalThis as {gc?: () => void}).gc?.();
const memory = process.memoryUsage();
results.rss = `${Math.round(memory.rss / 1e6)} MB`;
results.heap = `${Math.round(memory.heapUsed / 1e6)} MB`;

if (mode === 'database') {
  const du = (p: string): number =>
    statSync(p).isDirectory()
      ? readdirSync(p).reduce((n, f) => n + du(join(p, f)), 0)
      : statSync(p).size;

  results['database on disk'] =
    `${Math.round(du(join(dir, 'database')) / 1e6)} MB`;
}

await storage.close();
console.log(JSON.stringify({mode, ...results}, null, 2));
