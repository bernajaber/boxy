import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';

import {openLocalPostgres} from '../src/data/pg/local-pg.ts';
import {migrate} from '../src/data/pg/migrations.ts';
import {PgThreadLog} from '../src/data/pg/pg-storage.ts';
import type {Sql} from '../src/data/pg/sql.ts';

const openDbs: Sql[] = [];

afterEach(async () => {
  while (openDbs.length > 0) {
    await openDbs.pop()!.close();
  }
});

/** The database, counting the queries that reach it, and failing the next one that matches `failNext` if set. */
async function counted(): Promise<{
  sql: Sql;
  queries: () => number;
  failNext: (match: string) => void;
}> {
  const sql = await openLocalPostgres();
  openDbs.push(sql);
  await migrate(sql);
  let queries = 0;
  let fail: string | undefined;

  return {
    queries: () => queries,
    failNext: match => {
      fail = match;
    },
    sql: {
      async query(text, params) {
        queries++;

        if (fail && text.includes(fail)) {
          fail = undefined;
          throw new Error('injected failure');
        }

        return sql.query(text, params);
      },
      exec: text => sql.exec(text),
      transaction: fn =>
        sql.transaction(tx =>
          fn({
            async query(text, params) {
              queries++;

              if (fail && text.includes(fail)) {
                fail = undefined;
                throw new Error('injected failure');
              }

              return tx.query(text, params);
            },
            exec: text => tx.exec(text),
            transaction: inner => tx.transaction(inner),
            close: () => tx.close(),
          }),
        ),
      close: () => sql.close(),
    },
  };
}

const events = (n: number, tag = '') =>
  Array.from({length: n}, (_, i) => ({
    type: 'turn.started',
    seq: i + 1,
    tag: `${tag}${i}`,
  })) as never[];

test('reading a thread again, and checking its versions, does not reach the database', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql);
  await log.write('t', {history: [], events: events(20)});

  const before = db.queries();
  assert.equal((await log.read('t')).events.length, 20);
  assert.equal((await log.read('t')).events.length, 20);
  await log.version('t');
  await log.eventsVersion('t');
  await log.size('t');
  assert.equal(db.queries(), before, 'all answered from what is held');

  // A fresh start (nothing held) reads the rows once, then holds them.
  const fresh = new PgThreadLog(db.sql);
  const cold = db.queries();
  assert.deepEqual(await fresh.read('t'), await log.read('t'));
  const afterFirst = db.queries();
  assert.ok(afterFirst > cold);
  await fresh.read('t');
  await fresh.version('t');
  assert.equal(db.queries(), afterFirst);
});

test('versions follow writes, journal steps and removal', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql);
  await log.write('t', {history: [], events: events(3)});
  const v = await log.version('t');
  const ev = await log.eventsVersion('t');

  await log.appendJournal('t', {seq: 4} as never);
  assert.equal(
    await log.version('t'),
    v,
    'a journal step leaves the saved version',
  );

  assert.notEqual(await log.eventsVersion('t'), ev);

  await log.write('t', {history: [], events: events(4)});
  assert.ok((await log.version('t')) > v);
  assert.deepEqual(
    await new PgThreadLog(db.sql).journal('t'),
    [],
    'writing a thread atomically clears its journal',
  );

  await log.clearJournal('t');

  // What's held agrees with what a fresh start reads.
  const fresh = new PgThreadLog(db.sql);
  assert.equal(await fresh.version('t'), await log.version('t'));
  assert.equal(await fresh.eventsVersion('t'), await log.eventsVersion('t'));
  assert.equal(await fresh.size('t'), await log.size('t'));

  await log.remove('t');
  assert.equal(await log.version('t'), 0);
  assert.deepEqual(await log.read('t'), {history: [], events: []});
});

test('the cache keeps to its budget, dropping the least recently used thread first', async () => {
  const db = await counted();
  const one = JSON.stringify(events(10, 'a')).length + 2;
  const log = new PgThreadLog(db.sql, one * 2 + 10);

  await log.write('a', {history: [], events: events(10, 'a')});
  await log.write('b', {history: [], events: events(10, 'b')});
  await log.read('a'); // a is now the most recent
  await log.write('c', {history: [], events: events(10, 'c')});

  assert.equal(log.cacheStats().threads, 2);
  assert.ok(log.cacheStats().chars <= one * 2 + 10);

  const before = db.queries();
  await log.read('a');
  await log.read('c');
  assert.equal(db.queries(), before, 'a and c are held');
  assert.deepEqual(
    (await log.read('b')).events,
    events(10, 'b'),
    'b reads from the database',
  );

  assert.ok(db.queries() > before);

  // One thread bigger than the whole budget is read, not held.
  const small = new PgThreadLog(db.sql, 1);
  await small.read('a');
  assert.equal(small.cacheStats().threads, 0);
});

test('a failed save leaves reads giving what is kept', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql);
  await log.write('t', {history: [], events: events(5)});
  const v = await log.version('t');

  db.failNext('insert into thread_logs');
  await assert.rejects(() =>
    log.write('t', {history: [], events: events(8, 'x')}),
  );

  assert.equal(await log.version('t'), v);
  assert.deepEqual((await log.read('t')).events, events(5));

  // And the next save still writes the whole change.
  await log.write('t', {history: [], events: events(8, 'x')});
  assert.deepEqual(
    (await new PgThreadLog(db.sql).read('t')).events,
    events(8, 'x'),
  );
});

test('forgetting drops everything held, for tables changed behind its back', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql);
  await log.write('t', {history: [], events: events(5)});
  await db.sql.exec(
    'truncate thread_logs, thread_messages, thread_events, thread_journal',
  );

  log.forget();
  assert.equal(await log.version('t'), 0);
  assert.deepEqual(await log.read('t'), {history: [], events: []});
});

test('readEvents skips thread_messages and empty journals skip thread_journal', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql);
  await log.write('t', {
    history: [{role: 'user', content: 'hi'} as never],
    events: events(4),
  });

  // Fresh instance with cold cache: readEvents loads metas + thread_events only (no thread_messages).
  const fresh = new PgThreadLog(db.sql);
  const before = db.queries();
  assert.equal((await fresh.readEvents('t')).length, 4);
  assert.equal(db.queries() - before, 2, 'metas + thread_events only');

  // Empty journal (journal_version === 0) hits zero SQL queries.
  const beforeJournal = db.queries();
  assert.deepEqual(await fresh.journal('t'), []);
  assert.equal(db.queries(), beforeJournal);

  // After append + clear, journal_version is non-zero; a fresh instance still knows from allMetas() that the journal is empty.
  await fresh.appendJournal('t', {seq: 5} as never);
  assert.equal((await fresh.journal('t')).length, 1);
  await fresh.clearJournal('t');
  const afterClear = db.queries();
  assert.deepEqual(await fresh.journal('t'), []);
  assert.equal(db.queries(), afterClear, 'clearJournal marks empty');

  const fresh2 = new PgThreadLog(db.sql);
  await fresh2.version('t');
  const q1 = db.queries();
  assert.deepEqual(await fresh2.journal('t'), []);
  assert.equal(
    db.queries(),
    q1,
    'allMetas() seeds emptyJournals even when journal_version > 0',
  );

  // When a journal actually has rows on disk, a fresh instance still reads them.
  await fresh2.appendJournal('t', {seq: 6} as never);
  const fresh3 = new PgThreadLog(db.sql);
  await fresh3.version('t');
  assert.equal((await fresh3.journal('t')).length, 1);
});

test('readEventsWithMeta batches meta + events + journal in one transaction and journalIds returns only journaled threads', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql, undefined, 'default', true);

  await log.write('clean', {history: [], events: events(3)});
  await log.write('dirty', {history: [], events: events(2)});
  await log.appendJournal('dirty', {seq: 9} as never);

  assert.deepEqual(await log.journalIds(), ['dirty']);

  const reader = new PgThreadLog(db.sql, undefined, 'default', true);

  const q0 = db.queries();
  const clean = await reader.readEventsWithMeta('clean');
  assert.equal(clean.events.length, 3);
  assert.deepEqual(clean.journal, []);
  assert.ok(clean.version > 0);
  assert.ok(clean.size > 0);
  // 1 meta query + 1 events query (skipped thread_journal because has_journal=false), inside a single tx.
  assert.equal(db.queries() - q0, 2);

  // Second read hits the cached events text: only 1 meta query to validate version.
  const q1 = db.queries();
  const cleanCached = await reader.readEventsWithMeta('clean');
  assert.equal(cleanCached.events.length, 3);
  assert.equal(db.queries() - q1, 1);

  // Thread with a journal reads meta + events + journal.
  const dirty = await reader.readEventsWithMeta('dirty');
  assert.equal(dirty.events.length, 2);
  assert.equal(dirty.journal.length, 1);
});

test('incremental writes reuse unchanged prefixes for appends and tail replacements while keeping reads and cache exact', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql);

  const m0 = {
    role: 'user',
    content: 'turn 1 question',
    providerOptions: {rokura: {context: {cwd: '/repo', branch: 'main'}}},
  } as never;

  const m1 = {
    role: 'assistant',
    content: 'turn 1 answer',
  } as never;

  const e0 = {type: 'turn.started', seq: 1} as never;
  const e1 = {type: 'assistant.delta', seq: 2, text: 'hello '} as never;
  const e2 = {type: 'assistant.delta', seq: 3, text: 'world'} as never;
  const e3 = {type: 'turn.finished', seq: 4} as never;

  await log.write('inc', {history: [m0, m1], events: [e0, e1, e2, e3]});

  // 1. Background memory completion: replaces only the last message and appends a memory.updated event.
  const m1WithObs = {
    role: 'assistant',
    content: 'turn 1 answer',
    providerOptions: {
      rokura: {observation: {observations: 'fact 1\n'}},
    },
  } as never;

  const e4 = {type: 'memory.updated', seq: 5} as never;
  await log.write('inc', {
    history: [m0, m1WithObs],
    events: [e0, e1, e2, e3, e4],
  });

  // Cache stays warm (0 SQL queries on read) and matches a fresh DB reader.
  const qAfterTailReplace = db.queries();
  const cachedAfterReplace = await log.read('inc');
  assert.equal(db.queries(), qAfterTailReplace);
  const fresh1 = await new PgThreadLog(db.sql).read('inc');
  assert.deepEqual(cachedAfterReplace, fresh1);
  assert.equal(fresh1.history.length, 2);
  assert.equal(fresh1.events.length, 4); // e1+e2 compacted into 1 delta

  // 2. Turn 2 append: same prefix refs + new turn with delta-packed context & observation.
  const m2 = {
    role: 'user',
    content: 'turn 2 question',
    providerOptions: {
      rokura: {context: {cwd: '/repo', branch: 'feat'}},
    },
  } as never;

  const m3 = {
    role: 'assistant',
    content: 'turn 2 answer',
    providerOptions: {
      rokura: {observation: {observations: 'fact 1\nfact 2\n'}},
    },
  } as never;

  const e5 = {type: 'turn.started', seq: 6} as never;
  const e6 = {type: 'turn.finished', seq: 7} as never;
  await log.write('inc', {
    history: [m0, m1WithObs, m2, m3],
    events: [e0, e1, e2, e3, e4, e5, e6],
  });

  const qAfterAppend = db.queries();
  const cachedAfterAppend = await log.read('inc');
  assert.equal(db.queries(), qAfterAppend);
  const fresh2 = new PgThreadLog(db.sql);
  assert.deepEqual(cachedAfterAppend, await fresh2.read('inc'));
  assert.equal(await fresh2.size('inc'), await log.size('inc'));
  const win = await fresh2.readTurnWindow('inc', 2);
  assert.equal(win?.totalTurns, 2);
  assert.equal(win?.messages.length, 2);
});

test('incremental event compaction falls back when dropping a leading tool.output exposes an adjacent assistant.delta', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql);

  const d1 = {type: 'assistant.delta', seq: 1, text: 'hello '} as never;
  await log.write('merge-delta', {history: [], events: [d1]});

  const out = {
    type: 'tool.output',
    seq: 2,
    callId: 'c1',
    chunk: 'partial',
  } as never;

  const d2 = {type: 'assistant.delta', seq: 3, text: 'world'} as never;
  const fin = {
    type: 'tool.finished',
    seq: 4,
    callId: 'c1',
    output: 'full output',
  } as never;

  await log.write('merge-delta', {history: [], events: [d1, out, d2, fin]});

  const stored = await new PgThreadLog(db.sql).read('merge-delta');
  assert.deepEqual(stored.events, [
    {type: 'assistant.delta', seq: 3, text: 'hello world'},
    fin,
  ]);

  assert.deepEqual((await log.read('merge-delta')).events, stored.events);
});

test('incremental event compaction drops a late tool.output for a previously finished tool call', async () => {
  const db = await counted();
  const log = new PgThreadLog(db.sql);

  const fin = {
    type: 'tool.finished',
    seq: 1,
    callId: 'c1',
    output: 'done',
  } as never;

  await log.write('late-output', {history: [], events: [fin]});

  const lateOut = {
    type: 'tool.output',
    seq: 2,
    callId: 'c1',
    chunk: 'stale chunk',
  } as never;

  const after = {
    type: 'assistant.delta',
    seq: 3,
    text: 'all set',
  } as never;

  await log.write('late-output', {
    history: [],
    events: [fin, lateOut, after],
  });

  const expected = [fin, after];
  assert.deepEqual((await log.read('late-output')).events, expected);
  const fresh = await new PgThreadLog(db.sql).read('late-output');
  assert.deepEqual(fresh.events, expected);
});

test('the first save after reopening a thread whose context changed writes only the new rows', async () => {
  const db = await counted();
  const turn = (text: string, environment: string) => [
    {
      role: 'user',
      content: text,
      providerOptions: {
        rokura: {at: 1, context: {Environment: environment, Skills: 'S'}},
      },
    },
    {role: 'assistant', content: `answer to ${text}`},
  ];

  const history = [
    ...turn('a', 'Monday'),
    ...turn('b', 'Tuesday'),
    ...turn('c', 'Tuesday'),
    ...turn('d', 'Tuesday'),
  ] as never[];

  await new PgThreadLog(db.sql).write('t', {history, events: events(4)});

  // Which transaction wrote each row: a row that is deleted and inserted again gets a new one.
  const writers = async () =>
    (
      await db.sql.query<{xmin: string}>(
        "select xmin::text from thread_messages where thread_id = 't' order by idx",
      )
    ).map(r => r.xmin);

  const before = await writers();
  const reopened = new PgThreadLog(db.sql);
  const saved = await reopened.read('t');
  assert.deepEqual(saved.history, history);

  const next = [...saved.history, ...(turn('e', 'Tuesday') as never[])];
  await reopened.write('t', {history: next, events: events(5)});

  const after = await writers();
  assert.equal(after.length, 10);
  assert.deepEqual(after.slice(0, 8), before, 'the old rows are untouched');
  assert.deepEqual((await new PgThreadLog(db.sql).read('t')).history, next);
});

test('a read overtaken by a save loses nothing of that save, now or after the thread is opened again', async () => {
  const db = await counted();
  const message = (text: string) => ({role: 'user' as const, content: text});
  const first = {history: [message('one')], events: events(3, 'one')};
  await new PgThreadLog(db.sql).write('t', first);

  // The answers to the whole-thread read are held until the save is done, as when a long thread is read.
  let release = () => {};

  const saved = new Promise<void>(resolve => (release = resolve));

  let bothAnswered = () => {};

  const answered = new Promise<void>(resolve => (bothAnswered = resolve));
  let held = 0;
  const log = new PgThreadLog({
    ...db.sql,
    async query(text, params) {
      const rows = await db.sql.query(text, params);

      if (/from thread_(messages|events) where/.test(text)) {
        if (++held === 2) bothAnswered();
        await saved;
      }

      return rows as never;
    },
  });

  const reading = log.read('t');
  await answered;
  const second = {
    history: [...first.history, message('two')],
    events: [...first.events, ...events(2, 'two')],
  };

  await log.write('t', second);
  release();
  assert.deepEqual(await reading, first, 'the read is from before the save');

  const third = {
    history: [...second.history, message('three')],
    events: [...second.events, ...events(1, 'three')],
  };

  await log.write('t', third);
  assert.deepEqual(await log.read('t'), third);

  // Opened again from what is held, and continued.
  const opened = await log.read('t');
  const fourth = {
    history: [...opened.history, message('four')],
    events: [...opened.events, ...events(1, 'four')],
  };

  await log.write('t', fourth);
  assert.deepEqual(await new PgThreadLog(db.sql).read('t'), {
    history: [...third.history, message('four')],
    events: [...third.events, ...events(1, 'four')],
  });
});

test('a thread deleted while it is saved does not lock against the save', async () => {
  const sql = await openLocalPostgres();
  openDbs.push(sql);
  await migrate(sql);
  const saving = new PgThreadLog(sql);
  const deleting = new PgThreadLog(sql);

  // Postgres ends one of two that wait for each other.
  for (let i = 0; i < 40; i++) {
    const id = `t${i}`;
    await saving.write(id, {history: [], events: events(1)});
    await saving.appendJournal(id, {seq: 2} as never);
    await Promise.all([
      saving.write(id, {history: [], events: events(3)}),
      deleting.remove(id),
    ]);
  }
});
