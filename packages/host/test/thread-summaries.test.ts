import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4, simulateReadableStream} from 'ai/test';

import {openStorage} from '../src/data/pg/open-storage.ts';
import {PgOrgEventStore} from '../src/data/pg/pg-org-events.ts';
import {isPgStorage} from '../src/data/pg/pg-storage.ts';
import {connectInMemory, createHost, type Host} from '../src/index.ts';
import {runMemorySql} from '../src/memory/memory-sql-tool.ts';
import {
  destroyThread,
  sweepOrphanedStorage,
} from '../src/threads/archive-purge.ts';
import {testEnv} from './host-env.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

const usage = {
  inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 1, text: 1, reasoning: 0},
};

const finishReason = {unified: 'stop', raw: 'stop'} as const;

/** A host on a real database, whose model answers a turn with enough text for the thread to be summarised after it. */
async function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'werk-summaries-'));
  const work = join(dataDir, 'project');
  mkdirSync(work);
  const opened = await openStorage(dataDir, true);
  const host: Host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage: opened.storage,
  });

  const {store, storage} = host.context;
  assert.ok(isPgStorage(storage));

  /** Called when a summary is asked for; it's written once this is done. */
  let summarising = async () => {};

  const answering = (text: string, before = async () => {}) =>
    new MockLanguageModelV4({
      doStream: async () => {
        await before();

        return {
          stream: simulateReadableStream({
            chunks: [
              {type: 'text-start', id: 't'},
              {type: 'text-delta', id: 't', delta: text},
              {type: 'text-end', id: 't'},
              {type: 'finish', usage, finishReason},
            ],
          }),
        };
      },
    });

  const model = answering('word '.repeat(40_000));
  const observer = answering(
    '<observations>\n* The codename is walrus\n</observations>',
    () => summarising(),
  );

  host.context.runtime = () =>
    ({
      model,
      memoryModel: {model: observer},
      sandbox: new LocalSandbox({root: work, isolation: 'none'}),
      inputs: {image: true, pdf: false},
      contextWindow: 200_000,
      label: 'fake',
    }) as never;

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  await client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: work}],
  });

  t.after(async () => {
    client.close();
    await host.dispose(1000);
    rmSync(dataDir, {recursive: true, force: true});
  });

  return {
    host,
    storage,
    onSummarising: (fn: typeof summarising) => {
      summarising = fn;
    },
    /** Runs one turn in a new thread and gives its id. */
    async turn(text: string): Promise<string> {
      await client.invoke('newThread', store.projects[0]!.id);
      const finished = new Promise<void>(resolve =>
        client.on('event', e => {
          if (e.type === 'turn.finished') resolve();
        }),
      );

      await client.invoke('sendMessage', {text, attachments: []});
      await finished;

      return store.activeThreadId!;
    },
    /** The threads whose summary the agent's memory tool gives. */
    async summarised(): Promise<unknown[]> {
      const {rows} = await runMemorySql(
        {sql: storage.sql, accountId: storage.accountId},
        "select container_id from events where source_type = 'session_summary' and body like '%walrus%' order by occurred_at",
      );

      return rows.map(r => r.container_id);
    },
  };
}

/** Waits for a summary, which is saved in the background; the assertion after it says when it never comes. */
async function eventually(done: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200 && !(await done()); i++)
    await new Promise(resolve => setTimeout(resolve, 25));
}

test("deleting a thread takes its summary from the agent's memory, and leaves the others", async t => {
  const f = await fixture(t);
  const kept = await f.turn('one');
  const deleted = await f.turn('two');
  await eventually(async () => (await f.summarised()).length === 2);
  assert.deepEqual(await f.summarised(), [kept, deleted]);

  await destroyThread(f.host.context, deleted);
  assert.deepEqual(await f.summarised(), [kept]);
});

test('a thread deleted while its summary is being written leaves none', async t => {
  const f = await fixture(t);

  let answer = () => {};

  const answered = new Promise<void>(resolve => (answer = resolve));
  const asked = new Promise<void>(resolve => {
    f.onSummarising(() => {
      resolve();

      return answered;
    });
  });

  const deleted = await f.turn('one');
  await asked;
  await destroyThread(f.host.context, deleted);
  f.onSummarising(async () => {});
  answer();

  const next = await f.turn('two');
  const onlyNext = async () => String(await f.summarised()) === next;
  await eventually(onlyNext);
  assert.deepEqual(await f.summarised(), [next]);
});

test('a thread deleted while its summary is being saved leaves none', async t => {
  const f = await fixture(t);
  const {sql} = f.storage;

  let save = () => {};

  let reached = () => {};

  let written = () => {};

  const go = new Promise<void>(resolve => (save = resolve));
  const saving = new Promise<void>(resolve => (reached = resolve));
  const saved = new Promise<void>(resolve => (written = resolve));

  f.storage.sql = {
    exec: text => sql.exec(text),
    close: () => sql.close(),
    transaction: fn => sql.transaction(fn),
    queryAsReader: (...args) => sql.queryAsReader(...args),
    async query(text, params) {
      if (!text.includes('insert into org_events'))
        return sql.query(text, params);

      reached();
      await go;
      const rows = await sql.query(text, params);
      written();

      return rows as never;
    },
  };

  const deleted = await f.turn('one');
  await saving;
  await destroyThread(f.host.context, deleted);
  save();
  await saved;
  await eventually(async () => (await f.summarised()).length === 0);
  assert.deepEqual(await f.summarised(), []);
});

test('the clean-up takes the summaries of threads deleted earlier, not of one whose record was never saved', async t => {
  const f = await fixture(t);
  const kept = await f.turn('one');
  await eventually(async () => (await f.summarised()).length === 1);
  const summaries = new PgOrgEventStore(f.storage.sql, f.storage.accountId);

  for (const [i, externalId] of ['unsaved', 'deleted'].entries())
    await summaries.upsert({
      sourceType: 'session_summary',
      externalId,
      title: externalId,
      body: 'The codename was walrus',
      visibility: 'private',
      occurredAt: Date.now() + 1000 + i,
    });

  await f.storage.threadLog.write('unsaved', {history: [], events: []});
  assert.deepEqual(await f.summarised(), [kept, 'unsaved', 'deleted']);

  await sweepOrphanedStorage(f.host.context);
  assert.deepEqual(await f.summarised(), [kept, 'unsaved']);
});
