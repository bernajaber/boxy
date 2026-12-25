import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {SessionInfo} from '@n8n-werk/protocol/host-api/types';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {openStorage} from '../src/data/pg/open-storage.ts';
import {bodyJson, scrubNulJson} from '../src/data/pg/pg-helpers.ts';
import type {PgStorage} from '../src/data/pg/pg-storage.ts';
import {connectInMemory, createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

const usage = {
  inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 1, text: 1, reasoning: 0},
};

/** A host on real Postgres that can restart on its data; its model runs `calls` in turn, then says "Done". */
async function setup(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'half-emoji-'));
  const work = join(dataDir, 'project');
  mkdirSync(work);
  const calls: {toolName: string; input: object}[] = [];

  const model = new MockLanguageModelV4({
    doStream: async () => {
      const call = calls.shift();

      return {
        stream: new ReadableStream({
          start(c) {
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolName: call.toolName,
                toolCallId: `c${model.doStreamCalls.length}`,
                input: JSON.stringify(call.input),
              });
            else {
              c.enqueue({type: 'text-start', id: 't'});
              c.enqueue({type: 'text-delta', id: 't', delta: 'Done'});
              c.enqueue({type: 'text-end', id: 't'});
            }

            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {
                unified: call ? 'tool-calls' : 'stop',
                raw: 'test',
              },
            });

            c.close();
          },
        }),
      };
    },
  });

  let stop = async () => {};

  const project = {
    name: 'demo',
    sources: [{kind: 'folder' as const, path: work}],
  };

  const boot = async () => {
    const {storage} = await openStorage(dataDir, true);
    const host = await createHost({
      env: testEnv(dataDir),
      loadCatalog: false,
      storage,
    });

    host.context.runtime = () =>
      ({
        model,
        sandbox: new LocalSandbox({root: work, isolation: 'none'}),
        inputs: {image: true, pdf: false},
        label: 'fake',
      }) as never;

    const app = connectInMemory(
      host.dispatcher(() => ({}) as never),
      host.events,
    );

    stop = async () => {
      stop = async () => {};

      await host.dispose(1000);
    };

    /** Sends to the open thread, a new one when there's none, and gives the turn's events. */
    const send = async (text: string) => {
      const events: CoreEvent[] = [];
      const finished = new Promise<void>(resolve =>
        app.on('event', e => {
          events.push(e);
          if (e.type === 'turn.finished') resolve();
        }),
      );

      await app.invoke('sendMessage', {text, attachments: []});
      await finished;

      return events;
    };

    return {app, ctx: host.context, send, sql: (storage as PgStorage).sql};
  };

  t.after(async () => {
    await stop();
    rmSync(dataDir, {recursive: true, force: true});
  });

  return {
    boot,
    calls,
    dataDir,
    model,
    project,
    restart: async () => {
      await stop();

      return boot();
    },
  };
}

/** The user's messages in the events, in order. */
const asked = (events: readonly CoreEvent[]) =>
  events.flatMap(e => (e.type === 'turn.started' ? [e.text] : []));

test('bodyJson replaces what Postgres refuses, in values and keys, and nothing else', () => {
  assert.equal(
    bodyJson({high: 'a\ud83d', low: '\ude80b', nul: 'a\0b', 'k\ud83d': [1]}),
    '{"high":"a\uFFFD","low":"\uFFFDb","nul":"a\uFFFDb","k\uFFFD":[1]}',
  );

  const fine = {emoji: '🚀', literal: String.raw`\ud83d \u0000 \\`};
  assert.equal(bodyJson(fine), JSON.stringify(fine));

  // As other writers of JSON may have it: upper case, a whole emoji as escapes, and the halves the wrong way around.
  assert.equal(
    scrubNulJson(
      String.raw`["\uD83D","\ud83d\ude80","\ude80\ud83d","\\\ud83d"]`,
    ),
    String.raw`["�","\ud83d\ude80","��","\\�"]`,
  );

  assert.equal(
    bodyJson(JSON.parse('{"__proto__":{"a":1},"nul":"\\u0000"}')),
    '{"__proto__":{"a":1},"nul":"�"}',
  );
});

test('a thread with a script step cut inside an emoji keeps its turns over a restart', async t => {
  const s = await setup(t);
  const {app, ctx, send} = await s.boot();
  await ctx.settings.update({featureFlags: {scriptMode: true}});
  await app.invoke('createProject', s.project);

  // A step's output is cut to 1,999 characters and an ellipsis: here, between the halves of the emoji.
  s.calls.push({
    toolName: 'run_script',
    input: {
      title: 'List',
      code: `await sh("printf 'a%.0s' $(seq 1998); printf '🚀 and more'")`,
    },
  });

  const events = await send('List the files');
  const steps = events.flatMap(e =>
    e.type === 'tool.finished' ? (e.scriptSteps ?? []) : [],
  );

  assert.deepEqual(
    steps.map(step => step.output),
    [`${'a'.repeat(1998)}…`],
  );

  await send('Second message');
  const threadId = ctx.store.activeThreadId!;

  const after = await s.restart();
  const session = await after.app.invoke('getSession');
  assert.equal(session.threadId, threadId);
  assert.deepEqual(asked(session.events), ['List the files', 'Second message']);

  await after.send('Third message');
  const prompt = JSON.stringify(s.model.doStreamCalls.at(-1)!.prompt);
  assert.match(prompt, /List the files.*Second message.*Third message/);
});

test('a thread whose title is cut at an emoji is still listed after a restart', async t => {
  const s = await setup(t);
  const {app, ctx, send} = await s.boot();
  await app.invoke('createProject', s.project);
  await send(`${'a'.repeat(58)}🚀 is where the title is cut`);
  const threadId = ctx.store.activeThreadId!;

  const after = await s.restart();
  assert.equal(after.ctx.store.thread(threadId)?.title, `${'a'.repeat(58)}…`);
});

test('text that comes in with half an emoji is saved and can be queried', async t => {
  const s = await setup(t);
  const {app, ctx, send} = await s.boot();
  await app.invoke('createProject', s.project);
  await send('Cut \ud83d');
  const threadId = ctx.store.activeThreadId!;

  const after = await s.restart();
  assert.equal(after.ctx.store.thread(threadId)?.title, 'Cut \uFFFD');
  const session = await after.app.invoke('getSession');
  assert.deepEqual(asked(session.events), ['Cut \uFFFD']);

  // Postgres takes such a message, but then can't read its role, which every memory query does.
  const roles = await after.sql.query(
    `select body->>'role' as role from thread_messages where thread_id = $1 order by idx`,
    [threadId],
  );

  assert.deepEqual(roles, [{role: 'user'}, {role: 'assistant'}]);
});

test('a turn kept only in the journal, with half an emoji from an older version, is recovered', async t => {
  const s = await setup(t);
  const first = await s.boot();
  await first.app.invoke('createProject', s.project);
  await first.send('First message');
  const threadId = first.ctx.store.activeThreadId!;

  // Restarted so that no turn's lease or save is under way while the journal is written as it was left.
  const {ctx, sql} = await s.restart();
  await ctx.store.releaseThreadLease(threadId);
  const seq = (await ctx.threads.events(threadId)).at(-1)!.seq + 1;
  await ctx.store.appendJournal(threadId, {
    events: [
      {type: 'turn.started', sessionId: threadId, seq, text: 'Cut HALF'},
    ],
  });

  await sql.query(
    String.raw`update thread_journal set body = replace(body::text, 'HALF', '\ud83d')::json where thread_id = $1`,
    [threadId],
  );

  const opened = await s.restart();
  assert.equal((await opened.app.invoke('getSession')).error, null);

  const again = await s.restart();
  assert.deepEqual(asked((await again.app.invoke('getSession')).events), [
    'First message',
    'Cut \uFFFD',
  ]);
});

test('a thread that cannot be loaded keeps its error until it can', async t => {
  const s = await setup(t);
  const {app, send} = await s.boot();
  await app.invoke('createProject', s.project);
  await send('First message');

  const after = await s.restart();
  await after.sql.exec(
    'alter table thread_events rename to thread_events_away',
  );

  assert.match((await after.app.invoke('getSession')).error!, /thread_events/);

  const pushed: SessionInfo[] = [];
  after.app.on('sessionChanged', info => pushed.push(info));

  // Sent when only settings changed, without the thread's events.
  await after.ctx.broadcastSession(false);
  assert.match(pushed.at(-1)!.error!, /thread_events/);

  await after.sql.exec(
    'alter table thread_events_away rename to thread_events',
  );

  await after.ctx.broadcastSession(false);
  assert.equal(pushed.at(-1)!.error, null);
  assert.deepEqual(asked(pushed.at(-1)!.events), ['First message']);

  await after.ctx.broadcastSession(false);
  assert.equal(pushed.at(-1)!.eventsOmitted, true);
});

test('a slow load of the thread left behind does not clear the error of the one shown', async t => {
  const s = await setup(t);
  const {app, ctx, send} = await s.boot();
  await app.invoke('createProject', s.project);
  await send('First message');
  const broken = ctx.store.activeThreadId!;
  const slow = ctx.store.createThread(ctx.store.activeProjectId!, 'Slow').id;

  const eventTail = ctx.threads.eventTail.bind(ctx.threads);

  let finish = () => {};

  const loaded = new Promise<void>(resolve => (finish = resolve));

  ctx.threads.eventTail = async (id, limit) => {
    if (id === broken) throw new Error('unreadable');
    await loaded;

    return eventTail(id, limit);
  };

  ctx.store.setActive(ctx.store.activeProjectId, slow);
  const left = ctx.sessionInfo();
  ctx.store.setActive(ctx.store.activeProjectId, broken);
  assert.equal((await ctx.sessionInfo()).error, 'unreadable');
  finish();
  assert.equal((await left).error, null);

  assert.equal((await ctx.sessionInfo(false)).error, 'unreadable');
});
