import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';

import type {CoreEvent, TurnStatus} from '@n8n-werk/protocol';
import type {QueuedMessage} from '@n8n-werk/protocol/host-api/types';

import {MemoryDocuments} from '../src/data/memory-storage.ts';
import {
  MessageQueue,
  type OutgoingMessage,
} from '../src/threads/message-queue.ts';

const T = 'thread';

function setup() {
  const state = {
    running: true,
    held: false,
    started: [] as string[],
    steered: [] as string[],
    cancelled: 0,
    queued: [] as QueuedMessage[],
  };

  const queue = new MessageQueue({
    running: () => state.running,
    held: () => state.held,
    start: (_t, m: OutgoingMessage) => {
      state.started.push(m.text);
      state.running = true;
    },
    steer: (_t, m) => {
      if (!state.running) return false;
      state.steered.push(m.text);

      return true;
    },
    unsteer: (_t, i) => state.steered.splice(i, 1).length === 1,
    cancel: () => {
      state.cancelled++;
    },
    onChanged: (_t, queued) => {
      state.queued = queued;
    },
  });

  const add = (text: string) => queue.add(T, {text, attachments: []});
  const idOf = (text: string) => state.queued.find(m => m.text === text)!.id;

  /** Ends the running turn the way the session does, and waits for the queue to react. */
  const finish = async (status: TurnStatus) => {
    queue.onEvent({
      type: 'turn.finished',
      sessionId: T,
      seq: 0,
      status,
      usage: {inputTokens: 0, outputTokens: 0},
    });

    state.running = false;
    await new Promise(r => setImmediate(r));
  };

  return {state, queue, add, idOf, finish};
}

test('queued messages go out one per turn, in order, as each turn completes', async () => {
  const {state, add, finish} = setup();
  add('one');
  add('two');
  assert.deepEqual(state.started, []);
  await finish('completed');
  assert.deepEqual(state.started, ['one']);
  assert.deepEqual(
    state.queued.map(m => m.text),
    ['two'],
  );

  await finish('completed');
  assert.deepEqual(state.started, ['one', 'two']);
  assert.deepEqual(state.queued, []);
});

test('a stopped or failed turn leaves the queue waiting', async () => {
  const {state, add, finish} = setup();
  add('one');
  await finish('cancelled');
  assert.deepEqual(state.started, []);
  assert.equal(state.queued.length, 1);
});

test('sending now stops the turn, then sends that message ahead of the others', async () => {
  const {state, queue, add, idOf, finish} = setup();
  add('one');
  add('two');
  queue.sendNow(T, idOf('two'));
  assert.equal(state.cancelled, 1);
  await finish('cancelled');
  assert.deepEqual(state.started, ['two']);
  assert.deepEqual(
    state.queued.map(m => m.text),
    ['one'],
  );
});

test('steering hands the message to the running turn, and it leaves once the agent takes it', () => {
  const {state, queue, add, idOf} = setup();
  add('use tabs');
  queue.steer(T, idOf('use tabs'));
  assert.deepEqual(state.steered, ['use tabs']);
  assert.equal(state.queued[0]?.steering, true);
  queue.remove(T, idOf('use tabs'));
  assert.equal(
    state.queued.length,
    1,
    "a message being steered can't be removed",
  );

  queue.onEvent({
    type: 'turn.steered',
    sessionId: T,
    seq: 1,
    at: 1,
    text: 'use tabs',
  } as CoreEvent);

  assert.deepEqual(state.queued, []);
});

test('a steered message the turn ended before taking goes back to waiting', async () => {
  const {state, queue, add, idOf, finish} = setup();
  add('use tabs');
  queue.steer(T, idOf('use tabs'));
  await finish('cancelled');
  assert.equal(state.queued[0]?.steering, false);
});

test('steered messages leave the queue in the order they were steered in, not the one they wait in', async () => {
  const {state, queue, add, idOf, finish} = setup();
  const texts = () => state.queued.map(m => m.text);
  const take = () =>
    queue.onEvent({
      type: 'turn.steered',
      sessionId: T,
      seq: 1,
      at: 1,
      text: '',
    } as CoreEvent);

  add('one');
  add('two');
  add('three');
  queue.steer(T, idOf('two'));
  queue.steer(T, idOf('one'));
  take();
  assert.deepEqual(texts(), ['one', 'three']);

  // The turn ends before it takes "one", so the next turn's first is the one steered into that.
  await finish('cancelled');
  state.running = true;
  queue.steer(T, idOf('three'));
  take();
  assert.deepEqual(texts(), ['one']);
});

test('with no turn running, a message goes straight out', async () => {
  const {state, queue, add, idOf} = setup();
  state.running = false;
  add('hi');
  assert.deepEqual(state.started, ['hi']);
  await new Promise(r => setImmediate(r));
  add('again');
  state.running = false;
  queue.steer(T, idOf('again'));
  assert.deepEqual(state.started, ['hi', 'again']);
});

test('while a git change waits for the place, messages wait behind it, even after the turn completes', async () => {
  const {state, queue, add, finish} = setup();
  state.held = true;
  add('one');
  await finish('completed');
  assert.deepEqual(state.started, []);
  add('two');
  assert.deepEqual(state.started, [], 'an idle thread holds new messages too');

  queue.resume(T);
  assert.deepEqual(state.started, [], 'still held');
  state.held = false;
  queue.resume(T);
  assert.deepEqual(state.started, ['one']);
  assert.deepEqual(
    state.queued.map(m => m.text),
    ['two'],
  );
});

test('bot messages enter the special bot queue, pause while user is working, and auto-resume on stall', async () => {
  let now = 1_000;
  let botPaused = false;
  let botReason: string | undefined;
  const started: string[] = [];
  let running = true;

  const queue = new MessageQueue({
    running: () => running,
    held: () => false,
    start: (_t, m) => {
      started.push(m.text);
      running = true;
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: (_t, _q, bot) => {
      botPaused = Boolean(bot?.paused);
      botReason = bot?.reason;
    },
    stallMs: 40,
    now: () => now,
  });

  const id = queue.addBotMessage(T, {
    text: 'Check regression #1',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Chaos Tester'},
  });

  assert.ok(id, 'bot message queued while thread is running');
  assert.equal(botPaused, true);
  assert.equal(botReason, 'working');

  // Turn completes, but recent activity keeps the bot queue paused until stallMs elapses.
  queue.onEvent({
    type: 'turn.finished',
    sessionId: T,
    seq: 1,
    status: 'completed',
    usage: {inputTokens: 0, outputTokens: 0},
  });

  running = false;
  await new Promise(r => setImmediate(r));
  assert.deepEqual(started, []);
  assert.equal(botPaused, true);
  assert.equal(botReason, 'working');

  // Advance clock past stallMs and wait for the timer to fire.
  now += 50;
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(started, ['Check regression #1']);
  queue.dispose();
});

test('bot queue pauses while user is typing and resumes when input box is cleared and idle', async () => {
  let now = 100_000;
  let botPaused = false;
  let botReason: string | undefined;
  const started: string[] = [];
  let running = false;

  const queue = new MessageQueue({
    running: () => running,
    held: () => false,
    start: (_t, m) => {
      started.push(m.text);
      running = true;
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: (_t, _q, bot) => {
      botPaused = Boolean(bot?.paused);
      botReason = bot?.reason;
    },
    stallMs: 40,
    now: () => now,
  });

  queue.setComposing(T, true);
  const id = queue.addBotMessage(T, {
    text: 'Bot note',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Chaos Tester'},
  });

  assert.ok(id);
  assert.equal(botPaused, true);
  assert.equal(botReason, 'typing');
  assert.deepEqual(started, []);

  // Clearing the input box transitions to working stall wait, then resumes once stalled.
  now += 100;
  queue.setComposing(T, false);
  assert.deepEqual(started, ['Bot note']);
  assert.equal(botPaused, false);
  queue.dispose();
});

test('bots can update and remove only their own queued messages', () => {
  const {state, queue} = setup();
  const id1 = queue.addBotMessage(T, {
    text: 'Initial finding',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Chaos Tester'},
  })!;

  const id2 = queue.addBotMessage(T, {
    text: 'Other bot finding',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-2', fromName: 'Reviewer'},
  })!;

  queue.updateBotMessage(T, id1, 'bot-1', 'Updated finding');
  assert.equal(state.queued.find(m => m.id === id1)?.text, 'Updated finding');

  assert.throws(
    () => queue.updateBotMessage(T, id2, 'bot-1', 'Hijack'),
    /only update queued messages that you created/,
  );

  assert.throws(
    () => queue.removeBotMessage(T, id2, 'bot-1'),
    /only remove queued messages that you created/,
  );

  queue.removeBotMessage(T, id1, 'bot-1');
  assert.equal(state.queued.length, 1);
  assert.equal(state.queued[0]?.id, id2);
  queue.dispose();
});

test('manual resume drains the bot queue immediately when thread is idle', () => {
  const now = 1_000;
  const started: string[] = [];
  let running = false;

  const queue = new MessageQueue({
    running: () => running,
    held: () => false,
    start: (_t, m) => {
      started.push(m.text);
      running = true;
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 60_000,
    now: () => now,
  });

  // Record recent activity so the bot message pauses by default.
  queue.noteActivity(T);
  queue.addBotMessage(T, {
    text: 'Queued bot item',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Chaos Tester'},
  });

  assert.deepEqual(started, []);
  assert.equal(queue.botQueueState(T).paused, true);

  queue.setBotQueuePaused(T, false);
  assert.deepEqual(started, ['Queued bot item']);
  queue.dispose();
});

test('manual resume overrides composing consistently and resets on new user activity', () => {
  let now = 1_000;
  const started: string[] = [];
  let running = false;

  const queue = new MessageQueue({
    running: () => running,
    held: () => false,
    start: (_t, m) => {
      started.push(m.text);
      running = true;
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 60_000,
    now: () => now,
  });

  queue.setComposing(T, true);
  queue.addBotMessage(T, {
    text: 'First bot item',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  queue.addBotMessage(T, {
    text: 'Second bot item',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  assert.equal(queue.botQueueState(T).paused, true);
  assert.equal(queue.botQueueState(T).reason, 'typing');

  // Manual resume overrides composing and drains the first item.
  queue.setBotQueuePaused(T, false);
  assert.equal(queue.botQueueState(T).paused, false);
  assert.deepEqual(started, ['First bot item']);

  // The bot drain's own turn.started does not re-pause the remaining item.
  queue.onEvent({
    type: 'turn.started',
    sessionId: T,
    seq: 0,
    text: 'First bot item',
  });

  assert.equal(queue.botQueueState(T).paused, false);

  // Subsequent user activity resets manual resume, re-pausing the remaining bot message.
  now += 500;
  queue.noteActivity(T);
  assert.equal(queue.botQueueState(T).paused, true);
  assert.equal(queue.botQueueState(T).reason, 'typing');

  queue.dispose();
});

test('archived threads never drain queued bot messages when stall timer fires', async () => {
  let now = 1_000;
  let archived = false;
  const started: string[] = [];

  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    archived: () => archived,
    start: (_t, m) => {
      started.push(m.text);
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 40,
    now: () => now,
  });

  queue.noteActivity(T);
  queue.addBotMessage(T, {
    text: 'Should not unarchive',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  assert.equal(queue.botQueueState(T).paused, true);
  archived = true;
  now += 50;
  await new Promise(resolve => setTimeout(resolve, 60));

  assert.deepEqual(started, []);
  assert.deepEqual(queue.list(T), []);
  queue.dispose();
});

test('failed send() restores bot queue message and pause state cleanly', () => {
  const now = 1_000;
  let shouldThrow = true;
  const started: string[] = [];

  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    start: (_t, m) => {
      if (shouldThrow) throw new Error('boom');
      started.push(m.text);
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 60_000,
    now: () => now,
  });

  queue.noteActivity(T);
  queue.addBotMessage(T, {
    text: 'Retryable bot item',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  assert.equal(queue.botQueueState(T).paused, true);

  // Manual resume tries to send; start() throws, so the message stays queued and pause state is recalculated.
  queue.setBotQueuePaused(T, false);
  assert.equal(queue.list(T).length, 1);
  assert.equal(queue.botQueueState(T).paused, false);

  // If user starts composing after a failed send, pause state still reflects typing cleanly.
  queue.setComposing(T, true);
  assert.equal(queue.botQueueState(T).paused, true);
  assert.equal(queue.botQueueState(T).reason, 'typing');

  shouldThrow = false;
  queue.setBotQueuePaused(T, false);
  assert.deepEqual(started, ['Retryable bot item']);
  queue.dispose();
});

test('held add() and contextFull keep automated bot messages queued until a turn completes', async () => {
  let contextFull = true;
  const started: string[] = [];

  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    contextFull: () => contextFull,
    start: (_t, m) => {
      started.push(m.text);
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 0,
  });

  // Held regular message (e.g. bot trigger while context-full) queues instead of starting a turn.
  const triggerId = queue.add(
    T,
    {
      text: 'Trigger event',
      attachments: [],
      intent: {
        kind: 'trigger',
        triggerId: 'tr-1',
        event: 'thread.finished',
        summary: 'x',
      },
    },
    {hold: true},
  );

  assert.ok(triggerId);
  assert.deepEqual(started, []);
  assert.equal(queue.list(T).length, 1);

  // Bot-queued message also waits while contextFull is true.
  const botMsgId = queue.addBotMessage(T, {
    text: 'Bot task',
    attachments: [],
    intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
  });

  assert.ok(botMsgId);
  assert.deepEqual(started, []);

  // Another context-full turn does not drain waiting messages.
  queue.onEvent({
    sessionId: T,
    seq: 1,
    type: 'turn.finished',
    status: 'context-full',
    usage: {inputTokens: 0, outputTokens: 0},
    durationMs: 1,
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, []);

  // Once the user condenses and a turn completes, the waiting trigger drains automatically.
  contextFull = false;
  queue.onEvent({
    sessionId: T,
    seq: 2,
    type: 'turn.finished',
    status: 'completed',
    usage: {inputTokens: 1, outputTokens: 1},
    durationMs: 1,
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['Trigger event']);
  queue.dispose();
});

test('botHeld keeps bot messages queued on idle threads without blocking regular messages, and takeBotMessages extracts matching ones', async () => {
  let botHeld = true;
  const started: string[] = [];

  const queue = new MessageQueue({
    running: () => false,
    held: () => false,
    botHeld: () => botHeld,
    start: (_t, m) => {
      started.push(m.text);
    },
    steer: () => false,
    unsteer: () => false,
    cancel: () => {},
    onChanged: () => {},
    stallMs: 0,
  });

  const botMsgId = queue.addBotMessage(T, {
    text: 'Stage bot feedback',
    attachments: [],
    intent: {kind: 'task', fromId: 'stage-bot', fromName: 'Prepare Challenger'},
  });

  const otherBotMsgId = queue.addBotMessage(T, {
    text: 'Other bot note',
    attachments: [],
    intent: {kind: 'task', fromId: 'other-bot', fromName: 'Other Bot'},
  });

  assert.ok(botMsgId);
  assert.ok(otherBotMsgId);
  assert.deepEqual(started, []);

  // Regular user messages are not blocked by botHeld.
  const regularId = queue.add(T, {text: 'Human message', attachments: []});
  assert.equal(regularId, null);
  assert.deepEqual(started, ['Human message']);

  // Extracting only stage-bot messages leaves unrelated bot messages queued.
  const taken = queue.takeBotMessages(T, new Set(['stage-bot']));
  assert.deepEqual(
    taken.map(m => m.text),
    ['Stage bot feedback'],
  );

  assert.deepEqual(
    queue.list(T).map(m => m.text),
    ['Other bot note'],
  );

  // Releasing botHeld lets remaining bot messages drain.
  await new Promise(resolve => setImmediate(resolve));
  botHeld = false;
  queue.resume(T);
  assert.deepEqual(started, ['Human message', 'Other bot note']);
  queue.dispose();
});

const event = (text: string): OutgoingMessage => ({
  text,
  attachments: [],
  intent: {
    kind: 'trigger',
    triggerId: 'tr-1',
    event: 'thread.finished',
    summary: 'x',
  },
});

const fromBot = (text: string): OutgoingMessage => ({
  text,
  attachments: [],
  intent: {kind: 'task', fromId: 'bot-1', fromName: 'Bot'},
});

const fromUser = (text: string): OutgoingMessage => ({text, attachments: []});

/** A thread whose turns take a while to start, and may be refused; the clock and its timers are the test's. */
function slowStart(t: TestContext, documents = new MemoryDocuments()) {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});

  const state = {
    running: false,
    starting: false,
    held: false,
    contextFull: false,
    archived: false,
    started: [] as string[],
    settle: (async () => {}) as (refused?: Error) => Promise<void>,
    changes: 0,
  };

  const queue = new MessageQueue({
    running: () => state.running,
    starting: () => state.starting,
    held: () => state.held,
    contextFull: () => state.contextFull,
    archived: () => state.archived,
    start: (_t, m) => {
      assert.ok(!state.starting && !state.running, 'one turn at a time');
      state.starting = true;
      state.started.push(m.text);

      return new Promise((resolve, reject) => {
        state.settle = async refused => {
          state.starting = false;
          state.running = !refused;
          if (refused) reject(refused);
          else resolve();
          await new Promise(r => setImmediate(r));
        };
      });
    },
    steer: () => state.running,
    unsteer: () => true,
    cancel: () => {},
    onChanged: () => state.changes++,
    documents,
  });

  t.after(() => queue.dispose());

  return {
    state,
    queue,
    documents,
    texts: () => queue.list(T).map(m => m.text),
    refuse: () => state.settle(new Error('no model')),
    /** Ends the running turn the way the session does, and waits for the queue to react. */
    finish: async (status: TurnStatus) => {
      queue.onEvent({
        type: 'turn.finished',
        sessionId: T,
        seq: 0,
        status,
        usage: {inputTokens: 0, outputTokens: 0},
      });

      state.running = false;
      await new Promise(r => setImmediate(r));
    },
    wait: (ms: number) => t.mock.timers.tick(ms),
  };
}

test('while a turn starts, whatever is sent waits its turn', async t => {
  const {state, queue, texts, finish} = slowStart(t);
  queue.add(T, fromUser('one'));
  const two = queue.add(T, fromUser('two'));
  assert.ok(two);
  assert.ok(queue.addBotMessage(T, fromBot('from a bot')));
  queue.steer(T, two);
  queue.sendNow(T, two);
  queue.resume(T);
  assert.deepEqual(state.started, ['one']);
  assert.deepEqual(texts(), ['two', 'from a bot']);

  await state.settle();
  await finish('completed');
  assert.deepEqual(state.started, ['one', 'two']);
});

test('a message that comes while a refused turn winds down waits behind the one it was for', async t => {
  const s = slowStart(t);
  s.queue.add(T, fromUser('one'));
  s.state.starting = false;
  s.queue.add(T, fromUser('two'));
  assert.deepEqual(s.state.started, ['one']);
  assert.deepEqual(await kept(s), ['one', 'two']);
  await s.refuse();
  assert.deepEqual(s.texts(), ['one', 'two']);
});

test('a message whose turn is refused is first in line again, unless its thread was cleared', async t => {
  const {state, queue, texts, refuse} = slowStart(t);
  queue.add(T, fromUser('one'));
  queue.add(T, fromUser('two'));
  await refuse();
  assert.deepEqual(texts(), ['one', 'two']);

  queue.sendNow(T, queue.list(T)[0]!.id);
  queue.clear(T);
  const {changes} = state;
  await refuse();
  assert.deepEqual(texts(), []);
  assert.equal(
    state.changes,
    changes,
    'nothing is said of a thread that is gone',
  );

  assert.deepEqual(state.started, ['one', 'one']);
});

for (const [what, send] of [
  ["a bot's event", q => q.add(T, event('one'))],
  ['a bot message', q => q.addBotMessage(T, fromBot('one'))],
  [
    'a bot message the user resumed',
    q => {
      q.noteActivity(T);
      q.addBotMessage(T, fromBot('one'));
      q.setBotQueuePaused(T, false);
    },
  ],
] as [string, (queue: MessageQueue) => void][])
  test(`${what} whose turn is refused is tried again for as long as it takes`, async t => {
    const {state, queue, refuse, wait} = slowStart(t);
    send(queue);
    await refuse();
    wait(45_000);
    await refuse();
    wait(45_000);
    assert.deepEqual(state.started, ['one', 'one', 'one']);
  });

test('pausing the bot queue while its message is refused leaves it paused', async t => {
  const {state, queue, refuse, wait} = slowStart(t);
  queue.addBotMessage(T, fromBot('one'));
  queue.setBotQueuePaused(T, true);
  await refuse();
  wait(90_000);
  assert.deepEqual(state.started, ['one']);
  assert.deepEqual(queue.botQueueState(T), {paused: true, reason: 'manual'});
});

test('a bot message that comes while a turn is refused still goes out', async t => {
  const {state, queue, wait} = slowStart(t);
  state.starting = true;
  queue.addBotMessage(T, fromBot('one'));
  state.starting = false;
  wait(45_000);
  assert.deepEqual(state.started, ['one']);
});

test("a bot's events go on by themselves after a refused or failed turn, past what the user left waiting", async t => {
  const {state, queue, texts, refuse, finish, wait} = slowStart(t);
  queue.add(T, event('one'));
  queue.add(T, fromUser('from the user'));
  queue.add(T, event('two'));
  await refuse();
  assert.deepEqual(texts(), ['one', 'from the user', 'two']);

  wait(45_000);
  await state.settle();
  await finish('failed');
  assert.deepEqual(state.started, ['one', 'one']);
  wait(45_000);
  assert.deepEqual(state.started, ['one', 'one', 'two']);
  assert.deepEqual(texts(), ['from the user']);
});

test("a stopped turn holds a bot's events until the next one, and a full context until there is room", async t => {
  const {state, queue, finish, wait} = slowStart(t);
  queue.add(T, event('one'));
  await state.settle();
  queue.add(T, event('two'));
  await finish('cancelled');
  wait(90_000);
  assert.deepEqual(state.started, ['one']);

  queue.add(T, event('three'));
  state.contextFull = true;
  wait(45_000);
  assert.deepEqual(state.started, ['one']);
  state.contextFull = false;
  wait(45_000);
  assert.deepEqual(state.started, ['one', 'two']);
});

test('a stopped turn does not hold the bot queue, even when a turn is starting as it would go out', async t => {
  const {state, queue, finish, wait} = slowStart(t);
  state.running = true;
  queue.addBotMessage(T, fromBot('one'));
  await finish('cancelled');
  state.starting = true;
  wait(45_000);
  state.starting = false;
  wait(45_000);
  assert.deepEqual(state.started, ['one']);
});

test('a paused bot queue goes with its thread, however that was archived', async t => {
  const {state, queue, texts, wait} = slowStart(t);
  queue.addBotMessage(T, fromBot('one'));
  await state.settle();
  queue.addBotMessage(T, fromBot('two'));
  queue.setBotQueuePaused(T, true);
  state.archived = true;
  wait(45_000);
  assert.deepEqual(texts(), []);
});

test("removing the user's message lets the bot messages behind it go", async t => {
  const {state, queue, refuse, wait} = slowStart(t);
  queue.add(T, fromUser('mine'));
  queue.addBotMessage(T, fromBot('from a bot'));
  await refuse();
  wait(90_000);
  assert.deepEqual(state.started, ['mine']);
  queue.remove(T, queue.list(T)[0]!.id);
  wait(45_000);
  assert.deepEqual(state.started, ['mine', 'from a bot']);
});

/** What a queue opened after this one would put back. */
async function kept({queue, documents}: ReturnType<typeof slowStart>) {
  await queue.flush();
  const text = (await documents.read('message-queue.json')) ?? '{}';
  const saved = JSON.parse(text) as Record<string, {messages: QueuedMessage[]}>;

  return Object.values(saved).flatMap(q => q.messages.map(m => m.text));
}

/** Another queue on the same documents, as after a restart. */
async function restart(t: TestContext, before: ReturnType<typeof slowStart>) {
  before.queue.dispose();
  await before.queue.flush();
  t.mock.timers.reset();
  const after = slowStart(t, before.documents);
  await after.queue.restore();

  return after;
}

test('a message is kept until its turn has started, and not after', async t => {
  const s = slowStart(t);
  s.queue.add(T, fromUser('one'));
  assert.deepEqual(s.texts(), []);
  assert.deepEqual(await kept(s), ['one']);
  await s.state.settle();
  assert.deepEqual(await kept(s), []);

  s.queue.add(T, fromUser('two'));
  assert.deepEqual(await kept(s), ['two']);
  s.queue.clear(T);
  assert.deepEqual(await kept(s), []);
});

for (const how of ['starts', 'is refused'])
  test(`a message whose turn ${how} while the queue closes is still kept, and nothing is said of it`, async t => {
    const s = slowStart(t);
    s.queue.add(T, fromUser('one'));
    s.queue.dispose();
    const {changes} = s.state;
    if (how === 'starts') await s.state.settle();
    else await s.refuse();
    await s.finish('cancelled');
    assert.deepEqual(await kept(s), ['one']);
    assert.equal(s.state.changes, changes);
  });

test('a write that fails is made up for by the next', async t => {
  const s = slowStart(t);
  t.mock.method(s.documents, 'write', () => Promise.reject(new Error('full')), {
    times: 2,
  });

  s.state.running = true;
  s.queue.add(T, fromUser('one'));
  await s.finish('cancelled');
  assert.deepEqual(await kept(s), []);
  await s.finish('cancelled');
  assert.deepEqual(await kept(s), ['one']);
});

test('closing the queue sends nothing more and keeps what waits', async t => {
  const s = slowStart(t);
  s.queue.add(T, fromUser('one'));
  await s.state.settle();
  s.queue.add(T, fromUser('two'));
  s.queue.dispose();
  s.queue.add(T, fromUser('late'));
  await s.finish('completed');
  assert.deepEqual(s.state.started, ['one']);
  assert.deepEqual(await kept(s), ['two', 'late']);
});

test("after a restart the user's messages wait for the user, not for a git change", async t => {
  const before = slowStart(t);
  before.state.held = true;
  before.queue.add(T, fromUser('mine'));

  const {state, queue, wait, finish} = await restart(t, before);
  wait(90_000);
  queue.resume(T);
  assert.deepEqual(state.started, []);

  // The user sends another while a git change runs: what waits goes along with it, in order.
  state.held = true;
  queue.add(T, fromUser('another'));
  state.held = false;
  queue.resume(T);
  assert.deepEqual(state.started, ['mine']);
  await state.settle();
  await finish('completed');
  assert.deepEqual(state.started, ['mine', 'another']);
});

test('after a restart, a turn that a git change waited for lets the rest go once the change has run', async t => {
  const before = slowStart(t);
  before.state.held = true;
  before.queue.add(T, fromUser('mine'));

  const {state, queue, finish} = await restart(t, before);
  state.running = true;
  queue.onEvent({
    type: 'turn.started',
    sessionId: T,
    seq: 0,
    at: 0,
    text: 'another',
  });

  state.held = true;
  await finish('completed');
  assert.deepEqual(state.started, []);
  state.held = false;
  queue.resume(T);
  assert.deepEqual(state.started, ['mine']);
});

for (const [what, send] of [
  ["a bot's event", q => q.add(T, event('one'))],
  ['a bot message', q => q.addBotMessage(T, fromBot('one'))],
] as [string, (queue: MessageQueue) => void][])
  test(`after a restart ${what} goes out once the thread is quiet`, async t => {
    const before = slowStart(t);
    before.state.held = true;
    send(before.queue);

    const {state, texts, wait} = await restart(t, before);
    wait(44_000);
    assert.deepEqual(texts(), ['one']);
    wait(1_000);
    assert.deepEqual(state.started, ['one']);
  });

test('after a restart a bot message that a git change held up goes out after it', async t => {
  const before = slowStart(t);
  before.state.held = true;
  before.queue.addBotMessage(T, fromBot('one'));

  const {state, queue, wait} = await restart(t, before);
  state.held = true;
  wait(45_000);
  state.held = false;
  queue.resume(T);
  wait(45_000);
  assert.deepEqual(state.started, ['one']);
});

test('a bot queue the user paused is still paused after a restart', async t => {
  const before = slowStart(t);
  before.state.held = true;
  before.queue.addBotMessage(T, fromBot('one'));
  before.queue.setBotQueuePaused(T, true);

  const {state, queue, wait} = await restart(t, before);
  wait(90_000);
  assert.deepEqual(state.started, []);
  assert.deepEqual(queue.botQueueState(T), {paused: true, reason: 'manual'});
});

const saved = (...ids: string[]) =>
  JSON.stringify(
    Object.fromEntries(
      ids.map(id => [id, {messages: [{...fromUser(id), id, steering: false}]}]),
    ),
  );

test('messages of a thread that is gone are dropped, also from the file', async t => {
  const s = slowStart(t);
  await s.documents.write('message-queue.json', saved(T));
  s.state.archived = true;
  await s.queue.restore();
  assert.deepEqual(s.queue.list(T), []);
  assert.deepEqual(await kept(s), []);
});

test('putting messages back never writes a file with only some of them', async t => {
  const s = slowStart(t);
  await s.documents.write('message-queue.json', saved('a', 'b'));
  const write = t.mock.method(s.documents, 'write');
  await s.queue.restore();
  await s.queue.flush();
  for (const {arguments: written} of write.mock.calls)
    assert.deepEqual(Object.keys(JSON.parse(written[1])), ['a', 'b']);
  assert.deepEqual(await kept(s), ['a', 'b']);
});

for (const damaged of ['{"thread":', 'null', '{"thread":{"messages":[null]}}'])
  test(`a damaged file is set aside, and the host still starts: ${damaged}`, async t => {
    const {queue, documents} = slowStart(t);
    await documents.write('message-queue.json', damaged);
    await queue.restore();
    assert.deepEqual(queue.list(T), []);
    assert.equal(await documents.read('message-queue.json'), undefined);
  });
