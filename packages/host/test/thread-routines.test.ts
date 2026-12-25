import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';

import {MAX_THREAD_ROUTINES} from '@n8n-werk/protocol/host-api/thread-routines';

import {MemoryDocuments} from '../src/data/memory-storage.ts';
import {threadRoutineHandlers} from '../src/handlers/thread-routine-handlers.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import type {OutgoingMessage} from '../src/threads/message-queue.ts';
import {ThreadRoutines} from '../src/threads/thread-routines.ts';

/** Tuesday 10 March 2026, 09:00 local time. */
const NINE = new Date(2026, 2, 10, 9, 0).getTime();

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, {recursive: true, force: true});
});

async function setup(now: {t: number}, docs = new MemoryDocuments()) {
  const sent: {threadId: string; message: OutgoingMessage}[] = [];
  const busy = new Set<string>();
  const archived = new Set<string>();
  let changes = 0;
  const open = () =>
    ThreadRoutines.open({
      documents: docs,
      busy: id => busy.has(id),
      paused: id => archived.has(id),
      send: (threadId, message) => {
        sent.push({threadId, message});
      },
      changed: () => {
        changes++;
      },
      now: () => now.t,
    });

  return {
    routines: await open(),
    open,
    sent,
    busy,
    archived,
    changes: () => changes,
  };
}

test('a reminder fires into its own thread once due, unattended like a routine, then is gone', async () => {
  const now = {t: NINE};
  const {routines, sent, open} = await setup(now);
  const saved = routines.save('t1', {
    prompt: 'Come back to the login fix',
    schedule: {kind: 'once', date: '2026-03-10', time: '09:30'},
  });

  assert.equal(saved.nextRunAt, new Date(2026, 2, 10, 9, 30).getTime());
  await routines.tick();
  assert.equal(sent.length, 0, 'not due yet');

  now.t = saved.nextRunAt!;
  await routines.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.threadId, 't1');
  assert.equal(sent[0]!.message.text, 'Come back to the login fix');
  assert.deepEqual(sent[0]!.message.intent, {
    kind: 'routine',
    routineId: saved.id,
    reminder: true,
  });

  assert.deepEqual(routines.list('t1'), [], 'a one-off is removed once fired');
  await routines.tick();
  assert.equal(sent.length, 1, 'claimed: not sent twice');

  await routines.flush();
  await (await open()).tick();
  assert.equal(sent.length, 1, 'does not re-fire after a restart');
});

test('a recurring schedule advances after it runs and stays', async () => {
  const now = {t: NINE};
  const {routines, sent} = await setup(now);
  const saved = routines.save('t1', {
    prompt: 'Check the deploy',
    schedule: {kind: 'daily', time: '10:00'},
  });

  now.t = new Date(2026, 2, 10, 10, 0).getTime();
  await routines.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.message.intent?.kind, 'routine');
  assert.equal(
    (sent[0]!.message.intent as {reminder?: boolean}).reminder,
    undefined,
  );

  const [after] = routines.list('t1');
  assert.equal(after?.id, saved.id);
  assert.equal(after?.lastRunAt, now.t);
  assert.equal(after?.nextRunAt, new Date(2026, 2, 11, 10, 0).getTime());
});

test('a busy thread keeps its due schedule for a later tick', async () => {
  const now = {t: NINE};
  const {routines, sent, busy} = await setup(now);
  routines.save('t1', {
    prompt: 'Ping me',
    schedule: {kind: 'once', date: '2026-03-10', time: '09:05'},
  });

  now.t = NINE + 10 * 60_000;
  busy.add('t1');
  await routines.tick();
  assert.equal(sent.length, 0, 'waits while busy');
  assert.equal(routines.list('t1').length, 1, 'still there, unclaimed');

  busy.delete('t1');
  await routines.tick();
  assert.equal(sent.length, 1);
});

test('saving: a past one-off is refused, a change keeps its id, and a thread holds at most the cap', async () => {
  const now = {t: NINE};
  const {routines} = await setup(now);

  assert.throws(
    () =>
      routines.save('t1', {
        prompt: 'Too late',
        schedule: {kind: 'once', date: '2026-03-10', time: '08:00'},
      }),
    /already passed/,
  );

  const first = routines.save('t1', {
    prompt: 'A',
    schedule: {kind: 'hourly', minute: 15},
  });

  const changed = routines.save('t1', {
    id: first.id,
    prompt: 'B',
    schedule: {kind: 'hourly', minute: 15},
  });

  assert.equal(changed.id, first.id);
  assert.equal(changed.nextRunAt, first.nextRunAt);
  assert.equal(routines.list('t1')[0]!.prompt, 'B');

  for (let i = 1; i < MAX_THREAD_ROUTINES; i++)
    routines.save('t1', {
      prompt: `n${i}`,
      schedule: {kind: 'hourly', minute: 0},
    });

  assert.throws(
    () =>
      routines.save('t1', {
        prompt: 'one more',
        schedule: {kind: 'hourly', minute: 0},
      }),
    /at most/,
  );

  // Checked on its own too, so a card for another thread is refused before it's approved.
  assert.throws(() => routines.checkRoom('t1'), /at most 20 schedules/);
  assert.doesNotThrow(() => routines.checkRoom('t2'));

  // Another thread has its own room.
  routines.save('t2', {prompt: 'other', schedule: {kind: 'hourly', minute: 0}});
  assert.equal(routines.list('t2').length, 1);
});

test('run now sends at once and finishes a one-off; it refuses while the thread is busy', async () => {
  const now = {t: NINE};
  const {routines, sent, busy} = await setup(now);
  const r = routines.save('t1', {
    prompt: 'Later',
    schedule: {kind: 'once', date: '2026-03-11', time: '09:00'},
  });

  busy.add('t1');
  await assert.rejects(routines.runNow('t1', r.id), /busy/);
  busy.delete('t1');
  await assert.rejects(routines.runNow('t2', r.id), /not found/);

  await routines.runNow('t1', r.id);
  assert.equal(sent.length, 1);
  assert.deepEqual(routines.list('t1'), []);
});

test('deleting a thread deletes its schedules, and only its own', async () => {
  const home = mkdtempSync(join(tmpdir(), 'loop-thread-routines-'));
  tempDirs.push(home);
  const dataDir = join(home, 'data');
  const folder = join(home, 'repo');
  mkdirSync(dataDir, {recursive: true});
  mkdirSync(folder, {recursive: true});
  const store = await WorkspaceStore.open(null, dataDir);
  const project = store.createProject({
    name: 'repo',
    sources: [{kind: 'folder', path: folder}],
  });

  const doomed = store.createThread(project.id, 'Doomed');
  const kept = store.createThread(project.id, 'Kept');
  const now = {t: NINE};
  const {routines} = await setup(now);
  store.onDeleted = id => routines.removeThread(id);

  routines.save(doomed.id, {
    prompt: 'x',
    schedule: {kind: 'daily', time: '10:00'},
  });

  routines.save(kept.id, {
    prompt: 'y',
    schedule: {kind: 'daily', time: '10:00'},
  });

  await store.deleteThread(doomed.id);
  assert.deepEqual(routines.list(doomed.id), []);
  assert.equal(routines.list(kept.id).length, 1);
});

test('an archived thread keeps its schedules paused, and they pick up when it is unarchived', async () => {
  const now = {t: NINE};
  const {routines, sent, archived} = await setup(now);
  const saved = routines.save('t1', {
    prompt: 'Come back to the login fix',
    schedule: {kind: 'once', date: '2026-03-10', time: '09:30'},
  });

  archived.add('t1');
  now.t = saved.nextRunAt! + 60 * 60_000;
  await routines.tick();
  assert.equal(sent.length, 0, 'paused while archived');
  assert.equal(routines.list('t1').length, 1, 'kept, not removed');
  await assert.rejects(routines.runNow('t1', saved.id), /archived/);

  archived.delete('t1');
  await routines.tick();
  assert.equal(sent.length, 1, 'fires once after unarchiving');
  assert.deepEqual(routines.list('t1'), []);
});

test('the panel adds a schedule to a thread, but not to an archived one or a bot conversation', async () => {
  const now = {t: NINE};
  const {routines} = await setup(now);
  const threads: Record<string, {archivedAt: number | null}> = {
    t1: {archivedAt: null},
    old: {archivedAt: NINE - 1},
    bot: {archivedAt: null},
  };

  const handlers = threadRoutineHandlers({
    threadRoutines: routines,
    telemetry: {track: () => {}},
    store: {thread: (id: string | null) => (id ? threads[id] : undefined)},
    bots: {ofThread: (id: string) => (id === 'bot' ? {id: 'b1'} : undefined)},
  } as unknown as Parameters<typeof threadRoutineHandlers>[0]);

  const saved = await handlers.saveThreadRoutine('t1', {
    prompt: 'Check the deploy',
    schedule: {kind: 'weekdays', time: '10:00'},
  });

  assert.equal(saved.threadId, 't1');
  assert.equal(routines.list('t1').length, 1);

  const input = {
    prompt: 'x',
    schedule: {kind: 'daily', time: '10:00'},
  } as const;

  assert.throws(
    () => handlers.saveThreadRoutine('old', input),
    /archived, so its schedules are paused\. Unarchive it first/,
  );

  assert.throws(() => handlers.saveThreadRoutine('bot', input), /bot's/);
  assert.throws(() => handlers.saveThreadRoutine('gone', input), /not found/);
  assert.throws(
    () =>
      handlers.saveThreadRoutine('t1', {
        prompt: 'late',
        schedule: {kind: 'once', date: '2026-03-10', time: '08:00'},
      }),
    /already passed/,
  );

  assert.deepEqual(routines.list('old'), []);
  assert.deepEqual(routines.list('bot'), []);
});

test('two routines due on the same thread in one tick send only one and keep the second for the next idle tick', async () => {
  const now = {t: NINE};
  const {routines, sent} = await setup(now);

  routines.save('t1', {
    prompt: 'First reminder',
    schedule: {kind: 'once', date: '2026-03-10', time: '09:15'},
  });

  routines.save('t1', {
    prompt: 'Second reminder',
    schedule: {kind: 'once', date: '2026-03-10', time: '09:30'},
  });

  now.t = new Date(2026, 2, 10, 10, 0).getTime();
  await routines.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.message.text, 'First reminder');
  assert.equal(routines.list('t1').length, 1);
  assert.equal(routines.list('t1')[0]!.prompt, 'Second reminder');

  await routines.tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.message.text, 'Second reminder');
  assert.deepEqual(routines.list('t1'), []);
});

test('a recurring routine does not starve an overdue reminder with an earlier nextRunAt', async () => {
  const now = {t: NINE};
  const {routines, sent} = await setup(now);

  // Created first: hourly recurring routine (first due at 10:00).
  routines.save('t1', {
    prompt: 'Hourly check',
    schedule: {kind: 'hourly', minute: 0},
  });

  // Created second: one-off reminder due earlier (09:30).
  routines.save('t1', {
    prompt: 'Overdue reminder',
    schedule: {kind: 'once', date: '2026-03-10', time: '09:30'},
  });

  // Both are due by 10:05; the overdue reminder (09:30) must run before the hourly check (10:00).
  now.t = new Date(2026, 2, 10, 10, 5).getTime();
  await routines.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.message.text, 'Overdue reminder');

  // Next idle tick runs the hourly check.
  await routines.tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.message.text, 'Hourly check');
});

test('"Run now" on an overdue schedule is its run, and a paused one stays paused', async () => {
  const now = {t: NINE};
  const {routines, sent} = await setup(now);
  const schedule = {kind: 'daily', time: '10:00'} as const;
  const due = routines.save('t1', {prompt: 'Check the deploy', schedule});
  const paused = routines.save('t1', {
    prompt: 'Check the mail',
    schedule,
    enabled: false,
  });

  // It waited for two hours, as the thread was busy.
  now.t = due.nextRunAt! + 2 * 60 * 60_000;
  await routines.runNow('t1', due.id);
  await routines.runNow('t1', paused.id);
  await routines.tick();
  assert.equal(sent.length, 2);
  assert.deepEqual(routines.list('t1'), [
    {
      ...due,
      lastRunAt: now.t,
      nextRunAt: due.nextRunAt! + 24 * 60 * 60_000,
    },
    {...paused, lastRunAt: now.t},
  ]);
});

test('a schedule moved while its turn starts still runs at its new time', async () => {
  const now = {t: NINE};
  let started!: () => void;
  const routines = await ThreadRoutines.open({
    documents: new MemoryDocuments(),
    busy: () => false,
    send: () => new Promise<void>(resolve => (started = resolve)),
    changed: () => {},
    now: () => now.t,
  });

  const input = (time: string) => ({
    prompt: 'Ping me',
    schedule: {kind: 'once', date: '2026-03-10', time} as const,
  });

  const {id, nextRunAt} = routines.save('t1', input('09:30'));
  now.t = nextRunAt!;
  const tick = routines.tick();
  const moved = routines.save('t1', {id, ...input('11:00')});
  started();
  await tick;
  assert.deepEqual(routines.list('t1'), [moved]);
});
