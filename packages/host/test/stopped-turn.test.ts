import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {BotInput} from '@n8n-werk/protocol/host-api/bots';

import {realHost} from './real-host.ts';

const cancelledWatcher = (prompt = 'Note the stop.'): BotInput => ({
  name: 'Stop watcher',
  job: 'Watch for stopped threads.',
  mcpServers: [],
  policy: 'ask',
  routines: [],
  triggers: [
    {
      when: {
        source: 'loop',
        event: 'thread.finished',
        match: {status: ['cancelled']},
      },
      prompt,
      enabled: true,
    },
  ],
});

test('stopping a running turn notifies bots watching thread.finished [cancelled]', async t => {
  const s = await realHost(t);
  const bot = s.ctx.bots.save(null, cancelledWatcher());
  const id = s.ctx.store.createThread(s.project.id, 'Build task', s.modelId).id;

  s.model.hold = true;
  await s.ctx.startTurn(id, {text: 'start work', attachments: []});
  await s.until(() => s.talking(id));

  // Let the bot's own turn finish once triggered.
  s.model.hold = false;
  await s.ctx.tell(id, {type: 'session.cancel'});

  await s.until(
    () =>
      s.quiet(id) &&
      s.started(bot.threadId).length === 1 &&
      s.quiet(bot.threadId),
  );

  const [msg] = s.started(bot.threadId);
  assert.match(msg!, /^Note the stop\./);
  assert.match(msg!, /What happened: "Build task" was stopped/);
  assert.equal(s.ctx.bots.all()[0]!.triggers![0]!.fired, 1);
});

test('withdrawing a turn before any work does not fire a stopped trigger', async t => {
  const s = await realHost(t);
  const stopBot = s.ctx.bots.save(null, cancelledWatcher());
  const anyFinishBot = s.ctx.bots.save(null, {
    name: 'Finish watcher',
    job: 'Watch for any finished thread.',
    mcpServers: [],
    policy: 'ask',
    routines: [],
    triggers: [
      {
        when: {source: 'loop', event: 'thread.finished'},
        prompt: 'Note the finish.',
        enabled: true,
      },
    ],
  });

  // First: withdrawing the only turn in a thread.
  const emptyThread = s.ctx.store.createThread(
    s.project.id,
    'Empty stop',
    s.modelId,
  ).id;

  s.model.silent = true;
  await s.ctx.startTurn(emptyThread, {text: 'never started', attachments: []});
  await s.until(() => s.ctx.threads.running(emptyThread));

  s.model.silent = false;
  await s.ctx.tell(emptyThread, {type: 'session.cancel'});
  await s.until(() => s.quiet(emptyThread));

  // Second: withdrawing a follow-up turn in a thread that already had a completed turn.
  const existingThread = s.ctx.store.createThread(
    s.project.id,
    'Existing thread',
    s.modelId,
  ).id;

  await s.ctx.startTurn(existingThread, {text: 'first', attachments: []});
  await s.until(
    () =>
      s.started(existingThread).length === 1 &&
      s.quiet(existingThread) &&
      s.started(anyFinishBot.threadId).length === 1 &&
      s.quiet(anyFinishBot.threadId),
  );

  s.model.silent = true;
  await s.ctx.startTurn(existingThread, {text: 'second', attachments: []});
  await s.until(() => s.ctx.threads.running(existingThread));

  s.model.silent = false;
  await s.ctx.tell(existingThread, {type: 'session.cancel'});
  await s.until(() => s.quiet(existingThread));

  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(s.started(stopBot.threadId), []);
  assert.equal(s.started(anyFinishBot.threadId).length, 1);
  assert.equal(
    s.ctx.bots.all().find(b => b.id === stopBot.id)!.triggers![0]!.fired ?? 0,
    0,
  );

  assert.equal(
    s.ctx.bots.all().find(b => b.id === anyFinishBot.id)!.triggers![0]!.fired,
    1,
  );
});

test('interrupting a turn with an immediate queued message does not fire a stopped trigger', async t => {
  const s = await realHost(t);
  const bot = s.ctx.bots.save(null, cancelledWatcher());
  const id = s.ctx.store.createThread(
    s.project.id,
    'Interrupted task',
    s.modelId,
  ).id;

  s.model.hold = true;
  await s.ctx.startTurn(id, {text: 'first', attachments: []});
  await s.until(() => s.talking(id));

  s.model.hold = false;
  await s.client.invoke('queueMessage', {
    text: 'second',
    attachments: [],
    threadId: id,
    mode: 'interrupt',
  });

  await s.until(() => s.started(id).length === 2 && s.quiet(id));
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.deepEqual(s.started(id), ['first', 'second']);
  assert.deepEqual(s.started(bot.threadId), []);
  assert.equal(s.ctx.bots.all()[0]!.triggers![0]!.fired ?? 0, 0);
});
