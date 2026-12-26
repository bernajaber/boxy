import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent, PendingAction} from '@n8n-werk/protocol';
import {APICallError, simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  defineTool,
  type Gate,
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {builtinTools} from '../../src/control/capabilities/tools/registry.ts';
import {runScriptTool} from '../../src/control/capabilities/tools/run-script.ts';
import type {ToolNamespace} from '../../src/control/capabilities/tools/tool-catalog.ts';
import type {MemoryOptions} from '../../src/control/loop/memory-scheduler.ts';
import {Session, type Tool} from '../../src/index.ts';
import {
  callChunks,
  callsStep,
  tempSandbox,
  textChunks,
  textStep,
  usage,
} from '../helpers.ts';

type SessionOptions = ConstructorParameters<typeof Session>[0];
type Steps = NonNullable<
  ConstructorParameters<typeof MockLanguageModelV4>[0]
>['doStream'];

function setup(
  doStream: Steps,
  options: Partial<SessionOptions> = {},
  onEvent?: (event: CoreEvent, session: Session) => void,
) {
  const {dir, sandbox} = tempSandbox();
  const model = new MockLanguageModelV4({doStream});
  const events: CoreEvent[] = [];
  const session: Session = new Session({
    model,
    sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    memory: false,
    ...options,
    onEvent: event => {
      events.push(event);
      onEvent?.(event, session);
    },
  });

  return {dir, model, events, session};
}

const extraTools = (tools: Record<string, Tool>) => ({
  loadTools: async () => ({tools}),
});

/** A tool that runs `act` and returns normally, as a command does when Stop ends it. */
const toolThat = (act: () => void, concurrent = false): Tool =>
  toolFromDef(
    defineTool({
      description: 'acts',
      schema: z.object({}),
      concurrent,
      async run() {
        act();

        return ok('done', 'acted');
      },
    }),
  );

const started = (events: CoreEvent[]) =>
  events.flatMap(e => (e.type === 'tool.started' ? [e.callId] : []));

function assertCancelled(events: CoreEvent[]) {
  const last = events.at(-1);
  assert.equal(last?.type === 'turn.finished' && last.status, 'cancelled');
}

/** What the history says each call of the last step came to, by call id. */
function resultsOf(session: Session): Record<string, string> {
  const last = session.history.at(-1);
  assert.equal(last?.role, 'tool');

  return Object.fromEntries(
    last?.role === 'tool'
      ? last.content.flatMap(p =>
          p.type === 'tool-result'
            ? [[p.toolCallId, JSON.stringify(p.output)]]
            : [],
        )
      : [],
  );
}

test('a turn stopped as it starts is taken back without loading tools or asking the model', async () => {
  let loads = 0;
  const {model, events, session} = setup(
    [textStep('hi')],
    {
      loadTools: async () => {
        loads++;

        return {tools: {}};
      },
    },
    (event, s) => {
      if (event.type === 'turn.started') s.cancel();
    },
  );

  await session.handle({type: 'session.message', text: 'go'});

  assertCancelled(events);
  assert.equal(loads, 0);
  assert.equal(model.doStreamCalls.length, 0);
  assert.deepEqual(session.history, []);
});

for (const concurrent of [false, true])
  test(`after Stop, the calls lined up behind a ${concurrent ? 'parallel batch' : 'running call'} never start`, async () => {
    const {dir, model, events, session} = setup(
      [
        callsStep(
          ['stop', {}, 'c1'],
          ['write_file', {path: 'a.txt', content: 'a'}, 'c2'],
        ),
      ],
      {
        // Writes run beside other calls; this one has to wait for c1.
        tools: {
          write_file: {
            ...builtinTools.write_file!,
            policy: {...builtinTools.write_file!.policy, concurrent: false},
          },
        },
        loadTools: async () => ({
          tools: {stop: toolThat(() => session.cancel(), concurrent)},
        }),
      },
    );

    await session.handle({type: 'session.message', text: 'go'});

    assertCancelled(events);
    assert.deepEqual(started(events), ['c1']);
    assert.equal(existsSync(path.join(dir, 'a.txt')), false);
    const results = resultsOf(session);
    assert.match(results.c1!, /done/);
    assert.match(results.c2!, /Cancelled: the user stopped the agent/);
    // Nothing more is asked of the model either.
    assert.equal(model.doStreamCalls.length, 1);
  });

test('Stop during the last step a turn may take ends it as cancelled, not at the step limit', async () => {
  const {events, session} = setup([callsStep(['stop', {}, 'c1'])], {
    maxSteps: 1,
    ...extraTools({stop: toolThat(() => session.cancel())}),
  });

  await session.handle({type: 'session.message', text: 'go'});
  assertCancelled(events);
});

test('Stop while notes for the next step are collected ends the last step as cancelled, and none are collected after Stop', async () => {
  for (const stopIn of ['notes', 'call'] as const) {
    let checks = 0;
    const {events, session} = setup([callsStep(['act', {}, 'c1'])], {
      maxSteps: 1,
      ...extraTools({
        act: toolThat(() => {
          if (stopIn === 'call') session.cancel();
        }),
      }),
      notes: [
        {
          id: 'n',
          at: ['step'],
          check: async () => {
            checks++;
            session.cancel();

            return undefined;
          },
        },
      ],
    });

    await session.handle({type: 'session.message', text: 'go'});
    assertCancelled(events);
    assert.equal(checks, stopIn === 'notes' ? 1 : 0);
    assert.match(resultsOf(session).c1!, /done/);
  }
});

test('a call that is allowed only after Stop never runs, and nothing says it was approved', async () => {
  let ran = false;
  const action = {
    kind: 'app',
    proposal: {domain: 'memory'},
  } as unknown as PendingAction;

  const change = toolFromDef(
    defineTool({
      description: 'changes the app',
      schema: z.object({}),
      approval: async () => ({decision: 'allow', action}),
      async run() {
        ran = true;

        return ok('changed', 'changed');
      },
    }),
  );

  const {events, session} = setup([callsStep(['change', {}, 'c1'])], {
    ...extraTools({change}),
    // As the auto-approval model does: it answers, or falls back, after the turn was stopped.
    middleware: [
      {
        gate: async (_call, gate) => {
          session.cancel();

          return gate;
        },
      },
    ],
  });

  await session.handle({type: 'session.message', text: 'go'});
  assertCancelled(events);
  assert.equal(ran, false);
  assert.ok(!events.some(e => e.type === 'approval.granted'));
});

test('an approval check that answers after Stop sets off no further checks', async () => {
  let answer!: () => void;
  let gated = false;
  const answered = new Promise<void>(r => (answer = r));
  const act = toolFromDef(
    defineTool({
      description: 'acts',
      schema: z.object({}),
      async approval() {
        setImmediate(() => session.cancel());
        await answered;

        return null;
      },
      run: async () => ok('done', 'acted'),
    }),
  );

  const {events, session} = setup([callsStep(['act', {}, 'c1'])], {
    ...extraTools({act}),
    middleware: [
      {
        gate: (_call, gate) => {
          gated = true;

          return gate;
        },
      },
    ],
  });

  await session.handle({type: 'session.message', text: 'go'});
  assertCancelled(events);
  answer();
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  assert.equal(gated, false);
});

test('a check that answers after Stop sets off no further check, and asks nobody', async () => {
  const action: PendingAction = {
    kind: 'mcp',
    server: 'demo',
    tool: 'act',
    input: {},
  };

  const act = toolFromDef(
    defineTool({
      description: 'acts',
      schema: z.object({}),
      approval: async () => ({decision: 'ask', action}),
      run: async () => ok('done', 'acted'),
    }),
  );

  for (const later of [true, false]) {
    let answer!: () => void;
    const answered = new Promise<void>(r => (answer = r));
    const after: string[] = [];
    const {events, session} = setup([callsStep(['act', {}, 'c1'])], {
      ...extraTools({act}),
      // As in a subagent, whose cards its parent shows.
      askApproval: async () => {
        after.push('asked');

        return {approved: false};
      },
      middleware: [
        {
          gate: async (_call, gate) => {
            setImmediate(() => session.cancel());
            await answered;

            return gate;
          },
        },
        ...(later
          ? [
              {
                gate: (_call: unknown, gate: Gate | null) => {
                  after.push('checked');

                  return gate;
                },
              },
            ]
          : []),
      ],
    });

    await session.handle({type: 'session.message', text: 'go'});
    assertCancelled(events);
    answer();
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    assert.deepEqual(after, []);
  }
});

test('Stop ends a call whose approval check never answers', async () => {
  let ran = false;
  const {events, session} = setup([callsStep(['act', {}, 'c1'])], {
    ...extraTools({act: toolThat(() => (ran = true))}),
    middleware: [
      {
        gate: () => {
          setImmediate(() => session.cancel());

          return new Promise(() => {});
        },
      },
    ],
  });

  await session.handle({type: 'session.message', text: 'go'});
  assertCancelled(events);
  assert.equal(ran, false);
});

test('a call whose middleware is still busy at Stop never runs', async () => {
  let ran = false;
  const {events, session} = setup([callsStep(['act', {}, 'c1'])], {
    ...extraTools({act: toolThat(() => (ran = true))}),
    middleware: [
      {
        tool: async (_call, next) => {
          session.cancel();

          return next();
        },
      },
    ],
  });

  await session.handle({type: 'session.message', text: 'go'});
  assertCancelled(events);
  assert.equal(ran, false);
});

test('Stop on an open card closes it as stopped rather than rejected, and the next call does not run', async () => {
  const {dir, events, session} = setup(
    [
      callsStep(
        ['write_file', {path: 'a.txt', content: 'a'}, 'c1'],
        ['list_files', {}, 'c2'],
      ),
    ],
    {policy: 'ask'},
    (e, s) => {
      if (e.type === 'approval.request') s.cancel();
    },
  );

  await session.handle({type: 'session.message', text: 'go'});
  assertCancelled(events);
  assert.deepEqual(started(events), ['c1']);
  assert.equal(existsSync(path.join(dir, 'a.txt')), false);
  assert.ok(
    events.some(e => e.type === 'approval.resolved' && e.approved === false),
  );

  assert.match(resultsOf(session).c1!, /Cancelled: the user stopped the agent/);
});

test('Stop while a folder outside the workspace is being allowed does not allow it', async () => {
  const {sandbox} = tempSandbox();
  const allowed: string[] = [];
  const {events, session} = setup(
    [callsStep(['read_file', {path: '/etc/hosts'}, 'c1'])],
    {
      sandbox: Object.assign(sandbox, {
        allowFolder: (folder: string) => allowed.push(folder),
      }),
      permissions: {
        // Read while deciding, which is when the user presses Stop.
        rules: () => {
          session.cancel();

          return [];
        },
      },
    },
  );

  await session.handle({type: 'session.message', text: 'go'});
  assertCancelled(events);
  assert.deepEqual(allowed, []);
});

// How a script can end while one of its calls still waits for the user, without waiting for its timeout.
const LEAVES_A_CARD = {
  'fails beside it': (call: string) =>
    `${call}; await demo.card_open({}); throw new Error('boom');`,
  'returns without waiting for it': (call: string) =>
    `${call}; await demo.card_open({}); return 1;`,
};

const SCRIPT_CALLS = {
  'a file change': 'fs.write("a.txt", "a")',
  'an outside folder': 'fs.read("/etc/hosts")',
  'a catalog tool': 'demo.act({})',
  'a question a running tool asks': 'demo.ask({})',
};

/**
 * One tool that needs approval to run, which `check` can hold, and one that asks while it runs, as signing in to an MCP
 * server does.
 */
function demoNamespace(
  acted: () => void,
  cardOpen: Promise<void>,
  check = async () => {},
): ToolNamespace {
  const action: PendingAction = {
    kind: 'mcp',
    server: 'demo',
    tool: 'act',
    input: {},
  };

  return {
    name: 'demo',
    summary: 'Demo',
    tools: {
      card_open: toolFromDef(
        defineTool({
          description: 'waits for a card',
          schema: z.object({}),
          readOnly: true,
          async run() {
            await cardOpen;

            return ok('open', 'open');
          },
        }),
      ),
      act: toolFromDef(
        defineTool({
          description: 'acts',
          schema: z.object({}),
          async approval() {
            await check();

            return {decision: 'ask', action};
          },
          async run() {
            acted();

            return ok('acted', 'acted');
          },
        }),
      ),
      ask: toolFromDef(
        defineTool({
          description: 'asks',
          schema: z.object({}),
          readOnly: true,
          async run(_input, ctx) {
            const answer = await ctx.askApproval!({decision: 'ask', action});
            if (answer.approved) acted();

            return ok('asked', 'asked');
          },
        }),
      ),
    },
  };
}

for (const [ends, script] of Object.entries(LEAVES_A_CARD))
  for (const [what, call] of Object.entries(SCRIPT_CALLS))
    test(`a script that ${ends} closes its card for ${what}, and a late approval does nothing`, async () => {
      const {dir, sandbox} = tempSandbox();
      const allowed: string[] = [];
      let acted = false;
      let opened!: () => void;
      const cardOpen = new Promise<void>(r => (opened = r));
      const ns = demoNamespace(() => (acted = true), cardOpen);
      const {events, session} = setup(
        [
          callsStep(['run_script', {title: 's', code: script(call)}, 'c1']),
          textStep('Done.'),
        ],
        {
          policy: 'ask',
          sandbox: Object.assign(sandbox, {
            allowFolder: (folder: string) => allowed.push(folder),
          }),
          loadTools: async () => ({
            tools: {run_script: runScriptTool({namespaces: [ns]})},
            deferred: [ns],
          }),
        },
        e => {
          if (e.type === 'approval.request') opened();
        },
      );

      await session.handle({type: 'session.message', text: 'go'});
      const card = events.find(e => e.type === 'approval.request');
      assert.ok(card?.type === 'approval.request');
      const closed = events.findIndex(e => e.type === 'approval.resolved');
      assert.ok(closed > 0, 'the card closes with the script');
      assert.ok(closed < events.findIndex(e => e.type === 'turn.finished'));

      const before = events.length;
      await session.handle({
        type: 'approval.respond',
        requestId: card.requestId,
        decision: 'approve',
      });

      // What an approval would set off runs in promise jobs and file calls, all done after a few turns of the loop.
      for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
      assert.equal(events.length, before);
      assert.equal(existsSync(path.join(dir, 'a.txt')), false);
      assert.deepEqual(allowed, []);
      assert.equal(acted, false);
    });

test('a background script that returns closes the card it left open, and a late approval does nothing', async () => {
  let opened!: () => void;
  const cardOpen = new Promise<void>(r => (opened = r));
  const ns = demoNamespace(() => {}, cardOpen);
  const {dir, events, session} = setup(
    [
      callsStep([
        'run_script',
        {
          title: 's',
          background: true,
          code: LEAVES_A_CARD['returns without waiting for it'](
            'fs.write("a.txt", "a")',
          ),
        },
        'c1',
      ]),
      textStep('Done.'),
    ],
    {
      policy: 'ask',
      loadTools: async () => ({
        tools: {run_script: runScriptTool({namespaces: [ns]})},
        deferred: [ns],
      }),
    },
    e => {
      if (e.type === 'approval.request') opened();
    },
  );

  await session.handle({type: 'session.message', text: 'go'});
  await cardOpen;
  const card = events.find(e => e.type === 'approval.request');
  assert.ok(card?.type === 'approval.request');
  // The script runs in a process of its own, so its end takes no fixed number of turns of the loop.
  const refused = () =>
    events.some(e => e.type === 'approval.resolved' && e.approved === false);

  for (const end = Date.now() + 5_000; !refused() && Date.now() < end;)
    await new Promise(r => setTimeout(r, 5));
  assert.ok(refused());

  await session.handle({
    type: 'approval.respond',
    requestId: card.requestId,
    decision: 'approve',
  });

  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  assert.equal(existsSync(path.join(dir, 'a.txt')), false);
});

test('a script that ended before its call could ask opens no card', async () => {
  let checking!: () => void;
  const checks = new Promise<void>(r => (checking = r));
  let answer!: () => void;
  const answered = new Promise<void>(r => (answer = r));
  let acted = false;

  // The script ends while the check whether its call needs the user still runs.
  const ns = demoNamespace(
    () => (acted = true),
    checks,
    () => {
      checking();

      return answered;
    },
  );

  const {events, session} = setup(
    [
      callsStep([
        'run_script',
        {
          title: 's',
          code: LEAVES_A_CARD['returns without waiting for it']('demo.act({})'),
        },
        'c1',
      ]),
      textStep('Done.'),
    ],
    {
      policy: 'ask',
      loadTools: async () => ({
        tools: {run_script: runScriptTool({namespaces: [ns]})},
        deferred: [ns],
      }),
    },
  );

  await session.handle({type: 'session.message', text: 'go'});
  answer();
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  assert.ok(!events.some(e => e.type === 'approval.request'));
  assert.equal(acted, false);
});

test("a background script's card stays open after its turn, and closes when the script is stopped", async () => {
  let scriptId = '';
  let asked!: () => void;
  const card = new Promise<void>(r => (asked = r));
  const {dir, events, session} = setup(
    async ({prompt}) => {
      const text = JSON.stringify(prompt);
      scriptId = /scr_[0-9a-f]{6}/.exec(text)?.[0] ?? '';
      if (text.includes('stop it') && !text.includes('"c2"'))
        return callsStep([
          'run_script',
          {title: 'stop', code: `return bg.stop('${scriptId}')`},
          'c2',
        ]);
      if (scriptId) return textStep('Done.');

      return callsStep([
        'run_script',
        {title: 's', background: true, code: 'await fs.write("a.txt", "a")'},
        'c1',
      ]);
    },
    {
      policy: 'ask',
      loadTools: async () => ({tools: {run_script: runScriptTool()}}),
    },
    e => {
      if (e.type === 'approval.request') asked();
    },
  );

  await session.handle({type: 'session.message', text: 'go'});
  await card;
  assert.ok(!events.some(e => e.type === 'approval.resolved'));
  await session.handle({type: 'session.message', text: 'stop it'});

  assert.ok(
    events.some(e => e.type === 'approval.resolved' && e.approved === false),
  );

  assert.equal(existsSync(path.join(dir, 'a.txt')), false);
});

const never = () => new Promise<void>(() => {});

for (const [name, input] of [
  ['find_tools', {namespace: 'slow'}],
  ['find_tools', {query: 'issues'}],
  ['call_tool', {namespace: 'slow', tool: 'read', arguments: {}}],
  ['run_script', {title: 's', code: 'return await slow.read({});'}],
] as const)
  for (const waits of ['connecting', 'listing its tools'] as const) {
    // Only a lookup lists a connected server's tools again.
    if (waits !== 'connecting' && name !== 'find_tools') continue;

    test(`Stop ends a ${name} call (${Object.keys(input)[0]}) on a server that is still ${waits}`, async () => {
      const wait = () => {
        // The call waits by the next turn of the loop, whichever way it got here.
        setImmediate(() => session.cancel());

        return never();
      };

      const slow: ToolNamespace = {
        name: 'slow',
        summary: 'Slow server',
        tools: {},
        ...(waits === 'connecting' ? {ready: wait} : {refresh: wait}),
      };

      const {events, session} = setup([callsStep([name, input, 'c1'])], {
        loadTools: async () => ({
          tools: {run_script: runScriptTool({namespaces: [slow]})},
          deferred: [slow],
        }),
      });

      await session.handle({type: 'session.message', text: 'go'});
      assertCancelled(events);
    });
  }

test('a script waiting for a server to connect at Stop does not call it once it connects', async () => {
  let connect!: () => void;
  let acted = false;
  const connected = new Promise<void>(r => (connect = r));
  const slow: ToolNamespace = {
    name: 'slow',
    summary: 'Slow server',
    tools: {act: toolThat(() => (acted = true))},
    ready: () => {
      setImmediate(() => session.cancel());

      return connected;
    },
  };

  const {events, session} = setup(
    [
      callsStep([
        'run_script',
        {title: 's', code: 'return await slow.act({});'},
        'c1',
      ]),
    ],
    {
      loadTools: async () => ({
        tools: {run_script: runScriptTool({namespaces: [slow]})},
        deferred: [slow],
      }),
    },
  );

  await session.handle({type: 'session.message', text: 'go'});
  assertCancelled(events);
  connect();
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  assert.equal(acted, false);
});

/** A reply of `chunks` that says the request took `inputTokens`. */
const sized = (chunks: ReturnType<typeof textChunks>, inputTokens: number) => ({
  stream: simulateReadableStream({
    chunks: chunks.map(c =>
      c.type === 'finish'
        ? {
            ...c,
            usage: {
              ...usage,
              inputTokens: {
                total: inputTokens,
                noCache: inputTokens,
                cacheRead: 0,
                cacheWrite: 0,
              },
            },
          }
        : c,
    ),
  }),
});

/** An Observer that answers its first `prompt` calls at once and holds the rest until released. */
function heldObserver(prompt = 0) {
  let release!: () => void;
  let hold!: () => void;
  const released = new Promise<void>(r => (release = r));
  const held = new Promise<void>(r => (hold = r));
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      if (calls++ >= prompt) {
        hold();
        await released;
      }

      return textStep('<observations>\n* 🔴 Summary\n</observations>');
    },
  });

  return {model, release, held};
}

const overflow = new APICallError({
  message: 'prompt is too long: 210000 tokens > 200000 maximum',
  url: 'https://api.example.com/v1/messages',
  requestBodyValues: {},
  statusCode: 400,
  isRetryable: false,
});

const act = (inputTokens: number) =>
  sized(callChunks(['act', {}, 'c1']), inputTokens);

const answer = (inputTokens: number) => sized(textChunks('Done.'), inputTokens);

/** Where a turn waits for observations: the model's replies up to there, and how many turns end before that one. */
const CONDENSING: Record<
  string,
  {
    replies: (ReturnType<typeof sized> | Error)[];
    turnsBefore?: number;
    observed?: number;
    memory?: MemoryOptions;
  }
> = {
  'a full window between two steps': {replies: [act(9_000)]},
  'a full window, for one already being written': {
    replies: [act(6_500), act(9_000)],
  },
  'a request the provider found too long': {replies: [act(10), overflow]},
  'a request the provider found too long, for one already being written': {
    replies: [act(6_500), overflow],
  },
  'a full window before the first step': {
    replies: [answer(11_000)],
    turnsBefore: 1,
    memory: {observeOnFinish: false},
  },
  'a full window before the first step, for one already being written': {
    replies: [answer(11_000)],
    turnsBefore: 1,
  },
  'an expired cache, for one already being written': {
    replies: [answer(10), answer(10)],
    turnsBefore: 2,
    observed: 1,
    memory: {cacheTtlMs: -1},
  },
};

for (const [
  why,
  {replies, turnsBefore = 0, observed, memory},
] of Object.entries(CONDENSING))
  test(`Stop ends a turn that waits for the conversation to be condensed: ${why}`, async () => {
    const observer = heldObserver(observed);
    let calls = 0;
    const {events, session} = setup(
      async () => {
        const reply = replies[calls++];
        assert.ok(reply, 'the turn goes on without waiting');
        if (reply instanceof Error) throw reply;

        return reply;
      },
      {
        ...extraTools({act: toolThat(() => {})}),
        contextWindow: 10_000,
        memory: {
          model: {model: observer.model},
          observeAtShare: 0,
          observeNewShare: 0,
          observeMidTurnAtShare: 0.6,
          waitAtShare: 0.8,
          ...memory,
        },
      },
    );

    for (let i = 0; i < turnsBefore; i++) {
      await session.handle({type: 'session.message', text: 'before'});
      if (i < turnsBefore - 1) await session.settled();
    }

    const before = events.length;
    const turn = session.handle({type: 'session.message', text: 'go'});
    await observer.held;
    // Until the last step's reply and calls are done; only the wait is left then.
    const done = () =>
      events.filter(e => e.type === 'tool.finished').length ===
      started(events).length;

    while (calls < replies.length || !done())
      await new Promise(r => setImmediate(r));
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    const finished = () =>
      events.slice(before).find(e => e.type === 'turn.finished');

    assert.equal(finished(), undefined, 'the turn is waiting');
    assert.equal(
      calls,
      replies.length,
      'the turn waits before its next request',
    );

    session.cancel();
    await turn;
    const end = finished();
    assert.equal(end?.type === 'turn.finished' && end.status, 'cancelled');
    observer.release();
    await session.settled();
  });

test('a message taken back at Stop does not cost the observation of the turns before it', async () => {
  const observer = heldObserver();
  const {events, session} = setup([answer(11_000)], {
    contextWindow: 10_000,
    memory: {
      model: {model: observer.model},
      observeAtShare: 0,
      observeNewShare: 0,
    },
  });

  await session.handle({type: 'session.message', text: 'before'});
  await observer.held;
  const turn = session.handle({type: 'session.message', text: 'go'});
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
  session.cancel();
  await turn;
  assert.ok(events.some(e => e.type === 'turn.finished' && e.withdrawn));
  observer.release();
  await session.settled();
  assert.deepEqual(
    events.flatMap(e => (e.type === 'memory.updated' ? [e.phase] : [])),
    ['observing', 'observed'],
  );
});

test('what was being condensed at Stop is still written, and the next message continues from it', async () => {
  const observer = heldObserver();
  const {model, events, session} = setup([act(9_000), answer(10)], {
    ...extraTools({act: toolThat(() => {})}),
    contextWindow: 10_000,
    memory: {
      model: {model: observer.model},
      observeAtShare: 0,
      cacheTtlMs: -1,
      observeOnFinish: false,
    },
  });

  const turn = session.handle({type: 'session.message', text: 'go'});
  await observer.held;
  session.cancel();
  await turn;
  observer.release();
  await session.settled();
  assert.ok(
    events.some(e => e.type === 'memory.updated' && e.phase === 'observed'),
  );

  await session.handle({type: 'session.message', text: 'carry on'});
  assert.deepEqual(
    events.flatMap(e => (e.type === 'turn.finished' ? [e.status] : [])),
    ['cancelled', 'completed'],
  );

  assert.ok(
    events.some(e => e.type === 'memory.updated' && e.phase === 'resumed'),
  );

  assert.equal(model.doStreamCalls.length, 2);
});
