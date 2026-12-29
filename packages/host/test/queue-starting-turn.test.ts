import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';

import {realHost} from './real-host.ts';

type Host = Awaited<ReturnType<typeof realHost>>;

const queueIn = (
  s: Host,
  threadId: string,
  text: string,
  mode: 'queue' | 'steer' | 'interrupt' = 'queue',
) => s.client.invoke('queueMessage', {text, attachments: [], threadId, mode});

const newThread = (s: Host) =>
  s.ctx.store.createThread(s.project.id, 'Mine', s.modelId).id;

const texts = (s: Host, id: string) => ({
  started: s.started(id),
  left: s.ctx.queue.list(id).map(m => m.text),
});

/** Waits until these messages started turns, in this order, and the last turn is over. */
async function ran(s: Host, id: string, ...started: string[]) {
  await s.until(() => s.started(id).length >= started.length && s.quiet(id));
  await s.ctx.queue.flush(id);
  assert.deepEqual(texts(s, id), {started, left: []});
}

/** Makes the next starts in the thread fail once their message is in the inbox. */
const failStarts = (t: TestContext, s: Host, times: number) =>
  t.mock.method(
    s.ctx,
    'ensureCatalogForModel',
    async () => {
      throw new Error('no catalog');
    },
    {times},
  );

/** Makes saving the messages with these texts fail. */
function failSaves(t: TestContext, s: Host, ...unsaved: string[]) {
  const {runs} = s.ctx.store;
  const put = runs.put.bind(runs);

  t.mock.method(runs, 'put', async (...args: Parameters<typeof put>) => {
    const {queued} = args[1].body as {queued?: {text: string}};
    if (queued && unsaved.includes(queued.text)) throw new Error('disk full');

    return put(...args);
  });
}

/** A thread with a turn running until `s.model.hold` is let go and the turn is stopped. */
async function runningThread(t: TestContext) {
  const s = await realHost(t);
  const id = newThread(s);
  s.model.hold = true;
  await s.ctx.startTurn(id, {text: 'first', attachments: []});
  await s.until(() => s.talking(id));

  return {...s, id};
}

/** A thread whose turn stays in its preparations until `go` lets it start, or `fail` makes it fail. */
async function startingThread(t: TestContext, canStart?: () => boolean) {
  const s = await realHost(t);
  const {ctx} = s;
  const id = ctx.store.createThread(s.project.id, 'Mine', s.modelId).id;
  let go!: () => void;
  let fail!: (err: Error) => void;
  let reach!: () => void;

  const preparing = new Promise<void>((resolve, reject) => {
    go = resolve;
    fail = reject;
  });

  const reached = new Promise<void>(resolve => {
    reach = resolve;
  });

  t.mock.method(
    ctx,
    'ensureCatalogForModel',
    () => {
      reach();

      return preparing;
    },
    {times: 1},
  );

  const turn = ctx
    .startTurn(id, {text: 'first', attachments: []}, canStart)
    .then(
      () => undefined,
      (err: Error) => err,
    );

  await reached;
  assert.equal(ctx.isStartingTurn(id), true);
  assert.equal(ctx.threads.busy(id), false);

  return {
    ...s,
    id,
    go,
    fail,
    turn,
    queued: () => ctx.queue.list(id).map(m => m.text),
    /** What the app calls when the user queues a message. */
    queue: (text: string, mode: 'queue' | 'steer' | 'interrupt' = 'queue') =>
      queueIn(s, id, text, mode),
  };
}

test('messages queued while a turn starts wait in order and go out once each', async t => {
  const s = await startingThread(t);
  await s.queue('second');
  await s.queue('third');
  assert.deepEqual(s.queued(), ['second', 'third']);
  s.go();
  assert.equal(await s.turn, undefined);
  await ran(s, s.id, 'first', 'second', 'third');
});

test('messages queued while a turn starts go out in order when it cannot start', async t => {
  const s = await startingThread(t);
  await s.queue('second');
  await s.queue('third');
  s.fail(new Error('no catalog'));
  assert.match(String(await s.turn), /no catalog/);
  await ran(s, s.id, 'second', 'third');
});

test('a start that is refused does not hold up what was queued behind it', async t => {
  const s = await startingThread(t, () => false);
  await s.queue('second');
  s.go();
  assert.match(String(await s.turn), /no longer ready/);
  await ran(s, s.id, 'second');
});

test('when no turn can start, the next message is tried once and all stay in order', async t => {
  const s = await startingThread(t);
  await s.queue('second');
  await s.queue('third');
  const starts = failStarts(t, s, 100);
  s.fail(new Error('no catalog'));
  await s.turn;
  await s.until(() => s.queued().length === 2 && s.quiet(s.id));
  await s.ctx.queue.flush(s.id);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(starts.mock.callCount(), 1);
  assert.deepEqual(texts(s, s.id), {started: [], left: ['second', 'third']});

  // The next message gives the first one another go.
  starts.mock.restore();
  await s.queue('fourth');
  await ran(s, s.id, 'second', 'third', 'fourth');
});

test('a message for an idle thread is kept when its turn cannot start, and runs once', async t => {
  const s = await realHost(t);
  const id = newThread(s);
  failStarts(t, s, 1);
  await queueIn(s, id, 'only');
  await s.until(() => texts(s, id).left.length === 1);
  const messageId = s.ctx.queue.list(id)[0]!.id;
  await s.client.invoke('queuedMessage', id, messageId, 'send');
  await ran(s, id, 'only');
  assert.deepEqual(await s.ctx.store.runs.inbox(id), []);
});

test('a message sent while an older one is on its way out goes after it', async t => {
  const s = await realHost(t);
  const id = newThread(s);
  const {runs} = s.ctx.store;
  const put = runs.put.bind(runs);
  let saved!: () => void;

  const saving = new Promise<void>(resolve => {
    saved = resolve;
  });

  let held = true;
  t.mock.method(s.ctx.gitQueue, 'holds', () => held);

  t.mock.method(runs, 'put', async (...args: Parameters<typeof put>) => {
    if (args[1].held) await saving;

    return put(...args);
  });

  s.ctx.queue.add(id, {text: 'older', attachments: []});
  held = false;
  s.ctx.queue.resume(id);
  s.ctx.queue.add(id, {text: 'newer', attachments: []});
  saved();
  await ran(s, id, 'older', 'newer');
});

test('a message that cannot be saved is refused and never sent, and the others are', async t => {
  const s = await startingThread(t);
  failSaves(t, s, 'second');
  await assert.rejects(s.queue('second'), /Couldn't save the message/);
  await s.queue('third');
  assert.deepEqual(s.queued(), ['third']);
  s.go();
  await ran(s, s.id, 'first', 'third');
});

test('a message already sent when its save fails is not reported as failed', async t => {
  const s = await startingThread(t);
  const {runs} = s.ctx.store;
  const put = runs.put.bind(runs);
  let giveUp!: () => void;

  const saving = new Promise<void>(resolve => {
    giveUp = resolve;
  });

  t.mock.method(runs, 'put', async (...args: Parameters<typeof put>) => {
    if (!args[1].held) return put(...args);
    await saving;
    throw new Error('disk full');
  });

  const answer = s.queue('second');
  await s.until(() => s.queued().length === 1);
  s.fail(new Error('no catalog'));
  await s.turn;
  assert.deepEqual(s.queued(), []);
  giveUp();
  await answer;
  await ran(s, s.id, 'second');
});

test('a message steered while a turn starts reaches that turn', async t => {
  const s = await startingThread(t);
  await s.queue('second', 'steer');
  assert.deepEqual(s.queued(), ['second']);
  s.go();
  await ran(s, s.id, 'first');
  const events = await s.ctx.threads.peekEvents(s.id);
  assert.equal(events.filter(e => e.type === 'turn.steered').length, 1);
});

test('a message that interrupts a starting turn stops it once the agent has spoken', async t => {
  const s = await startingThread(t);
  s.model.hold = true;
  await s.queue('second', 'interrupt');
  s.go();
  await s.until(() => s.started(s.id).length > 0);
  s.model.hold = false;
  await ran(s, s.id, 'first', 'second');
  assert.ok(s.ctx.store.thread(s.id));
});

test('a message that interrupts a starting turn stops one that begins with a tool', async t => {
  const s = await startingThread(t);
  const {doStream} = s.model;

  // The agent's first step is a command, without a word before it.
  const mocked = t.mock.method(
    s.model,
    'doStream',
    async (...args: Parameters<typeof doStream>) => {
      mocked.mock.restore();
      s.model.call = {
        toolName: 'run_script',
        input: {
          title: 'Wait',
          code: 'await new Promise(() => {})',
          timeout_ms: 20_000,
        },
      };

      const {stream} = await doStream(...args);

      return {
        stream: stream.pipeThrough(
          new TransformStream({
            transform(part: {type: string}, c) {
              if (!part.type.startsWith('text-')) c.enqueue(part);
            },
          }),
        ),
      };
    },
  );

  await s.queue('second', 'interrupt');
  s.go();
  await ran(s, s.id, 'first', 'second');
  const events = await s.ctx.threads.peekEvents(s.id);
  const stopped = events.findIndex(e => e.type === 'turn.finished');
  const before = events.slice(0, stopped).map(e => e.type);
  assert.ok(!before.includes('assistant.delta'));
  assert.ok(before.some(e => e === 'tool.started' || e === 'approval.request'));
});

test('what a stopped turn left waiting stays, even with a new message', async t => {
  const s = await runningThread(t);
  await queueIn(s, s.id, 'second');
  s.ctx.stop(s.id);
  await s.until(() => s.quiet(s.id));
  await queueIn(s, s.id, 'third');
  await s.ctx.queue.flush(s.id);
  assert.deepEqual(texts(s, s.id), {
    started: ['first'],
    left: ['second', 'third'],
  });
});

test('a message held for a full conversation stays when a start fails', async t => {
  const s = await startingThread(t);
  s.ctx.queue.add(s.id, {text: 'automated', attachments: []}, {hold: true});
  s.fail(new Error('no catalog'));
  await s.turn;
  await s.ctx.queue.flush(s.id);
  assert.deepEqual(texts(s, s.id), {started: [], left: ['automated']});
});

test('a waiting message the user sends during a start goes first when that brings no turn', async t => {
  const s = await startingThread(t, () => false);
  const {queue} = s.ctx;
  queue.add(s.id, {text: 'left', attachments: []}, {hold: true});
  queue.add(s.id, {text: 'chosen', attachments: []}, {hold: true});
  const chosen = queue.list(s.id)[1]!.id;
  await s.client.invoke('queuedMessage', s.id, chosen, 'send');
  s.go();
  await s.turn;
  await ran(s, s.id, 'chosen', 'left');
});

test('a bot message that comes due while a turn starts goes out when it cannot start', async t => {
  const s = await startingThread(t);
  s.ctx.queue.addBotMessage(s.id, {text: 'from a bot', attachments: []});
  assert.deepEqual(s.queued(), ['from a bot']);
  s.ctx.queue.setBotQueuePaused(s.id, false);
  s.fail(new Error('no catalog'));
  await s.turn;
  await ran(s, s.id, 'from a bot');
});

for (const mode of ['interrupt', 'steer'] as const)
  test(`a choice to ${mode} ends with the start it was made for when that fails`, async t => {
    const s = await realHost(t);
    const id = newThread(s);
    let fail!: (err: Error) => void;

    const preparing = new Promise<void>((_, reject) => {
      fail = reject;
    });

    const prepare = t.mock.method(
      s.ctx,
      'ensureCatalogForModel',
      () => preparing,
      {times: 1},
    );

    await queueIn(s, id, 'failing');
    await s.until(() => prepare.mock.callCount() === 1);
    await queueIn(s, id, 'chosen', mode);
    fail(new Error('no catalog'));
    await s.until(() => s.quiet(id));
    assert.deepEqual(texts(s, id), {started: [], left: ['failing', 'chosen']});

    // An unrelated message starts a turn, which has to go on untouched.
    s.model.hold = true;
    await s.client.invoke('messageThread', id, {
      text: 'unrelated',
      attachments: [],
    });

    await s.until(() => s.started(id).length > 0 && s.talking(id));
    // Choices are applied right after the event that allows them.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    const waiting = s.ctx.queue.list(id).map(m => ({
      text: m.text,
      taken: Boolean(m.steering || m.interrupting),
    }));

    assert.deepEqual(waiting, [
      {text: 'failing', taken: false},
      {text: 'chosen', taken: false},
    ]);

    const events = await s.ctx.threads.peekEvents(id);
    assert.ok(!events.some(e => e.type === 'turn.finished'));
    assert.deepEqual(s.started(id), ['unrelated']);
  });
