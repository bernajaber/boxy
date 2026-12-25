import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {connectInMemory, createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {cwd, stdio: 'ignore'});

/** A host with two projects, as a client over a wire sees it. Turns are only noted: `turns` has each one's thread and text. */
async function open(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'message-address-'));
  const host = await createHost({
    env: testEnv(join(dir, 'data')),
    loadCatalog: false,
  });

  const {context: ctx} = host;
  const turns: [string, string][] = [];
  t.mock.method(ctx, 'startTurn', async (id: string, m: {text: string}) => {
    turns.push([id, m.text]);
  });

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
    {json: true},
  );

  // Asked for titles only, which it refuses.
  const provider = createServer((_, res) => res.writeHead(400).end());
  await new Promise<void>(up => provider.listen(0, '127.0.0.1', up));
  // In this order: one that is left running keeps the test process from ending.
  t.after(async () => {
    provider.close();
    await host.dispose();
    rmSync(dir, {recursive: true, force: true, maxRetries: 10});
  });

  const {credentials} = await client.invoke('addCredential', {
    name: 'Fake',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
    apiKey: 'fake',
  });

  await client.invoke('addModels', [
    {
      kind: 'custom',
      name: 'Fake',
      modelId: 'fake',
      credentialId: credentials[0]!.id,
      contextWindow: 200_000,
      reasoning: [],
    },
  ]);

  const project = (name: string) => {
    const path = join(dir, name);
    mkdirSync(path);
    git(path, 'init', '-q', '-b', 'main');
    git(
      path,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'init',
      '--allow-empty',
    );

    return ctx.store.createProject({name, sources: [{kind: 'folder', path}]})
      .id;
  };

  const [a, b] = [project('a'), project('b')];
  const page = {
    projectId: a,
    worktreeId: null as string | null,
    placement: 'local' as 'local' | 'cloud',
    parentId: null as string | null,
  };

  const send = (text: string, to?: string | typeof page) =>
    client.invoke('sendMessage', {text, attachments: [], ...(to && {to})});

  const worktree = async (projectId: string) => {
    await client.invoke('createWorktree', projectId, {branch: 'fix'});

    return ctx.store.project(projectId)!.worktrees![0]!.id;
  };

  return {
    dir,
    ctx,
    store: ctx.store,
    client,
    turns,
    a,
    b,
    page,
    send,
    worktree,
  };
}

test('a message goes to the thread it names, and the open one stays open', async t => {
  const {store, client, turns, a, b, send} = await open(t);
  const named = store.createThread(a, 'Named').id;
  const other = store.createThread(b, 'Other').id;
  await client.invoke('openThread', other);
  await send('for the named one', named);
  await send('for the open one');
  assert.deepEqual(turns, [
    [named, 'for the named one'],
    [other, 'for the open one'],
  ]);

  assert.equal(store.activeThreadId, other);
});

test('a message for a deleted thread is refused rather than sent to the open one', async t => {
  const {store, client, turns, a, send} = await open(t);
  const gone = store.createThread(a, 'Gone').id;
  const other = store.createThread(a, 'Other').id;
  await client.invoke('openThread', other);
  await client.invoke('deleteThread', gone);
  await assert.rejects(send('for the deleted one', gone), /Thread not found/);
  assert.deepEqual(turns, []);
});

test("a new thread's first message starts it where its page was, whatever is open by then", async t => {
  const {store, client, turns, a, b, page, send, worktree} = await open(t);
  const parent = store.createThread(a, 'Parent').id;
  const [inA, inB] = [await worktree(a), await worktree(b)];
  await client.invoke('newThread', b, inB);
  await send('a sub-thread', {...page, parentId: parent});
  await client.invoke('openThread', parent);
  await send('a thread', page);
  await send('in a worktree', {...page, worktreeId: inA});

  const made = turns.map(([id, text]) => {
    const {projectId, worktreeId, startedBy} = store.thread(id)!;

    return [text, projectId, worktreeId ?? null, startedBy ?? null];
  });

  assert.deepEqual(made, [
    ['a sub-thread', a, null, parent],
    ['a thread', a, null, null],
    ['in a worktree', a, inA, null],
  ]);

  assert.equal(store.activeThreadId, parent);
});

test('the thread is opened when its page still is, and not made where the agent cannot run', async t => {
  const {dir, store, client, turns, a, page, send} = await open(t);
  await client.invoke('newThread', a);
  await send('first', page);
  assert.equal(store.activeThreadId, turns[0]![0]);

  await client.invoke('newThread', a);
  rmSync(join(dir, 'a'), {recursive: true});
  await assert.rejects(send('second', page), /ENOENT/);
  await assert.rejects(
    send('third', {...page, projectId: 'gone'}),
    /Project not found/,
  );

  await assert.rejects(
    send('fourth', {...page, worktreeId: 'gone', placement: 'cloud'}),
    /Worktree not found/,
  );

  assert.equal(store.threads.length, 1);
});

test("a page's message starts where it was written, also with the page of another place open", async t => {
  const {store, turns, a, page, send} = await open(t);
  store.setActive(a, null, null, 'cloud');
  await send('here', page);
  assert.equal(store.thread(turns[0]![0])!.placement ?? 'local', 'local');
  assert.equal(store.activeThreadId, null, 'the open page stays');
});

test('a thread whose first turn cannot start is not left behind', async t => {
  const {ctx, store, client, a, b, page, send, worktree} = await open(t);
  const other = store.createThread(b, 'Other').id;
  const worktreeId = await worktree(a);
  t.mock.method(ctx, 'startTurn', async () => {
    throw new Error('Not now.');
  });

  await client.invoke('newThread', a, worktreeId);
  await assert.rejects(send('first', {...page, worktreeId}), /Not now/);
  assert.deepEqual(
    [store.activeProjectId, store.activeThreadId, store.draftWorktreeId],
    [a, null, worktreeId],
    'its page is still open',
  );

  await client.invoke('openThread', other);
  await assert.rejects(send('second', page), /Not now/);
  assert.equal(store.activeThreadId, other);
  assert.deepEqual(
    store.threads.map(({id}) => id),
    [other],
  );
});

test('a thread opened before its first turn failed to start gives way to its page', async t => {
  const {ctx, store, client, a, page, send} = await open(t);
  const parentId = store.createThread(a, 'Parent').id;
  t.mock.method(ctx, 'startTurn', async (id: string) => {
    await client.invoke('openThread', id);
    throw new Error('Not now.');
  });

  await assert.rejects(send('first', {...page, parentId}), /Not now/);
  const {threadId, projectId} = await client.invoke('getSession');
  assert.deepEqual([projectId, threadId], [a, null]);
  assert.equal(store.draftParentId, parentId);
});

test("a bot's place gets no second thread", async t => {
  const {ctx, turns, page, send} = await open(t);
  const {projectId} = ctx.bots.save(null, {
    name: 'Helper',
    job: 'Help.',
    mcpServers: [],
    access: {},
    policy: 'read-only',
    routines: [],
  });

  await assert.rejects(send('hello', {...page, projectId}), /one conversation/);
  assert.deepEqual(turns, []);
});
