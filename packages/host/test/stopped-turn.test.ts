import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {realHost} from './real-host.ts';

/** A thread at work, and a bot that waits for threads to end. */
async function watched(t: TestContext, status: string[]) {
  const s = await realHost(t);
  const {client, ctx, model} = s;
  const bot = await client.invoke('saveBot', null, {
    name: 'Watcher',
    job: 'Watch my threads.',
    mcpServers: [],
    policy: 'ask',
    routines: [],
    triggers: [
      {
        when: {source: 'loop', event: 'thread.finished', match: {status}},
        prompt: 'Look at this.',
        enabled: true,
      },
    ],
  });

  const w = {
    ...s,
    bot,
    threadId: ctx.store.createThread(s.project.id, 'Fix it', s.modelId).id,
    say: (text: string) =>
      client.invoke('messageThread', w.threadId, {text, attachments: []}),
    /** Starts a turn that lasts until it's stopped, and waits until the agent is at work on it. */
    async working(start: () => Promise<unknown>) {
      // Or its turn would last too.
      await s.until(() => s.quiet(bot.threadId));
      model.hold = true;
      await start();
      await s.until(() => s.talking(w.threadId));
      model.hold = false;
    },
    /** Presses Stop. */
    async stop() {
      ctx.store.setActive(s.project.id, w.threadId, null, 'local');
      await client.invoke('send', {type: 'session.cancel'});
      await s.until(() => s.quiet(w.threadId));
    },
    /** What the bot was told, one line for each message. */
    told: () =>
      s
        .started(bot.threadId)
        .map(text => /"Fix it" [\w ]+/.exec(text)?.[0] ?? text),
  };

  return w;
}

test('a bot that waits for a thread to be stopped hears of the stop', async t => {
  const s = await watched(t, ['cancelled']);
  await s.working(() => s.say('Go'));
  await s.stop();
  await s.until(() => s.told().length === 1);
  assert.deepEqual(s.told(), ['"Fix it" was stopped']);
});

test('a turn taken back, or cut short by "Send now", is no stop; the thread that carries on is told of once', async t => {
  const s = await watched(t, []);
  await s.say('First');
  await s.until(() => s.told().length === 1);
  await s.until(() => s.quiet(s.threadId) && s.quiet(s.bot.threadId));

  // Stopped before the agent did anything.
  s.model.silent = true;
  await s.say('Second');
  await s.until(() => s.ctx.threads.running(s.threadId));
  await s.stop();
  s.model.silent = false;

  await s.working(() => s.say('Third'));
  await s.client.invoke('queueMessage', {
    threadId: s.threadId,
    text: 'Fourth',
    attachments: [],
    mode: 'queue',
  });

  const [waiting] = s.ctx.queue.list(s.threadId);
  await s.client.invoke('queuedMessage', s.threadId, waiting!.id, 'send');
  await s.until(() => s.told().length === 2);
  assert.deepEqual(s.started(s.threadId), [
    'First',
    'Second',
    'Third',
    'Fourth',
  ]);

  assert.deepEqual(s.told(), ['"Fix it" finished', '"Fix it" finished']);
});

test('the files of a stopped turn are saved, and its task no longer shows as running', async t => {
  const s = await watched(t, []);
  const git = (...args: string[]) =>
    execFileSync('git', args, {cwd: s.folder, encoding: 'utf8'}).trim();

  git('init');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '--allow-empty', '-m', 'first');
  s.ctx.settings.update({featureFlags: {todos: true}});

  const task = await s.client.invoke('todosCreate', {title: 'Fix it'});
  await s.working(async () => {
    const run = await s.client.invoke('todosRunInLoop', task.id, s.project.id);
    s.threadId = run.linkedThreadId!;
  });

  let told = 0;
  s.client.on('todosChanged', () => told++);
  writeFileSync(join(s.folder, 'half.txt'), 'half done');
  await s.stop();
  await s.ctx.snapshots!.settle(s.threadId);
  assert.equal(git('show', `refs/rokura/${s.threadId}:half.txt`), 'half done');
  assert.equal(told, 1);
  const {tasks} = await s.client.invoke('todosSnapshot');
  assert.equal(tasks[0]!.thread!.state, 'done');
});

test('a task no longer shows as running when its turn is stopped before the agent did anything', async t => {
  const s = await watched(t, []);
  s.ctx.settings.update({featureFlags: {todos: true}});
  const task = await s.client.invoke('todosCreate', {title: 'Fix it'});
  s.model.silent = true;
  const run = await s.client.invoke('todosRunInLoop', task.id, s.project.id);
  s.threadId = run.linkedThreadId!;
  await s.until(() => s.ctx.threads.running(s.threadId));

  let told = 0;
  s.client.on('todosChanged', () => told++);
  await s.stop();
  await s.until(() => !s.ctx.store.thread(s.threadId));
  assert.equal(told, 1);
  const {tasks} = await s.client.invoke('todosSnapshot');
  assert.equal(tasks[0]!.thread, null);
});
