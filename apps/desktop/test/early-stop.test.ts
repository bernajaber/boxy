/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {before, test, type TestContext} from 'node:test';

import {connectInMemory, createHost, passthroughImages} from '@n8n-werk/host';
import {plainCipher} from '@n8n-werk/host/desktop';
import type {BotInput} from '@n8n-werk/protocol/host-api/bots';
import type {
  QueuedMessage,
  SessionInfo,
} from '@n8n-werk/protocol/host-api/types';
import {LocalSandbox, localSandboxes} from '@n8n-werk/sandbox';
import {createElement, useEffect} from 'react';

import {answerHost, load, render, settle, until} from './page.ts';

/** What the test uses of the window's state. */
interface AppState {
  workspace: object | null;
  session: SessionInfo | null;
  transcript: {running: boolean; items: {kind: string; text?: string}[]};
  queued: QueuedMessage[];
  sending: boolean;
  restored: {text: string} | null;
  clearRestored(): void;
  send(
    text: string,
    files: [],
    intent?: undefined,
    threadId?: undefined,
    typed?: boolean,
  ): Promise<boolean>;
  stop(): void;
}

let useAppState: (callbacks: object) => AppState;
let pickFreshWorktree: (id: string, place: 'local', on: boolean) => void;

before(async () => {
  // Modules read the host's capabilities as they load.
  answerHost({});
  ({useAppState} = await load<{useAppState: typeof useAppState}>(
    'app/use-app-state.ts',
  ));

  ({pickFreshWorktree} = await load<{
    pickFreshWorktree: typeof pickFreshWorktree;
  }>('features/composer/fresh-worktree.ts'));
});

/** The window's own state over a real host, whose model says nothing until it is stopped or `answer` is called. */
async function openWindow(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'early-stop-')));
  const work = join(dir, 'app');
  mkdirSync(work);
  const git = (...args: string[]) => execFileSync('git', args, {cwd: work});
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  git('commit', '-q', '--allow-empty', '-m', 'init');

  let asked = 0;

  let answer = () => {};

  const model = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doStream({abortSignal}: {abortSignal?: AbortSignal}) {
      asked++;

      return {
        stream: new ReadableStream({
          start(c) {
            abortSignal?.addEventListener('abort', () =>
              c.error(abortSignal.reason),
            );

            answer = () => {
              c.enqueue({type: 'text-start', id: 't'});
              c.enqueue({type: 'text-delta', id: 't', delta: 'Done'});
              c.enqueue({type: 'text-end', id: 't'});
              c.enqueue({
                type: 'finish',
                usage: {inputTokens: {total: 1}, outputTokens: {total: 1}},
                finishReason: {unified: 'stop', raw: 'stop'},
              });

              c.close();
            };
          },
        }),
      };
    },
  };

  const host = await createHost({
    env: {
      dataDir: join(dir, 'data'),
      homeDir: dir,
      cipher: plainCipher,
      images: passthroughImages,
      sandboxes: localSandboxes('none'),
    },
    loadCatalog: false,
  });

  const {context: ctx} = host;
  ctx.runtime = () =>
    ({
      model,
      sandbox: new LocalSandbox({root: work, isolation: 'none'}),
      inputs: {image: true, pdf: false},
      label: 'fake',
    }) as never;

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
    {json: true},
  );

  await client.invoke('createProject', {
    name: 'App',
    sources: [{kind: 'folder', path: work}],
  });

  const on = client.on.bind(client) as (
    name: string,
    listener: (payload: unknown) => void,
  ) => () => void;

  const invoke = client.invoke.bind(client) as (
    name: string,
    ...args: unknown[]
  ) => Promise<unknown>;

  Object.assign(window, {
    n8nWerk: new Proxy(
      {},
      {
        get(_, name: string) {
          // Optional: without it, events come one by one.
          if (name === 'onEventBatch') return undefined;
          if (!/^on[A-Z]/.test(name))
            return (...args: unknown[]) => invoke(name, ...args);

          const push =
            name === 'onWorkspaceUpdate'
              ? 'workspaceChanged'
              : name[2]!.toLowerCase() + name.slice(3);

          return (listener: (payload: unknown) => void) => on(push, listener);
        },
      },
    ),
  });

  let state!: AppState;
  /** The messages that went back in the box. */
  const box: string[] = [];

  const ui = await render(
    createElement(function Window() {
      state = useAppState({onSettingsLoaded() {}, onSessionShown() {}});
      const {restored, clearRestored} = state;
      // As the composer takes them.
      useEffect(() => {
        if (!restored) return;
        box.push(restored.text);
        clearRestored();
      }, [restored, clearRestored]);

      return null;
    }),
  );

  t.after(async () => {
    await ui.unmount();
    client.close();
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  });

  await until(() => Boolean(state.session && state.workspace));

  return {
    ctx,
    client,
    /** How often the model was asked. */
    asked: () => asked,
    box,
    projectId: ctx.store.activeProjectId!,
    get state() {
      return state;
    },
    answer: () => settle(() => answer()),
    /** Sends as the composer does, and waits until the model has the message. */
    async say(text: string) {
      const before = asked;
      await settle(() => state.send(text, [], undefined, undefined, true));
      await until(() => asked > before && state.transcript.running);
    },
    stop: () => settle(() => state.stop()),
    said: () =>
      state.transcript.items.flatMap(i => (i.kind === 'user' ? [i.text] : [])),
  };
}

test('a message sent after an early Stop and a change of settings shows, and can be stopped', async t => {
  const w = await openWindow(t);
  await w.say('one');
  await w.answer();
  await until(() => !w.state.transcript.running);
  await w.say('two');
  await w.stop();
  await until(() => w.box.length > 0 && !w.state.transcript.running);
  assert.deepEqual(w.box, ['two']);

  await settle(() => w.client.invoke('updateSettings', {maxSteps: 20}));
  await w.say('three');
  assert.deepEqual(w.said(), ['one', 'three']);
  await w.stop();
  await until(() => !w.state.transcript.running);
});

test('Stop on the first message to a bot puts it back in the box of the same conversation', async t => {
  const w = await openWindow(t);
  const input: BotInput = {
    name: 'Scout',
    job: 'Help me',
    mcpServers: [],
    policy: 'ask',
    routines: [],
    triggers: [],
    folders: [],
  };

  const {threadId} = await w.client.invoke('saveBot', null, input);
  await settle(() => w.client.invoke('openThread', threadId));
  await until(() => w.state.session?.threadId === threadId);
  await w.say('hello');
  await w.stop();
  await until(() => w.box.length > 0);
  assert.deepEqual(w.box, ['hello']);
  assert.equal(w.state.session?.threadId, threadId);
  assert.deepEqual(w.said(), []);
});

test('Stop on a first message with another behind it puts it back in the box, and the other still waits', async t => {
  const w = await openWindow(t);
  await w.say('one');
  const threadId = w.state.session!.threadId!;
  await settle(() =>
    w.client.invoke('queueMessage', {
      text: 'two',
      attachments: [],
      mode: 'queue',
    }),
  );

  await w.stop();
  await until(() => w.box.length > 0);
  assert.deepEqual(w.box, ['one']);
  assert.equal(w.state.session?.threadId, threadId);
  assert.deepEqual(
    w.state.queued.map(m => m.text),
    ['two'],
  );
});

test('a first message that a waiting one replaces goes back in the box of its own thread', async t => {
  const w = await openWindow(t);
  const other = w.ctx.store.createThread(w.projectId, 'Other');
  await w.say('one');
  const threadId = w.state.session!.threadId!;
  await settle(() =>
    w.client.invoke('queueMessage', {
      text: 'two',
      attachments: [],
      mode: 'queue',
    }),
  );

  const [waiting] = w.ctx.queue.list(threadId);
  await settle(() =>
    w.client.invoke('queuedMessage', threadId, waiting!.id, 'send'),
  );

  await until(() => w.asked() === 2 && w.state.transcript.running);
  await w.answer();
  await until(() => !w.state.transcript.running);
  assert.deepEqual(w.box, ['one']);
  assert.deepEqual(w.said(), ['two']);
  await settle(() => w.client.invoke('openThread', other.id));
  await until(() => w.state.session?.threadId === other.id);
  assert.deepEqual(w.box, ['one']);
});

test('Stop before the thread of a first message is made puts it back in the box, and nothing runs', async t => {
  const w = await openWindow(t);
  pickFreshWorktree(w.projectId, 'local', true);
  t.after(() => pickFreshWorktree(w.projectId, 'local', false));
  const {gitLocks} = w.ctx;
  const make = gitLocks.exclusive.bind(gitLocks) as (
    ...args: unknown[]
  ) => Promise<unknown>;

  let go!: () => void;
  const opened = new Promise<void>(resolve => (go = resolve));
  const {mock} = t.mock.method(gitLocks, 'exclusive', (async (
    ...args: unknown[]
  ) => {
    await opened;

    return make(...args);
  }) as never);

  let sent: Promise<boolean> | undefined;
  await settle(() => {
    sent = w.state.send('fix the login', [], undefined, undefined, true);
  });

  await until(() => mock.callCount() > 0);
  assert.equal(w.state.sending, true);
  await w.stop();
  go();
  await until(() => !w.state.sending && w.box.length > 0);
  assert.equal(await sent, false);
  assert.deepEqual(w.box, ['fix the login']);
  assert.equal(w.state.session?.threadId, null);
  assert.deepEqual(w.ctx.store.threads, []);
  assert.equal(w.asked(), 0);
});

test('Stop while a turn starts puts the message back in the box once', async t => {
  const w = await openWindow(t);
  await w.say('one');
  await w.answer();
  await until(() => !w.state.transcript.running);

  const {store} = w.ctx;
  const acquire = store.acquireThreadLease.bind(store);
  let go!: () => void;
  const opened = new Promise<void>(resolve => (go = resolve));
  const {mock} = t.mock.method(
    store,
    'acquireThreadLease',
    async (id: string, ttl: number) => {
      await opened;

      return acquire(id, ttl);
    },
  );

  await settle(() => {
    void w.state.send('two', [], undefined, undefined, true);
  });

  await until(() => mock.callCount() > 0);
  await w.stop();
  go();
  await until(() => !w.state.sending && w.box.length > 0);
  await until(() => !w.state.transcript.running);
  assert.deepEqual(w.box, ['two']);
  assert.deepEqual(w.said(), ['one']);
  assert.equal(w.asked(), 1);
});
