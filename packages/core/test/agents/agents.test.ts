import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {mock, test} from 'node:test';

import type {ApprovalPolicy, CoreEvent} from '@n8n-werk/protocol';
import {simulateReadableStream, wrapLanguageModel} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  DEFAULT_SUBAGENT_MAX_STEPS,
  MemoryAgentStore,
} from '../../src/control/capabilities/agents/agents.ts';
import {
  defineTool,
  ok,
  type Tool,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import type {ToolNamespace} from '../../src/control/capabilities/tools/tool-catalog.ts';
import {Jobs} from '../../src/execution/jobs.ts';
import {
  type AgentRecord,
  type AgentToolsOptions,
  agentTools,
  type AiCallObservation,
  configFromCustom,
  meteringMiddleware,
  modelHarnessFor,
  resolveModel,
  Session,
} from '../../src/index.ts';
import {
  callChunks,
  callsStep,
  gone,
  tempSandbox,
  textChunks,
  textStep,
  thinkingStep,
  usage,
} from '../helpers.ts';

function setup(
  steps: ReturnType<typeof textStep>[],
  store = new MemoryAgentStore(),
  services?: ToolNamespace[],
  extra: {
    maxSteps?: number;
    timeoutMs?: number;
    maxConcurrent?: number;
    fullAgents?: boolean;
    policy?: ApprovalPolicy;
    parentWindow?: number;
    parentJobs?: Jobs;
    longRunning?: boolean;
    chooseModel?: AgentToolsOptions['chooseModel'];
    modelHarness?: AgentToolsOptions['modelHarness'];
    scriptMode?: boolean;
    workspaceKey?: string;
    onFinish?: AgentToolsOptions['onFinish'];
  } = {},
) {
  const {dir, sandbox: baseSandbox} = tempSandbox();
  const sandbox =
    extra.longRunning === false
      ? Object.assign(
          Object.create(Object.getPrototypeOf(baseSandbox)),
          baseSandbox,
          {longRunning: false},
        )
      : baseSandbox;

  writeFileSync(path.join(dir, 'auth.ts'), 'export function login() {}\n');
  // Parent and subagent share the mock, so its replies are consumed in the order the calls happen.
  const model = new MockLanguageModelV4({doStream: steps});
  const events: CoreEvent[] = [];
  const {
    policy,
    parentWindow,
    parentJobs,
    longRunning: _,
    workspaceKey,
    onFinish,
    ...agentExtra
  } = extra;

  const session = new Session({
    id: 'thread-1',
    model,
    modelHarness: extra.modelHarness,
    ...(workspaceKey ? {workspaceKey} : {}),
    contextWindow: parentWindow,
    sandbox,
    ...(policy ? {policy} : {}),
    ...(parentJobs ? {jobs: parentJobs} : {}),
    loadTools: async () =>
      agentTools({
        model,
        modelName: 'Test Model',
        sandbox,
        store,
        parentId: 'thread-1',
        ...(services ? {services} : {}),
        ...(onFinish ? {onFinish} : {}),
        ...agentExtra,
      }),
    onEvent: e => events.push(e),
  });

  return {dir, model, events, session, store};
}

const spawn = (id: string, input: object) =>
  callsStep(['spawn_agent', {description: 'Find login', ...input}, id]);

test('a subagent works in its own context and only its report reaches the parent', async () => {
  const {model, events, session, store} = setup([
    spawn('call-1', {task: 'Where is login defined?'}),
    callsStep(['read_file', {path: 'auth.ts'}, 'sub-1']),
    textStep('login is defined at auth.ts:1.'),
    textStep("It's in auth.ts."),
  ]);

  await session.handle({type: 'session.message', text: 'where is login?'});

  // The parent is told when to delegate, in its habits as well as the section, and what it costs.
  const parentSystem = JSON.stringify(model.doStreamCalls[0]!.prompt[0]);
  assert.match(
    parentSystem,
    /# How to work\\n- Look before you act[^\\]*\\n- Hand exploration that would mean reading across many files/,
  );

  assert.match(parentSystem, /It costs far more than doing the work yourself/);

  // The child got the brief, its own prompt, and only read-only tools.
  const childCall = model.doStreamCalls[1]!;
  assert.match(JSON.stringify(childCall.prompt), /Boxy subagent/);
  assert.match(JSON.stringify(childCall.prompt), /Where is login defined\?/);
  assert.deepEqual(childCall.tools?.map(t => t.name).sort(), [
    'list_files',
    'read_file',
    'run_command',
    'search',
  ]);

  // The parent's next call sees the report, not the file the child read.
  const parentPrompt = JSON.stringify(model.doStreamCalls[3]!.prompt);
  assert.match(parentPrompt, /For follow-ups, use resume: \\"call-1\\"/);
  assert.match(parentPrompt, /login is defined at auth.ts:1/);
  const report = events.find(
    e => e.type === 'tool.finished' && e.callId === 'call-1',
  );

  assert.equal(
    report?.type === 'tool.finished' && report.output,
    'login is defined at auth.ts:1.',
  );

  assert.doesNotMatch(parentPrompt, /export function login/);

  const types = events.map(e => e.type);
  assert.ok(
    types.includes('agent.started') && types.includes('agent.finished'),
  );

  const started = events.find(e => e.type === 'agent.started');
  assert.equal(
    started?.type === 'agent.started' && started.model,
    'Test Model',
  );

  const agentEvents = events.filter(e => e.type.startsWith('agent.'));
  assert.ok(agentEvents.every(e => 'callId' in e && e.callId === 'call-1'));
  assert.equal(agentEvents.filter(e => e.type === 'agent.step').length, 2);
  assert.ok(
    events.some(
      e =>
        e.type === 'agent.tool' && e.tool === 'read_file' && e.status === 'ok',
    ),
  );

  // Four model calls of 10 in / 5 out: the subagent's two count towards the turn.
  const finished = events.at(-1);
  assert.deepEqual(finished?.type === 'turn.finished' && finished.usage, {
    inputTokens: 40,
    outputTokens: 20,
  });

  const record = store.load('call-1');
  assert.equal(record?.status, 'completed');
  assert.equal(record?.report, 'login is defined at auth.ts:1.');
  assert.equal(record?.model, 'Test Model');
  assert.ok(record && record.events.length > 0 && record.history.length === 4);
});

test('child compaction uses only its own model and never saves or shares its notes', async () => {
  const {sandbox} = tempSandbox();
  const store = new MemoryAgentStore();
  const saves: string[] = [];
  const parent = new MockLanguageModelV4({
    doStream: [
      spawn('child', {task: 'Check files'}),
      textStep('Done.'),
      spawn('follow', {resume: 'child', task: 'Check again'}),
      textStep('Done again.'),
    ],
  });

  function list(total: number) {
    const chunks = callChunks(['list_files', {}, `list-${total}`]);
    const finish = chunks.at(-1);
    assert.ok(finish?.type === 'finish');
    finish.usage = {...usage, inputTokens: {...usage.inputTokens, total}};

    return {stream: simulateReadableStream({chunks})};
  }

  const steps = [
    list(125_000),
    list(165_000),
    thinkingStep('compacted-signature', ...textChunks('Child report.')),
    textStep('Follow-up report.'),
  ];

  const child = new MockLanguageModelV4({
    doStream: async ({tools}) => {
      if (!tools?.length)
        return textStep(
          '<observations>private-summary</observations><durable>[project] private-fact</durable>',
        );

      const step = steps.shift();
      assert.ok(step);

      return step;
    },
  });

  const telemetry: AiCallObservation[] = [];
  const config = configFromCustom('child', {
    name: 'Child',
    modelId: 'child',
    adapter: 'anthropic',
    contextWindow: 200_000,
    reasoning: [],
  });

  const {modelHarness} = resolveModel(
    {...config, maxOutput: 8192},
    {model: 'fake'},
  );

  const observer = new MockLanguageModelV4();
  const longTerm = mock.fn(async () => 'parent-memory');
  const onMemory = mock.fn();
  const session = new Session({
    model: parent,
    sandbox,
    contextWindow: 200_000,
    memory: {model: {model: observer}, longTerm},
    onMemory,
    loadTools: async () =>
      agentTools({
        modelHarness,
        model: wrapLanguageModel({
          model: child,
          middleware: meteringMiddleware(config, {
            observer: event => telemetry.push(event),
          }),
        }),
        parentId: 'parent',
        store: {
          load: id => store.load(id),
          save(record) {
            saves.push(JSON.stringify(record));
            store.save(record);
          },
        },
      }),
    onEvent: () => {},
  });

  await session.run('Delegate.');
  assert.equal(store.load('child')?.report, 'Child report.');
  // The 60% observation covers the first step only. At 80%, keep the second step verbatim.
  const compacted = JSON.stringify(child.doStreamCalls.at(-1)?.prompt);
  assert.match(compacted, /private-summary/);
  assert.match(compacted, /list-165000/);
  assert.doesNotMatch(compacted, /private-fact|list-125000/);

  await session.run('Follow up.');
  assert.equal(store.load('child')?.report, 'Follow-up report.');
  const resumed = JSON.stringify(child.doStreamCalls.at(-1)?.prompt);
  assert.match(resumed, /list-125000/);
  assert.equal(observer.doStreamCalls.length, 0);
  assert.equal(longTerm.mock.callCount(), 0);
  assert.equal(onMemory.mock.callCount(), 0);
  const summary = child.doStreamCalls.find(c => !c.tools?.length);
  assert.equal(summary?.maxOutputTokens, 8192);
  const measured = telemetry.find(e => e.feature === 'memory.observer');
  assert.equal(measured?.usage?.input, 10);
  assert.doesNotMatch(
    JSON.stringify([saves, parent.doStreamCalls, resumed, telemetry]),
    /private-summary|private-fact|compacted-signature/,
  );
});

test('siblings reuse workspace rules and get their own file list and task', async () => {
  const tasks = [
    'Find login',
    'Find logout',
    'Find routes',
    'Check login again',
  ];

  const {session, dir, store, model} = setup(
    tasks.flatMap((task, i) => [
      spawn('call-' + i, {task, ...(i === 3 ? {resume: 'call-0'} : {})}),
      textStep('Report'),
      textStep('Done'),
    ]),
    new MemoryAgentStore(),
    undefined,
    {
      modelHarness: modelHarnessFor({
        adapter: 'anthropic',
        providerId: 'anthropic',
        modelId: 'claude',
      }),
    },
  );

  const rules = path.join(dir, 'AGENTS.md');
  writeFileSync(rules, 'Use the old routes.');

  function parts(index: number) {
    const user = model.doStreamCalls
      .at(index)
      ?.prompt.find(m => m.role === 'user');

    assert.ok(user);

    return user.content.map(part => {
      assert.equal(part.type, 'text');

      return part;
    });
  }

  const children = [];

  for (const [i, text] of tasks.entries()) {
    if (i === 1) writeFileSync(path.join(dir, 'logout.ts'), '');
    if (i === 2) writeFileSync(rules, 'Use the new routes.');
    await session.handle({type: 'session.message', text});
    // Each child makes one call before the parent replies.
    const [prefix, snapshot, brief] = parts(-2);
    assert.ok(prefix && snapshot && brief);
    children.push({prefix, snapshot, brief});
  }

  const point = {cacheControl: {type: 'ephemeral'}};
  const parent = parts(0);
  assert.deepEqual(
    parent.map(part => part.providerOptions?.anthropic),
    [point, undefined, undefined],
  );

  assert.doesNotMatch(String(parent[0]?.text), /Environment|Use the old/);
  assert.match(
    String(parent[1]?.text),
    /^\n\n# Environment\n[^]*Use the old routes\.\n<\/context>$/,
  );

  assert.equal(parent[2]?.text, 'Find login');
  const [first, second, third, resumed] = children;
  assert.ok(first && second && third && resumed);
  assert.deepEqual(first.prefix.providerOptions?.anthropic, point);

  assert.deepEqual(first.prefix, second.prefix);
  assert.match(first.prefix.text, /Use the old routes/);
  assert.doesNotMatch(
    first.prefix.text,
    /Environment|Top-level entries|Find login/,
  );

  assert.match(
    first.snapshot.text,
    /^\n\n# Environment\n[^]*Today's date: [^]*\n\n# Top-level entries\n/,
  );

  assert.doesNotMatch(first.snapshot.text, /logout.ts/);
  assert.match(second.snapshot.text, /logout.ts/);
  assert.match(second.brief.text, /Find logout/);
  assert.match(third.prefix.text, /Use the new routes/);
  assert.doesNotMatch(third.prefix.text, /Use the old routes/);
  assert.deepEqual(resumed, first);
  assert.match(
    JSON.stringify(model.doStreamCalls.at(-2)?.prompt.slice(2)),
    /Use the new routes/,
  );

  const saved = store.load('call-0')?.history[0];
  assert.ok(saved?.role === 'user' && Array.isArray(saved.content));
  assert.equal(saved.content.length, 2);
  assert.equal(saved.content[0]?.type, 'text');
  assert.equal(saved.content[0].text, first.prefix.text + first.snapshot.text);
  assert.equal(saved.content[0].providerOptions, undefined);
  session.dispose();
});

test("subagents use the thread's workspace cache key on models that keep a cache for each key", async () => {
  const keys = async (workspaceKey?: string) => {
    const {session, model} = setup(
      [
        spawn('call-1', {task: 'Find login'}),
        textStep('Report'),
        textStep('Done'),
      ],
      new MemoryAgentStore(),
      undefined,
      {
        modelHarness: modelHarnessFor({
          adapter: 'openai',
          providerId: 'openai',
          modelId: 'gpt-6',
        }),
        ...(workspaceKey ? {workspaceKey} : {}),
      },
    );

    await session.handle({type: 'session.message', text: 'Find login'});
    session.dispose();

    return model.doStreamCalls.map(
      c => c.providerOptions?.openai?.promptCacheKey,
    );
  };

  assert.deepEqual(await keys('project-1'), [
    'project-1',
    'project-1',
    'project-1',
  ]);

  assert.deepEqual(await keys(), ['thread-1', 'thread-1:general', 'thread-1']);
});

test("a subagent asked to run on another model gets that model, effort and context window; the rest stay the thread's", async () => {
  const other = new MockLanguageModelV4({
    doStream: [textStep('Opus says auth.ts.')],
  });

  const asked: unknown[] = [];
  const modelHarness = modelHarnessFor({
    adapter: 'anthropic',
    providerId: 'anthropic',
    modelId: 'claude',
  });

  const requestHook = mock.method(modelHarness, 'request');
  const {model, events, session, store} = setup(
    [
      spawn('call-1', {
        task: 'Where?',
        model: 'opus',
        effort: 'high',
        context_limit: 300_000,
      }),
      spawn('call-2', {task: 'Where?', model: 'gemini'}),
      textStep('Done.'),
    ],
    undefined,
    undefined,
    {
      parentWindow: 200_000,
      chooseModel: request => {
        asked.push(request);
        if (request.model === 'gemini')
          throw new Error('No enabled model matches "gemini".');

        return {
          model: other,
          modelName: 'Opus',
          contextWindow: request.contextLimit,
          modelHarness,
        };
      },
    },
  );

  await session.handle({type: 'session.message', text: 'where?'});

  // The parent's mock answered only the parent; the subagent ran on the model it was given.
  assert.equal(other.doStreamCalls.length, 1);
  assert.equal(model.doStreamCalls.length, 3);
  assert.deepEqual(asked, [
    {model: 'opus', effort: 'high', contextLimit: 300_000},
    {model: 'gemini'},
  ]);

  assert.equal(requestHook.mock.calls[0]?.arguments[1].contextWindow, 300_000);
  assert.equal(store.load('call-1')?.model, 'Opus');
  const started = events.find(e => e.type === 'agent.started');
  assert.equal(started?.type === 'agent.started' && started.model, 'Opus');

  // A model that can't be used is refused, saying why, and nothing runs.
  assert.match(
    JSON.stringify(model.doStreamCalls[2]!.prompt),
    /No enabled model matches \\"gemini\\"/,
  );

  assert.equal(store.load('call-2'), undefined);
});

test('resuming a subagent that already finished returns its saved report without running it again', async () => {
  const store = new MemoryAgentStore();
  store.save(record({status: 'completed', report: 'Saved findings.'}));
  const {model, events, session} = setup(
    [
      spawn('call-2', {task: 'Where is login?', resume: 'call-1'}),
      textStep('Done.'),
    ],
    store,
  );

  await session.handle({type: 'session.message', text: 'continue'});

  assert.equal(model.doStreamCalls.length, 2);
  const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
  assert.match(prompt, /Saved findings\./);
  assert.match(prompt, /For follow-ups, use resume: \\"call-1\\"/);

  const started = events.find(e => e.type === 'agent.started');
  assert.equal(started?.type === 'agent.started' && started.resumed, true);
});

test('an unknown resume id tells the parent how to retry without starting a child', async () => {
  const {model, events, session} = setup([
    spawn('call-2', {task: 'Check logout', resume: 'PLACEHOLDER'}),
    textStep('Done.'),
  ]);

  await session.handle({type: 'session.message', text: 'follow up'});

  assert.equal(
    events.some(e => e.type === 'agent.started'),
    false,
  );

  assert.match(
    JSON.stringify(model.doStreamCalls[1]?.prompt),
    /no saved subagent .*PLACEHOLDER.*omit resume/,
  );
});

test('an interrupted subagent resumes from its saved history', async () => {
  const store = new MemoryAgentStore();
  store.save(
    record({
      status: 'running',
      history: [
        {role: 'user', content: 'Where is login?'},
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'sub-1',
              toolName: 'read_file',
              input: {path: 'auth.ts'},
            },
          ],
        },
      ],
    }),
  );

  const {model, session} = setup(
    [
      spawn('call-2', {task: 'Where is login?', resume: 'call-1'}),
      textStep('auth.ts:1'),
      textStep('Done.'),
    ],
    store,
  );

  await session.handle({type: 'session.message', text: 'continue'});

  const childPrompt = JSON.stringify(model.doStreamCalls[1]!.prompt);
  assert.match(
    childPrompt,
    /Interrupted: Boxy stopped while this call was running/,
  );

  assert.match(childPrompt, /You were interrupted before you finished/);
  const saved = store.load('call-1');
  assert.equal(saved?.status, 'completed');
  assert.equal(saved?.report, 'auth.ts:1');
});

test('a resumed child at the wait threshold compacts before its first step', async () => {
  const store = new MemoryAgentStore();
  store.save(
    record({
      status: 'step-limit',
      history: [
        {role: 'user', content: 'Check files'},
        {role: 'assistant', content: 'x'.repeat(595_000)}, // ~170k tokens
      ],
    }),
  );

  const {session, model} = setup(
    [
      spawn('follow', {resume: 'call-1', task: 'Check files'}),
      textStep('<observations>Fresh summary</observations>'),
      textStep('Finished.'),
      textStep('Done.'),
    ],
    store,
    [],
    {parentWindow: 200_000},
  );

  await session.run('Continue.');
  assert.equal(store.load('call-1')?.report, 'Finished.');
  assert.match(JSON.stringify(model.doStreamCalls[2]?.prompt), /Fresh summary/);
});

test('a subagent that runs out of steps says how to resume it', async () => {
  const store = new MemoryAgentStore();
  const {model, session} = setup(
    [
      spawn('call-1', {task: 'Look around'}),
      ...Array.from({length: DEFAULT_SUBAGENT_MAX_STEPS}, (_, i) =>
        callsStep(['list_files', {}, `sub-${i}`]),
      ),
      textStep('Done.'),
    ],
    store,
  );

  await session.handle({type: 'session.message', text: 'explore'});

  const parentPrompt = JSON.stringify(model.doStreamCalls.at(-1)!.prompt);
  assert.match(parentPrompt, /it used all its steps/);
  assert.match(parentPrompt, /resume: \\"call-1\\"/);
  assert.match(parentPrompt, /Don't start a new subagent on this work/);
  assert.equal(store.load('call-1')?.status, 'step-limit');
});

test('a subagent near its time limit is told to write its report, and finishes with one', async t => {
  // Only the clock is faked: the hard stop runs on a real timer, far off.
  mock.timers.enable({apis: ['Date']});
  t.after(() => mock.timers.reset());
  const store = new MemoryAgentStore();
  const {model, session} = setup(
    [
      spawn('call-1', {task: 'Map the auth code'}),
      callsStep(['list_files', {}, 'sub-1']),
      textStep('Partial: login is in auth.ts.'),
      textStep('Done.'),
    ],
    store,
    undefined,
    {timeoutMs: 60_000},
  );

  // The subagent's first step takes most of its time.
  const doStream = model.doStream.bind(model);
  let calls = 0;

  model.doStream = async opts => {
    if (++calls === 2) mock.timers.tick(50_000);

    return doStream(opts);
  };

  await session.handle({type: 'session.message', text: 'explore'});

  const warning = /Your time on this task is nearly up: about 10 seconds left/;
  assert.doesNotMatch(JSON.stringify(model.doStreamCalls[1]!.prompt), warning);
  assert.match(JSON.stringify(model.doStreamCalls[2]!.prompt), warning);

  // Ending on the warning is finishing: the report reaches the parent.
  assert.equal(store.load('call-1')?.status, 'completed');
  assert.equal(store.load('call-1')?.report, 'Partial: login is in auth.ts.');
  assert.match(
    JSON.stringify(model.doStreamCalls.at(-1)!.prompt),
    /Partial: login is in auth.ts\./,
  );
});

test('asking again for the work a stopped subagent was doing resumes it instead of starting over', async () => {
  const store = new MemoryAgentStore();
  const {model, events, session} = setup(
    [
      spawn('call-1', {description: 'Survey routes', task: 'List the routes'}),
      callsStep(['list_files', {}, 'sub-1']),
      callsStep(['list_files', {}, 'sub-2']),
      textStep('It stopped.'),
      // The same task, written a little differently, under another description.
      spawn('call-2', {
        description: 'Routes again',
        task: '  list the ROUTES. ',
      }),
      textStep('Routes: /login.'),
      textStep('Done.'),
    ],
    store,
    undefined,
    {maxSteps: 2},
  );

  await session.handle({type: 'session.message', text: 'routes?'});
  assert.equal(store.load('call-1')?.status, 'step-limit');
  await session.handle({type: 'session.message', text: 'try again'});

  // It carried on with what it had read, rather than a new subagent starting from nothing.
  const childPrompt = JSON.stringify(model.doStreamCalls[5]!.prompt);
  assert.match(childPrompt, /You were interrupted before you finished/);
  assert.match(childPrompt, /sub-2/);
  assert.doesNotMatch(childPrompt, /The main agent sent the task again/);
  assert.equal(store.load('call-2'), undefined);
  assert.equal(store.load('call-1')?.report, 'Routes: /login.');

  const started = events.filter(e => e.type === 'agent.started');
  assert.equal(
    started[1]?.type === 'agent.started' && started[1].resumed,
    true,
  );

  assert.match(
    JSON.stringify(model.doStreamCalls.at(-1)!.prompt),
    /This continued subagent call-1/,
  );
});

test('a stopped subagent asked again under the same description reads the new brief', async () => {
  const store = new MemoryAgentStore();
  const {model, session} = setup(
    [
      spawn('call-1', {description: 'Check config', task: 'Read the config'}),
      callsStep(['list_files', {}, 'sub-1']),
      textStep('It stopped.'),
      spawn('call-2', {
        description: 'Check config',
        task: 'Read the config, only the database part',
      }),
      textStep('db: postgres.'),
      textStep('Done.'),
    ],
    store,
    undefined,
    {maxSteps: 1},
  );

  await session.handle({type: 'session.message', text: 'config?'});
  await session.handle({type: 'session.message', text: 'again'});

  const childPrompt = JSON.stringify(model.doStreamCalls[4]!.prompt);
  assert.match(
    childPrompt,
    /The main agent sent the task again, now as:\\n\\nRead the config, only the database part/,
  );

  assert.equal(store.load('call-1')?.report, 'db: postgres.');
  assert.equal(store.load('call-2'), undefined);
});

test('a subagent that keeps stopping is continued twice, then asking again is refused', async () => {
  const store = new MemoryAgentStore();
  const ask = (id: string) =>
    spawn(id, {description: 'Audit', task: 'Audit everything'});

  const {model, session} = setup(
    [
      // Started, then continued twice: each run stops at its one step.
      ...[1, 2, 3].flatMap(n => [
        ask(`call-${n}`),
        callsStep(['list_files', {}, `sub-${n}`]),
        textStep('It stopped.'),
      ]),
      ask('call-4'),
      textStep('Done.'),
    ],
    store,
    undefined,
    {maxSteps: 1},
  );

  for (const text of ['audit', 'again', 'again', 'again'])
    await session.handle({type: 'session.message', text});

  // The fourth ask ran nothing: the parent's call, then its reply.
  assert.equal(model.doStreamCalls.length, 11);
  assert.equal(store.load('call-1')?.autoResumes, 2);
  assert.equal(store.load('call-4'), undefined);
  assert.match(
    JSON.stringify(model.doStreamCalls.at(-1)!.prompt),
    /continued 2 times; it won't be continued or started over again/,
  );
});

test('a subagent the user stopped is not continued by asking for the same work again', async () => {
  const store = new MemoryAgentStore();
  const {model, session} = setup(
    [
      spawn('call-1', {task: 'Look around'}),
      spawn('call-2', {task: 'Look around'}),
      textStep('Found it.'),
      textStep('Done.'),
    ],
    store,
  );

  // The user stops the turn while the subagent's first model call is running.
  const doStream = model.doStream.bind(model);
  let calls = 0;

  model.doStream = async opts => {
    const signal = opts.abortSignal;
    if (++calls === 2 && signal)
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        session.cancel();
      });

    return doStream(opts);
  };

  await session.handle({type: 'session.message', text: 'explore'});
  assert.equal(store.load('call-1')?.status, 'cancelled');
  await session.handle({type: 'session.message', text: 'explore'});

  // A new subagent started from the brief, rather than the stopped one carrying on.
  assert.equal(store.load('call-2')?.report, 'Found it.');
  assert.doesNotMatch(
    JSON.stringify(model.doStreamCalls[2]!.prompt),
    /You were interrupted/,
  );
});

test('the step limit set for subagents replaces their own', async () => {
  const store = new MemoryAgentStore();
  const {model, session} = setup(
    [
      spawn('call-1', {task: 'Look around'}),
      ...Array.from({length: 3}, (_, i) =>
        callsStep(['list_files', {}, `sub-${i}`]),
      ),
      textStep('Done.'),
    ],
    store,
    undefined,
    {maxSteps: 3},
  );

  await session.handle({type: 'session.message', text: 'explore'});

  // The parent's call, three for the subagent, and the parent's reply after it.
  assert.equal(model.doStreamCalls.length, 5);
  assert.match(
    JSON.stringify(model.doStreamCalls.at(-1)!.prompt),
    /it used all its steps/,
  );

  assert.equal(store.load('call-1')?.status, 'step-limit');
});

test('a subagent that runs past its time limit stops and says how to resume it', async () => {
  const store = new MemoryAgentStore();
  const {model, session} = setup(
    [spawn('call-1', {task: 'Look around'}), textStep('Done.')],
    store,
    undefined,
    {timeoutMs: 1},
  );

  // The subagent's first model call outlasts the limit, so it ends aborted.
  const doStream = model.doStream.bind(model);
  let calls = 0;

  model.doStream = async opts => {
    const signal = opts.abortSignal;
    if (++calls === 2 && signal)
      await new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason));
      });

    return doStream(opts);
  };

  await session.handle({type: 'session.message', text: 'explore'});

  assert.match(
    JSON.stringify(model.doStreamCalls.at(-1)!.prompt),
    /it ran out of time/,
  );
});

test('a subagent cut off in its first model call is given its brief again when continued', async () => {
  const store = new MemoryAgentStore();
  const {model, session} = setup(
    [
      spawn('call-1', {task: 'Look around the repo'}),
      textStep('It ran out of time.'),
      spawn('call-2', {task: 'Look around the repo'}),
      textStep('Found auth.ts.'),
      textStep('Done.'),
    ],
    store,
    undefined,
    {timeoutMs: 200},
  );

  // Only the first subagent call outlasts the limit.
  const doStream = model.doStream.bind(model);
  let calls = 0;

  model.doStream = async opts => {
    const signal = opts.abortSignal;
    if (++calls === 2 && signal)
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      });

    return doStream(opts);
  };

  await session.handle({type: 'session.message', text: 'explore'});
  assert.deepEqual(store.load('call-1')?.history, []);
  await session.handle({type: 'session.message', text: 'again'});

  // The same subagent, continued, but with the brief it lost rather than "carry on" with nothing to carry on from.
  const childPrompt = JSON.stringify(model.doStreamCalls[3]!.prompt);
  assert.match(childPrompt, /Look around the repo/);
  assert.doesNotMatch(childPrompt, /You were interrupted/);
  assert.equal(store.load('call-1')?.report, 'Found auth.ts.');
  assert.equal(store.load('call-2'), undefined);
});

test('subagents past the limit at once wait for a free slot', async () => {
  const {events, session} = setup(
    [
      callsStep(
        ['spawn_agent', {description: 'One', task: 'First'}, 'call-1'],
        ['spawn_agent', {description: 'Two', task: 'Second'}, 'call-2'],
      ),
      textStep('First done.'),
      textStep('Second done.'),
      textStep('Both done.'),
    ],
    undefined,
    undefined,
    {maxConcurrent: 1},
  );

  await session.handle({type: 'session.message', text: 'two things'});

  // The second starts only once the first has finished.
  const order = events
    .filter(e => e.type === 'agent.started' || e.type === 'agent.finished')
    .map(e => `${e.type}:${'callId' in e ? e.callId : ''}`);

  assert.deepEqual(order, [
    'agent.started:call-1',
    'agent.finished:call-1',
    'agent.started:call-2',
    'agent.finished:call-2',
  ]);
});

/** A connected service's tool as an MCP server gives it: asked about unless the policy lets it through. */
function serviceTool(name: string, readOnly: boolean, ran: string[]): Tool {
  const tool = toolFromDef(
    defineTool({
      description: `${name} in the tracker.`,
      schema: z.object({}),
      approval: async input => ({
        decision: 'ask',
        action: {kind: 'mcp', server: 'tracker', tool: name, input},
      }),
      async run() {
        ran.push(name);

        return ok('3 open issues', name);
      },
    }),
  );

  return {...tool, policy: {...tool.policy, readOnly}};
}

test("a subagent reads connected services without asking, and can't reach the tools that change them", async () => {
  const ran: string[] = [];
  const call = (tool: string, id: string) =>
    callsStep(['call_tool', {namespace: 'tracker', tool}, id]);

  const {model, events, session} = setup(
    [
      spawn('call-1', {task: 'How many issues are open?'}),
      call('list_issues', 'sub-1'),
      call('create_issue', 'sub-2'),
      textStep('3 issues are open.'),
      textStep('Three.'),
    ],
    undefined,
    [
      {
        name: 'tracker',
        tools: {
          list_issues: serviceTool('list_issues', true, ran),
          create_issue: serviceTool('create_issue', false, ran),
        },
      },
      // Nothing in it reads, so the subagent isn't told about it at all.
      {name: 'mailer', tools: {send: serviceTool('send', false, ran)}},
    ],
  );

  await session.handle({type: 'session.message', text: 'how many issues?'});

  const childCall = model.doStreamCalls[1]!;
  assert.deepEqual(childCall.tools?.map(t => t.name).sort(), [
    'call_tool',
    'find_tools',
    'list_files',
    'read_file',
    'run_command',
    'search',
  ]);

  const childPrompt = JSON.stringify(childCall.prompt);
  assert.match(childPrompt, /# Tool catalog\\n- tracker: list_issues\(\)\\n/);
  assert.doesNotMatch(childPrompt, /create_issue|mailer/);

  // The read ran without a question; the write was never there to call.
  assert.deepEqual(ran, ['list_issues']);
  assert.equal(events.filter(e => e.type === 'approval.request').length, 0);
  assert.match(
    JSON.stringify(model.doStreamCalls[3]!.prompt),
    /No tool \\"create_issue\\" in tracker/,
  );
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

test('read-only subagent omits background parameter and job tools from run_command', async () => {
  const {model, session} = setup([
    spawn('call-1', {task: 'Check files'}),
    textStep('Done.'),
    textStep('Done.'),
  ]);

  await session.handle({type: 'session.message', text: 'check'});

  const childTools = model.doStreamCalls[1]!.tools!;
  const names = childTools.map(t => t.name);
  assert.ok(!names.includes('command_output'));
  assert.ok(!names.includes('command_stop'));

  const runCmd = childTools.find(t => t.name === 'run_command');
  assert.ok(runCmd && runCmd.type === 'function');
  const props = (runCmd.inputSchema as {properties: Record<string, unknown>})
    .properties;

  assert.ok(!('background' in props));
  assert.doesNotMatch(
    runCmd.description ?? '',
    /background: true|command_output|command_stop/,
  );
});

test('general subagent gets child-scoped Jobs with command_output and command_stop, isolated from parent Jobs', async () => {
  const parentJobs = new Jobs();
  const {model, session} = setup(
    [
      spawn('call-1', {
        description: 'Run background task',
        task: 'Start a background command and read its output',
      }),
      callsStep([
        'run_command',
        {command: 'echo hello; sleep 2; echo done', background: true},
        'sub-1',
      ]),
      callsStep(['command_output', {wait_ms: 10_000}, 'sub-2']),
      textStep('Background job finished with done.'),
      textStep('Subagent finished.'),
    ],
    undefined,
    undefined,
    {fullAgents: true, policy: 'yolo', parentJobs},
  );

  await session.handle({type: 'session.message', text: 'run it'});

  const childTools = model.doStreamCalls[1]!.tools!;
  const names = childTools.map(t => t.name);
  assert.ok(names.includes('command_output'));
  assert.ok(names.includes('command_stop'));

  const runCmd = childTools.find(t => t.name === 'run_command');
  assert.ok(runCmd && runCmd.type === 'function');
  const props = (runCmd.inputSchema as {properties: Record<string, unknown>})
    .properties;

  assert.ok('background' in props);

  // Child saw its background job output and parent Jobs never saw the child's job.
  assert.match(JSON.stringify(model.doStreamCalls[3]!.prompt), /done/);
  assert.equal(parentJobs.running().length, 0);
  assert.equal(parentJobs.latest(), undefined);
});

test('general subagent auto-stops running background jobs in finally on completion, step-limit, and abort', async () => {
  const runCase = async (mode: 'completed' | 'step-limit' | 'aborted') => {
    const pidFile = `bg-${mode}.pid`;
    const steps =
      mode === 'completed'
        ? [
            spawn('call-1', {
              description: 'Start server',
              task: 'Start a long-running command',
            }),
            callsStep([
              'run_command',
              {
                command: `echo $$ > ${pidFile}; exec sleep 60`,
                background: true,
              },
              'sub-1',
            ]),
            textStep('Started it and left it running.'),
            textStep('Parent done.'),
          ]
        : mode === 'step-limit'
          ? [
              spawn('call-1', {
                description: 'Start server',
                task: 'Start a long-running command',
              }),
              callsStep([
                'run_command',
                {
                  command: `echo $$ > ${pidFile}; exec sleep 60`,
                  background: true,
                },
                'sub-1',
              ]),
              textStep('Parent saw step-limit.'),
            ]
          : [
              spawn('call-1', {
                description: 'Start server',
                task: 'Start a long-running command',
              }),
              callsStep([
                'run_command',
                {
                  command: `echo $$ > ${pidFile}; exec sleep 60`,
                  background: true,
                },
                'sub-1',
              ]),
              textStep('Never reached.'),
              textStep('Parent saw abort.'),
            ];

    const {dir, model, session} = setup(steps, undefined, undefined, {
      fullAgents: true,
      policy: 'yolo',
      ...(mode === 'step-limit' ? {maxSteps: 1} : {}),
      ...(mode === 'aborted' ? {timeoutMs: 3000} : {}),
    });

    if (mode === 'aborted') {
      // Stall on the child's second model call (index 2) until the subagent timeout aborts it. The timeout leaves its
      // command time to move to the background first: a run stopped before that makes no second call.
      const doStream = model.doStream.bind(model);
      let calls = 0;

      model.doStream = async opts => {
        const signal = opts.abortSignal;

        if (++calls === 3 && signal) {
          await new Promise((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            else
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
          });
        }

        return doStream(opts);
      };
    }

    await session.handle({type: 'session.message', text: `test ${mode}`});

    const pid = Number(readFileSync(path.join(dir, pidFile), 'utf8').trim());
    assert.ok(
      Number.isInteger(pid) && pid > 0,
      `expected valid pid for ${mode}`,
    );

    assert.equal(
      isAlive(pid),
      false,
      `background process ${pid} should be stopped after ${mode}`,
    );
  };

  await runCase('completed');
  await runCase('step-limit');
  await runCase('aborted');
});

test('general subagent on a non-longRunning sandbox omits background parameter and job tools', async () => {
  const {model, session} = setup(
    [
      spawn('call-1', {
        description: 'Check cloud sandbox',
        task: 'Inspect workspace',
      }),
      textStep('Inspected.'),
      textStep('Done.'),
    ],
    undefined,
    undefined,
    {fullAgents: true, policy: 'yolo', longRunning: false},
  );

  await session.handle({type: 'session.message', text: 'inspect'});

  const childTools = model.doStreamCalls[1]!.tools!;
  const names = childTools.map(t => t.name);
  assert.ok(!names.includes('command_output'));
  assert.ok(!names.includes('command_stop'));

  const runCmd = childTools.find(t => t.name === 'run_command');
  assert.ok(runCmd && runCmd.type === 'function');
  const props = (runCmd.inputSchema as {properties: Record<string, unknown>})
    .properties;

  assert.ok(!('background' in props));
  assert.doesNotMatch(
    runCmd.description ?? '',
    /background: true|command_output|command_stop/,
  );
});

test('resuming a completed subagent with the same normalized task returns its saved report without running again', async () => {
  const store = new MemoryAgentStore();
  store.save(
    record({
      status: 'completed',
      task: 'Where is login?',
      report: 'Saved findings.',
    }),
  );

  const {model, session} = setup(
    [
      spawn('call-2', {task: '  where   is login... ', resume: 'call-1'}),
      textStep('Used saved findings.'),
    ],
    store,
  );

  await session.handle({type: 'session.message', text: 'continue'});

  assert.equal(model.doStreamCalls.length, 2);
  assert.match(
    JSON.stringify(model.doStreamCalls[1]!.prompt),
    /Saved findings\./,
  );
});

test('resuming a completed subagent with a new follow-up task runs against saved history and persists updated state', async () => {
  const store = new MemoryAgentStore();
  store.save(
    record({
      status: 'completed',
      description: 'Find login',
      task: 'Where is login?',
      report: 'login is at auth.ts:1.',
      history: [
        {role: 'user', content: 'Where is login?'},
        {role: 'assistant', content: 'login is at auth.ts:1.'},
      ],
    }),
  );

  const {model, session} = setup(
    [
      spawn('call-2', {
        description: 'Check logout',
        task: 'Now check if there is a logout function too.',
        resume: 'call-1',
      }),
      textStep('No logout function exists in auth.ts.'),
      textStep('Confirmed no logout.'),
      // A subsequent resume with the same follow-up task returns the new cached report without calling the model.
      spawn('call-3', {
        description: 'Check logout',
        task: 'Now check if there is a logout function too',
        resume: 'call-1',
      }),
      textStep('Reused follow-up report.'),
    ],
    store,
  );

  await session.handle({type: 'session.message', text: 'follow up'});

  // The child received its prior history plus the new follow-up task directly (not an interruption message).
  const childPrompt = JSON.stringify(model.doStreamCalls[1]!.prompt);
  assert.match(childPrompt, /login is at auth\.ts:1/);
  assert.match(childPrompt, /Now check if there is a logout function too\./);
  assert.doesNotMatch(childPrompt, /You were interrupted/);

  const saved = store.load('call-1');
  assert.equal(saved?.status, 'completed');
  assert.equal(saved?.task, 'Now check if there is a logout function too.');
  assert.equal(saved?.description, 'Check logout');
  assert.equal(saved?.report, 'No logout function exists in auth.ts.');
  assert.ok((saved?.history.length ?? 0) >= 4);

  assert.match(
    JSON.stringify(model.doStreamCalls[2]?.prompt),
    /For follow-ups, use resume: \\"call-1\\"/,
  );

  // Calling resume again with the same normalized follow-up task returns the updated cached report without running the child.
  await session.handle({type: 'session.message', text: 'repeat follow up'});
  assert.equal(model.doStreamCalls.length, 5);
  assert.match(
    JSON.stringify(model.doStreamCalls[4]!.prompt),
    /No logout function exists in auth\.ts\./,
  );
});

test('resuming a completed general subagent with a follow-up task gets fresh child-scoped Jobs and cleans up in finally', async () => {
  const store = new MemoryAgentStore();
  store.save(
    record({
      agent: 'general',
      status: 'completed',
      description: 'Initial work',
      task: 'Inspect repo',
      report: 'Inspected.',
      history: [
        {role: 'user', content: 'Inspect repo'},
        {role: 'assistant', content: 'Inspected.'},
      ],
    }),
  );

  const {dir, session} = setup(
    [
      spawn('call-2', {
        description: 'Start follow-up job',
        task: 'Start a background process for verification',
        resume: 'call-1',
      }),
      callsStep([
        'run_command',
        {command: 'echo $$ > bg-resume.pid; exec sleep 60', background: true},
        'sub-1',
      ]),
      textStep('Verification job started.'),
      textStep('Done.'),
    ],
    store,
    undefined,
    {fullAgents: true, policy: 'yolo'},
  );

  await session.handle({type: 'session.message', text: 'verify'});

  const pid = Number(
    readFileSync(path.join(dir, 'bg-resume.pid'), 'utf8').trim(),
  );

  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(isAlive(pid), false);
});

test('read-only subagent allows read-only curl GET and blocks POST; thread-access subagent allows both', async () => {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    methods.push(req.method ?? '');
    res.writeHead(200, {'content-type': 'text/plain'});
    res.end(`ok:${req.method}`);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/page`;

  try {
    // Read-only mode (fullAgents: false): GET succeeds, POST is blocked.
    const roStore = new MemoryAgentStore();
    const ro = setup(
      [
        spawn('call-ro', {
          description: 'Fetch page read-only',
          task: `Fetch ${url}`,
        }),
        callsStep(['run_command', {command: `curl -sS ${url}`}, 'ro-get']),
        callsStep([
          'run_command',
          {command: `curl -sS -X POST -d "a=1" ${url}`},
          'ro-post',
        ]),
        textStep('read-only done'),
        textStep('all done'),
      ],
      roStore,
      undefined,
      {fullAgents: false, policy: 'yolo'},
    );

    await ro.session.handle({type: 'session.message', text: 'test curl ro'});

    const roRecord = roStore.load('call-ro');
    const roEvents = roRecord?.events ?? [];
    const roGet = roEvents.find(
      e => e.type === 'tool.finished' && e.callId === 'ro-get',
    );

    const roPost = roEvents.find(
      e => e.type === 'tool.finished' && e.callId === 'ro-post',
    );

    assert.equal(roGet?.type === 'tool.finished' && roGet.ok, true);
    assert.match(
      roGet?.type === 'tool.finished' ? (roGet.output ?? '') : '',
      /ok:GET/,
    );

    assert.equal(roPost?.type === 'tool.finished' && roPost.ok, false);
    assert.match(JSON.stringify(roRecord?.history), /read-only/);

    // Thread-access mode (fullAgents: true): GET and POST both succeed.
    const fullStore = new MemoryAgentStore();
    const full = setup(
      [
        spawn('call-full', {
          description: 'Fetch and POST page',
          task: `Fetch and POST ${url}`,
        }),
        callsStep(['run_command', {command: `curl -sS ${url}`}, 'gen-get']),
        callsStep([
          'run_command',
          {command: `curl -sS -X POST -d "a=1" ${url}`},
          'gen-post',
        ]),
        textStep('general done'),
        textStep('all done'),
      ],
      fullStore,
      undefined,
      {fullAgents: true, policy: 'yolo'},
    );

    await full.session.handle({type: 'session.message', text: 'test curl'});

    const generalEvents = fullStore.load('call-full')?.events ?? [];
    const genGet = generalEvents.find(
      e => e.type === 'tool.finished' && e.callId === 'gen-get',
    );

    const genPost = generalEvents.find(
      e => e.type === 'tool.finished' && e.callId === 'gen-post',
    );

    assert.equal(genGet?.type === 'tool.finished' && genGet.ok, true);
    assert.match(
      genGet?.type === 'tool.finished' ? (genGet.output ?? '') : '',
      /ok:GET/,
    );

    assert.equal(genPost?.type === 'tool.finished' && genPost.ok, true);
    assert.match(
      genPost?.type === 'tool.finished' ? (genPost.output ?? '') : '',
      /ok:POST/,
    );

    assert.deepEqual(methods, ['GET', 'GET', 'POST']);
    assert.ok(full.events.some(e => e.type === 'turn.finished'));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('spawn_agent has a single general subagent with no agent type selector, and resumes legacy explore records', async () => {
  const store = new MemoryAgentStore();
  store.save(
    record({
      id: 'legacy-1',
      agent: 'explore',
      status: 'running',
      history: [{role: 'user', content: 'Where is login?'}],
    }),
  );

  const {model, session} = setup(
    [
      spawn('call-2', {task: 'Where is login?', resume: 'legacy-1'}),
      textStep('auth.ts:1'),
      textStep('Done.'),
    ],
    store,
    undefined,
    {fullAgents: true, policy: 'yolo'},
  );

  await session.handle({type: 'session.message', text: 'resume legacy'});

  const spawnTool = model.doStreamCalls[0]!.tools?.find(
    t => t.name === 'spawn_agent',
  );

  assert.ok(spawnTool && spawnTool.type === 'function');
  const props = (spawnTool.inputSchema as {properties: Record<string, unknown>})
    .properties;

  assert.ok(!('agent' in props));
  assert.equal(store.load('legacy-1')?.status, 'completed');
  assert.equal(store.load('legacy-1')?.report, 'auth.ts:1');
});

test('subagent file edits propagate to agent.tool and parent tool.finished', async () => {
  const {events, session} = setup(
    [
      spawn('call-1', {
        description: 'Edit and write files',
        task: 'Update auth.ts and create notes.txt',
      }),
      callsStep([
        'edit_file',
        {
          path: 'auth.ts',
          old_string: 'export function login() {}',
          new_string: 'export function login() { return true; }',
        },
        'sub-1',
      ]),
      callsStep([
        'multi_edit',
        {
          path: 'auth.ts',
          edits: [{old_string: 'return true;', new_string: 'return 1;'}],
        },
        'sub-2',
      ]),
      callsStep([
        'write_file',
        {path: 'notes.txt', content: 'line 1\nline 2\n'},
        'sub-3',
      ]),
      textStep('Updated auth.ts and created notes.txt.'),
      textStep('Done.'),
    ],
    undefined,
    undefined,
    {fullAgents: true, policy: 'yolo'},
  );

  await session.handle({type: 'session.message', text: 'do the edits'});

  const expectedEdits = [
    {
      kind: 'edit',
      path: 'auth.ts',
      oldString: 'export function login() {}',
      newString: 'export function login() { return true; }',
    },
    {
      kind: 'edit',
      path: 'auth.ts',
      oldString: 'return true;',
      newString: 'return 1;',
    },
    {kind: 'write', path: 'notes.txt', lines: 2},
  ];

  const agentToolEdits = events
    .filter(
      (e): e is Extract<CoreEvent, {type: 'agent.tool'}> =>
        e.type === 'agent.tool' && Boolean(e.fileEdits?.length),
    )
    .flatMap(e => e.fileEdits ?? []);

  assert.deepEqual(agentToolEdits, expectedEdits);

  const parentFinished = events.find(
    (e): e is Extract<CoreEvent, {type: 'tool.finished'}> =>
      e.type === 'tool.finished' && e.callId === 'call-1',
  );

  assert.equal(parentFinished?.ok, true);
  assert.deepEqual(parentFinished?.fileEdits, expectedEdits);
});

test('subagent in scriptMode propagates run_script fileEdits to parent tool.finished', async () => {
  const {events, session} = setup(
    [
      spawn('call-1', {
        description: 'Batch edit in script',
        task: 'Edit auth.ts via run_script',
      }),
      callsStep([
        'run_script',
        {
          title: 'edit auth',
          code: `await fs.edit('auth.ts', 'login()', 'login(user)');
await fs.write('created.txt', 'a\\nb\\nc\\n');`,
        },
        'sub-1',
      ]),
      textStep('Done in script.'),
      textStep('All set.'),
    ],
    undefined,
    undefined,
    {fullAgents: true, policy: 'yolo', scriptMode: true},
  );

  await session.handle({type: 'session.message', text: 'run script edits'});

  const expectedEdits = [
    {
      kind: 'edit',
      path: 'auth.ts',
      oldString: 'login()',
      newString: 'login(user)',
    },
    {kind: 'write', path: 'created.txt', lines: 3},
  ];

  const parentFinished = events.find(
    (e): e is Extract<CoreEvent, {type: 'tool.finished'}> =>
      e.type === 'tool.finished' && e.callId === 'call-1',
  );

  assert.equal(parentFinished?.ok, true);
  assert.deepEqual(parentFinished?.fileEdits, expectedEdits);
});

test('stopped subagent still reports fileEdits it made before stopping', async () => {
  const {events, session} = setup(
    [
      spawn('call-1', {
        description: 'Partial edit',
        task: 'Edit auth.ts',
      }),
      callsStep([
        'write_file',
        {path: 'partial.txt', content: 'hello\n'},
        'sub-1',
      ]),
      textStep('Parent saw step limit.'),
    ],
    undefined,
    undefined,
    {fullAgents: true, policy: 'yolo', maxSteps: 1},
  );

  await session.handle({type: 'session.message', text: 'edit partially'});

  const parentFinished = events.find(
    (e): e is Extract<CoreEvent, {type: 'tool.finished'}> =>
      e.type === 'tool.finished' && e.callId === 'call-1',
  );

  assert.equal(parentFinished?.ok, false);
  assert.deepEqual(parentFinished?.fileEdits, [
    {kind: 'write', path: 'partial.txt', lines: 1},
  ]);
});

function record(patch: Partial<AgentRecord>): AgentRecord {
  return {
    id: 'call-1',
    agent: 'general',
    description: 'Find login',
    task: 'Where is login?',
    status: 'running',
    history: [],
    pending: [],
    events: [],
    usage: {inputTokens: 0, outputTokens: 0},
    startedAt: 0,
    updatedAt: 0,
    ...patch,
  };
}

test('a finished subagent reports the model and effort it actually ran on, through onFinish', async () => {
  const finished: {modelName: string; effort?: string | null}[] = [];
  let subModel: never;
  const {session, model} = setup(
    [
      spawn('call-1', {task: 'Where is login defined?', effort: 'high'}),
      textStep('login is defined at auth.ts:1.'),
      textStep("It's in auth.ts."),
    ],
    new MemoryAgentStore(),
    undefined,
    {
      onFinish: info => finished.push(info),
      chooseModel: request => {
        assert.equal(request.effort, 'high');

        subModel = model as never;

        return {
          model: subModel,
          modelName: 'Chosen Model',
          providerOptions: {openai: {reasoningEffort: 'high'}},
        };
      },
    },
  );

  await session.handle({type: 'session.message', text: 'where is login?'});

  assert.deepEqual(finished, [{modelName: 'Chosen Model', effort: 'high'}]);
});

test(
  'a subagent takes its script process with it when it ends',
  {timeout: 30_000},
  async () => {
    const {dir, session} = setup(
      [
        spawn('call-1', {description: 'Keep state', task: 'Keep state'}),
        callsStep([
          'run_script',
          {
            title: 'keep',
            code: `state.kept = true;
await fs.write('pid.txt', String(setTimeout.constructor('return process')().pid));`,
          },
          'sub-1',
        ]),
        textStep('Kept.'),
        textStep('Done.'),
      ],
      undefined,
      undefined,
      {fullAgents: true, policy: 'yolo', scriptMode: true},
    );

    await session.handle({type: 'session.message', text: 'go'});
    await gone(Number(readFileSync(path.join(dir, 'pid.txt'), 'utf8')));
  },
);
