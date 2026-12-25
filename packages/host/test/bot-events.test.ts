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
import {test, type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';

import {eventsFixture} from '@n8n-werk/mcp/test/events-fixture';
import type {BotInput} from '@n8n-werk/protocol/host-api/bots';
import type {McpTriggerWhen} from '@n8n-werk/protocol/host-api/triggers';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {createHost, type Host} from '../src/index.ts';
import {testEnv} from './host-env.ts';

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 7000;

  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'Timed out: ' + check);
    await wait(15);
  }
}

const book = {branch: 'north', title: 'The Tempest', shelf: 'A'};
const read = 'list_conveyor_questions';
const write = 'answer_conveyor_question';
const question = {runId: 1, jobId: 1, askId: 42, question: 'What next?'};
const yesterday = new Date(Date.now() - 86_400_000).toISOString();

async function setup(t: TestContext) {
  const fx = await eventsFixture();
  const dir = mkdtempSync(join(tmpdir(), 'bot-events-'));
  const file = join(dir, 'mcp/bot-events.json');
  mkdirSync(join(dir, 'mcp'));
  const config = {url: fx.url, headers: {Authorization: 'Bearer fixture-A'}};
  writeFileSync(
    join(dir, 'mcp/servers.json'),
    JSON.stringify({mcpServers: {example: config}}),
  );

  let host: Host;
  const calls: {toolName: string; input: object}[] = [];
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const call = calls.shift();

      return {
        stream: new ReadableStream({
          start(c) {
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolName: call.toolName,
                toolCallId: 'c' + model.doStreamCalls.length,
                input: JSON.stringify(call.input),
              });
            else {
              c.enqueue({type: 'text-start', id: 't'});
              c.enqueue({type: 'text-delta', id: 't', delta: 'Done'});
              c.enqueue({type: 'text-end', id: 't'});
            }

            c.enqueue({
              type: 'finish',
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 1, text: 1, reasoning: 0},
              },
              finishReason: {
                unified: call ? 'tool-calls' : 'stop',
                raw: 'test',
              },
            });

            c.close();
          },
        }),
      };
    },
  });

  const boot = async () => {
    host = await createHost({
      env: {...testEnv(dir), mcpEvents: true},
      loadCatalog: false,
    });

    host.context.runtime = () =>
      ({
        model,
        sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
        inputs: {image: true, pdf: false},
        label: 'fake',
      }) as never;

    return host.context;
  };

  t.after(async () => {
    await host.dispose();
    await fx.close();
    rmSync(dir, {recursive: true, force: true});
  });

  const ctx = await boot();
  await ctx.mcpService!.connections(['example']);
  const event = (await ctx.botEvents!.list(['example'])).events.find(
    e => e.event === 'library.returns',
  );

  assert.ok(event);
  const when: McpTriggerWhen = {
    source: 'mcp',
    name: event.name,
    account: event.account,
    event: event.event,
    arguments: {branch: 'north'},
  };

  const input = (binding = when): BotInput => ({
    name: 'Shelf',
    job: 'Watch returns',
    mcpServers: ['example'],
    policy: 'ask',
    routines: [],
    triggers: [{when: binding, enabled: true, prompt: 'Summarize the item.'}],
  });

  const approve = async (id: string) => {
    await until(() => host.context.threads.status(id) === 'waiting');
    const request = host.context.threads
      .cachedEvents(id)
      .findLast(e => e.type === 'approval.request');

    assert.ok(request);
    await host.context.threads.liveSession(id)!.handle({
      type: 'approval.respond',
      requestId: request.requestId,
      decision: 'approve',
    });

    return request.action;
  };

  const inbox = () =>
    existsSync(file)
      ? Object.values(
          JSON.parse(readFileSync(file, 'utf8')) as Record<
            string,
            {
              cursor: string;
              seen: string[];
              itemHistory: {key: string; snapshotAt?: number}[];
              pending: {data: string}[];
              fired: number;
              coverage?: string;
            }
          >,
        )[0]
      : undefined;

  return {
    fx,
    file,
    calls,
    model,
    ctx,
    when,
    input,
    boot,
    approve,
    inbox,
    get host() {
      return host;
    },
  };
}

test('approved app trigger survives a full queue, offline replay and a crash after turn handoff', async t => {
  const s = await setup(t);
  const {ctx, fx, model, inbox} = s;
  await assert.rejects(
    async () =>
      s.host.handlers.saveBot(null, s.input({...s.when, arguments: {}})),
    /schema/,
  );

  const project = ctx.store.createProject({
    name: 'demo',
    sources: [{kind: 'folder', path: ctx.env.dataDir}],
  });

  const chat = ctx.store.createThread(project.id, 'Teach Shelf');
  const {name, job, triggers} = s.input();
  s.calls.push({
    toolName: 'werk_bots',
    input: {action: 'create', name, job, apps: ['example'], triggers},
  });

  const session = await ctx.threads.session(chat.id);
  const turn = session.run('Create Shelf with an app trigger');
  assert.equal((await s.approve(chat.id)).kind, 'app');
  await turn;
  ctx.threads.invalidate(chat.id);
  const bot = ctx.bots.all()[0]!;
  assert.ok(bot);
  const id = bot.threadId;
  for (let i = 0; i < 5; i++)
    ctx.queue.add(
      id,
      {
        text: 'held',
        attachments: [],
        intent: {
          kind: 'trigger',
          triggerId: 'busy',
          event: 'thread.finished',
          summary: 'busy',
        },
      },
      {hold: true},
    );
  await until(() => !!inbox()?.cursor);
  fx.emit(book, 'a');
  fx.emit(book, 'a');
  await until(() => inbox()?.pending.length === 1);
  await wait(70);
  assert.equal(ctx.queue.list(id).length, 5);
  const cursor = inbox()!.cursor;
  // They would be back after the restart, and go first.
  ctx.queue.clear(id);
  await s.host.dispose();
  fx.emit({...book, since: yesterday}, 'a');
  fx.emit({...book, shelf: 'B', title: 'Twelfth Night', since: yesterday}, 'b');
  const resumed = await s.boot();
  await until(() => inbox()?.fired === 2);
  assert.equal(fx.cursors.at(-1), cursor);
  const starts = (await resumed.store.peekEvents(id)).filter(
    e => e.type === 'turn.started',
  );

  assert.equal(starts.length, 2);
  assert.ok(
    starts.every(e => e.intent?.kind === 'trigger' && e.intent.deliveryId),
  );

  assert.match(
    JSON.stringify(model.doStreamCalls.at(-1)?.prompt),
    /Twelfth Night/,
  );

  await s.host.dispose();
  // Simulate a crash leaving the second handoff in the inbox even though its turn is already durable.
  const rows = JSON.parse(readFileSync(s.file, 'utf8'));
  const row = rows[bot.triggers![0]!.id];
  const last = starts.at(-1)!.intent;
  assert.ok(last?.kind === 'trigger');
  row.pending = [
    {
      at: Date.now(),
      timestamp: yesterday,
      id: last.deliveryId,
      data: '{}',
      replay: true,
    },
  ];

  row.batch = 1;
  row.fired = 1;
  writeFileSync(s.file, JSON.stringify(rows));
  const again = await s.boot();
  await until(() => inbox()?.fired === 2);
  assert.equal(
    (await again.store.peekEvents(id)).filter(e => e.type === 'turn.started')
      .length,
    2,
  );
});

test('a live event can use a write only after approval; self-origin events do not trigger another turn', async t => {
  const s = await setup(t);
  const {fx, inbox, ctx} = s;
  const input = s.input({
    ...s.when,
    event: 'conveyor.run',
    arguments: {runId: 1},
  });

  const bot = await s.host.handlers.saveBot(null, input);
  await until(() => !!inbox()?.cursor);
  fx.questions.push(question);
  s.calls.push({
    toolName: 'call_tool',
    input: {
      namespace: 'example',
      tool: write,
      arguments: {askId: 42, reply: 'Yes'},
    },
  });

  fx.emit({...question, kind: 'question', originBotId: bot.id}, 'echo');
  fx.emit({...question, kind: 'question'}, 'live');
  await until(() => ctx.threads.status(bot.threadId) === 'waiting');
  assert.equal(fx.calls.length, 0);
  assert.equal((await s.approve(bot.threadId)).kind, 'mcp');
  await until(() => inbox()?.fired === 1 && !inbox()?.pending.length);
  assert.deepEqual(
    fx.calls.map(c => c.name),
    [write],
  );
});

test('a message the user left waiting does not hold up app events', async t => {
  const {host, ctx, fx, inbox, input} = await setup(t);
  const bot = await host.handlers.saveBot(null, input());
  await until(() => !!inbox()?.cursor);
  ctx.queue.add(bot.threadId, {text: 'mine', attachments: []}, {hold: true});
  fx.emit(book, 'a');
  await until(() => inbox()?.fired === 1);
});

test('gather survives restart and a denied snapshot never runs, even on a gap', async t => {
  const s = await setup(t);
  const {fx, inbox} = s;
  const input = s.input({
    ...s.when,
    recovery: {key: 'title', snapshot: {tool: read, rows: 'items'}},
  });

  input.triggers![0]!.gather = 1;
  input.access = {example: 'auto'};
  input.rules = [
    {decision: 'deny', match: {kind: 'mcp', server: 'example', tool: read}},
  ];

  await s.host.handlers.saveBot(null, input);
  await until(() => !!inbox()?.cursor);
  fx.emit(book, 'a');
  fx.emit({...book, title: 'Hamlet'}, 'b');
  await until(() => inbox()?.pending.length === 2);
  assert.equal(s.model.doStreamCalls.length, 0);
  await s.host.dispose();
  fx.gap();
  const rows = JSON.parse(readFileSync(s.file, 'utf8'));
  for (const item of rows[Object.keys(rows)[0]!].pending) item.at -= 86_400_000;
  writeFileSync(s.file, JSON.stringify(rows));
  // Even an auto-granted action requested by the model is blocked on an unverified replay.
  s.calls.push({
    toolName: 'call_tool',
    input: {
      namespace: 'example',
      tool: write,
      arguments: {askId: 42, reply: 'Yes'},
    },
  });

  await s.boot();
  await until(() => inbox()?.fired === 1);
  assert.equal(s.calls.length, 0);
  assert.match(inbox()!.coverage!, /Incomplete/);
  assert.equal(fx.calls.length, 0);
  const prompt = JSON.stringify(s.model.doStreamCalls[0]?.prompt);
  assert.match(prompt, /Hamlet/);
  assert.match(prompt, /The Tempest/);
  assert.equal(inbox()?.pending.length, 0);
});

test('discovery skips ungranted apps and distinguishes a failed read from an empty list', async t => {
  const s = await setup(t);
  const list = t.mock.method(s.ctx.mcpService!, 'pushEvents', async () => {
    throw new Error('Unavailable');
  });

  assert.deepEqual(await s.ctx.botEvents!.list([]), {
    events: [],
    failed: [],
  });

  assert.equal(list.mock.callCount(), 0);
  assert.deepEqual(await s.ctx.botEvents!.list(['example']), {
    events: [],
    failed: ['example'],
  });

  assert.equal(list.mock.callCount(), 1);
});

test('discovery retries errored granted apps and reports those still disconnected', async t => {
  const s = await setup(t);
  const service = s.ctx.mcpService!;
  service.eventConnection('example')!.state = 'error';
  const connect = t.mock.method(service, 'connections', async () => []);
  assert.deepEqual(await s.ctx.botEvents!.list(['example']), {
    events: [],
    failed: ['example'],
  });

  assert.deepEqual(connect.mock.calls[0]?.arguments, [['example']]);
  connect.mock.restore();
  const result = await s.ctx.botEvents!.list(['example']);
  assert.deepEqual(result.failed, []);
  assert.ok(result.events.some(e => e.event === s.when.event));
});

test('another identical stream does not age a gathered event; turning gathering off drains it', async t => {
  const s = await setup(t);
  const input = s.input();
  input.triggers![0]!.gather = 1440;
  const bot = await s.host.handlers.saveBot(null, input);
  await until(() => !!s.inbox()?.cursor);
  s.fx.emit(book, 'first');
  await until(() => s.inbox()?.pending.length === 1);
  await s.host.handlers.saveBot(null, {...input, name: 'Second'});
  await until(
    () => Object.keys(JSON.parse(readFileSync(s.file, 'utf8'))).length === 2,
  );

  await s.host.handlers.saveBot(bot.id, {
    ...input,
    triggers: [{...bot.triggers![0]!, gather: undefined}],
  });

  await until(() => s.inbox()?.fired === 1);
  assert.doesNotMatch(
    JSON.stringify(s.model.doStreamCalls[0]?.prompt),
    /Unverified catch-up/,
  );

  assert.equal(s.fx.cursors.length, 2);
});

test('a transparent reconnect ages work gathered on that stream', async t => {
  const s = await setup(t);
  const input = s.input();
  input.triggers![0]!.gather = 1440;
  const bot = await s.host.handlers.saveBot(null, input);
  await until(() => !!s.inbox()?.cursor);
  s.fx.emit(book, 'first');
  await until(() => s.inbox()?.pending.length === 1);
  s.fx.disconnect();
  s.fx.emit({...book, title: 'Hamlet'}, 'next');
  await until(() => s.inbox()?.pending.length === 2);
  await s.host.handlers.saveBot(bot.id, {
    ...input,
    triggers: [{...bot.triggers![0]!, gather: undefined}],
  });

  await until(() => s.inbox()?.fired === 2);
  assert.match(
    JSON.stringify(s.model.doStreamCalls[0]?.prompt),
    /Unverified catch-up/,
  );
});

test('a refusal stays paused until the same account reconnects', async t => {
  const s = await setup(t);
  s.fx.forbidden = true;
  await s.host.handlers.saveBot(
    null,
    s.input({...s.when, event: 'conveyor.run', arguments: {runId: 1}}),
  );

  await until(() => {
    const bots = s.ctx.bots.all();
    s.ctx.botEvents!.describe(bots);

    return !!bots[0]?.triggers?.[0]?.health?.includes('permissions');
  });

  s.fx.forbidden = false;
  s.ctx.botEvents!.sync();
  assert.equal(s.fx.cursors.length, 1);
  await s.ctx.mcpService!.handle({type: 'mcp.restart', name: 'example'});
  await until(() => !!s.inbox()?.cursor);
  s.fx.emit({...question, kind: 'question'}, 'after-reconnect');
  await until(() => s.inbox()?.fired === 1);
});

test('a full inbox keeps its cursor and replays the next event when space returns', async t => {
  const s = await setup(t);
  const input = s.input();
  input.triggers![0]!.gather = 1440;
  const bot = await s.host.handlers.saveBot(null, input);
  await until(() => !!s.inbox()?.cursor);
  s.fx.emit(book, 'first');
  await until(() => s.inbox()?.pending.length === 1);
  await s.host.dispose();

  // Seed an almost-full gather without 499 network round trips.
  const rows = JSON.parse(readFileSync(s.file, 'utf8'));
  const row = rows[bot.triggers![0]!.id];
  row.pending = Array.from({length: 499}, (_, i) => ({
    ...row.pending[0],
    id: String(i),
  }));

  writeFileSync(s.file, JSON.stringify(rows));
  await s.boot();
  s.fx.emit(book, 'last-slot');
  await until(() => s.inbox()?.pending.length === 500);
  const cursor = s.inbox()?.cursor;
  s.fx.emit({...book, title: 'Overflow'}, 'overflow');
  await until(() => {
    const bots = s.host.context.bots.all();
    s.host.context.botEvents!.describe(bots);

    return !!bots[0]?.triggers?.[0]?.health?.includes('Inbox full');
  });

  await s.host.dispose();
  assert.equal(s.inbox()?.cursor, cursor);
  assert.equal(s.inbox()?.pending.length, 500);

  const saved = JSON.parse(readFileSync(s.file, 'utf8'));
  saved[bot.triggers![0]!.id].pending.shift();
  writeFileSync(s.file, JSON.stringify(saved));
  await s.boot();
  await until(() => s.inbox()?.pending.length === 500);
  assert.equal(s.fx.cursors.at(-1), cursor);
  assert.match(JSON.stringify(s.inbox()?.pending.at(-1)), /Overflow/);
  assert.notEqual(s.inbox()?.cursor, cursor);
});

test('large snapshots retain early markers across gaps and only fill free slots', async t => {
  const s = await setup(t);
  const input = s.input({
    ...s.when,
    event: 'conveyor.run',
    arguments: {runId: 1},
    recovery: {key: 'askId', snapshot: {rows: 'items', tool: read}},
  });

  input.triggers![0]!.gather = 1440;
  const bot = await s.host.handlers.saveBot(null, input);
  await until(() => !!s.inbox()?.cursor);
  await s.host.dispose();
  for (let i = 1; i <= 300; i++) s.fx.questions.push({...question, askId: i});
  s.fx.gap();
  s.fx.emit(
    {...question, askId: 1, kind: 'question', since: yesterday},
    'buffered',
  );

  await s.boot();
  await until(() => s.inbox()?.seen.length === 1);
  assert.equal(s.inbox()?.pending.length, 300);
  assert.equal(s.inbox()?.itemHistory.length, 300);
  const cursor = s.inbox()?.cursor;

  await s.host.dispose();
  // Pending work must still deduplicate even after its history entry expires.
  const rows = JSON.parse(readFileSync(s.file, 'utf8'));
  rows[bot.triggers![0]!.id].itemHistory.shift();
  writeFileSync(s.file, JSON.stringify(rows));
  for (let i = 301; i <= 501; i++) s.fx.questions.push({...question, askId: i});
  s.fx.gap();
  await s.boot();
  await until(() => s.inbox()?.cursor !== cursor);
  const saved = s.inbox()!;
  assert.match(saved.coverage!, /Incomplete coverage/);
  assert.equal(saved.pending.length, 500);
  assert.equal(saved.itemHistory.length, 499);
  assert.equal(saved.seen.length, 1);
  assert.equal(JSON.parse(saved.pending.at(-1)!.data).askId, 500);
});

test('snapshot consumes one matching live push and history stays bounded across recovery', async t => {
  const s = await setup(t);
  const input = s.input({
    ...s.when,
    event: 'conveyor.run',
    arguments: {runId: 1},
    recovery: {key: 'askId', snapshot: {rows: 'items', tool: read}},
  });

  const bot = await s.host.handlers.saveBot(null, input);
  await until(() => !!s.inbox()?.cursor);
  await s.host.dispose();
  const rows = JSON.parse(readFileSync(s.file, 'utf8'));
  const row = rows[bot.triggers![0]!.id];
  row.seen = Array.from({length: 500}, (_, i) => String(i));
  row.itemHistory = row.seen.map((key: string) => ({key}));

  writeFileSync(s.file, JSON.stringify(rows));
  s.fx.gap();
  s.fx.questions.push(question);
  await s.boot();
  await until(() => s.inbox()?.fired === 1);
  const saved = s.inbox()!;
  assert.deepEqual(saved.seen, row.seen);
  assert.equal(saved.itemHistory.length, 500);
  const cursor = saved.cursor;
  const since = new Date(
    saved.itemHistory.at(-1)!.snapshotAt! + 1000,
  ).toISOString();

  s.fx.emit({...question, kind: 'question', since}, 'buffered');
  await until(() => s.inbox()?.cursor !== cursor);
  assert.equal(s.inbox()?.pending.length, 0);
  assert.equal(s.inbox()?.fired, 1);
  assert.equal(s.inbox()?.seen.length, 500);
  s.fx.emit({...question, kind: 'question'}, 'distinct');
  await until(() => s.inbox()?.fired === 2);
  assert.equal(s.inbox()?.seen.length, 500);
});

test('a later event is not lost when the snapshot push never arrived', async t => {
  const s = await setup(t);
  const input = s.input({
    ...s.when,
    event: 'conveyor.run',
    arguments: {runId: 1},
    recovery: {key: 'askId', snapshot: {rows: 'items', tool: read}},
  });

  await s.host.handlers.saveBot(null, input);
  await until(() => !!s.inbox()?.cursor);
  await s.host.dispose();
  s.fx.gap();
  s.fx.questions.push(question);
  await s.boot();
  await until(() => s.inbox()?.fired === 1);
  await s.host.dispose();
  const since = new Date(Date.now() + 3_600_000).toISOString();
  s.fx.emit({...question, kind: 'question', since}, 'updated');
  await s.boot();
  await until(() => s.inbox()?.fired === 2);
  assert.equal(s.inbox()?.itemHistory[0]?.snapshotAt, undefined);
});

test('expired cursor without a read reports missed coverage, resumes live and stops on disable', async t => {
  const s = await setup(t);
  const {fx, inbox} = s;
  const input = s.input();
  const bot = await s.host.handlers.saveBot(null, input);
  await until(() => !!inbox()?.cursor);
  await s.host.dispose();
  fx.gap();
  await s.boot();
  // The file can be visible before the store publishes the new health to listBots.
  await until(async () =>
    (await s.host.handlers.listBots()).bots[0]!.triggers![0]!.health!.includes(
      'Incomplete coverage',
    ),
  );

  assert.match(inbox()!.coverage!, /Incomplete coverage/);

  fx.emit(book, 'live');
  await until(() => inbox()?.fired === 1);
  const disabled = {
    ...input,
    triggers: [{...bot.triggers![0]!, enabled: false}],
  };

  await s.host.handlers.saveBot(bot.id, disabled);
  const edited = await s.host.handlers.saveBot(bot.id, {
    ...disabled,
    job: 'Updated',
  });

  assert.equal(edited.triggers![0]!.id, bot.triggers![0]!.id);

  await until(() => !inbox());
  fx.emit(book, 'disabled');
  await wait(100);
  assert.equal(s.model.doStreamCalls.length, 1);
  const enabled = await s.host.handlers.saveBot(bot.id, {
    ...input,
    triggers: bot.triggers,
  });

  assert.notEqual(enabled.triggers![0]!.id, bot.triggers![0]!.id);
});

test('permitted gap recovery checks relevance again after write approval; account change stops delivery', async t => {
  const s = await setup(t);
  const {fx, inbox} = s;
  const input = s.input({
    ...s.when,
    event: 'conveyor.run',
    arguments: {runId: 1},
    recovery: {
      key: 'askId',
      snapshot: {rows: 'items', tool: read, where: {runId: 1}},
    },
  });

  const bot = await s.host.handlers.saveBot(null, input);
  await until(() => !!inbox()?.cursor);
  await s.host.dispose();
  fx.gap();
  fx.questions.push(question);
  s.calls.push({
    toolName: 'call_tool',
    input: {
      namespace: 'example',
      tool: write,
      arguments: {askId: 42, reply: 'Yes'},
    },
  });

  const ctx = await s.boot();
  const id = bot.threadId;
  await until(() => ctx.threads.status(id) === 'waiting');
  assert.match(inbox()!.coverage!, /checked current/);
  assert.ok(fx.calls.length && fx.calls.every(c => c.name === read));
  fx.questions.length = 0;
  assert.equal((await s.approve(id)).kind, 'mcp');
  await until(() => inbox()?.fired === 1);
  assert.ok(!fx.calls.some(c => c.name === write));
  const before = fx.calls.length;
  fx.emit(
    {...question, askId: 43, kind: 'question', since: yesterday},
    'resolved',
  );

  await until(() => fx.calls.length > before && !inbox()?.pending.length);
  assert.equal(inbox()?.fired, 1);
  await ctx.mcpService!.handle({
    type: 'mcp.save',
    name: 'example',
    config: {url: fx.url, headers: {Authorization: 'Bearer fixture-B'}},
  });

  ctx.botEvents!.resume();
  fx.questions.push(question);
  fx.emit({...question, kind: 'question'}, 'new-account');
  await wait(100);
  assert.match(
    (await s.host.handlers.listBots()).bots[0]!.triggers![0]!.health!,
    /Paused/,
  );

  assert.equal(inbox()?.fired, 1);
});

test('a finished trigger delivery is acknowledged even when context-full blocks new turns', async t => {
  const s = await setup(t);
  const {fx, inbox} = s;
  const bot = await s.host.handlers.saveBot(null, s.input(s.when));
  await until(() => !!inbox()?.cursor);
  let blocked = false;
  const origLastTurnStatus = s.ctx.threads.lastTurnStatus.bind(s.ctx.threads);

  s.ctx.threads.lastTurnStatus = id => {
    if (
      id === bot.threadId &&
      (blocked ||
        s.ctx.threads
          .cachedEvents(bot.threadId)
          .some(e => e.type === 'turn.started'))
    ) {
      blocked = true;

      return 'context-full';
    }

    return origLastTurnStatus(id);
  };

  fx.emit(book, 'ack-blocked');
  await until(() => inbox()?.fired === 1 && inbox()?.pending.length === 0);
  assert.equal(blocked, true);
});
