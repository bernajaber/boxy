import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import type {BotInput} from '@n8n-werk/protocol/host-api/bots';

import {openStorage} from '../src/data/pg/open-storage.ts';
import {connectInMemory, type Host, type HostOptions} from '../src/index.ts';
import {threadStarterHost} from '../src/threads/thread-starter.ts';
import {fakeModel, openHost, type Reply} from './interrupted-turn-host.ts';
import {sharePostgresForFile} from './shared-postgres.ts';

sharePostgresForFile();

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;

  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Timed out: ${check}`);
    await wait(10);
  }
}

/** Keeps calls of a method waiting, as slow storage does: `reached` once one is made, and `go` lets them on. */
function hold<T extends object>(t: TestContext, target: T, name: keyof T) {
  let go!: () => void;
  const opened = new Promise<void>(resolve => (go = resolve));
  const real = (target[name] as (...args: unknown[]) => unknown).bind(target);
  const {mock} = t.mock.method(target, name, (async (...args: unknown[]) => {
    await opened;

    return real(...args);
  }) as never);

  return {go, reached: () => until(() => mock.callCount() > 0)};
}

/** A real host with one project in a git checkout, used as the app's window uses it, and a model that gives `replies`. */
async function setup(
  t: TestContext,
  replies: Reply[] = [],
  options: Partial<HostOptions> = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'turn-start-')));
  const work = join(dir, 'app');
  mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'config', 'user.email', 't@example.com');
  git(work, 'config', 'user.name', 't');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'init');

  const model = fakeModel(replies);
  const host = await openHost(join(dir, 'data'), model, options);
  const {context: ctx} = host;
  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  t.after(async () => {
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  });

  await client.invoke('createProject', {
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const projectId = ctx.store.activeProjectId!;
  const events: CoreEvent[] = [];
  client.on('event', e => events.push(e));

  return {
    dir,
    work,
    model,
    host,
    ctx,
    client,
    projectId,
    /** Every event the windows got. */
    events,
    say: (text: string) =>
      client.invoke('sendMessage', {text, attachments: [], typed: true}),
    stop: () => client.invoke('send', {type: 'session.cancel'}),
    /** The open thread, once the model was asked `calls` times. */
    async asked(calls: number) {
      await until(() => model.doStreamCalls.length === calls);

      return ctx.store.activeThreadId!;
    },
    async idle(id: string) {
      await until(() => !ctx.threads.running(id));
      await ctx.threads.flush(id);
    },
    /** Sends each message and waits for its answer. Returns the thread. */
    async talk(...texts: string[]) {
      for (const text of texts) {
        const asked = model.doStreamCalls.length;
        await client.invoke('sendMessage', {text, attachments: []});
        await until(() => model.doStreamCalls.length > asked);
        await until(() => !ctx.threads.running(ctx.store.activeThreadId!));
      }

      const id = ctx.store.activeThreadId!;
      await ctx.threads.flush(id);

      return id;
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** The settings name a model, for what asks for one outside a turn; nothing answers at its address. */
function addModel({settings}: Host['context']) {
  const credentialId = settings.addCredential(
    {
      name: 'Test',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKey: 'x',
    },
    listProviders(snapshotCatalog()),
  );

  settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Model',
        modelId: 'model',
        credentialId,
        contextWindow: 64_000,
        reasoning: [],
      },
    ],
    snapshotCatalog(),
  );
}

/** Each turn as its message and how it ended. */
const turns = (events: readonly CoreEvent[]) =>
  events.flatMap(e =>
    e.type === 'turn.started'
      ? [e.text]
      : e.type === 'turn.finished'
        ? [e.status]
        : [],
  );

/** Storage that stays open while the hosts on it come and go. */
async function sharedStorage(t: TestContext, database: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'turn-start-data-'));
  const {storage} = await openStorage(dir, database);
  t.after(async () => {
    await storage.close();
    rmSync(dir, {recursive: true, force: true});
  });

  return {storage: {...storage, close: async () => {}}};
}

const withdrawn = (events: readonly CoreEvent[]) =>
  events.filter(e => e.type === 'turn.finished' && e.withdrawn).length;

test('a session made after an early Stop numbers its events after those of the turn taken back', async t => {
  const s = await setup(t, [{text: 'One'}, 'hang', {text: 'Three'}]);
  const id = await s.talk('one');
  await s.say('two');
  await s.asked(2);
  await s.stop();
  await s.idle(id);
  assert.equal(withdrawn(s.events), 1);

  // Any change of the settings a session runs on makes a new one.
  await s.client.invoke('updateSettings', {maxSteps: 20});
  await s.say('three');
  await s.asked(3);
  await s.idle(id);

  // A window drops an event numbered like one it has seen.
  const seqs = s.events.map(e => e.seq);
  assert.deepEqual(
    seqs,
    [...new Set(seqs)].sort((a, b) => a - b),
  );

  assert.deepEqual(turns(await s.ctx.threads.events(id)), [
    'one',
    'completed',
    'three',
    'completed',
  ]);
});

for (const database of [true, false])
  test(`a message sent after an early Stop is kept when the app quits during its turn (${database ? 'Postgres' : 'files'})`, async t => {
    const options = await sharedStorage(t, database);
    const s = await setup(t, [{text: 'One'}, 'hang', 'hang'], options);
    const id = await s.talk('one');
    await s.say('two');
    await s.asked(2);
    await s.stop();
    await s.idle(id);
    await s.say('three');
    await s.asked(3);
    await s.host.dispose();

    const again = await openHost(join(s.dir, 'data'), fakeModel([]), options);
    t.after(() => again.dispose());
    const {threads} = again.context;
    const {events, history} = await threads.data(id);
    assert.deepEqual(turns(events), [
      'one',
      'completed',
      'three',
      'interrupted',
    ]);

    assert.match(JSON.stringify(history), /three/);
    // Forking and editing count the turns in the events against the messages in the history.
    await again.handlers.forkThread(id, 2);
    assert.deepEqual(
      turns(await threads.events(again.context.store.activeThreadId!)),
      ['one', 'completed', 'three', 'interrupted'],
    );

    await threads.flush();
  });

const scout: BotInput = {
  name: 'Scout',
  job: 'Help me',
  mcpServers: [],
  policy: 'ask',
  routines: [],
  triggers: [],
  folders: [],
};

test("Stop on the first message to a bot keeps the bot's conversation", async t => {
  const s = await setup(t, ['hang', {text: 'Hi'}]);
  const bot = await s.client.invoke('saveBot', null, scout);
  await s.client.invoke('openThread', bot.threadId);
  await s.say('hello');
  assert.equal(await s.asked(1), bot.threadId);
  await s.stop();
  await until(() => withdrawn(s.events) === 1);
  await s.client.invoke('openThread', bot.threadId);

  await s.say('hello again');
  assert.equal(await s.asked(2), bot.threadId);
  await s.idle(bot.threadId);
  assert.deepEqual(turns(await s.ctx.threads.events(bot.threadId)), [
    'hello again',
    'completed',
  ]);
});

test('Stop on the first message in a pinned thread keeps the thread', async t => {
  const s = await setup(t, ['hang']);
  const {id} = s.ctx.store.createThread(s.projectId, 'Plans');
  await s.client.invoke('pinThread', id, true);
  await s.client.invoke('openThread', id);
  await s.say('hello');
  await s.asked(1);
  await s.stop();
  await until(() => withdrawn(s.events) === 1);
  await s.client.invoke('openThread', id);
  assert.equal(s.ctx.store.thread(id)?.pinned, true);
});

for (const mode of ['steer', 'queue'] as const)
  test(`Stop on the first message of a thread keeps the message that waits behind it (${mode})`, async t => {
    const s = await setup(t, ['hang']);
    await s.say('one');
    const id = await s.asked(1);
    await s.client.invoke('queueMessage', {text: 'two', attachments: [], mode});
    await s.stop();
    await until(() => withdrawn(s.events) === 1);
    await s.client.invoke('openThread', id);
    const {threadId, queued} = await s.client.invoke('getSession');
    assert.equal(threadId, id);
    assert.deepEqual(
      queued.map(m => m.text),
      ['two'],
    );
  });

test('a waiting message sent now in place of the first one runs in the same thread', async t => {
  const s = await setup(t, ['hang', {text: 'Two'}]);
  await s.say('one');
  const id = await s.asked(1);
  await s.client.invoke('queueMessage', {
    text: 'two',
    attachments: [],
    mode: 'queue',
  });

  const [waiting] = s.ctx.queue.list(id);
  const {reached, go} = hold(t, s.ctx.store, 'acquireThreadLease');
  await s.client.invoke('queuedMessage', id, waiting!.id, 'send');
  await reached();
  go();
  await s.asked(2);
  await s.idle(id);
  assert.equal(s.ctx.store.activeThreadId, id);
  assert.deepEqual(turns(await s.ctx.threads.events(id)), ['two', 'completed']);
});

test('Stop on the first message of a sub-thread goes back to a blank sub-thread', async t => {
  const s = await setup(t, ['hang']);
  const parent = s.ctx.store.createThread(s.projectId, 'Parent');
  await s.client.invoke('newThread', s.projectId, null, 'local', parent.id);
  await s.say('hello');
  const id = await s.asked(1);
  assert.equal(s.ctx.store.thread(id)?.startedBy, parent.id);
  await s.stop();
  await until(() => !s.ctx.store.thread(id));
  const {activeThreadId, activeDraftParentId} =
    await s.client.invoke('getWorkspace');

  assert.equal(activeThreadId, null);
  assert.equal(activeDraftParentId, parent.id);
});

test('Stop on the first message of a thread in a project goes back to a blank thread there', async t => {
  const s = await setup(t, ['hang']);
  await s.client.invoke('updateSettings', {featureFlags: {projects: true}});
  const project = {
    id: 'g',
    name: 'Launch',
    description: '',
    notes: '',
    issueIds: [],
    linearProjectIds: [],
    worktreeIds: [],
  };

  await s.client.invoke('saveWorkspaceGroup', s.projectId, project, 'create');
  await s.client.invoke('newThread', s.projectId, null, 'local', null, 'g');
  await s.say('hello');
  const id = await s.asked(1);
  assert.equal(s.ctx.store.thread(id)?.workspaceGroupId, 'g');
  await s.stop();
  await until(() => !s.ctx.store.thread(id));
  assert.equal(s.ctx.store.activeThreadId, null);
  assert.equal(s.ctx.store.draftGroupId, 'g');
});

/** A saved thread that is not in memory. The database gives its history only once it is needed: here, after `go`. */
async function savedThread(t: TestContext, replies: Reply[] = []) {
  const options = await sharedStorage(t, true);
  const s = await setup(t, [{text: 'One'}, ...replies], options);
  const id = await s.talk('one');
  s.ctx.threads.discard(id);

  return {...s, id, ...hold(t, s.ctx.store, 'peekHistory')};
}

test('two callers that need the session of a thread while its history is read get the same one', async t => {
  const {ctx, id, reached, go} = await savedThread(t);
  const both = [ctx.threads.session(id), ctx.threads.session(id)];
  await reached();
  go();
  const [first, second] = await Promise.all(both);
  assert.equal(first, second);
  assert.equal(ctx.threads.liveSession(id), first);
});

test('a caller whose read of the history took long does not bring back the one from before a turn', async t => {
  const options = await sharedStorage(t, true);
  const s = await setup(t, [{text: 'One'}, {text: 'Two'}], options);
  const {threads, store} = s.ctx;
  const id = await s.talk('one');
  threads.discard(id);
  let go!: () => void;
  const opened = new Promise<void>(resolve => (go = resolve));
  const peek = store.peekHistory.bind(store);
  const {mock} = t.mock.method(store, 'peekHistory', async (of: string) => {
    const first = mock.callCount() === 0;
    const history = await peek(of);
    if (first) await opened;

    return history;
  });

  const late = threads.session(id);
  await until(() => mock.callCount() > 0);
  await s.talk('two');
  // A change of settings drops the session, once its memory has settled.
  threads.invalidate(id);
  await until(() => !threads.liveSession(id));
  go();
  const {history} = await late;
  assert.equal(history.filter(m => m.role === 'user').length, 2);
});

test('a thread that is deleted while its history is read is not loaded again', async t => {
  const {ctx, client, id, reached, go} = await savedThread(t);
  const session = ctx.threads.session(id);
  await reached();
  await client.invoke('deleteThread', id);
  const {mock} = t.mock.method(ctx.store, 'loadThreadEvents');
  go();
  await assert.rejects(session, /Thread not found/);
  assert.equal(mock.callCount(), 0);
});

test('a turn is kept when its thread is dropped from memory while its history is read', async t => {
  const s = await savedThread(t, [{text: 'Two'}]);
  const {threads, store} = s.ctx;
  const sent = s.say('two');
  await s.reached();

  // As many other threads as stay loaded.
  for (let i = 0; i < 17; i++)
    await threads.events(store.createThread(s.projectId, `Other ${i}`).id);

  s.go();
  await sent;
  await s.asked(2);
  await s.idle(s.id);
  assert.deepEqual(turns(await threads.events(s.id)), [
    'one',
    'completed',
    'two',
    'completed',
  ]);
});

/** A project whose blank thread starts in a new worktree. */
const inWorktree = (text: string) => ({
  text,
  attachments: [],
  freshWorktree: true as const,
});

/** Has git write `started` when it checks files out, and wait there for `go`. */
function slowCheckout({dir, work}: {dir: string; work: string}) {
  const started = join(dir, 'started');
  const go = join(dir, 'go');
  const filter = join(dir, 'filter.sh');
  writeFileSync(
    filter,
    `touch '${started}'\nwhile [ ! -e '${go}' ]; do sleep 0.02; done\ncat\n`,
  );

  writeFileSync(join(work, '.gitattributes'), 'a.txt filter=slow\n');
  writeFileSync(join(work, 'a.txt'), 'one\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'slow');
  git(work, 'config', 'filter.slow.smudge', `sh '${filter}'`);

  return {started, go};
}

test('Stop while a new worktree is being named ends the message at once, with nothing made', async t => {
  const s = await setup(t);
  const {mock: names} = t.mock.method(
    globalThis,
    'fetch',
    (_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) =>
        init!.signal!.addEventListener('abort', () =>
          reject(init!.signal!.reason),
        ),
      ),
  );

  addModel(s.ctx);
  const {started, go} = slowCheckout(s);
  writeFileSync(go, '');
  const startedAt = Date.now();
  const sent = s.client.invoke('sendMessage', inWorktree('fix the login'));
  await until(() => names.callCount() > 0);
  await s.stop();
  assert.equal(await sent, false);
  // The model has 4 seconds for the name.
  assert.ok(Date.now() - startedAt < 3000);
  assert.equal(existsSync(started), false);
  assert.deepEqual(s.ctx.store.threads, []);
  assert.deepEqual(s.ctx.store.project(s.projectId)?.worktrees ?? [], []);
  assert.equal(git(s.work, 'branch', '--format=%(refname:short)'), 'main');
});

test('Stop while git makes the new worktree of a first message leaves nothing behind', async t => {
  const s = await setup(t, [{text: 'Done'}]);
  const {started, go} = slowCheckout(s);
  // New worktrees start from the remote's branch, which is often ahead of the local one.
  const origin = join(s.dir, 'origin.git');
  git(s.work, 'commit', '-q', '--allow-empty', '-m', 'ahead');
  git(s.dir, 'clone', '-q', '--bare', s.work, origin);
  git(s.work, 'remote', 'add', 'origin', origin);
  git(s.work, 'fetch', '-q', 'origin');
  git(s.work, 'reset', '-q', '--soft', 'HEAD~1');
  const sent = s.client.invoke('sendMessage', inWorktree('fix the login'));
  await until(() => existsSync(started));
  await s.stop();
  writeFileSync(go, '');
  assert.equal(await sent, false);
  assert.equal(s.model.doStreamCalls.length, 0);
  assert.deepEqual(s.ctx.store.threads, []);
  assert.deepEqual(s.ctx.store.project(s.projectId)?.worktrees ?? [], []);
  assert.equal(git(s.work, 'worktree', 'list').split('\n').length, 1);
  assert.equal(git(s.work, 'branch', '--format=%(refname:short)'), 'main');

  // Sent again, it starts as it would have.
  assert.equal(
    await s.client.invoke('sendMessage', inWorktree('fix the login')),
    true,
  );

  const id = await s.asked(1);
  await s.idle(id);
  assert.equal(
    s.ctx.store.worktreeOf(s.projectId, id)?.repos[0]?.branch,
    'werk/fix-the-login',
  );
});

const image = {
  name: 'a.png',
  mediaType: 'image/png',
  data: new Uint8Array([1, 2, 3]),
};

for (const step of ['image is read', 'thread is claimed'] as const)
  for (const name of ['sendMessage', 'messageThread'] as const)
    test(`Stop while the ${step} for a message keeps it from starting (${name})`, async t => {
      const s = await setup(t, [{text: 'One'}, {text: 'Three'}]);
      const id = await s.talk('one');
      const {env, store} = s.ctx;
      const {reached, go} =
        step === 'image is read'
          ? hold(t, env.images!, 'downscale')
          : hold(t, store, 'threadLeaseOwner');

      const message = {text: 'two', attachments: [image]};
      const sent =
        name === 'sendMessage'
          ? s.client.invoke(name, message)
          : s.client.invoke(name, id, message);

      await reached();
      await s.stop();

      // The Stop was for that message only: another can go out at once.
      if (step === 'image is read') {
        await s.talk('three');
        go();
        assert.equal(await sent, false);
        assert.equal(existsSync(store.attachmentsDir(id)), false);
      } else {
        go();
        assert.equal(await sent, false);
        await s.talk('three');
      }

      assert.deepEqual(turns(s.events), [
        'one',
        'completed',
        'three',
        'completed',
      ]);
    });

for (const [how, end] of [
  ['Stop', 'send'],
  ['Stop from another place', 'sendToThread'],
] as const)
  test(`${how} while a turn starts takes the message back, and the agent never runs`, async t => {
    const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
    const id = await s.talk('one');
    const {reached, go} = hold(t, s.ctx.store, 'acquireThreadLease');
    const sent = s.say('two');
    await reached();
    if (end === 'send') await s.stop();
    else await s.client.invoke('sendToThread', id, {type: 'session.cancel'});
    go();
    await sent;
    await s.idle(id);

    // The window puts the message of a withdrawn turn back in the box.
    assert.deepEqual(turns(s.events), ['one', 'completed', 'two', 'cancelled']);
    assert.equal(withdrawn(s.events), 1);
    assert.equal(s.model.doStreamCalls.length, 1);
    assert.deepEqual(turns(await s.ctx.threads.events(id)), [
      'one',
      'completed',
    ]);
  });

test('a message of the app that is stopped while its turn starts stays, and the thread can still be forked and edited', async t => {
  const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
  const id = await s.talk('one');
  const {reached, go} = hold(t, s.ctx.store, 'acquireThreadLease');
  const sent = s.client.invoke('sendMessage', {
    text: 'go on',
    attachments: [],
    intent: {kind: 'resume'},
  });

  await reached();
  await s.stop();
  go();
  await sent;
  await s.idle(id);
  assert.equal(s.model.doStreamCalls.length, 1);
  assert.deepEqual(turns(await s.ctx.threads.events(id)), [
    'one',
    'completed',
    'go on',
    'cancelled',
  ]);

  await s.client.invoke('forkThread', id, 2);
  await s.ctx.threads.flush();
  await s.client.invoke('rewindThread', id, 1, 'two');
  await s.asked(2);
  await s.idle(id);
  assert.deepEqual(turns(await s.ctx.threads.events(id)), [
    'one',
    'completed',
    'two',
    'completed',
  ]);
});

test('Stop while a message from the queue starts takes it back, and the queue does not keep it too', async t => {
  const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
  const id = await s.talk('one');
  const {reached, go} = hold(t, s.ctx.store, 'acquireThreadLease');
  const queued = s.client.invoke('queueMessage', {
    text: 'two',
    attachments: [],
  });

  await reached();
  await s.stop();
  go();
  await queued;
  await until(() => withdrawn(s.events) === 1);
  await s.idle(id);
  assert.deepEqual(s.ctx.queue.list(id), []);
  assert.equal(s.model.doStreamCalls.length, 1);
});

for (const [who, archive] of [
  ['the user', (s, id) => s.client.invoke('archiveThreads', [id], true)],
  [
    'an agent',
    async (s, id) => {
      const other = s.ctx.store.createThread(s.projectId, 'Other');
      const agent = threadStarterHost(s.ctx, other.id);
      const plan = await agent.planUpdate!({threadId: id, archived: true});
      await agent.update!({domain: 'thread', ...plan});
    },
  ],
] as [string, (s: Setup, id: string) => Promise<unknown>][])
  test(`a thread archived by ${who} while a turn starts in it stays archived, and the agent never runs`, async t => {
    const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
    const id = await s.talk('one');
    const {reached, go} = hold(t, s.ctx.store, 'acquireThreadLease');
    const sent = s.say('two');
    await reached();
    await archive(s, id);
    go();
    await sent;
    await s.idle(id);
    assert.ok(s.ctx.store.thread(id)?.archivedAt);
    assert.equal(s.model.doStreamCalls.length, 1);

    // Writing in it still brings it back.
    await s.client.invoke('openThread', id);
    assert.equal(await s.say('three'), true);
    await s.asked(2);
    await s.idle(id);
    assert.equal(s.ctx.store.thread(id)?.archivedAt, undefined);
  });

for (const turn of [1, 0])
  test(`a thread archived while an edited message replaces turn ${turn} stays archived, and the agent never runs`, async t => {
    const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
    const id = await s.talk('one', 'two');
    const {reached, go} = hold(t, s.ctx.store, 'saveThread');
    const edited = s.client.invoke('rewindThread', id, turn, 'three');
    await reached();
    await s.client.invoke('archiveThreads', [id], true);
    go();
    await edited;
    await until(() => withdrawn(s.events) === 1);
    await s.idle(id);
    assert.ok(s.ctx.store.thread(id)?.archivedAt);
    assert.equal(s.model.doStreamCalls.length, 2);
  });

test('a message cannot be edited while a turn starts in its thread', async t => {
  const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
  const id = await s.talk('one');
  const {reached, go} = hold(t, s.ctx.store, 'acquireThreadLease');
  const sent = s.say('two');
  await reached();
  await assert.rejects(
    s.client.invoke('rewindThread', id, 0, 'edited'),
    /Wait for the agent to finish/,
  );

  go();
  await sent;
  await s.asked(2);
  await s.idle(id);
  assert.deepEqual(turns(await s.ctx.threads.events(id)), [
    'one',
    'completed',
    'two',
    'completed',
  ]);
});

test('Stop before an edited message has cut its thread leaves the thread as it was', async t => {
  const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
  const id = await s.talk('one', 'two');
  const {reached, go} = hold(t, s.ctx.store, 'threadLeaseOwner');
  const edited = s.client.invoke('rewindThread', id, 1, 'three');
  await reached();
  await s.stop();
  go();
  await edited;
  await s.idle(id);
  assert.deepEqual(turns(await s.ctx.threads.events(id)), [
    'one',
    'completed',
    'two',
    'completed',
  ]);
});

test('an edited message that was stopped does not wait for a git change to run', async t => {
  const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
  const id = await s.talk('one', 'two');
  t.mock.method(s.ctx.gitQueue, 'holds', () => true);
  const {reached, go} = hold(t, s.ctx.store, 'saveThread');
  const edited = s.client.invoke('rewindThread', id, 1, 'three');
  await reached();
  await s.stop();
  go();
  await edited;
  await s.idle(id);
  assert.deepEqual(s.ctx.queue.list(id), []);
  assert.equal(s.model.doStreamCalls.length, 2);
});

test('a cloud turn that starts as Cloud is turned off never runs', async t => {
  const s = await setup(t, [{text: 'One'}]);
  let enabled = true;
  t.mock.getter(s.ctx.cloud, 'enabled', () => enabled);
  const {id} = s.ctx.store.createThread(
    s.projectId,
    'Cloud',
    undefined,
    undefined,
    'cloud',
  );

  await s.client.invoke('openThread', id);
  const {reached, go} = hold(t, s.ctx.store, 'acquireThreadLease');
  const sent = s.say('one');
  await reached();
  enabled = false;
  s.ctx.cloudChanged();
  go();
  await sent;
  await s.idle(id);
  assert.equal(s.model.doStreamCalls.length, 0);
});

test('a thread deleted while a turn starts in it runs nothing', async t => {
  const s = await setup(t, [{text: 'One'}, {text: 'Two'}]);
  const id = await s.talk('one');
  const {reached, go} = hold(t, s.ctx.store, 'acquireThreadLease');
  const sent = s.say('two');
  await reached();
  await s.client.invoke('deleteThread', id);
  go();
  await assert.rejects(sent, /Thread not found/);
  assert.equal(s.model.doStreamCalls.length, 1);
});

test('a message whose thread is deleted while its image is read comes back, and writes nothing', async t => {
  const s = await setup(t, [{text: 'One'}]);
  const id = await s.talk('one');
  const {reached, go} = hold(t, s.ctx.env.images!, 'downscale');
  const sent = s.client.invoke('sendMessage', {
    text: 'two',
    attachments: [image],
  });

  await reached();
  await s.client.invoke('deleteThread', id);
  go();
  assert.equal(await sent, false);
  assert.equal(existsSync(s.ctx.store.attachmentsDir(id)), false);
});

/** A thread to review, and a first review of it that is held at one step of its start. */
async function reviewed(
  t: TestContext,
  when: 'reads the changes' | 'reads the branch' | 'starts its turn',
) {
  const s = await setup(t, [{text: 'One'}, {text: 'Looks fine'}]);
  const id = await s.talk('one');
  addModel(s.ctx);
  const {agentReviews: reviews, store} = s.ctx;
  let status: string | undefined;
  s.client.on('reviewChanged', e => (status = e.review.agentReview?.status));

  const steps = {diffs: async () => [], scope: async () => ''};
  const {reached, go} =
    when === 'starts its turn'
      ? hold(t, store, 'acquireThreadLease')
      : hold(t, steps, when === 'reads the changes' ? 'diffs' : 'scope');

  reviews.scopeContext = () => steps.scope();
  const start = () =>
    reviews.start(id, ['a.txt'], 'f', () => steps.diffs(), {
      stage: 'branch',
      base: 'main',
    });

  const first = start();
  await reached();

  return {...s, id, reviews, start, first, go, status: () => status};
}

for (const when of [
  'reads the changes',
  'reads the branch',
  'starts its turn',
] as const)
  test(`Stop while an agent review ${when} ends it before the reviewer runs`, async t => {
    const s = await reviewed(t, when);
    await s.reviews.stop(s.id);
    s.go();
    const {status, reviewThreadId} = await s.first;
    assert.equal(status, 'stopped');
    await s.idle(reviewThreadId);
    await until(() => s.status() === 'stopped');
    assert.equal(s.model.doStreamCalls.length, 1);
  });

for (const when of ['reads the branch', 'starts its turn'] as const)
  test(`an agent review that is replaced while it ${when} leaves the new one alone`, async t => {
    const s = await reviewed(t, when);
    const second = s.start();
    await until(
      () => s.ctx.store.threads.filter(x => x.reviewOf === s.id).length === 1,
    );

    s.go();
    assert.equal((await s.first).status, 'stopped');
    const {reviewThreadId} = await second;
    await until(() => s.status() === 'done');
    assert.ok(s.ctx.store.thread(reviewThreadId));
  });
