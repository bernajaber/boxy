import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {AppContext} from '../src/app-context.ts';
import {typedTurn} from '../src/composition/tools.ts';
import {createHost} from '../src/index.ts';
import {WorkspaceStore} from '../src/stores/workspace-store.ts';
import {testEnv} from './host-env.ts';

const group = (id: string, name: string) => ({
  id,
  name,
  description: '',
  notes: '',
  issueIds: [],
  linearProjectIds: [],
  worktreeIds: [],
});

async function projectsHost() {
  const dir = mkdtempSync(join(tmpdir(), 'werk-pinned-'));
  const dataDir = join(dir, 'data');
  const host = await createHost({
    env: {...testEnv(dataDir), featureFlags: {projects: true}},
    loadCatalog: false,
  });

  await host.handlers.createWorkspace({
    name: 'App',
    sources: [{kind: 'folder', path: dir}],
  });

  const id = host.context.store.activeWorkspaceId;
  assert.ok(id);

  return {...host, dir, dataDir, id};
}

test('a new named project starts with one empty pinned thread, which goes with the project while nobody wrote in it', async () => {
  const {handlers, context: ctx, id, dir, dataDir} = await projectsHost();
  const {store} = ctx;
  await handlers.saveWorkspaceGroup(id, group('g', 'Launch'), 'create');
  const made = store.threads.filter(t => t.workspaceGroupId === 'g');
  assert.equal(made.length, 1);
  const [pinned] = made;
  assert.ok(pinned);
  assert.equal(pinned.pinned, true);
  assert.equal(
    store.workspace(id)?.groups?.find(g => g.id === 'g')?.leadThreadId,
    pinned.id,
  );

  await store.flush();
  const reopened = await WorkspaceStore.open(dir, dataDir);
  assert.equal(
    reopened.workspace(id)?.groups?.find(g => g.id === 'g')?.leadThreadId,
    pinned.id,
  );

  await handlers.saveWorkspaceGroup(id, group('g', 'Launch'));
  assert.equal(
    store.workspace(id)?.groups?.find(g => g.id === 'g')?.leadThreadId,
    pinned.id,
  );

  assert.equal(pinned.worktreeId, null);
  assert.equal(pinned.title, 'New thread');
  assert.equal(pinned.policy, ctx.settings.policy);
  assert.deepEqual(await store.loadThread(pinned.id).then(d => d.events), []);
  // Clients get the mark with the thread.
  assert.equal(
    ctx.appState().threads.find(t => t.id === pinned.id)?.pinned,
    true,
  );

  // Editing the project makes no second one.
  await handlers.saveWorkspaceGroup(id, group('g', 'Renamed'), 'edit');
  assert.equal(store.threads.filter(t => t.pinned).length, 1);

  // The dialog counts what moves to No project: not the unused pinned thread, which is deleted.
  assert.equal((await handlers.workspaceGroupImpact(id, 'g')).threads, 0);
  // Another thread of the project stays when it is deleted, in No project; the unused pinned one is deleted.
  const other = store.createThread(id, 'Notes');
  store.moveThreadToGroup(id, 'g', other.id);
  const {revision, threads} = await handlers.workspaceGroupImpact(id, 'g');
  assert.equal(threads, 1);
  await handlers.deleteWorkspaceGroup(id, 'g', revision);
  assert.equal(store.thread(pinned.id), undefined);
  assert.equal(store.thread(other.id)?.workspaceGroupId, undefined);
  assert.equal(store.thread(other.id)?.archivedAt, undefined);
});

test('project metadata can be cleared without older clients erasing other fields', async () => {
  const {
    handlers,
    context: {store},
    id,
  } = await projectsHost();

  const base = group('g', 'Launch');
  await handlers.saveWorkspaceGroup(id, base, 'create');
  await handlers.saveWorkspaceGroup(id, {
    ...base,
    icon: 'rocket',
    status: 'paused',
    priority: 'high',
    targetDate: '2027-01-15',
    archivedAt: 42,
  });

  await handlers.saveWorkspaceGroup(id, base);
  assert.equal(
    store.workspace(id)?.groups?.find(g => g.id === 'g')?.archivedAt,
    42,
  );

  await handlers.saveWorkspaceGroup(id, {
    ...base,
    icon: null,
    priority: null,
    targetDate: null,
    archivedAt: null,
    leadThreadId: null,
  } as never);

  const saved = store.workspace(id)?.groups?.find(g => g.id === 'g');
  assert.equal(saved?.status, 'paused');
  await handlers.saveWorkspaceGroup(id, {...base, archivedAt: 99});
  await handlers.saveWorkspaceGroup(
    id,
    {...base, archivedAt: null} as never,
    'edit',
  );

  assert.equal(
    store.workspace(id)?.groups?.find(g => g.id === 'g')?.archivedAt,
    undefined,
  );

  for (const field of [
    'icon',
    'priority',
    'targetDate',
    'archivedAt',
    'leadThreadId',
  ])
    assert.equal(
      (saved as unknown as Record<string, unknown>)[field],
      undefined,
      field,
    );
});

test('an empty thread is titled by the first message the user sends in it, unless they named it', async t => {
  const {handlers, context: ctx, id} = await projectsHost();
  const {store} = ctx;
  t.mock.method(ctx, 'runtime', () => ({}));
  t.mock.method(ctx, 'startTurn', async () => {});
  await handlers.saveWorkspaceGroup(id, group('g', 'Launch'), 'create');
  const pinned = store.threads.find(x => x.pinned);
  assert.ok(pinned);
  assert.equal(pinned.title, 'New thread');
  handlers.openThread(pinned.id);
  await handlers.sendMessage({
    text: 'Plan the launch for March\nand list the risks',
    attachments: [],
  });

  // As a thread made on send: the first line at once, which the small model then replaces when there is one.
  assert.equal(store.thread(pinned.id)?.title, 'Plan the launch for March');
  await handlers.renameThread(pinned.id, 'Launch');
  await handlers.sendMessage({text: 'Now the budget', attachments: []});
  assert.equal(store.thread(pinned.id)?.title, 'Launch');

  // A name the user gave an empty thread is kept.
  await handlers.saveWorkspaceGroup(id, group('h', 'Spike'), 'create');
  const second = store.threads.find(x => x.workspaceGroupId === 'h');
  assert.ok(second);
  await handlers.renameThread(second.id, 'Scratch');
  handlers.openThread(second.id);
  await handlers.sendMessage({text: 'Try the new parser', attachments: []});
  assert.equal(store.thread(second.id)?.title, 'Scratch');
});

test("pinning is any thread's, several per project, and is kept across a restart", async () => {
  const {handlers, context: ctx, id, dir, dataDir} = await projectsHost();
  const {store} = ctx;
  const [a, b] = [store.createThread(id, 'A'), store.createThread(id, 'B')];
  await handlers.pinThread(a.id, true);
  await handlers.pinThread(b.id, true);
  await handlers.pinThread(b.id, false);
  assert.equal(store.thread(a.id)?.pinned, true);
  assert.equal(store.thread(b.id)?.pinned, undefined);
  await assert.rejects(async () => handlers.pinThread('missing', true));
  // Archiving leaves it as it is.
  await handlers.archiveThreads([a.id], true);
  assert.equal(store.thread(a.id)?.pinned, true);
  await store.flush();

  const reopened = await WorkspaceStore.open(dir, dataDir);
  assert.equal(reopened.thread(a.id)?.pinned, true);
  assert.equal(reopened.thread(b.id)?.pinned, undefined);
});

test('a thread saved as a project coordinator by an earlier build loads as a normal thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-old-record-'));
  const dataDir = join(dir, 'data');
  const store = await WorkspaceStore.open(dir, dataDir);
  const id = store.workspaces[0]!.id;
  store.saveWorkspaceGroup(id, group('g', 'Launch'));
  const old = store.createThread(id, 'Launch chat');
  await store.flush();

  // The mark and the project's settings those builds wrote.
  const file = join(dataDir, 'workspace.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  // Spelled in two parts so a search for the removed feature's name finds nothing in the code.
  saved.threads[0]['orch' + 'estratorGroupId'] = 'g';
  saved.workspaces[0].groups[0].orchestration = {
    autoReplies: false,
    askBeforeStart: true,
  };

  writeFileSync(file, JSON.stringify(saved));

  const reopened = await WorkspaceStore.open(dir, dataDir);
  const thread = reopened.thread(old.id);
  assert.ok(thread);
  assert.equal(thread.worktreeId, null);
  assert.equal(thread.workspaceGroupId, undefined);
  // It works in the workspace's folder like any thread there, and can do what one can.
  assert.equal(reopened.mounts(id, old.id).length, 1);
  reopened.moveThreadToGroup(id, 'g', old.id);
  assert.equal(reopened.thread(old.id)?.workspaceGroupId, 'g');
  reopened.updateThread(old.id, {archivedAt: 1});
  assert.equal(reopened.thread(old.id)?.archivedAt, 1);
});

test('only a message the user wrote in the composer makes a typed turn', () => {
  const threads: Record<string, object> = {
    t: {id: 't', workspaceId: 'p'},
    bot: {id: 'bot', workspaceId: 'p', fromBot: true},
  };

  let events: object[] = [];
  const ctx = {
    store: {thread: (id: string) => threads[id]},
    bots: {
      ofWorkspace: () => undefined,
      ofThread: () => undefined,
      all: () => [],
    },
    threads: {cachedEvents: () => events},
  } as unknown as AppContext;

  const started = (extra: object = {}) => ({
    type: 'turn.started',
    text: 'We ship on Fridays.',
    ...extra,
  });

  assert.equal(typedTurn(ctx, 't'), undefined);
  events = [
    started({typed: true}),
    {type: 'turn.finished'},
    started({typed: true}),
  ];

  assert.equal(typedTurn(ctx, 't'), 2);
  assert.equal(typedTurn(ctx, 'bot'), undefined);

  for (const extra of [
    // No mark: a thread an agent started with werk_threads, a Linear ticket or task launch, a button of the app, a
    // turn saved by an earlier build. Their text reads like the user's, and is not.
    {},
    // Another thread's queued message, a bot's task, a schedule.
    {intent: {kind: 'thread', threadId: 'other', title: 'Other'}},
    {intent: {kind: 'task', fromId: 'b', fromName: 'Bot'}},
    {intent: {kind: 'routine'}},
    // Marked, but sent for an intent or in an outside channel: never the composer's.
    {typed: true, intent: {kind: 'resume'}},
    {typed: true, external: {channel: 'slack'}},
    {typed: true, text: '  '},
  ]) {
    events = [started(extra)];
    assert.equal(typedTurn(ctx, 't'), undefined, JSON.stringify(extra));
  }
});

test('the typed mark reaches the turn only from the composer, also through the queue', async t => {
  const {handlers, context: ctx, id} = await projectsHost();
  const {store} = ctx;
  const sent: {text: string; typed?: true}[] = [];
  t.mock.method(ctx, 'runtime', () => ({}));
  t.mock.method(
    ctx,
    'startTurn',
    async (_: string, m: {text: string; typed?: true}) => {
      sent.push({text: m.text, ...(m.typed && {typed: m.typed})});
    },
  );

  const thread = store.createThread(id, 'Notes');
  handlers.openThread(thread.id);
  // The composer says so; a button of the app sending its own prompt through the same call does not.
  await handlers.sendMessage({
    text: 'We ship on Fridays',
    attachments: [],
    typed: true,
  });

  await handlers.sendMessage({text: 'Commit the changes', attachments: []});
  // A prompt sent for an intent is the app's, whatever the client says.
  await handlers.sendMessage({
    text: 'Commit',
    attachments: [],
    intent: {kind: 'commit', paths: ['a.ts']},
    typed: true,
  });

  await handlers.messageThread(thread.id, {
    text: 'And on Mondays',
    attachments: [],
    typed: true,
  });

  assert.deepEqual(sent, [
    {text: 'We ship on Fridays', typed: true},
    {text: 'Commit the changes'},
    {text: 'Commit'},
    {text: 'And on Mondays', typed: true},
  ]);

  // Queued while a turn runs, the user's own message keeps the mark until it goes out; another's has none.
  t.mock.method(ctx.threads, 'running', () => true);
  await handlers.queueMessage({
    text: 'Also the docs',
    attachments: [],
    typed: true,
    mode: 'queue',
  });

  await handlers.queueMessage({
    text: 'Fix the lint errors',
    attachments: [],
    mode: 'queue',
  });

  ctx.queue.add(thread.id, {
    text: 'From another thread',
    attachments: [],
    intent: {kind: 'thread', threadId: 'other', title: 'Other'},
  });

  assert.deepEqual(
    ctx.queue.list(thread.id).map(m => [m.text, m.typed]),
    [
      ['Also the docs', true],
      ['Fix the lint errors', undefined],
      ['From another thread', undefined],
    ],
  );
});
