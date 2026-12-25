import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {Bot, BotInput} from '@n8n-werk/protocol/host-api/bots';

import {botActivity} from '../src/bots/bot-activity.ts';
import {botGate} from '../src/bots/bot-gate.ts';
import {Bots, type StoredBot} from '../src/bots/bots.ts';
import {
  botFromAutomation,
  moveAutomationsToBots,
  type OldAutomation,
} from '../src/bots/move-automations.ts';
import {MemoryDocuments} from '../src/data/memory-storage.ts';
import type {OutgoingMessage} from '../src/threads/message-queue.ts';

/** Tuesday 10 March 2026, 09:00 local time. */
const NINE = new Date(2026, 2, 10, 9, 0).getTime();

const input: BotInput = {
  name: 'Mira',
  job: 'Chief of staff.',
  mcpServers: ['gmail'],
  access: {gmail: 'ask'},
  policy: 'ask',
  routines: [
    {
      prompt: 'Brief me',
      schedule: {kind: 'weekdays', time: '08:00'},
      enabled: true,
    },
  ],
};

async function makeBots(now: {t: number}, maxDepth?: () => number) {
  const sent: {threadId: string; message: OutgoingMessage}[] = [];
  let places = 0;
  const invalidated: string[] = [];
  const bots = await Bots.open({
    ...(maxDepth && {maxDepth}),
    invalidateThreads: ids => invalidated.push(...ids),
    documents: new MemoryDocuments(),
    makePlace: () => {
      places++;

      return {projectId: `p${places}`, threadId: `t${places}`};
    },
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    send: (threadId, message) => {
      sent.push({threadId, message});
    },
    post: (threadId, message) => {
      sent.push({threadId, message});
    },
    events: () => [],
    thread: () => undefined,
    changed: () => {},
    now: () => now.t,
  });

  return {bots, sent, invalidated};
}

test('flat and sibling moves persist, clamping indices and keeping children attached', async () => {
  const {bots} = await makeBots({t: NINE});
  const a = bots.save(null, input);
  const b = bots.save(null, {...input, name: 'B'});
  const c = bots.save(null, {...input, name: 'C'});
  const ids = async () => (await bots.view()).bots.map(bot => bot.id);
  bots.move(c.id, 0);
  await bots.flush();
  await bots.reload();
  assert.deepEqual(await ids(), [c.id, a.id, b.id]);
  bots.move(b.id, 0, a.id);
  bots.move(c.id, 0, a.id);
  assert.deepEqual(await ids(), [a.id, c.id, b.id]);
  bots.move(c.id, 99, a.id);
  const d = bots.save(null, {...input, name: 'D'});
  await bots.flush();
  await bots.reload();
  assert.deepEqual(await ids(), [a.id, b.id, c.id, d.id]);
  assert.equal(bots.ofThread(c.threadId)?.parentId, a.id);
  bots.move(c.id, 0, null);
  assert.equal(bots.ofThread(c.threadId)?.parentId, undefined);
  assert.deepEqual(await ids(), [c.id, a.id, b.id, d.id]);
  assert.throws(() => bots.move('missing', 0), /not found/);
});

test('save preserves omitted parents, clears null and validates whole subtrees before moving', async () => {
  let levels = 3;
  const {bots} = await makeBots({t: NINE}, () => levels);
  const a = bots.save(null, input);
  const b = bots.save(null, {...input, parentId: a.id});
  const c = bots.save(null, {...input, parentId: b.id});
  const d = bots.save(null, input);
  assert.throws(
    () => bots.save(null, {...input, parentId: 'missing'}),
    /not found/,
  );

  assert.throws(() => bots.save(null, {...input, parentId: c.id}), /3 levels/);
  assert.throws(() => bots.save(a.id, {...input, parentId: c.id}), /cycle/);
  assert.throws(() => bots.move(a.id, 0, b.id), /cycle/);
  assert.throws(() => bots.move(a.id, 0, a.id), /itself/);
  assert.throws(() => bots.move(a.id, 0, d.id), /3 levels/);
  assert.deepEqual(bots.all(), [a, b, c, d]);
  levels = 4;
  bots.move(a.id, 0, d.id);
  levels = 1;
  assert.equal(bots.save(c.id, input).parentId, b.id);
  assert.equal(bots.save(c.id, {...input, parentId: null}).parentId, undefined);
  assert.throws(() => bots.move(c.id, 0, d.id), /1 level/);
});

test('moving and deleting deep reports refreshes every affected ancestor', async () => {
  const {bots, invalidated} = await makeBots({t: NINE});

  const branch = () => {
    const root = bots.save(null, input);
    const middle = bots.save(null, {...input, parentId: root.id});
    const lead = bots.save(null, {...input, parentId: middle.id});

    return [root, middle, lead] as const;
  };

  const oldTeam = branch();
  const newTeam = branch();
  const leaf = bots.save(null, {...input, parentId: oldTeam[2].id});
  invalidated.length = 0;
  bots.move(leaf.id, 0, newTeam[2].id);
  assert.deepEqual(
    invalidated.sort(),
    [...oldTeam, ...newTeam, leaf].map(b => b.threadId).sort(),
  );

  invalidated.length = 0;
  bots.delete(leaf.id);
  assert.deepEqual(invalidated.sort(), newTeam.map(b => b.threadId).sort());
});

test('deleting a manager promotes only immediate reports and refreshes affected conversations', async () => {
  const {bots, invalidated} = await makeBots({t: NINE});
  const a = bots.save(null, input);
  const b = bots.save(null, {...input, parentId: a.id});
  const c = bots.save(null, {...input, parentId: b.id});
  const d = bots.save(null, {...input, parentId: c.id});
  invalidated.length = 0;
  bots.delete(b.id);
  assert.equal(bots.ofThread(c.threadId)?.parentId, a.id);
  assert.equal(bots.ofThread(d.threadId)?.parentId, c.id);
  assert.deepEqual(invalidated.sort(), [a.threadId, c.threadId]);
  bots.delete(a.id);
  await bots.flush();
  await bots.reload();
  assert.equal(bots.ofThread(c.threadId)?.parentId, undefined);
  assert.equal(bots.all().length, 2);
});

test('a saved bot gets a place, and its routine runs into its conversation once due', async () => {
  const now = {t: NINE};
  const {bots, sent} = await makeBots(now);
  const bot = bots.save(null, input);

  assert.equal(bot.threadId, 't1');
  assert.equal(bots.ofProject('p1')?.id, bot.id);
  await bots.tick();
  assert.equal(sent.length, 0, 'next run is tomorrow at 08:00');

  now.t = NINE + 24 * 60 * 60_000;
  await bots.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.threadId, 't1');
  assert.deepEqual(sent[0]!.message.intent, {
    kind: 'routine',
    routineId: bot.routines[0]!.id,
  });

  await bots.tick();
  assert.equal(sent.length, 1, 'claimed: not sent twice');
});

test('a busy bot keeps its due routine for a later tick; a switched-off routine never runs', async () => {
  const now = {t: NINE};
  const sent: string[] = [];
  let busy = true;
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p1', threadId: 't1'}),
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => busy,
    send: threadId => {
      sent.push(threadId);
    },
    post: threadId => {
      sent.push(threadId);
    },
    events: () => [],
    thread: () => undefined,
    changed: () => {},
    now: () => now.t,
  });

  const bot = bots.save(null, {
    ...input,
    routines: [
      ...input.routines,
      {
        prompt: 'Off',
        schedule: {kind: 'weekdays', time: '08:00'},
        enabled: false,
      },
    ],
  });

  now.t = NINE + 24 * 60 * 60_000;
  await bots.tick();
  assert.equal(sent.length, 0, 'busy: waits');
  busy = false;
  now.t += 5 * 60_000;
  await bots.tick();
  assert.equal(sent.length, 1, 'runs once free, and only the one switched on');
  assert.equal((await bots.view()).bots[0]!.routines[1]!.nextRunAt, null);
  assert.equal(bot.routines[1]!.enabled, false);
});

test('a one-off routine fires once, deletes itself, and never re-fires across restarts', async () => {
  const now = {t: NINE};
  const docs = new MemoryDocuments();
  const sent: {threadId: string; message: OutgoingMessage}[] = [];
  const open = () =>
    Bots.open({
      documents: docs,
      makePlace: () => ({projectId: 'p1', threadId: 't1'}),
      syncPlace: () => {},
      removePlace: () => {},
      busy: () => false,
      send: (threadId, message) => {
        sent.push({threadId, message});
      },
      post: (threadId, message) => {
        sent.push({threadId, message});
      },
      events: () => [],
      thread: () => undefined,
      changed: () => {},
      now: () => now.t,
    });

  const bots = await open();
  const bot = bots.save(null, {
    ...input,
    routines: [
      {
        prompt: 'Check the deploy',
        schedule: {kind: 'once', date: '2026-03-10', time: '09:30'},
        enabled: true,
      },
      {
        prompt: 'Keep me around',
        schedule: {kind: 'daily', time: '18:00'},
        enabled: true,
      },
    ],
  });

  const expected = new Date(2026, 2, 10, 9, 30).getTime();
  assert.equal(bot.routines[0]!.enabled, true);
  assert.equal(bot.routines[0]!.nextRunAt, expected);

  // Before due: nothing sent.
  await bots.tick();
  assert.equal(sent.length, 0);

  // At due time: fires once and deletes itself, leaving other routines intact.
  now.t = expected;
  await bots.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.message.intent?.kind, 'routine');

  const after = (await bots.view()).bots[0]!.routines;
  assert.equal(after.length, 1);
  assert.equal(after[0]!.prompt, 'Keep me around');

  // Subsequent ticks and a fresh Bots.open (restart) do not re-fire it.
  now.t = expected + 60_000;
  await bots.tick();
  await bots.flush();
  const reopened = await open();
  await reopened.tick();
  assert.equal(sent.length, 1);
  assert.equal((await reopened.view()).bots[0]!.routines.length, 1);
});

test('a missed one-off routine fires once and deletes itself when the app reopens, and a past one-off stays off on save', async () => {
  const now = {t: NINE};
  const docs = new MemoryDocuments();
  const sent: string[] = [];
  const open = () =>
    Bots.open({
      documents: docs,
      makePlace: () => ({projectId: 'p1', threadId: 't1'}),
      syncPlace: () => {},
      removePlace: () => {},
      busy: () => false,
      send: threadId => {
        sent.push(threadId);
      },
      post: threadId => {
        sent.push(threadId);
      },
      events: () => [],
      thread: () => undefined,
      changed: () => {},
      now: () => now.t,
    });

  const bots = await open();
  const bot = bots.save(null, {
    ...input,
    routines: [
      {
        prompt: 'Missed while closed',
        schedule: {kind: 'once', date: '2026-03-10', time: '09:30'},
        enabled: true,
      },
      {
        prompt: 'Already in the past when saved',
        schedule: {kind: 'once', date: '2026-03-10', time: '08:00'},
        enabled: true,
      },
    ],
  });

  assert.equal(bot.routines[0]!.enabled, true);
  assert.equal(bot.routines[1]!.enabled, false, 'past one-off saved off');
  assert.equal(bot.routines[1]!.nextRunAt, null);

  // Simulate app closed until 11:00, then reopened.
  await bots.flush();
  now.t = new Date(2026, 2, 10, 11, 0).getTime();
  const reopened = await open();
  await reopened.tick();
  assert.equal(sent.length, 1, 'missed one-off fires once');

  await reopened.tick();
  assert.equal(sent.length, 1, 'does not fire again');
  const remaining = (await reopened.view()).bots[0]!.routines;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]!.prompt, 'Already in the past when saved');
  assert.equal(remaining[0]!.enabled, false);
});

const automation = {
  id: 'a1',
  name: 'Nightly triage',
  prompt: 'Triage new Sentry issues.',
  projectId: 'p-api',
  policy: 'auto',
  mcpServers: null,
  schedule: {kind: 'daily', time: '02:00'},
  enabled: true,
  attachments: [{id: 'f1.md', name: 'how.md'}],
} as const satisfies OldAutomation;

test('at launch, saved automations become bots with their routine, folders and apps; the old file is set aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'move-'));
  const file = join(dir, 'automations.json');
  mkdirSync(join(dir, 'automations', 'a1'), {recursive: true});
  writeFileSync(join(dir, 'automations', 'a1', 'f1.md'), 'hi!');
  const saved: BotInput[] = [];

  writeFileSync(
    file,
    JSON.stringify({
      automations: [automation, {...automation, id: 'a2', name: 'Other'}],
    }),
  );

  const deps = {
    dataDir: dir,
    projectOf: () => ({name: 'api', folders: ['/code/api']}),
    enabledApps: () => ['sentry', 'linear'],
    botFolder: (id: string) => join(dir, 'bots', id),
    saveBot: (input: BotInput) => {
      if (input.name === 'Other') throw new Error('disk full');
      saved.push(input);

      return {
        ...input,
        id: 'b1',
        projectId: 'p',
        threadId: 't',
        createdAt: 0,
        updatedAt: 0,
      } as unknown as Bot;
    },
    now: () => 42,
  };

  const made = moveAutomationsToBots(deps);

  assert.equal(made.length, 1);
  const bot = saved[0]!;
  assert.equal(bot.name, 'Nightly triage');
  assert.deepEqual(bot.folders, ['/code/api']);
  assert.deepEqual(bot.mcpServers, ['sentry', 'linear'], 'all apps, as it had');
  assert.deepEqual(
    bot.access,
    {sentry: 'auto', linear: 'auto'},
    'unwatched: acts without asking',
  );

  assert.deepEqual(bot.routines, [
    {
      prompt:
        'Triage new Sentry issues.\n\nFiles for this, in your folder: files/how.md',
      schedule: {kind: 'daily', time: '02:00'},
      enabled: true,
    },
  ]);

  assert.equal(
    readFileSync(join(dir, 'bots', 'b1', 'files', 'how.md'), 'utf8'),
    'hi!',
  );

  assert.ok(
    existsSync(join(dir, 'automations.moved-42.json')),
    'the old list is kept',
  );

  assert.deepEqual(
    JSON.parse(readFileSync(file, 'utf8')).automations.map(
      (a: OldAutomation) => a.id,
    ),
    ['a2'],
    'one that failed stays, to be tried at the next launch',
  );

  rmSync(file);
  assert.deepEqual(moveAutomationsToBots(deps), [], 'no file: nothing to do');
});

test('a read-only automation becomes a bot that only reads its apps', () => {
  const bot = botFromAutomation(
    {
      ...automation,
      policy: 'read-only',
      mcpServers: ['sentry'],
      attachments: [],
    },
    undefined,
    [],
  );

  assert.deepEqual(bot.access, {sentry: 'read'});
  assert.equal(bot.folders, undefined);
  assert.equal(bot.routines[0]!.prompt, 'Triage new Sentry issues.');
});

test('standing answers from its cards go to the bot, newest first, without duplicates', async () => {
  const {bots} = await makeBots({t: NINE});
  const bot = bots.save(null, input);
  const send = {kind: 'mcp', server: 'gmail', tool: 'send'} as const;
  const draft = {kind: 'mcp', server: 'gmail', tool: 'draft'} as const;

  bots.remember(bot.id, [{decision: 'allow', match: send}]);
  bots.remember(bot.id, [{decision: 'allow', match: draft}]);
  bots.remember(bot.id, [{decision: 'deny', match: send}]);

  assert.deepEqual(bots.ofProject('p1')?.rules, [
    {decision: 'deny', match: send},
    {decision: 'allow', match: draft},
  ]);
});

const noModel = {
  settings: {smallModel: undefined, modelFor: () => null},
  catalog: {},
} as unknown as Parameters<typeof botGate>[0];

const call = {
  sessionId: 's',
  callId: 'c',
  toolName: 'call_tool',
  input: {},
  signal: new AbortController().signal,
};

function gateFor(access: StoredBot['access']) {
  const bot = {name: 'Mira', access} as StoredBot;

  return botGate(noModel, () => bot).gate!;
}

const mcp = (decision: 'allow' | 'ask', readOnly: boolean) => ({
  decision,
  readOnly,
  action: {kind: 'mcp' as const, server: 'gmail', tool: 'send', input: {}},
});

test('an app it may only read refuses changes but lets reads through', async () => {
  const gate = gateFor({gmail: 'read'});
  const change = await gate(call, mcp('allow', false));
  assert.equal(change?.decision, 'deny');
  assert.match(change?.refusal ?? '', /only read from gmail/);
  assert.equal((await gate(call, mcp('allow', true)))?.decision, 'allow');
});

test('"asks first" asks about changes even under a loose policy; "does it all" skips the question', async () => {
  assert.equal(
    (await gateFor({gmail: 'ask'})(call, mcp('allow', false)))?.decision,
    'ask',
  );

  assert.equal(
    (await gateFor(undefined)(call, mcp('allow', false)))?.decision,
    'ask',
    'an app without a setting asks',
  );

  assert.equal(
    (await gateFor({gmail: 'auto'})(call, mcp('ask', false)))?.decision,
    'allow',
  );
});

test("a bot's activity lists what it did with the app behind catalog calls, and what it asked", () => {
  const base = {sessionId: 's'};
  let seq = 0;
  const e = (x: object) => ({...base, seq: seq++, ...x}) as CoreEvent;
  const events = [
    e({
      type: 'turn.started',
      at: NINE,
      text: 'Brief me',
      intent: {kind: 'routine', routineId: 'r'},
    }),
    e({type: 'tool.started', callId: 'a', tool: 'find_tools', input: {}}),
    e({type: 'tool.finished', callId: 'a', ok: true, summary: 'Found 3 tools'}),
    e({
      type: 'tool.started',
      callId: 'b',
      tool: 'call_tool',
      input: {namespace: 'gmail', tool: 'send', arguments: {}},
    }),
    e({
      type: 'approval.request',
      requestId: 'q',
      callId: 'b',
      action: {kind: 'mcp', server: 'gmail', tool: 'send', input: {}},
    }),
    e({type: 'approval.resolved', requestId: 'q', approved: true}),
    e({type: 'tool.finished', callId: 'b', ok: true, summary: 'Sent'}),
  ];

  assert.deepEqual(botActivity(events), [
    {
      callId: 'b',
      app: 'gmail',
      tool: 'send',
      summary: 'Sent',
      ok: true,
      asked: 'approved',
      at: NINE,
      by: 'routine',
    },
  ]);
});

test('botActivity hides complete quiet-only run_script traces but keeps truncated or side-effect traces', () => {
  const base = {sessionId: 's'};
  let seq = 0;
  const e = (x: object) => ({...base, seq: seq++, ...x}) as CoreEvent;
  const events: CoreEvent[] = [
    e({type: 'turn.started', at: NINE}),
    // Quiet-only complete trace -> hidden
    e({
      type: 'tool.started',
      callId: 'q1',
      tool: 'run_script',
      input: {title: 'Read history'},
    }),
    e({
      type: 'tool.finished',
      callId: 'q1',
      ok: true,
      summary: 'Read history',
      scriptSteps: [{tool: 'read_history', subject: 'search', status: 'ok'}],
    }),
    // Truncated at 64 quiet steps -> kept (might have done real work after step 64)
    e({
      type: 'tool.started',
      callId: 'q64',
      tool: 'run_script',
      input: {title: 'Many reads then write'},
    }),
    e({
      type: 'tool.finished',
      callId: 'q64',
      ok: true,
      summary: 'Many reads then write',
      scriptSteps: Array.from({length: 64}, () => ({
        tool: 'read_file',
        subject: 'a.ts',
        status: 'ok' as const,
      })),
    }),
    // Quiet step + bg_stop -> kept
    e({
      type: 'tool.started',
      callId: 'bg1',
      tool: 'run_script',
      input: {title: 'Check and stop'},
    }),
    e({
      type: 'tool.finished',
      callId: 'bg1',
      ok: true,
      summary: 'Check and stop',
      scriptSteps: [
        {tool: 'read_history', subject: 'list', status: 'ok'},
        {tool: 'bg_stop', subject: 'job_1', status: 'ok'},
      ],
    }),
  ];

  assert.deepEqual(
    botActivity(events).map(a => a.callId),
    ['bg1', 'q64'],
  );
});

test("a working bot says what it's doing until its turn ends, and a newer turn replaces an older status", async () => {
  let changes = 0;
  const pending: ((text: string | null) => void)[] = [];
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p', threadId: 't'}),
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    send: () => {},
    post: () => {},
    events: () => [],
    thread: () => undefined,
    changed: () => changes++,
    describeWork: message => {
      assert.equal(message, 'what did I do on friday?');

      return new Promise(resolve => pending.push(resolve));
    },
  });

  const bot = bots.save(null, input);
  const e = (x: object) => ({sessionId: 's', seq: 0, ...x}) as CoreEvent;
  const started = e({
    type: 'turn.started',
    text: '[From Scout] what did I do on friday?',
  });

  const finished = e({
    type: 'turn.finished',
    status: 'completed',
    usage: {inputTokens: 0, outputTokens: 0},
  });

  // Not a bot's conversation: nothing to say.
  bots.onThreadEvent('other', started);
  assert.equal(pending.length, 0);

  bots.onThreadEvent(bot.threadId, started);
  assert.equal((await bots.view()).status, undefined);
  pending[0]!("Checking Friday's work");
  await new Promise(r => setImmediate(r));
  assert.deepEqual((await bots.view()).status, {
    [bot.id]: "Checking Friday's work",
  });

  assert.ok(changes > 0);

  bots.onThreadEvent(bot.threadId, finished);
  assert.equal((await bots.view()).status, undefined);

  // Words written after the turn ended are dropped.
  bots.onThreadEvent(bot.threadId, started);
  bots.onThreadEvent(bot.threadId, finished);
  pending[1]!('Too late');
  await new Promise(r => setImmediate(r));
  assert.equal((await bots.view()).status, undefined);
});

test("a bot's row shows its last answer's first line, else the last message it got, and follows new turns", async () => {
  const e = (x: object) => ({sessionId: 's', seq: 0, ...x}) as CoreEvent;
  const events: CoreEvent[] = [];
  let reads = 0;
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p', threadId: 't'}),
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    send: () => {},
    post: () => {},
    events: () => (reads++, events),
    thread: () => undefined,
    changed: () => {},
  });

  const bot = bots.save(null, input);
  assert.equal(
    (await bots.view()).last,
    undefined,
    'an empty conversation has none',
  );

  const started = e({type: 'turn.started', text: '[From Scout] flights?'});
  events.push(started);
  bots.onThreadEvent(bot.threadId, started);
  assert.deepEqual((await bots.view()).last, {[bot.id]: 'flights?'});

  const finished = e({
    type: 'turn.finished',
    status: 'completed',
    usage: {inputTokens: 0, outputTokens: 0},
  });

  events.push(
    e({type: 'assistant.delta', text: '## **Qatar** on Monday\nThen more.'}),
    finished,
  );

  bots.onThreadEvent(bot.threadId, finished);
  assert.deepEqual((await bots.view()).last, {[bot.id]: 'Qatar on Monday'});

  const before = reads;
  await bots.view();
  assert.equal(reads, before, 'kept until the next turn');
});

test('a new bot records the model its conversation started on; an edit without one keeps it, a pick replaces it', async () => {
  const synced: StoredBot[] = [];
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p', threadId: 't', model: 'quick'}),
    syncPlace: bot => synced.push(bot),
    removePlace: () => {},
    busy: () => false,
    send: () => {},
    post: () => {},
    events: () => [],
    thread: () => undefined,
    changed: () => {},
  });

  const bot = bots.save(null, input);
  assert.equal(bot.model, 'quick');
  assert.equal(bots.save(bot.id, {...input, name: 'Mia'}).model, 'quick');
  assert.equal(bots.save(bot.id, {...input, model: 'big'}).model, 'big');
  assert.equal(synced.at(-1)?.model, 'big', 'the conversation follows');
});

test('a thread a bot started, or sent work to, posts its answer into the bot conversation when its turn ends; other turns post nothing', async () => {
  const posted: {threadId: string; message: OutgoingMessage}[] = [];
  let botId = '';
  const bots: Bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p', threadId: 'bot-thread'}),
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => true,
    send: () => assert.fail('a busy bot gets it queued, not sent'),
    post: (threadId, message) => {
      posted.push({threadId, message});
    },
    events: (id): CoreEvent[] =>
      [
        {
          type: 'turn.started',
          at: 1,
          // A turn the user started in a thread of their own carries no task.
          ...(id !== 'other' && {
            intent: {kind: 'task', fromId: botId, fromName: 'Mira'},
          }),
        },
        {type: 'assistant.delta', text: 'Three designs are ready.'},
        {type: 'turn.finished', status: 'completed', at: 2},
      ] as unknown as CoreEvent[],
    thread: id =>
      id === 'task'
        ? {title: 'Explore sidebar designs', startedBy: 'bot-thread'}
        : {title: id === 'existing' ? 'Release notes' : 'Other'},
    changed: () => {},
  });

  botId = bots.save(null, input).id;
  await bots.onTurnFinished('other');
  assert.equal(posted.length, 0);

  await bots.onTurnFinished('task');
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.threadId, 'bot-thread');
  assert.equal(
    posted[0]!.message.text,
    '[Message from Explore sidebar designs] Three designs are ready.',
  );

  // A thread of the user's the bot sent a message to answers it the same way, though the bot didn't start it.
  await bots.onTurnFinished('existing');
  assert.equal(posted.length, 2);
  assert.match(posted[1]!.message.text, /^\[Message from Release notes\]/);
});

test("the view lists each bot's open requests with their state, and its status line while the other bot works", async () => {
  const threads = new Map<string, CoreEvent[]>();
  let places = 0;
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => {
      places++;

      return {projectId: `p${places}`, threadId: `t${places}`};
    },
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    send: () => {},
    post: () => {},
    events: id => threads.get(id) ?? [],
    thread: () => undefined,
    changed: () => {},
    now: () => NINE,
  });

  const mira = bots.save(null, input);
  const scout = bots.save(null, {...input, name: 'Scout', routines: []});
  assert.equal((await bots.view()).requests, undefined, 'none asked yet');

  threads.set(scout.threadId, [
    {
      type: 'turn.started',
      seq: 4,
      at: NINE,
      text: '[From Mira] Fix the totals',
      intent: {
        kind: 'bot',
        fromId: mira.id,
        fromName: 'Mira',
        chain: [mira.id],
      },
    },
    {
      type: 'approval.request',
      requestId: 'r1',
      action: {kind: 'write', path: 'cart.js'},
    },
  ] as unknown as CoreEvent[]);

  assert.deepEqual((await bots.view()).requests, {
    [mira.id]: [
      {
        id: `${scout.id}:4`,
        toId: scout.id,
        toName: 'Scout',
        text: 'Fix the totals',
        at: NINE,
        state: 'needs-you',
        waitingFor: 'write cart.js',
      },
    ],
  });

  threads.get(scout.threadId)!.push({
    type: 'turn.finished',
    status: 'completed',
  } as unknown as CoreEvent);

  assert.equal((await bots.view()).requests, undefined, 'answered: gone');
});

test('the view reads each bot once on cold start and reuses cached requests while eventsVersion matches', async () => {
  const threads = new Map<string, CoreEvent[]>();
  const versions = new Map<string, number>();
  const reads = new Map<string, number>();
  let places = 0;
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => {
      places++;

      return {projectId: `p${places}`, threadId: `t${places}`};
    },
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    send: () => {},
    post: () => {},
    events: id => {
      reads.set(id, (reads.get(id) ?? 0) + 1);

      return threads.get(id) ?? [];
    },
    eventsVersion: id => String(versions.get(id) ?? 0),
    thread: () => undefined,
    changed: () => {},
    now: () => NINE,
  });

  const mira = bots.save(null, input);
  const scout = bots.save(null, {...input, name: 'Scout', routines: []});
  const ops = bots.save(null, {...input, name: 'Ops', routines: []});

  threads.set(scout.threadId, [
    {
      type: 'turn.started',
      seq: 1,
      at: NINE,
      text: '[From Mira] Check logs',
      intent: {
        kind: 'bot',
        fromId: mira.id,
        fromName: 'Mira',
        chain: [mira.id],
      },
    },
  ] as unknown as CoreEvent[]);

  // Cold view: each bot's thread is read at most once (not N-1 times).
  const first = await bots.view();
  assert.equal(first.requests?.[mira.id]?.length, 1);
  assert.equal(reads.get(mira.threadId), 1);
  assert.equal(reads.get(scout.threadId), 1);
  assert.equal(reads.get(ops.threadId), 1);

  // Warm view with unchanged versions: zero thread reads.
  reads.clear();
  const second = await bots.view();
  assert.deepEqual(second.requests, first.requests);
  assert.equal(reads.size, 0);

  // Version bump on Scout: only Scout's thread is reread.
  threads.get(scout.threadId)!.push({
    type: 'turn.finished',
    status: 'completed',
  } as unknown as CoreEvent);

  versions.set(scout.threadId, 1);
  const third = await bots.view();
  assert.equal(third.requests, undefined);
  assert.equal(reads.get(scout.threadId), 1);
  assert.equal(reads.get(mira.threadId), undefined);
  assert.equal(reads.get(ops.threadId), undefined);
});

test('setMuted toggles muted on a bot and throws for an unknown id', async () => {
  const {bots} = await makeBots({t: NINE});
  const mira = bots.save(null, input);
  assert.equal(mira.muted, undefined);

  bots.setMuted(mira.id, true);
  assert.equal(bots.all().find(b => b.id === mira.id)?.muted, true);

  bots.setMuted(mira.id, false);
  assert.equal(bots.all().find(b => b.id === mira.id)?.muted, undefined);

  assert.throws(() => bots.setMuted('missing', true), /Bot not found/);
});

test('scheduled routines wait while the bot conversation is context-full and run once it clears', async () => {
  let now = NINE;
  let full = true;
  const sent: string[] = [];

  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p1', threadId: 't1'}),
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    contextFull: () => full,
    send: (_id, m) => {
      sent.push(m.text);
    },
    post: () => {},
    events: () => [],
    thread: () => undefined,
    changed: () => {},
    now: () => now,
  });

  bots.save(null, input);

  // Advance past the routine's next scheduled run (9:00 tomorrow): skipped while context-full.
  now = NINE + 24 * 60 * 60 * 1000 + 1_000;
  await bots.tick();
  assert.deepEqual(sent, []);

  // Once the thread is condensed and no longer context-full, the due routine runs on the next tick.
  full = false;
  await bots.tick();
  assert.deepEqual(sent, ['Brief me']);
});

test('two due routines for the same bot run across separate ticks instead of dropping the second', async () => {
  let now = NINE;
  let busy = false;
  const sent: string[] = [];

  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p1', threadId: 't1'}),
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => busy,
    send: (_id, m) => {
      sent.push(m.text);
      // Simulate async startTurn: busy may not flip synchronously inside send().
    },
    post: () => {},
    events: () => [],
    thread: () => undefined,
    changed: () => {},
    now: () => now,
  });

  bots.save(null, {
    ...input,
    routines: [
      {
        prompt: 'Run first',
        schedule: {kind: 'once', date: '2026-03-10', time: '09:30'},
        enabled: true,
      },
      {
        prompt: 'Run second',
        schedule: {kind: 'once', date: '2026-03-10', time: '09:30'},
        enabled: true,
      },
    ],
  });

  now = new Date(2026, 2, 10, 9, 31).getTime();
  await bots.tick();
  assert.deepEqual(sent, ['Run first']);
  // The second one-off routine was NOT deleted on the first tick.
  assert.equal(bots.all()[0]!.routines.length, 1);
  assert.equal(bots.all()[0]!.routines[0]!.prompt, 'Run second');

  // While the first turn is running, the second routine waits.
  busy = true;
  await bots.tick();
  assert.deepEqual(sent, ['Run first']);

  // Once idle, the second routine runs on the next tick.
  busy = false;
  await bots.tick();
  assert.deepEqual(sent, ['Run first', 'Run second']);
  assert.equal(bots.all()[0]!.routines.length, 0);
});

test('"Run now" on an overdue routine is its run, and a paused one stays paused', async () => {
  const now = {t: NINE};
  const {bots, sent} = await makeBots(now);
  const bot = bots.save(null, {
    ...input,
    routines: [...input.routines, {...input.routines[0]!, enabled: false}],
  });

  const [due, paused] = bot.routines;
  // It waited for two hours, as the bot was busy.
  now.t = due!.nextRunAt! + 2 * 60 * 60_000;
  await bots.runRoutine(bot.id, due!.id);
  await bots.runRoutine(bot.id, paused!.id);
  await bots.tick();
  assert.equal(sent.length, 2);
  assert.deepEqual(bots.all()[0]!.routines, [
    {
      ...due,
      lastRunAt: now.t,
      nextRunAt: due!.nextRunAt! + 24 * 60 * 60_000,
    },
    {...paused, lastRunAt: now.t},
  ]);
});

test('a routine moved while its turn starts still runs at its new time', async () => {
  let now = NINE;
  let started!: () => void;
  const bots = await Bots.open({
    documents: new MemoryDocuments(),
    makePlace: () => ({projectId: 'p1', threadId: 't1'}),
    syncPlace: () => {},
    removePlace: () => {},
    busy: () => false,
    send: () => new Promise<void>(resolve => (started = resolve)),
    post: () => {},
    events: () => [],
    thread: () => undefined,
    changed: () => {},
    now: () => now,
  });

  const at = (time: string, id?: string): BotInput => ({
    ...input,
    routines: [
      {
        ...(id && {id}),
        prompt: 'Brief me',
        schedule: {kind: 'once', date: '2026-03-10', time},
        enabled: true,
      },
    ],
  });

  const bot = bots.save(null, at('09:30'));
  now = bot.routines[0]!.nextRunAt!;
  const tick = bots.tick();
  const {routines} = bots.save(bot.id, at('11:00', bot.routines[0]!.id));
  started();
  await tick;
  assert.deepEqual(bots.all()[0]!.routines, routines);
});
