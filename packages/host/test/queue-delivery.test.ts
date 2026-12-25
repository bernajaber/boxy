import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test, type TestContext} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import type {CoreEvent, TurnStatus} from '@n8n-werk/protocol';

import {connectInMemory, createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

// A real host, with its own settings, leases, sessions and files; only the model's replies are made up.

interface Reply {
  finish(): void;
  fail(): void;
}

/** Not the one a test mocks. */
const realSetTimeout = setTimeout;

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

/** A model that answers at once, or when told to while `hold` is set. */
function fakeModel() {
  const model = {
    hold: false,
    replies: [] as Reply[],
    onAsked: () => {},
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream({abortSignal}: {abortSignal?: AbortSignal}) {
      await new Promise<void>((resolve, reject) => {
        abortSignal?.addEventListener('abort', () =>
          reject(abortSignal.reason as Error),
        );

        model.replies.push({
          finish: resolve,
          fail: () => reject(new Error('the provider said no')),
        });

        if (!model.hold) resolve();
        model.onAsked();
      });

      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'done'});
            c.enqueue({type: 'text-end', id: 't'});
            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified: 'stop', raw: 'stop'},
            });

            c.close();
          },
        }),
      };
    },
  };

  return model;
}

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, {recursive: true, force: true});
});

function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'werk-queue-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'project'));

  return dir;
}

async function open(t: TestContext, dir: string, ephemeral = false) {
  const host = await createHost({
    env: {...testEnv(join(dir, 'data')), ephemeral},
    loadCatalog: false,
  });

  const {context: ctx} = host;
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= host.dispose(1000));
  t.after(close);

  const model = fakeModel();
  const runtime = ctx.runtime.bind(ctx);
  ctx.runtime = ((...args: Parameters<typeof runtime>) => ({
    ...runtime(...args),
    model,
    memoryModel: undefined,
  })) as unknown as typeof ctx.runtime;

  const events: CoreEvent[] = [];
  host.events.subscribe((name, payload) => {
    if (name === 'event') events.push(payload as CoreEvent);
  });

  const looks = new Set<() => void>();
  const lookAgain = () => looks.forEach(look => look());
  host.events.subscribe(lookAgain);
  model.onAsked = lookAgain;

  /** Resolves once `check` holds, looking again whenever the host says something or asks the model. */
  const until = (check: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      realSetTimeout(
        () => reject(new Error(`Never came true: ${check}`)),
        10_000,
      ).unref();

      const look = () => {
        if (!check()) return;
        looks.delete(look);
        resolve();
      };

      looks.add(look);
      look();
    });

  return {
    ctx,
    model,
    until,
    close,
    client: connectInMemory(
      host.dispatcher(() => ({}) as never),
      host.events,
    ),
    addModel() {
      const catalog = snapshotCatalog();
      const credentialId = ctx.settings.addCredential(
        {
          name: 'Local',
          providerId: 'custom',
          adapter: 'openai-compatible',
          baseURL: 'http://127.0.0.1:9/v1',
          apiKey: 'x',
        },
        listProviders(catalog),
      );

      return ctx.settings.addModels(
        [
          {
            kind: 'custom',
            name: 'Local model',
            modelId: 'local',
            credentialId,
            contextWindow: 100_000,
            reasoning: [],
          },
        ],
        catalog,
      )[0]!;
    },
    waiting: (threadId: string) =>
      ctx.queue.list(threadId).map(m => [m.text, m.steering]),
    /** What started a turn or steered one in the thread, in order. */
    read: (threadId: string) =>
      events.flatMap(e =>
        e.sessionId === threadId &&
        (e.type === 'turn.started' || e.type === 'turn.steered')
          ? [e.text]
          : [],
      ),
    ended: (threadId: string): TurnStatus[] =>
      events.flatMap(e =>
        e.sessionId === threadId && e.type === 'turn.finished'
          ? [e.status]
          : [],
      ),
  };
}

/** A host with a model and a project, and a thread whose first turn is running until its reply is let go. */
async function working(t: TestContext, dir: string) {
  const s = await open(t, dir);
  const modelId = s.addModel();
  s.model.hold = true;
  await s.client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: join(dir, 'project')}],
  });

  const threadId = await s.client.invoke('startThread', {
    projectId: s.ctx.store.projects.find(p => p.name === 'demo')!.id,
    text: 'first',
    attachments: [],
    autoTitle: false,
  });

  await s.until(() => s.model.replies.length === 1);

  const say = (text: string, mode: 'queue' | 'steer') =>
    s.client.invoke('queueMessage', {text, attachments: [], mode, threadId});

  const idOf = (text: string) =>
    s.ctx.queue.list(threadId).find(m => m.text === text)!.id;

  return {...s, modelId, threadId, say, idOf};
}

test('messages waiting when the app quits are there when it opens again, and go out when the user sends them', async t => {
  const dir = folder();
  const s = await working(t, dir);
  await s.say('queued', 'queue');
  await s.say('steered', 'steer');
  assert.deepEqual(s.waiting(s.threadId), [
    ['queued', false],
    ['steered', true],
  ]);

  await s.close();

  const again = await open(t, dir);
  assert.deepEqual(again.waiting(s.threadId), [
    ['queued', false],
    ['steered', false],
  ]);

  assert.deepEqual(again.read(s.threadId), []);

  const [first] = again.ctx.queue.list(s.threadId);
  await again.client.invoke('queuedMessage', s.threadId, first!.id, 'send');
  await again.until(() => again.ended(s.threadId).length === 2);
  assert.deepEqual(again.read(s.threadId), ['queued', 'steered']);
  await again.close();

  const last = await open(t, dir);
  assert.deepEqual(last.waiting(s.threadId), []);
});

test('the thread that sent a message hears of it leaving the queue, also after a restart', async t => {
  const dir = folder();
  const s = await working(t, dir);
  s.ctx.queue.add(s.threadId, {
    text: 'from another',
    attachments: [],
    intent: {kind: 'thread', threadId: 'other', title: 'Other'},
  });

  await s.close();
  const again = await open(t, dir);
  let told = 0;
  again.ctx.broadcastWorkspace = () => void told++;
  const [message] = again.ctx.queue.list(s.threadId);
  await again.client.invoke('queuedMessage', s.threadId, message!.id, 'remove');

  assert.equal(told, 1);
});

test("a one-off host leaves the app's waiting messages alone", async t => {
  const dir = folder();
  const s = await working(t, dir);
  await s.say('queued', 'queue');
  await s.close();

  const oneOff = await open(t, dir, true);
  assert.deepEqual(oneOff.waiting(s.threadId), []);
  oneOff.ctx.queue.add(s.threadId, {text: 'other', attachments: []});
  await oneOff.close();

  const again = await open(t, dir);
  assert.deepEqual(again.waiting(s.threadId), [['queued', false]]);
});

test('a message is on disk by the time the host says it took it', async t => {
  const dir = folder();
  const s = await working(t, dir);
  await s.ctx.store.flush();
  await s.say('queued', 'queue');

  // What a crash at this moment would leave behind.
  const crashed = folder();
  cpSync(dir, crashed, {recursive: true});

  const again = await open(t, crashed);
  assert.deepEqual(again.waiting(s.threadId), [['queued', false]]);
});

for (const how of [
  'sendMessage',
  'messageThread',
  'rewindThread',
  'startThread',
] as const)
  test(`so is one that waits for a git change (${how})`, async t => {
    const dir = folder();
    const s = await working(t, dir);
    s.model.replies[0]!.finish();
    await s.until(() => s.ended(s.threadId).length === 1);
    await s.ctx.threads.flush(s.threadId);
    s.ctx.gitQueue.holds = () => true;

    const message = {text: 'later', attachments: []};
    const send = {
      sendMessage: () => s.client.invoke('sendMessage', message),
      messageThread: () =>
        s.client.invoke('messageThread', s.threadId, message),
      rewindThread: () =>
        s.client.invoke('rewindThread', s.threadId, 0, message.text),
      startThread: () =>
        s.client.invoke('startThread', {
          ...message,
          projectId: s.ctx.store.thread(s.threadId)!.projectId,
          autoTitle: false,
        }),
    };

    await send[how]();
    const file = join(dir, 'data', 'message-queue.json');
    assert.ok(existsSync(file) && readFileSync(file, 'utf8').includes('later'));
  });

test('a queued message whose turn is refused stays in line, and goes out once a turn can start', async t => {
  const s = await working(t, folder());
  await s.say('one', 'queue');
  await s.say('two', 'queue');
  await s.client.invoke('removeModel', s.modelId);
  s.model.replies[0]!.finish();
  // It leaves the line to start its turn, and comes back once that is refused.
  await s.until(() => s.waiting(s.threadId).length === 1);
  await s.until(() => s.waiting(s.threadId).length === 2);
  assert.deepEqual(s.read(s.threadId), ['first']);

  s.addModel();
  s.model.hold = false;
  await s.client.invoke('queuedMessage', s.threadId, s.idOf('one'), 'send');
  await s.until(() => s.ended(s.threadId).length === 3);
  assert.deepEqual(s.read(s.threadId), ['first', 'one', 'two']);
});

test('withdrawing one of two steered messages takes back that one, whatever order they were steered in', async t => {
  const s = await working(t, folder());
  await s.say('A', 'queue');
  await s.say('B', 'queue');
  await s.client.invoke('queuedMessage', s.threadId, s.idOf('B'), 'steer');
  await s.client.invoke('queuedMessage', s.threadId, s.idOf('A'), 'steer');
  await s.client.invoke('queuedMessage', s.threadId, s.idOf('A'), 'unsteer');
  s.model.hold = false;
  s.model.replies[0]!.finish();
  await s.until(() => s.ended(s.threadId).length === 2);
  assert.deepEqual(s.read(s.threadId), ['first', 'B', 'A']);
  assert.deepEqual(s.waiting(s.threadId), []);
});

/** A bot that hears of every archived thread, in a host whose model answers at once. */
async function withBot(t: TestContext) {
  const dir = folder();
  const s = await open(t, dir);
  s.addModel();
  const project = s.ctx.store.createProject({
    name: 'demo',
    sources: [{kind: 'folder', path: join(dir, 'project')}],
  });

  const bot = s.ctx.bots.save(null, {
    name: 'Watcher',
    job: 'Watch.',
    mcpServers: [],
    policy: 'ask',
    routines: [],
    triggers: [
      {
        when: {source: 'loop', event: 'thread.archived', match: {}},
        prompt: 'Say what happened.',
        enabled: true,
      },
    ],
  });

  /** Archives threads with these titles at once, as "Archive all threads" does. */
  const archive = (...titles: string[]) =>
    s.client.invoke(
      'archiveThreads',
      titles.map(title => s.ctx.store.createThread(project.id, title).id),
      true,
    );

  /** The archived threads the bot was told about, in order. */
  const heard = () =>
    s.read(bot.threadId).map(text => /job \d/.exec(text)?.[0]);

  return {...s, threadId: bot.threadId, archive, heard};
}

test('events that arrive together each get their turn, in order', async t => {
  const s = await withBot(t);
  await s.archive('job 1', 'job 2', 'job 3', 'job 4', 'job 5');
  await s.until(() => s.ended(s.threadId).length === 5);
  assert.deepEqual(s.heard(), ['job 1', 'job 2', 'job 3', 'job 4', 'job 5']);
});

test('a bot goes on with the events that wait after one of its turns fails', async t => {
  const s = await withBot(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  s.model.hold = true;
  await s.archive('job 1');
  await s.until(() => s.model.replies.length === 1);
  await s.archive('job 2');
  s.model.hold = false;
  s.model.replies[0]!.fail();
  await s.until(() => s.ended(s.threadId).length === 1);
  assert.deepEqual(s.ended(s.threadId), ['failed']);
  // The queue hears of it once the session has wound down.
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(45_000);
  await s.until(() => s.ended(s.threadId).length === 2);
  assert.deepEqual(s.heard(), ['job 1', 'job 2']);
});

test("a deleted bot's waiting events go with it", async t => {
  const s = await withBot(t);
  s.model.hold = true;
  await s.archive('job 1');
  await s.until(() => s.model.replies.length === 1);
  await s.archive('job 2');
  await s.until(() => s.waiting(s.threadId).length === 1);
  await s.client.invoke('deleteBot', s.ctx.bots.all()[0]!.id);
  assert.deepEqual(s.waiting(s.threadId), []);
});
