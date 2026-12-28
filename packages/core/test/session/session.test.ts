import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import {type CoreEvent, isSteered} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {decideExec, Session, tools} from '../../src/index.ts';

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

function toolCallStep(toolName: string, input: object, id = 'call-1') {
  const chunks: LanguageModelV4StreamPart[] = [
    {type: 'tool-call', toolCallId: id, toolName, input: JSON.stringify(input)},
    {
      type: 'finish',
      usage,
      finishReason: {unified: 'tool-calls', raw: 'tool_use'},
    },
  ];

  return {stream: simulateReadableStream({chunks})};
}

function textStep(text: string) {
  const chunks: LanguageModelV4StreamPart[] = [
    {type: 'text-start', id: 't'},
    {type: 'text-delta', id: 't', delta: text},
    {type: 'text-end', id: 't'},
    {type: 'finish', usage, finishReason: {unified: 'stop', raw: 'end_turn'}},
  ];

  return {stream: simulateReadableStream({chunks})};
}

function setup(
  steps: ReturnType<typeof textStep>[],
  answer: 'approve' | 'reject',
  policy: 'ask' | 'read-only' = 'ask',
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-test-'));
  const model = new MockLanguageModelV4({doStream: steps});
  const events: CoreEvent[] = [];
  const session: Session = new Session({
    model,
    policy,
    tools,
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    onEvent: e => {
      events.push(e);

      if (e.type === 'approval.request') {
        void session.handle({
          type: 'approval.respond',
          requestId: e.requestId,
          decision: answer,
          note: 'use tabs',
        });
      }
    },
  });

  return {dir, model, events, session};
}

test('runs an approved write and continues the loop until the model stops', async () => {
  const {dir, model, events, session} = setup(
    [
      toolCallStep('write_file', {path: 'hello.txt', content: 'hi\n'}),
      textStep('Done.'),
    ],
    'approve',
  );

  await session.handle({type: 'session.message', text: 'create hello.txt'});

  assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'hi\n');
  assert.equal(model.doStreamCalls.length, 2);
  assert.deepEqual(
    events.map(e => e.type),
    [
      'turn.started',
      'context.updated',
      'tool.started',
      'approval.request',
      'approval.resolved',
      'tool.finished',
      'assistant.delta',
      'context.updated',
      'turn.finished',
    ],
  );

  const toolStarted = events.find(e => e.type === 'tool.started');
  assert.ok(
    toolStarted &&
      toolStarted.type === 'tool.started' &&
      typeof toolStarted.at === 'number' &&
      toolStarted.at > 0,
    'tool.started carries an epoch ms start timestamp',
  );

  const contextSizes = events.flatMap(e =>
    e.type === 'context.updated' ? [e.contextTokens] : [],
  );

  assert.deepEqual(contextSizes, [15, 15]);

  for (const event of events) {
    if (event.type !== 'context.updated' || !event.breakdown) continue;
    const {system, rules, tools, conversation} = event.breakdown;
    assert.equal(system + rules + tools + conversation, event.contextTokens);
    assert.ok(
      system > 0 && tools > 0,
      'system prompt and tool definitions get their own share',
    );
  }

  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'completed',
  );

  assert.deepEqual(finished?.type === 'turn.finished' && finished.usage, {
    inputTokens: 20,
    outputTokens: 10,
  });

  assert.deepEqual(
    events.map(e => e.seq),
    events.map((_, i) => i),
  );
});

test('contextTokens retains reasoningTokens on tool continuations and excludes them on final replies', async () => {
  const toolChunks: LanguageModelV4StreamPart[] = [
    {type: 'reasoning-start', id: 'r0'},
    {type: 'reasoning-delta', id: 'r0', delta: 'planning '.repeat(50)},
    {type: 'reasoning-end', id: 'r0'},
    {
      type: 'tool-call',
      toolCallId: 'c1',
      toolName: 'list_files',
      input: JSON.stringify({}),
    },
    {
      type: 'finish',
      usage: {
        inputTokens: {
          total: 1_000,
          noCache: 1_000,
          cacheRead: 0,
          cacheWrite: 0,
        },
        outputTokens: {total: 500, text: 100, reasoning: 400},
      },
      finishReason: {unified: 'tool-calls', raw: 'tool_use'},
    },
  ];

  const finalChunks: LanguageModelV4StreamPart[] = [
    {type: 'reasoning-start', id: 'r1'},
    {type: 'reasoning-delta', id: 'r1', delta: 'thinking '.repeat(100)},
    {type: 'reasoning-end', id: 'r1'},
    {type: 'text-start', id: 't1'},
    {type: 'text-delta', id: 't1', delta: 'Done.'},
    {type: 'text-end', id: 't1'},
    {
      type: 'finish',
      usage: {
        inputTokens: {
          total: 1_600,
          noCache: 1_600,
          cacheRead: 0,
          cacheWrite: 0,
        },
        outputTokens: {total: 500, text: 100, reasoning: 400},
      },
      finishReason: {unified: 'stop', raw: 'end_turn'},
    },
  ];

  const {session, events} = setup(
    [
      {stream: simulateReadableStream({chunks: toolChunks})},
      {stream: simulateReadableStream({chunks: finalChunks})},
    ],
    'approve',
  );

  await session.run('think hard');

  const ctxEvents = events.filter(e => e.type === 'context.updated');
  assert.equal(ctxEvents.length, 2);

  // Step 1 (tool continuation): reasoningTokens retained in contextTokens.
  const step1 = ctxEvents[0]!;
  assert.equal(step1.contextTokens, 1_500);
  assert.equal(step1.step?.outputTokens, 500);
  assert.equal(step1.step?.reasoningTokens, 400);

  // Step 2 (final answer): reasoningTokens excluded from contextTokens, preserved in step usage.
  const step2 = ctxEvents[1]!;
  assert.equal(step2.contextTokens, 1_700);
  assert.equal(step2.step?.outputTokens, 500);
  assert.equal(step2.step?.reasoningTokens, 400);
  assert.ok(step2.breakdown);
  const {
    system,
    rules,
    tools: toolsTok,
    skills = 0,
    mcp = 0,
    conversation,
  } = step2.breakdown;

  assert.equal(system + rules + toolsTok + skills + mcp + conversation, 1_700);
});

test("a rejected action is reported to the model with the user's note", async () => {
  const {dir, model, session} = setup(
    [
      toolCallStep('write_file', {path: 'hello.txt', content: 'hi\n'}),
      textStep('OK.'),
    ],
    'reject',
  );

  await session.handle({type: 'session.message', text: 'create hello.txt'});

  assert.throws(() => readFileSync(path.join(dir, 'hello.txt')));
  const secondPrompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
  assert.match(secondPrompt, /execution-denied|rejected this action/);
  assert.match(secondPrompt, /use tabs/);
});

test('edit_file asks the model to retry when old_string is ambiguous', async () => {
  const {dir, model, session} = setup(
    [
      toolCallStep('edit_file', {
        path: 'a.txt',
        old_string: 'x',
        new_string: 'y',
      }),
      textStep('OK.'),
    ],
    'approve',
  );

  writeFileSync(path.join(dir, 'a.txt'), 'x x\n');

  await session.handle({type: 'session.message', text: 'edit'});

  assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'x x\n');
  assert.match(
    JSON.stringify(model.doStreamCalls[1]?.prompt),
    /matches 2 times/,
  );
});

test('read-only policy blocks writes without asking', async () => {
  const {dir, events, session} = setup(
    [
      toolCallStep('write_file', {path: 'hello.txt', content: 'hi'}),
      textStep('OK.'),
    ],
    'approve',
    'read-only',
  );

  await session.handle({type: 'session.message', text: 'create hello.txt'});

  assert.throws(() => readFileSync(path.join(dir, 'hello.txt')));
  assert.ok(!events.some(e => e.type === 'approval.request'));
});

test('reading outside the workspace asks first, then reaches that folder', async () => {
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-out-')));
  const file = path.join(outside, 'notes.txt');
  writeFileSync(file, 'outside notes');
  const {model, events, session} = setup(
    [
      toolCallStep('read_file', {path: file}),
      toolCallStep('read_file', {path: file}, 'call-2'),
      textStep('OK.'),
    ],
    'approve',
  );

  await session.handle({type: 'session.message', text: 'read it'});

  const asked = events.flatMap(e =>
    e.type === 'approval.request' ? [e.action] : [],
  );

  // Asked once: the second read finds the folder already allowed.
  assert.deepEqual(asked, [{kind: 'external', path: file, directory: outside}]);
  assert.match(JSON.stringify(model.doStreamCalls[2]?.prompt), /outside notes/);
});

test('a rejected outside folder stays out of reach', async () => {
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-out-')));
  const file = path.join(outside, 'notes.txt');
  writeFileSync(file, 'outside notes');
  const {model, session} = setup(
    [toolCallStep('read_file', {path: file}), textStep('OK.')],
    'reject',
  );

  await session.handle({type: 'session.message', text: 'read it'});

  const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
  assert.match(prompt, /didn't allow access/);
  assert.doesNotMatch(prompt, /outside notes/);
});

test('a steered message joins the running turn after the current calls, without starting a new turn', async () => {
  const {model, events, session} = setup(
    [toolCallStep('list_files', {}), textStep('Using tabs.')],
    'approve',
  );

  let steered = false;
  const push = events.push.bind(events);

  events.push = (...e: CoreEvent[]) => {
    for (const x of e)
      if (x.type === 'tool.started') steered = session.steer('use tabs');

    return push(...e);
  };

  await session.handle({type: 'session.message', text: 'format it'});

  assert.ok(steered);
  assert.equal(model.doStreamCalls.length, 2);
  const types = events.map(e => e.type);
  assert.equal(types.filter(t => t === 'turn.started').length, 1);
  assert.ok(types.indexOf('turn.steered') > types.indexOf('tool.finished'));
  assert.match(JSON.stringify(model.doStreamCalls[1]?.prompt), /use tabs/);
  assert.match(
    JSON.stringify(model.doStreamCalls[1]?.prompt),
    /Your next response MUST include visible text/,
  );

  const users = session.history.filter(m => m.role === 'user');
  assert.equal(users.length, 2);
  assert.ok(isSteered(users[1]!) && !isSteered(users[0]!));
  // The transcript event carries only what the user typed, without the system reminder.
  const steeredEvent = events.find(e => e.type === 'turn.steered');
  assert.equal(
    steeredEvent?.type === 'turn.steered' && steeredEvent.text,
    'use tabs',
  );

  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'completed',
  );
});

test('a steered message keeps who sent it, for the transcript to show', async () => {
  const {events, session} = setup(
    [toolCallStep('list_files', {}), textStep('Rebasing.')],
    'approve',
  );

  const intent = {kind: 'thread' as const, threadId: 't-2', title: 'Protocol'};
  const push = events.push.bind(events);

  events.push = (...e: CoreEvent[]) => {
    for (const x of e)
      if (x.type === 'tool.started') session.steer('rebase first', [], intent);

    return push(...e);
  };

  await session.handle({type: 'session.message', text: 'format it'});

  const steered = events.find(e => e.type === 'turn.steered');
  assert.deepEqual(steered?.type === 'turn.steered' && steered.intent, intent);
  assert.doesNotMatch(
    JSON.stringify(session.history),
    /Your next response MUST include visible text/,
    'app/thread-routed steers do not get the interactive user reply reminder',
  );
});

test('a turn stopped while a steered message waits leaves the message untaken', async () => {
  // A command returns its output when the turn stops it, rather than failing, so the step ends normally.
  const {events, session} = setup(
    [
      toolCallStep('run_command', {command: 'echo started; sleep 5'}),
      textStep('Using tabs.'),
    ],
    'approve',
  );

  const push = events.push.bind(events);
  let stopped = false;

  events.push = (...e: CoreEvent[]) => {
    for (const x of e)
      if (x.type === 'tool.output' && !stopped) {
        stopped = true;
        // "Send now" on a steering message: it steers, then the turn is stopped to send it as the next one.
        session.steer('use tabs');
        session.cancel();
      }

    return push(...e);
  };

  await session.handle({type: 'session.message', text: 'format it'});

  assert.ok(stopped);
  const types = events.map(e => e.type);
  assert.ok(!types.includes('turn.steered'));
  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'cancelled',
  );

  assert.ok(!session.history.some(m => isSteered(m)));
});

/** A reply with only hidden thinking: no text, no calls. */
function emptyStep(
  raw = 'MALFORMED_FUNCTION_CALL',
  stepUsage: typeof usage = usage,
  opts: {reasoning?: boolean} = {reasoning: true},
) {
  const chunks: LanguageModelV4StreamPart[] = [
    ...(opts.reasoning
      ? ([
          {type: 'reasoning-start', id: 'r'},
          {type: 'reasoning-delta', id: 'r', delta: 'Let me write the skill'},
          {type: 'reasoning-end', id: 'r'},
        ] as LanguageModelV4StreamPart[])
      : []),
    {
      type: 'finish',
      usage: stepUsage,
      finishReason: {unified: 'other', raw},
    },
  ];

  return {stream: simulateReadableStream({chunks})};
}

/** Pulls the text of the last prompt message sent to the mock model. */
function lastPromptText(call: {prompt: {role: string; content: unknown}[]}) {
  const last = call.prompt.at(-1);
  if (!last) return '';
  if (typeof last.content === 'string') return last.content;

  if (Array.isArray(last.content)) {
    return last.content
      .map(p =>
        typeof p === 'object' && p && 'text' in p
          ? String((p as {text: unknown}).text)
          : '',
      )
      .join('');
  }

  return '';
}

test('an empty reply is retried with an ephemeral steering hint and recovers when the next call answers', async () => {
  const {model, events, session} = setup(
    [emptyStep(), textStep('Done.')],
    'approve',
  );

  await session.handle({type: 'session.message', text: 'write the skill'});

  assert.equal(model.doStreamCalls.length, 2);
  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'completed',
  );

  // The retry sent an ephemeral steering hint mentioning MALFORMED_FUNCTION_CALL.
  const retryText = lastPromptText(model.doStreamCalls[1]!);
  assert.match(retryText, /MALFORMED_FUNCTION_CALL/);
  assert.match(retryText, /valid JSON arguments/i);

  // Neither the empty reply nor the steering hint was persisted in history.
  assert.deepEqual(
    session.history.map(m => m.role),
    ['user', 'assistant'],
  );
});

test('MALFORMED_FUNCTION_CALL retries up to twice with escalating steering hints and recovers on the third call', async () => {
  const {model, events, session} = setup(
    [emptyStep(), emptyStep(), textStep('Recovered on third call.')],
    'approve',
  );

  await session.handle({type: 'session.message', text: 'write the skill'});

  assert.equal(model.doStreamCalls.length, 3);
  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'completed',
  );

  const firstRetry = lastPromptText(model.doStreamCalls[1]!);
  const secondRetry = lastPromptText(model.doStreamCalls[2]!);
  assert.match(firstRetry, /MALFORMED_FUNCTION_CALL/);
  assert.match(secondRetry, /MALFORMED_FUNCTION_CALL/);
  assert.notEqual(
    firstRetry,
    secondRetry,
    'second retry hint escalates so it is not byte-identical to the first retry',
  );

  assert.deepEqual(
    session.history.map(m => m.role),
    ['user', 'assistant'],
  );
});

test('MALFORMED_FUNCTION_CALL fails after exhausting 2 retries (3 total calls)', async () => {
  const {model, events, session} = setup(
    [emptyStep(), emptyStep(), emptyStep(), textStep('never asked for')],
    'approve',
  );

  await session.handle({type: 'session.message', text: 'write the skill'});

  assert.equal(model.doStreamCalls.length, 3);
  const finished = events.at(-1);
  assert.ok(finished?.type === 'turn.finished');
  assert.equal(finished.status, 'failed');
  assert.match(
    finished.error ?? '',
    /3 times without writing anything or calling a tool \(finish reason: MALFORMED_FUNCTION_CALL\)/,
  );
});

test('silent non-malformed empty replies still fail after 1 retry (2 total calls)', async () => {
  const {model, events, session} = setup(
    [
      emptyStep('STOP', usage, {reasoning: false}),
      emptyStep('STOP', usage, {reasoning: false}),
      textStep('never asked for'),
    ],
    'approve',
  );

  await session.handle({type: 'session.message', text: 'write the skill'});

  assert.equal(model.doStreamCalls.length, 2);
  const finished = events.at(-1);
  assert.ok(finished?.type === 'turn.finished');
  assert.equal(finished.status, 'failed');
  assert.match(
    finished.error ?? '',
    /twice without writing anything or calling a tool \(finish reason: STOP\)/,
  );
});

test('thinking-only empty replies get a targeted steering hint and retry up to twice', async () => {
  const {model, events, session} = setup(
    [
      emptyStep('STOP'),
      emptyStep('STOP'),
      textStep('Recovered after thinking.'),
    ],
    'approve',
  );

  await session.handle({type: 'session.message', text: 'write the skill'});

  assert.equal(model.doStreamCalls.length, 3);
  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'completed',
  );

  assert.match(
    lastPromptText(model.doStreamCalls[1]!),
    /only contained internal thinking/i,
  );
});

test('discarded MALFORMED_FUNCTION_CALL output tokens do not falsely trigger context-full on retry', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-test-'));
  const bigDiscardUsage = {
    inputTokens: {total: 15_000, noCache: 15_000, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 6_000, text: 5_000, reasoning: 1_000},
  };

  const model = new MockLanguageModelV4({
    doStream: [
      emptyStep('MALFORMED_FUNCTION_CALL', bigDiscardUsage),
      textStep('Recovered within budget.'),
    ],
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    policy: 'ask',
    contextWindow: 20_000,
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'short prompt'});

  // Without unmeasure(), input(15_000) + discarded output(6_000) = 21_000 > 20_000 would have failed with context-full.
  assert.equal(model.doStreamCalls.length, 2);
  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'completed',
  );
});

test('steering during the final reply makes the agent answer it before the turn finishes', async () => {
  const {model, events, session} = setup(
    [textStep('Done.'), textStep('Also done.')],
    'approve',
  );

  const push = events.push.bind(events);

  events.push = (...e: CoreEvent[]) => {
    for (const x of e)
      if (x.type === 'assistant.delta' && x.text === 'Done.')
        session.steer('one more thing');

    return push(...e);
  };

  await session.handle({type: 'session.message', text: 'go'});

  assert.equal(model.doStreamCalls.length, 2);
  assert.match(
    JSON.stringify(model.doStreamCalls[1]?.prompt),
    /one more thing/,
  );

  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'completed',
  );
});

function quickSetup(
  steps: ReturnType<typeof textStep>[],
  quickReply: (message: string) => Promise<string | null>,
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-test-'));
  const model = new MockLanguageModelV4({doStream: steps});
  const events: CoreEvent[] = [];
  const session: Session = new Session({
    model,
    policy: 'yolo',
    tools,
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    quickReply: ({message}) => quickReply(message),
    onEvent: e => events.push(e),
  });

  return {model, events, session};
}

test('a message sent while a command runs is answered at once, in order, and the agent is told what was said', async () => {
  const {model, events, session} = quickSetup(
    [
      toolCallStep('run_command', {command: 'sleep 1'}),
      textStep('Friday and Monday: done.'),
    ],
    async message => `On it, adding ${message}.`,
  );

  let sent = false;
  const push = events.push.bind(events);

  events.push = (...e: CoreEvent[]) => {
    for (const x of e)
      if (x.type === 'tool.started' && !sent) {
        sent = true;
        session.steer('monday');
      }

    return push(...e);
  };

  await session.handle({type: 'session.message', text: 'friday'});

  const types = events.map(e => e.type);
  const steered = types.indexOf('turn.steered');
  // Shown with its reply while the command still runs, and only once.
  assert.ok(steered > -1 && steered < types.indexOf('tool.finished'));
  assert.equal(types[steered + 1], 'turn.replied');
  assert.equal(types.filter(t => t === 'turn.steered').length, 1);
  const replied = events.find(e => e.type === 'turn.replied');
  assert.equal(
    replied?.type === 'turn.replied' && replied.text,
    'On it, adding monday.',
  );

  const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
  assert.match(prompt, /monday/);
  assert.match(prompt, /answered at once on your behalf/);
  assert.match(prompt, /On it, adding monday/);
});

test('a message whose quick reply is skipped is shown when the agent reads it', async () => {
  const {events, session} = quickSetup(
    [toolCallStep('run_command', {command: 'sleep 0.3'}), textStep('Done.')],
    async () => null,
  );

  const push = events.push.bind(events);
  let sent = false;

  events.push = (...e: CoreEvent[]) => {
    for (const x of e)
      if (x.type === 'tool.started' && !sent) {
        sent = true;
        session.steer('also this');
      }

    return push(...e);
  };

  await session.handle({type: 'session.message', text: 'go'});

  const types = events.map(e => e.type);
  assert.ok(!types.includes('turn.replied'));
  assert.ok(types.indexOf('turn.steered') > types.indexOf('tool.finished'));
});

test('steered task messages do not trigger a quick reply before the agent reads them', async () => {
  let quickReplyCalls = 0;
  const {events, session} = quickSetup(
    [toolCallStep('run_command', {command: 'sleep 0.2'}), textStep('Done.')],
    async () => {
      quickReplyCalls++;

      return 'On it.';
    },
  );

  const push = events.push.bind(events);
  let sent = false;

  events.push = (...e: CoreEvent[]) => {
    for (const x of e)
      if (x.type === 'tool.started' && !sent) {
        sent = true;
        session.steer('queued task follow-up', [], {
          kind: 'task',
          fromId: 'bot-1',
          fromName: 'Reviewer',
        });
      }

    return push(...e);
  };

  await session.handle({type: 'session.message', text: 'go'});

  assert.equal(quickReplyCalls, 0);
  const types = events.map(e => e.type);
  assert.ok(!types.includes('turn.replied'));
  assert.ok(types.indexOf('turn.steered') > types.indexOf('tool.finished'));
});

test('steering an idle session does nothing', () => {
  const {session} = setup([], 'approve');
  assert.equal(session.steer('hello'), false);
  assert.equal(session.history.length, 0);
});

function twoFolders() {
  const base = mkdtempSync(path.join(tmpdir(), 'loop-test-'));

  for (const name of ['api', 'web']) {
    mkdirSync(path.join(base, name, 'src'), {recursive: true});
    writeFileSync(
      path.join(base, name, 'src', 'index.ts'),
      `export const name = "${name}";\n`,
    );
  }

  mkdirSync(path.join(base, 'outside'));
  const sandbox = new LocalSandbox({
    mounts: [
      {name: 'api', path: path.join(base, 'api')},
      {name: 'web', path: path.join(base, 'web')},
    ],
    isolation: 'none',
  });

  return {base, sandbox};
}

test('a multi-folder sandbox addresses files by folder name and rejects everything else', async () => {
  const {base, sandbox} = twoFolders();

  assert.match(await sandbox.readFile('web/src/index.ts'), /"web"/);
  assert.match(
    await sandbox.readFile(path.join(base, 'api/src/index.ts')),
    /"api"/,
  );

  assert.throws(
    () => sandbox.resolve('src/index.ts'),
    /must start with a workspace folder \(api\/, web\/\)/,
  );

  assert.throws(
    () => sandbox.resolve('api/../../outside'),
    /outside the workspace/,
  );

  assert.throws(
    () => sandbox.resolve('api/../outside'),
    /must start with a workspace folder/,
  );

  assert.throws(
    () => sandbox.resolve(path.join(base, 'outside')),
    /outside the workspace/,
  );

  assert.throws(() => sandbox.resolve('.'), /only holds folders/);
  assert.deepEqual(
    sandbox.locate('.').map(l => l.mount.name),
    ['api', 'web'],
  );

  await sandbox.writeFile('api/new.txt', 'hi');
  assert.equal(readFileSync(path.join(base, 'api', 'new.txt'), 'utf8'), 'hi');
  const r = await sandbox.exec('pwd', {cwd: 'web/src'});
  assert.equal(r.output.trim(), realpathSync(path.join(base, 'web', 'src')));
});

test('list_files and search prefix results with the folder name in a multi-folder sandbox', async () => {
  const {sandbox} = twoFolders();
  const ctx = {
    sandbox,
    policy: 'ask' as const,
    signal: new AbortController().signal,
    onOutput: () => {},
  };

  const listed = await tools.list_files.run({}, ctx);
  assert.deepEqual(listed.output.split('\n'), [
    'api/src/index.ts',
    'web/src/index.ts',
  ]);

  const inOne = await tools.list_files.run({path: 'web'}, ctx);
  assert.equal(inOne.output, 'src/index.ts');

  const found = await tools.search.run({pattern: 'export const'}, ctx);
  assert.deepEqual(found.output.trim().split('\n').sort(), [
    'api/src/index.ts:1:export const name = "api";',
    'web/src/index.ts:1:export const name = "web";',
  ]);
});

test('a session resumes from saved history and tells the model a cut-off call was interrupted', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-test-'));
  const model = new MockLanguageModelV4({
    doStream: [textStep('Welcome back.')],
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    id: 'thread-1',
    firstSeq: 7,
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    history: [
      {role: 'user', content: 'hello'},
      {role: 'assistant', content: [{type: 'text', text: 'Hi!'}]},
      {role: 'user', content: 'read a file'},
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'read_file',
            input: {path: 'a'},
          },
        ],
      },
    ],
    onEvent: e => events.push(e),
  });

  // The call keeps its place, answered, rather than vanishing: its side effects may have happened.
  assert.equal(session.history.length, 5);
  assert.equal(session.history[4]?.role, 'tool');
  await session.handle({type: 'session.message', text: 'are you there?'});

  const prompt = JSON.stringify(model.doStreamCalls[0]?.prompt);
  assert.match(prompt, /Hi!/);
  assert.match(prompt, /Interrupted: Boxy stopped while this call was running/);

  assert.equal(
    events[0]?.type === 'turn.started' && events[0].text,
    'are you there?',
  );

  assert.deepEqual(
    events.map(e => [e.sessionId, e.seq]),
    events.map((_, i) => ['thread-1', 7 + i]),
  );

  assert.equal(session.history.length, 7);
});

test('command policy', () => {
  assert.equal(decideExec('ask', 'git status'), 'allow');
  assert.equal(decideExec('ask', 'ls -la'), 'allow');
  assert.equal(decideExec('ask', 'ls; rm -rf ~'), 'ask');
  assert.equal(decideExec('ask', 'npm test'), 'ask');
  assert.equal(decideExec('auto', 'npm test'), 'allow');
  assert.equal(decideExec('auto', 'git push origin main'), 'ask');
  assert.equal(decideExec('auto', 'sudo rm file'), 'ask');
  assert.equal(decideExec('read-only', 'npm install'), 'deny');
  assert.equal(decideExec('read-only', 'git diff'), 'allow');
  assert.equal(decideExec('yolo', 'git push origin main'), 'allow');
  assert.equal(decideExec('yolo', 'sudo rm file'), 'allow');
});

test("commands the agent runs don't see model API keys", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-env-'));
  process.env.LOOP_TEST_API_KEY = 'sk-secret';
  process.env.LOOP_TEST_OTHER = 'visible';

  try {
    const sandbox = new LocalSandbox({root: dir, isolation: 'none'});
    const result = await sandbox.exec(
      'echo "[$LOOP_TEST_API_KEY][$LOOP_TEST_OTHER]"',
    );

    assert.equal(result.output.trim(), '[][visible]');
  } finally {
    delete process.env.LOOP_TEST_API_KEY;
    delete process.env.LOOP_TEST_OTHER;
  }
});
