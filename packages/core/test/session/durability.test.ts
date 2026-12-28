import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import type {ModelMessage} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  defineTool,
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {
  applyCheckpoint,
  type Checkpoint,
  closeUnansweredCalls,
  Session,
  type Tool,
  tools as builtinTools,
} from '../../src/index.ts';
import {callsStep, tempSandbox, textStep} from '../helpers.ts';

test("checkpoints after every step rebuild exactly the session's history", async () => {
  const {dir, sandbox} = tempSandbox();
  writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
  writeFileSync(path.join(dir, 'b.txt'), 'beta\n');
  const checkpoints: Checkpoint[] = [];
  const session = new Session({
    tools: builtinTools,
    model: new MockLanguageModelV4({
      doStream: [
        callsStep(
          ['read_file', {path: 'a.txt'}, 'c1'],
          ['read_file', {path: 'b.txt'}, 'c2'],
        ),
        textStep('Both read.'),
      ],
    }),
    sandbox,
    onEvent: () => {},
    onCheckpoint: c => checkpoints.push(structuredClone(c)),
  });

  await session.handle({type: 'session.message', text: 'read both'});

  // The user's message, again with the context added, the reply with calls, the coalesced parallel batch results,
  // the step's results, the final reply.
  assert.equal(checkpoints.length, 6);
  assert.deepEqual(
    checkpoints.map(c => c.pending.length),
    [0, 0, 0, 2, 0, 0],
  );

  assert.deepEqual(
    checkpoints.slice(0, 2).map(c => c.at),
    [0, 0],
  );

  const rebuilt: ModelMessage[] = [];
  for (const c of checkpoints) applyCheckpoint(rebuilt, c);
  assert.deepEqual(rebuilt, session.history);
});

test('calls to concurrent tools in one reply run at the same time', async () => {
  const {sandbox} = tempSandbox();
  let running = 0;
  let most = 0;
  const wait: Tool = toolFromDef(
    defineTool({
      description: 'waits',
      concurrent: true,
      schema: z.object({}),
      async run() {
        running++;
        most = Math.max(most, running);
        await new Promise(r => setTimeout(r, 20));
        running--;

        return ok('done', 'waited');
      },
    }),
  );

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        callsStep(['wait', {}, 'c1'], ['wait', {}, 'c2'], ['wait', {}, 'c3']),
        textStep('ok'),
      ],
    }),
    sandbox,
    loadTools: async () => ({tools: {wait}}),
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'go'});

  assert.equal(most, 3);
  // Results still reach the model in the order it made the calls.
  const results = session.history.at(-2);
  assert.equal(results?.role, 'tool');
  assert.deepEqual(
    results?.role === 'tool' &&
      results.content.map(p => p.type === 'tool-result' && p.toolCallId),
    ['c1', 'c2', 'c3'],
  );
});

test('a turn stopped before the agent does anything is taken back, unless the app wrote its message', async () => {
  const {sandbox} = tempSandbox();
  const events: CoreEvent[] = [];
  const checkpoints: Checkpoint[] = [];
  const session: Session = new Session({
    model: new MockLanguageModelV4({
      doStream: [textStep('never seen'), textStep('never seen')],
    }),
    sandbox,
    // The user stops while the tools are still loading, before the model has been called.
    loadTools: async () => {
      session.cancel();

      return {tools: {}};
    },
    onEvent: e => events.push(e),
    onCheckpoint: c => checkpoints.push(c),
  });

  await session.handle({type: 'session.message', text: 'go'});

  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'cancelled',
  );

  assert.equal(finished?.type === 'turn.finished' && finished.withdrawn, true);
  assert.equal(session.history.length, 0);
  // The last checkpoint takes the message back out of the saved history too.
  assert.deepEqual(checkpoints.at(-1), {at: 0, messages: [], pending: []});

  session.reloadTools(); // so the next turn loads them again, and is stopped the same way
  await session.handle({
    type: 'session.message',
    text: 'carry on',
    intent: {kind: 'resume'},
  });

  const resumed = events.at(-1);
  assert.equal(
    resumed?.type === 'turn.finished' && resumed.withdrawn,
    undefined,
  );

  assert.equal(session.history.length, 1);
});

test('a cancelled turn keeps finished results and tells the model which calls were cut off', async () => {
  const {sandbox} = tempSandbox();
  const hang: Tool = toolFromDef(
    defineTool({
      description: 'hangs until cancelled',
      schema: z.object({}),
      run: (_input, ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );

          session.cancel();
        }),
    }),
  );

  const events: CoreEvent[] = [];
  const session: Session = new Session({
    tools: builtinTools,
    model: new MockLanguageModelV4({
      doStream: [callsStep(['list_files', {}, 'c1'], ['hang', {}, 'c2'])],
    }),
    sandbox,
    loadTools: async () => ({tools: {hang}}),
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'go'});

  const finished = events.at(-1);
  assert.equal(
    finished?.type === 'turn.finished' && finished.status,
    'cancelled',
  );

  const results = session.history.at(-1);
  assert.equal(results?.role, 'tool');
  const parts = results?.role === 'tool' ? results.content : [];
  assert.deepEqual(
    parts.map(p => p.type === 'tool-result' && p.toolCallId),
    ['c1', 'c2'],
  );

  assert.match(
    JSON.stringify(parts[1]),
    /Cancelled: the user stopped the agent/,
  );
});

test('closing unanswered calls adds to the tool message already there, and an interrupted subagent can be resumed', () => {
  const history: ModelMessage[] = [
    {role: 'user', content: 'go'},
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'read_file',
          input: {path: 'a'},
        },
        {
          type: 'tool-call',
          toolCallId: 'c2',
          toolName: 'spawn_agent',
          input: {task: 'look'},
        },
        {
          type: 'tool-call',
          toolCallId: 'c3',
          toolName: 'run_command',
          input: {command: 'make'},
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'read_file',
          output: {type: 'text', value: 'a'},
        },
      ],
    },
  ];

  const changed = closeUnansweredCalls(history, c =>
    c.toolCallId === 'c3' ? 'not-run' : 'interrupted',
  );

  assert.equal(changed, 2);
  assert.equal(history.length, 3);
  const text = JSON.stringify(history[2]);
  assert.match(text, /call spawn_agent with resume: \\"c2\\"/);
  assert.match(text, /Not run: Boxy stopped before this call ran/);
  assert.equal(
    closeUnansweredCalls(history, () => 'interrupted'),
    -1,
  );
});
