import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';
import type {CoreEvent} from '@n8n-werk/protocol';
import {APICallError, type ModelMessage, simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {historyTool} from '../../src/control/capabilities/history-tool.ts';
import {
  defineTool,
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {builtinTools} from '../../src/control/capabilities/tools/registry.ts';
import {Jobs} from '../../src/execution/jobs.ts';
import {
  latestObservation,
  MEMORY_EVENT,
  type MemoryEvent,
  memoryLimits,
  modelHarnessFor,
  ROLE,
  Session,
  type Tool,
} from '../../src/index.ts';
import {
  modelView,
  OBSERVER_SYSTEM,
  observe,
  parseOutput,
  REFLECTOR_SYSTEM,
  touchedFiles,
  withObservation,
} from '../../src/intelligence/memory/index.ts';
import {withResume} from '../../src/intelligence/memory/marks.ts';
import {formatTranscript} from '../../src/intelligence/memory/transcript.ts';
import {
  callChunks,
  callsStep,
  tempSandbox,
  textChunks,
  textStep,
  usage,
} from '../helpers.ts';

/** A streamed model reply of `text`, counted as `tokens` output tokens unless `outputTokens` says otherwise. */
const reply = (
  text: string,
  tokens = 5,
  outputTokens: {
    total: number;
    text: number | undefined;
    reasoning: number | undefined;
  } = {total: tokens, text: tokens, reasoning: 0},
) => ({
  stream: simulateReadableStream({
    chunks: textChunks(text).map(c =>
      c.type === 'finish' ? {...c, usage: {...usage, outputTokens}} : c,
    ),
  }),
});

type Reply = string | {text: string; tokens: number};

/** An Observer/Reflector model that answers with `replies` in turn and keeps what it was asked. */
function memoryModel(...replies: Reply[]) {
  const calls: LanguageModelV4CallOptions[] = [];
  const model = new MockLanguageModelV4({
    doStream: async options => {
      calls.push(options);
      const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;

      return typeof r === 'string' ? reply(r) : reply(r.text, r.tokens);
    },
  });

  return {model, calls};
}

const systemOf = (o: LanguageModelV4CallOptions) => {
  const s = o.prompt.find(m => m.role === ROLE.system);

  return s?.role === ROLE.system ? s.content : '';
};

const userOf = (o: LanguageModelV4CallOptions) =>
  JSON.stringify(o.prompt.filter(m => m.role === ROLE.user));

const textOf = (prompt: LanguageModelV4Prompt) =>
  JSON.stringify(prompt.filter(m => m.role !== ROLE.system));

test('one-shot skips only the requested turn’s final observation', async () => {
  const {sandbox} = tempSandbox();
  const observer = memoryModel('<observations>Second turn.</observations>');
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [textStep('First.'), textStep('Second.')],
    }),
    contextWindow: 1_000_000,
    memory: {
      model: {model: observer.model},
      observeAtShare: 0,
      observeNewShare: 0,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.handle(
    {type: 'session.message', text: 'go'},
    {observeOnFinish: false},
  );

  await session.settled();
  assert.equal(observer.calls.length, 0);
  await session.handle({type: 'session.message', text: 'continue'});
  await session.settled();
  assert.equal(observer.calls.length, 1);
});

test('one-shot keeps mid-turn compaction enabled while skipping the final observation', async () => {
  const {dir, sandbox} = tempSandbox();
  writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
  const observer = memoryModel(
    '<observations>Mid-turn summary: read a.txt.</observations>',
  );

  const events: CoreEvent[] = [];
  const prompts: LanguageModelV4Prompt[] = [];
  let step = 0;

  const model = new MockLanguageModelV4({
    doStream: async options => {
      prompts.push(options.prompt);
      step++;

      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: callChunks(['read_file', {path: 'a.txt'}, 'c1']).map(c =>
              c.type === 'finish'
                ? {
                    ...c,
                    usage: {
                      ...usage,
                      inputTokens: {
                        total: 8_500,
                        noCache: 8_500,
                        cacheRead: 0,
                        cacheWrite: 0,
                      },
                    },
                  }
                : c,
            ),
          }),
        };
      }

      return reply('Done after mid-turn compaction.');
    },
  });

  const session = new Session({
    model,
    contextWindow: 10_000,
    memory: {
      model: {model: observer.model},
      observeAtShare: 0,
      observeNewShare: 0,
      observeMidTurnAtShare: 0.6,
      waitAtShare: 0.8,
    },
    sandbox,
    onEvent: e => events.push(e),
  });

  await session.handle(
    {type: 'session.message', text: 'read a.txt'},
    {observeOnFinish: false},
  );

  await session.settled();
  assert.equal(observer.calls.length, 1);
  assert.ok(
    events.some(
      e => e.type === 'memory.updated' && e.phase === 'resumed' && e.midTurn,
    ),
  );

  assert.match(textOf(prompts[1]!), /Mid-turn summary: read a\.txt/);
});

for (const outcome of ['failed', 'cancelled'] as const)
  test(`one-shot stops waiting for an in-flight observation: ${outcome}`, async () => {
    const {dir, sandbox} = tempSandbox();
    writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');

    let releaseObserver!: () => void;
    let observerStarted!: () => void;
    const started = new Promise<void>(r => {
      observerStarted = r;
    });

    const slowObserver = new MockLanguageModelV4({
      doStream: async () => {
        observerStarted();
        await new Promise<void>(r => {
          releaseObserver = r;
        });

        return reply('<observations>Late.</observations>');
      },
    });

    let step = 0;
    const turnModel = new MockLanguageModelV4({
      doStream: async () => {
        step++;

        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: callChunks(['read_file', {path: 'a.txt'}, 'c1']).map(c =>
                c.type === 'finish'
                  ? {
                      ...c,
                      usage: {
                        ...usage,
                        inputTokens: {
                          total: 6_500,
                          noCache: 6_500,
                          cacheRead: 0,
                          cacheWrite: 0,
                        },
                      },
                    }
                  : c,
              ),
            }),
          };
        }

        await started;
        if (outcome === 'cancelled')
          return {
            stream: simulateReadableStream({
              chunks: textChunks('Done.'),
              initialDelayInMs: null,
              chunkDelayInMs: null,
            }),
          };
        throw new Error('provider boom');
      },
    });

    const events: CoreEvent[] = [];
    const session = new Session({
      model: turnModel,
      contextWindow: 10_000,
      memory: {
        model: {model: slowObserver},
        observeMidTurnAtShare: 0.6,
        waitAtShare: 0.8,
      },
      sandbox,
      onEvent: e => {
        events.push(e);

        if (
          outcome === 'cancelled' &&
          e.type === 'assistant.delta' &&
          e.text === 'Done.'
        ) {
          // Let the final reply drain into finish() before cancelling the observer wait.
          setImmediate(() => {
            session.cancel();
            setImmediate(releaseObserver);
          });
        }
      },
    });

    try {
      await session.handle(
        {type: 'session.message', text: 'go'},
        {observeOnFinish: false},
      );

      const finished = events.find(e => e.type === 'turn.finished');
      assert.equal(
        finished?.type === 'turn.finished' && finished.status,
        outcome,
      );
    } finally {
      releaseObserver?.();
      await session.settled();
    }
  });

test('the Observer turns each turn into observations, and a turn after the cache expired resumes from them', async () => {
  const {dir, sandbox} = tempSandbox();
  writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
  const events: MemoryEvent[] = [];
  const observer = memoryModel(
    '<observations>\nDate: Oct 25, 2026\n* 🔴 (10:00) User asked to read a.txt\n  * -> it says alpha\n</observations>\n<current-task>\n- Primary: report what a.txt says\n</current-task>',
    '<observations>\n* 🔴 (10:20) User asked whether a.txt still says alpha\n</observations>',
  );

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep(['read_file', {path: 'a.txt'}, 'c1']),
      textStep('Read it.'),
      callsStep(['read_history', {toolCallId: 'c1'}, 'c2']),
      textStep('Still alpha.'),
    ],
  });

  const session = new Session({
    model,
    // A cache that has always expired by the next turn, and no size too small, so every turn after an observation
    // resumes from it.
    contextWindow: 1_000_000,
    memory: {
      model: {model: observer.model},
      cacheTtlMs: -1,
      observeAtShare: 0,
      observeNewShare: 0,
    },
    onMemory: e => events.push(e),
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'read a.txt'});
  await session.settled();

  // The Observer is its own call, with its own prompt, reading a dated transcript of the turn.
  const first = observer.calls[0]!;
  assert.equal(systemOf(first), OBSERVER_SYSTEM);
  assert.match(userOf(first), /New Message History to Observe/);
  assert.match(userOf(first), /Date: /);
  assert.match(userOf(first), /read a\.txt/);
  assert.match(userOf(first), /Result of read_file \(c1\)[^"]*alpha/);
  assert.doesNotMatch(userOf(first), /Previous Observations/);
  const found = latestObservation(session.history);
  assert.equal(found?.observation.covers, session.history.length);
  assert.match(found?.observation.observations ?? '', /it says alpha/);
  assert.match(found?.observation.currentTask ?? '', /report what a\.txt says/);
  assert.deepEqual(Object.keys(found?.observation.files ?? {}), ['a.txt']);

  writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  await session.handle({type: 'session.message', text: 'is it still alpha?'});

  // Resumed: one user message carrying the observations, the current task and the full context; not the earlier turn.
  const resumed = model.doStreamCalls[2]!.prompt.filter(
    m => m.role !== 'system',
  );

  assert.equal(resumed.length, 1);
  assert.match(textOf(resumed), /<observations>[^"]*it says alpha/);
  assert.match(textOf(resumed), /<current-task>/);
  assert.match(
    textOf(resumed),
    /changed since the observations were written[^"]*a\.txt/,
  );

  assert.doesNotMatch(textOf(resumed), /"toolCallId":"c1"/);
  // The history itself is whole, and read_history gives back what the observations left out.
  assert.match(JSON.stringify(session.history), /"toolCallId":"c1"/);
  assert.match(
    textOf(model.doStreamCalls[3]!.prompt),
    /Result of read_file \(c1\)[^"]*alpha/,
  );

  // Later calls in the resumed turn keep the same prefix, so it stays cached.
  assert.deepEqual(
    model.doStreamCalls[3]!.prompt.slice(0, 2),
    model.doStreamCalls[2]!.prompt.slice(0, 2),
  );

  await session.settled();
  // The next observation reads the log so far and only what's new, and appends to the log.
  const second = observer.calls[1]!;
  assert.match(userOf(second), /Previous Observations[^"]*it says alpha/);
  assert.match(userOf(second), /is it still alpha/);
  assert.doesNotMatch(userOf(second), /Read it\./);
  const log = latestObservation(session.history)?.observation;
  assert.match(log?.observations ?? '', /it says alpha[\s\S]*still says alpha/);
  // A newer Observer reply without a current task keeps the last one.
  assert.match(log?.currentTask ?? '', /report what a\.txt says/);
  assert.deepEqual(
    events.map(e => e.type),
    [MEMORY_EVENT.observed, MEMORY_EVENT.resumed, MEMORY_EVENT.observed],
  );
});

test("the Reflector rewrites the log once it takes more than 15% of the model's context window", async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    {
      text: '<observations>\n* 🔴 (10:00) a long, detailed observation of everything\n</observations>',
      tokens: 70_000,
    },
    {
      text: '<observations>\n* 🔴 User asked things\n</observations>',
      tokens: 10,
    },
  );

  const session = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Hi.')]}),
    // 15% of 100K tokens: the 70K-token log is over.
    contextWindow: 100_000,
    memory: {model: {model: memory.model}, observeAtShare: 0},
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});
  await session.settled();
  assert.equal(systemOf(memory.calls[1]!), REFLECTOR_SYSTEM);
  assert.match(userOf(memory.calls[1]!), /a long, detailed observation/);
  const log = latestObservation(session.history)?.observation;
  assert.equal(log?.observations, '* 🔴 User asked things');
  assert.equal(log?.tokens, 10);
});

test("a log within 15% of the context window isn't reflected", async () => {
  for (const contextWindow of [200_000]) {
    const {sandbox} = tempSandbox();
    const memory = memoryModel({
      text: '<observations>\n* 🔴 a\n</observations>',
      tokens: 25_000,
    });

    const session = new Session({
      model: new MockLanguageModelV4({doStream: [textStep('Hi.')]}),
      ...(contextWindow && {contextWindow}),
      memory: {model: {model: memory.model}, observeAtShare: 0},
      sandbox,
      onEvent: () => {},
    });

    await session.handle({type: 'session.message', text: 'hello'});
    await session.settled();
    assert.equal(memory.calls.length, 1);
  }
});

test("after the first observation, a turn observes again only once what's new takes 10% of the window", async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel('<observations>\n* 🔴 notes\n</observations>');
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [textStep('One.'), textStep('Two.'), textStep('Three.')],
    }),
    // 10% of 10K: about 1K tokens, or 3.5K characters, of new messages.
    contextWindow: 10_000,
    memory: {model: {model: memory.model}, observeAtShare: 0},
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'first'});
  await session.settled();
  assert.equal(memory.calls.length, 1);
  await session.handle({
    type: 'session.message',
    text: 'a short second message',
  });

  await session.settled();
  assert.equal(memory.calls.length, 1);
  await session.handle({type: 'session.message', text: 'x'.repeat(10_000)});
  await session.settled();
  assert.equal(memory.calls.length, 2);
  // The second observation covers both turns since the first.
  assert.match(userOf(memory.calls[1]!), /a short second message/);
});

test('a turn within 5 minutes of the last call keeps the whole history', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel('<observations>\n* 🔴 notes\n</observations>');
  const model = new MockLanguageModelV4({
    doStream: [textStep('One.'), textStep('Two.')],
  });

  const session = new Session({
    model,
    contextWindow: 1_000_000,
    memory: {model: {model: memory.model}, observeAtShare: 0},
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'first'});
  await session.settled();
  await session.handle({type: 'session.message', text: 'second'});
  const second = model.doStreamCalls[1]!.prompt.filter(
    m => m.role !== 'system',
  );

  assert.doesNotMatch(textOf(second), /<observations>/);
  assert.match(textOf(second), /first/);
  await session.settled();
});

test('after the cache expired, a conversation under 20% of the window is sent whole, not resumed', async () => {
  for (const [contextWindow, resumed] of [
    [1_000_000, false],
    // About 5K tokens of message: over 20% of this one.
    [20_000, true],
  ] as const) {
    const {sandbox} = tempSandbox();
    const memory = memoryModel(
      '<observations>\n* 🔴 notes\n</observations>',
      '<observations>\n* 🔴 more\n</observations>',
    );

    const model = new MockLanguageModelV4({
      doStream: [textStep('One.'), textStep('Two.')],
    });

    const session = new Session({
      model,
      contextWindow,
      memory: {model: {model: memory.model}, cacheTtlMs: -1},
      sandbox,
      onEvent: () => {},
    });

    await session.handle({
      type: 'session.message',
      text: `first ${'x'.repeat(20_000)}`,
    });

    await session.settled();
    await session.handle({type: 'session.message', text: 'second'});
    await session.settled();
    const second = textOf(model.doStreamCalls[1]!.prompt);
    assert.equal(
      /<observations>/.test(second),
      resumed,
      `window ${contextWindow}`,
    );
  }
});

test('a resume waits for the observation still being written, rather than use the one before', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 old log\n</observations>',
    '<observations>\n* 🔴 new log\n</observations>',
  );

  const model = new MockLanguageModelV4({
    doStream: [textStep('One.'), textStep('Two.'), textStep('Three.')],
  });

  const session = new Session({
    model,
    contextWindow: 1_000_000,
    memory: {
      model: {model: memory.model},
      cacheTtlMs: -1,
      observeAtShare: 0,
      observeNewShare: 0,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'first'});
  await session.settled();
  await session.handle({type: 'session.message', text: 'second'});
  // No settled(): the second observation is still being written as the third turn starts.
  await session.handle({type: 'session.message', text: 'third'});
  assert.match(textOf(model.doStreamCalls[2]!.prompt), /new log/);
  await session.settled();
});

/** A user message of about 100K tokens, too big for a 50K window. */
const HUGE = `please read this: ${'x'.repeat(400_000)}`;

test('a history over the context window continues from observations, even while the cache is warm', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 User pasted a huge text\n</observations>',
  );

  const first = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Got it.')]}),
    memory: {model: {model: memory.model}},
    sandbox,
    onEvent: () => {},
  });

  await first.handle({type: 'session.message', text: HUGE});
  await first.settled();

  // The user lowers the window: the thread's session is rebuilt with it.
  const events: CoreEvent[] = [];
  const model = new MockLanguageModelV4({doStream: [textStep('Sure.')]});
  const session = new Session({
    model,
    history: [...first.history],
    contextWindow: 50_000,
    memory: {model: {model: memory.model}},
    sandbox,
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'what next?'});
  await session.settled();

  const sent = textOf(model.doStreamCalls[0]!.prompt);
  assert.match(sent, /<observations>[^"]*huge text/);
  assert.doesNotMatch(sent, /xxxx/);
  assert.ok(
    events.some(
      e =>
        e.type === 'memory.updated' &&
        e.phase === 'resumed' &&
        e.reason === 'limit',
    ),
  );

  assert.ok(
    events.some(e => e.type === 'turn.finished' && e.status === 'completed'),
  );
});

/** A text reply to a request the provider measured at `inputTokens`. */
const measuredStep = (text: string, inputTokens: number) => ({
  stream: simulateReadableStream({
    chunks: textChunks(text).map(c =>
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

test('a history past 60% of the window starts the next turn from observations, even while the cache is warm', async () => {
  for (const [measured, resumed] of [
    // 70% of the window: the turn would be told to observe at its first step.
    [35_000, true],
    // 30%: worth observing, but sent whole while the cache is warm.
    [15_000, false],
  ] as const) {
    const {sandbox} = tempSandbox();
    const memory = memoryModel(
      '<observations>\n* 🔴 User pasted a long text\n</observations>',
    );

    const events: CoreEvent[] = [];
    const model = new MockLanguageModelV4({
      doStream: [measuredStep('Got it.', measured), textStep('Sure.')],
    });

    const session = new Session({
      model,
      contextWindow: 50_000,
      memory: {model: {model: memory.model}},
      sandbox,
      onEvent: e => events.push(e),
    });

    await session.handle({
      type: 'session.message',
      text: `please read this: ${'x'.repeat(measured * 4)}`,
    });

    await session.settled();
    assert.ok(latestObservation(session.history), `${measured}: observed`);

    await session.handle({type: 'session.message', text: 'what next?'});
    await session.settled();

    const sent = textOf(model.doStreamCalls[1]!.prompt);
    assert.equal(
      /<observations>[^"]*long text/.test(sent),
      resumed,
      `${measured}`,
    );

    assert.equal(/xxxx/.test(sent), !resumed, `${measured}`);
    assert.equal(
      events.some(
        e =>
          e.type === 'memory.updated' &&
          e.phase === 'resumed' &&
          e.reason === 'limit',
      ),
      resumed,
    );
  }
});

test("a history over the context window with no observations yet is condensed before the turn's first call", async () => {
  const {sandbox} = tempSandbox();
  const first = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Got it.')]}),
    memory: false,
    sandbox,
    onEvent: () => {},
  });

  await first.handle({type: 'session.message', text: HUGE});

  const memory = memoryModel(
    '<observations>\n* 🔴 User pasted a huge text\n</observations>',
  );

  const phases: string[] = [];
  const model = new MockLanguageModelV4({doStream: [textStep('Continuing.')]});
  const session = new Session({
    model,
    history: [...first.history],
    contextWindow: 50_000,
    // Never observed after a turn: past 100% of the window, only a full one is.
    memory: {model: {model: memory.model}, observeAtShare: 1},
    sandbox,
    onEvent: e => e.type === 'memory.updated' && phases.push(e.phase),
  });

  const result = await session.run('continue');

  assert.equal(result.status, 'completed');
  assert.deepEqual(phases, ['observing', 'observed', 'resumed']);
  // The observation covers the earlier turn, not the message that continues.
  assert.doesNotMatch(userOf(memory.calls[0]!), /continue"/);
  assert.match(
    textOf(model.doStreamCalls[0]!.prompt),
    /<observations>[^"]*huge text/,
  );

  assert.doesNotMatch(textOf(model.doStreamCalls[0]!.prompt), /xxxx/);
});

test("a request over the context window isn't sent: the turn stops as context-full, and observations are written", async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 User pasted a huge text\n</observations>',
  );

  const events: CoreEvent[] = [];
  const model = new MockLanguageModelV4({doStream: [textStep('unused')]});
  const session = new Session({
    model,
    contextWindow: 50_000,
    // Too short to observe normally; a full window is observed anyway, so the next turn can continue.
    // Never observed after a turn: past 100% of the window, only a full one is.
    memory: {model: {model: memory.model}, observeAtShare: 1},
    sandbox,
    onEvent: e => events.push(e),
  });

  const result = await session.run(HUGE);
  await session.settled();

  assert.equal(model.doStreamCalls.length, 0);
  assert.equal(result.status, 'context-full');
  assert.match(
    result.error ?? '',
    /needs about \d+ tokens, and the window is 50000/,
  );

  assert.equal(memory.calls.length, 1);
  assert.ok(latestObservation(session.history));
});

/** Tools for a long turn: `dump` returns `size` characters, `ping` takes a moment. */
function longTurnTools(size: number): Record<string, Tool> {
  return {
    dump: toolFromDef(
      defineTool({
        description: 'dumps',
        schema: z.object({}),
        run: async () => ({
          ...ok('y'.repeat(size), 'dumped'),
          meta: {spill: {maxChars: size}},
        }),
      }),
    ),
    ping: toolFromDef(
      defineTool({
        description: 'pings',
        schema: z.object({}),
        run: async () => {
          await new Promise(r => setTimeout(r, 30));

          return ok('pong', 'pinged');
        },
      }),
    ),
  };
}

test('a turn nearly filling the window waits for observations of its steps and continues from them', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 Agent dumped the build log; it ends in yes\n</observations>',
  );

  const events: CoreEvent[] = [];
  const model = new MockLanguageModelV4({
    doStream: [
      callsStep(['dump', {}, 'c1']),
      callsStep(['ping', {}, 'c2']),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    // About 48K tokens of output in a 50K window: past the 90% where the turn waits.
    tools: longTurnTools(192_000),
    contextWindow: 50_000,
    // Never observed after a turn: past 100% of the window, only a full one is.
    memory: {model: {model: memory.model}, observeAtShare: 1},
    sandbox,
    onEvent: e => events.push(e),
  });

  const result = await session.run('do the big thing');
  await session.settled();

  assert.equal(result.status, 'completed');
  // The Observer read the turn so far: the request and the dump.
  assert.match(
    userOf(memory.calls[0]!),
    /do the big thing[\s\S]*Result of dump \(c1\)/,
  );

  const second = textOf(model.doStreamCalls[1]!.prompt);
  assert.match(second, /<observations>[^"]*build log/);
  assert.match(second, /partway through the user's request/);
  assert.match(second, /do the big thing/);
  assert.doesNotMatch(second, /yyyy/);
  assert.doesNotMatch(second, /"toolCallId":"c1"/);
  // Later calls keep the same prefix and add the steps since.
  const third = model.doStreamCalls[2]!.prompt;
  assert.deepEqual(
    third.slice(0, 2),
    model.doStreamCalls[1]!.prompt.slice(0, 2),
  );

  assert.match(textOf(third), /"toolCallId":"c2"/);
  // The history is whole.
  assert.match(JSON.stringify(session.history), /yyyy/);
  assert.ok(
    events.some(
      e => e.type === 'memory.updated' && e.phase === 'resumed' && e.midTurn,
    ),
  );
});

test('past 60% of the window a turn observes in the background without busting cache until waitAtShare', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 Agent dumped the build log\n</observations>',
  );

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep(['dump', {}, 'c1']),
      callsStep(['ping', {}, 'c2']),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    // About 35K tokens of output in a 50K window: past 60%, short of 90%.
    tools: longTurnTools(140_000),
    contextWindow: 50_000,
    // Never observed after a turn: past 100% of the window, only a full one is. The band under test is 60% to 90%.
    memory: {model: {model: memory.model}, observeAtShare: 1, waitAtShare: 0.9},
    sandbox,
    onEvent: () => {},
  });

  await session.run('do the big thing');
  await session.settled();

  // The call right after the dump didn't wait: it still had everything.
  assert.match(textOf(model.doStreamCalls[1]!.prompt), /yyyy/);
  // Because the turn stayed under waitAtShare, the third call keeps the cached prefix instead of busting cache,
  // while the background observation is already written and ready if the turn later hits waitAtShare.
  const third = textOf(model.doStreamCalls[2]!.prompt);
  assert.match(third, /yyyy/);
  assert.doesNotMatch(third, /<observations>/);
  assert.match(third, /"toolCallId":"c2"/);
  assert.equal(latestObservation(session.history)?.observation.covers, 3);
});

test('between observeMidTurnAtShare and waitAtShare, background mid-turn observation waits for observeNewShare before re-running', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 Agent dumped the build log\n</observations>',
  );

  const measuredCall = (
    inputTokens: number,
    call: [string, Record<string, unknown>, string],
  ) => ({
    stream: simulateReadableStream({
      chunks: callChunks(call).map(c =>
        c.type === 'finish'
          ? {
              ...c,
              usage: {
                ...usage,
                inputTokens: {...usage.inputTokens, total: inputTokens},
              },
            }
          : c,
      ),
    }),
  });

  // Small steps after the initial dump stay in the 60%-90% band while adding well under
  // observeNewShare (10% of 50K = 5K tokens), so only the initial background observation should run.
  const model = new MockLanguageModelV4({
    doStream: [
      measuredCall(1_000, ['dump', {}, 'c1']),
      measuredCall(35_000, ['ping', {}, 'c2']),
      measuredCall(36_000, ['ping', {}, 'c3']),
      measuredCall(37_000, ['ping', {}, 'c4']),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    tools: longTurnTools(140_000),
    contextWindow: 50_000,
    memory: {model: {model: memory.model}, observeAtShare: 1, waitAtShare: 0.9},
    sandbox,
    onEvent: () => {},
  });

  await session.run('do the big thing');
  await session.settled();

  assert.equal(memory.calls.length, 1);
  assert.equal(latestObservation(session.history)?.observation.covers, 3);
});

test('mid-turn compaction keeps recent steps verbatim when a tail fits within the keep budget', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 Agent read the first two files\n</observations>',
  );

  // Each chunk returns ~12K tokens (42K chars) in a 50K window, and `small` returns ~3K tokens (10.5K chars).
  // `measuredCallsStep` reports the real cumulative input tokens so `budget.windowShare()` tracks the turn's growth
  // (MockLanguageModelV4's default `usage` reports 10 input tokens, which would otherwise reset `contextTokens`).
  const measuredCalls = (
    inputTokens: number,
    call: [string, Record<string, unknown>, string],
  ) => ({
    stream: simulateReadableStream({
      chunks: callChunks(call).map(c =>
        c.type === 'finish'
          ? {
              ...c,
              usage: {
                ...usage,
                inputTokens: {...usage.inputTokens, total: inputTokens},
              },
            }
          : c,
      ),
    }),
  });

  const tools: Record<string, Tool> = {
    chunk: toolFromDef(
      defineTool({
        description: 'returns a big chunk',
        schema: z.object({label: z.string()}),
        run: async ({label}) => ok(`${label}:${'x'.repeat(42_000)}`, label),
      }),
    ),
    small: toolFromDef(
      defineTool({
        description: 'returns a small file',
        schema: z.object({label: z.string()}),
        run: async ({label}) => ok(`${label}:${'z'.repeat(10_500)}`, label),
      }),
    ),
    ping: longTurnTools(0).ping!,
  };

  // Before c4's result: step 0 (~1K), step 1 (+12K = 13K), step 2 (+12K = 25K), step 3 (+3K = 28K -> 56%, <60%).
  // After c4's result (+3K = 31K -> 62%, >=60% and <90%), mid-turn compaction starts in the background.
  // The tail c3 + c4 (~6K tokens) fits within the 15% keep budget (7.5K tokens), and c1 + c2 (~24K) exceeds the 20%
  // minimum cover (10K), so the observation covers only up to c2 and c3 + c4 remain verbatim across the resume.
  const model = new MockLanguageModelV4({
    doStream: [
      measuredCalls(1_000, ['chunk', {label: 'FIRST'}, 'c1']),
      measuredCalls(13_000, ['chunk', {label: 'SECOND'}, 'c2']),
      measuredCalls(25_000, ['small', {label: 'RECENT_A'}, 'c3']),
      measuredCalls(28_000, ['small', {label: 'RECENT_B'}, 'c4']),
      measuredCalls(33_000, ['ping', {}, 'c5']),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    tools,
    contextWindow: 50_000,
    memory: {
      model: {model: memory.model},
      observeAtShare: 1,
      waitAtShare: 0.65,
    },
    sandbox,
    onEvent: () => {},
  });

  const result = await session.run('read and edit');
  await session.settled();

  assert.equal(result.status, 'completed');
  // The Observer only read up to c2, leaving c3 and c4 out of the observation.
  const observed = userOf(memory.calls[0]!);
  assert.match(observed, /FIRST/);
  assert.match(observed, /SECOND/);
  assert.doesNotMatch(observed, /RECENT_A/);
  assert.doesNotMatch(observed, /RECENT_B/);

  // After the mid-turn resume, the final call has the observations plus c3, c4, and c5 verbatim, without c1 or c2.
  const last = textOf(model.doStreamCalls.at(-1)!.prompt);
  assert.match(last, /<observations>[^"]*first two files/);
  assert.doesNotMatch(last, /FIRST/);
  assert.doesNotMatch(last, /SECOND/);
  assert.match(last, /RECENT_A/);
  assert.match(last, /RECENT_B/);
  assert.match(last, /"toolCallId":"c5"/);
  // Message indices: 0=user, 1=c1 call, 2=c1 tool, 3=c2 call, 4=c2 tool -> covers=5.
  assert.equal(latestObservation(session.history)?.observation.covers, 5);
});

test('mid-turn compaction keeps prefix cache stability across steps after resuming with a verbatim tail', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 Agent read the earlier chunks\n</observations>',
  );

  const measuredCalls = (
    inputTokens: number,
    call: [string, Record<string, unknown>, string],
  ) => ({
    stream: simulateReadableStream({
      chunks: callChunks(call).map(c =>
        c.type === 'finish'
          ? {
              ...c,
              usage: {
                ...usage,
                inputTokens: {...usage.inputTokens, total: inputTokens},
              },
            }
          : c,
      ),
    }),
  });

  const tools: Record<string, Tool> = {
    chunk: toolFromDef(
      defineTool({
        description: 'returns a big chunk',
        schema: z.object({label: z.string()}),
        run: async ({label}) => ok(`${label}:${'x'.repeat(42_000)}`, label),
      }),
    ),
    small: toolFromDef(
      defineTool({
        description: 'returns a small file',
        schema: z.object({label: z.string()}),
        run: async ({label}) => ok(`${label}:${'z'.repeat(10_500)}`, label),
      }),
    ),
    ping: longTurnTools(0).ping!,
  };

  const model = new MockLanguageModelV4({
    doStream: [
      measuredCalls(1_000, ['chunk', {label: 'FIRST'}, 'c1']),
      measuredCalls(13_000, ['chunk', {label: 'SECOND'}, 'c2']),
      measuredCalls(25_000, ['small', {label: 'RECENT_A'}, 'c3']),
      measuredCalls(28_000, ['small', {label: 'RECENT_B'}, 'c4']),
      measuredCalls(31_000, ['ping', {}, 'c5']),
      measuredCalls(10_000, ['ping', {}, 'c6']),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    tools,
    contextWindow: 50_000,
    memory: {
      model: {model: memory.model},
      observeAtShare: 1,
      waitAtShare: 0.62,
    },
    sandbox,
    onEvent: () => {},
  });

  const result = await session.run('read and edit');
  await session.settled();

  assert.equal(result.status, 'completed');
  // Call 5 (after c5) resumes from covers=5; call 6 (after c6) must share the exact same prefix as call 5.
  const resumedCall = model.doStreamCalls[5]!.prompt;
  const followUpCall = model.doStreamCalls[6]!.prompt;
  assert.match(textOf(resumedCall), /<observations>[^"]*earlier chunks/);
  assert.deepEqual(followUpCall.slice(0, resumedCall.length), resumedCall);
});

test('when a turn hits waitAtShare under the limit, mid-turn compaction preserves the verbatim tail when it fits', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 Agent read the big dump\n</observations>',
  );

  const measuredCalls = (
    inputTokens: number,
    call: [string, Record<string, unknown>, string],
  ) => ({
    stream: simulateReadableStream({
      chunks: callChunks(call).map(c =>
        c.type === 'finish'
          ? {
              ...c,
              usage: {
                ...usage,
                inputTokens: {...usage.inputTokens, total: inputTokens},
              },
            }
          : c,
      ),
    }),
  });

  const tools: Record<string, Tool> = {
    chunk: toolFromDef(
      defineTool({
        description: 'returns a big chunk',
        schema: z.object({label: z.string()}),
        run: async ({label}) => ok(`${label}:${'x'.repeat(140_000)}`, label),
      }),
    ),
    small: toolFromDef(
      defineTool({
        description: 'returns a small file',
        schema: z.object({label: z.string()}),
        run: async ({label}) => ok(`${label}:${'z'.repeat(17_500)}`, label),
      }),
    ),
  };

  // c1 brings the turn to ~41K (82% < 90%); c2 adds ~5K -> ~46K (92% >= waitAtShare 90%, still < 100%).
  const model = new MockLanguageModelV4({
    doStream: [
      measuredCalls(1_000, ['chunk', {label: 'BIG'}, 'c1']),
      measuredCalls(41_000, ['small', {label: 'TAIL'}, 'c2']),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    tools,
    contextWindow: 50_000,
    memory: {
      model: {model: memory.model},
      observeAtShare: 1,
      observeMidTurnAtShare: 0.9,
      waitAtShare: 0.9,
    },
    sandbox,
    onEvent: () => {},
  });

  const result = await session.run('big work');
  await session.settled();

  assert.equal(result.status, 'completed');
  // At waitAtShare with overLimit() === 0 and TAIL fitting in keepBudget, BIG is observed while TAIL stays verbatim.
  assert.match(userOf(memory.calls[0]!), /BIG/);
  assert.doesNotMatch(userOf(memory.calls[0]!), /TAIL/);
  const last = textOf(model.doStreamCalls.at(-1)!.prompt);
  assert.match(last, /<observations>[^"]*big dump/);
  assert.doesNotMatch(last, /BIG/);
  assert.match(last, /TAIL/);
});

test('when a turn exceeds the full context window, mid-turn compaction observes everything including the tail', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 Agent read the big dump and the tail\n</observations>',
  );

  const measuredCalls = (
    inputTokens: number,
    call: [string, Record<string, unknown>, string],
  ) => ({
    stream: simulateReadableStream({
      chunks: callChunks(call).map(c =>
        c.type === 'finish'
          ? {
              ...c,
              usage: {
                ...usage,
                inputTokens: {...usage.inputTokens, total: inputTokens},
              },
            }
          : c,
      ),
    }),
  });

  const tools: Record<string, Tool> = {
    chunk: toolFromDef(
      defineTool({
        description: 'returns a big chunk',
        schema: z.object({label: z.string()}),
        run: async ({label}) => ok(`${label}:${'x'.repeat(140_000)}`, label),
      }),
    ),
    small: toolFromDef(
      defineTool({
        description: 'returns a small file',
        schema: z.object({label: z.string()}),
        run: async ({label}) => ok(`${label}:${'z'.repeat(17_500)}`, label),
      }),
    ),
  };

  // c2 pushes past 100% of the 50K window (46K + 5K = 51K -> overLimit() > 0).
  const model = new MockLanguageModelV4({
    doStream: [
      measuredCalls(1_000, ['chunk', {label: 'BIG'}, 'c1']),
      measuredCalls(46_000, ['small', {label: 'TAIL'}, 'c2']),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    tools,
    contextWindow: 50_000,
    memory: {
      model: {model: memory.model},
      observeAtShare: 1,
      observeMidTurnAtShare: 0.9,
      waitAtShare: 0.9,
    },
    sandbox,
    onEvent: () => {},
  });

  const result = await session.run('big work');
  await session.settled();

  assert.equal(result.status, 'completed');
  assert.match(userOf(memory.calls[0]!), /BIG[\s\S]*TAIL/);
  const last = textOf(model.doStreamCalls.at(-1)!.prompt);
  assert.doesNotMatch(last, /BIG/);
  assert.doesNotMatch(last, /TAIL/);
});

test('with memory off there are no observations and no read_history', async () => {
  const {sandbox} = tempSandbox();
  const model = new MockLanguageModelV4({
    doStream: [textStep('Hi.')],
  });

  const session = new Session({
    model,
    memory: false,
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});
  await session.settled();
  assert.equal(model.doStreamCalls.length, 1);
  assert.ok(
    !model.doStreamCalls[0]!.tools?.some(t => t.name === 'read_history'),
  );
});

test("short threads aren't observed", async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel('unused');
  const model = new MockLanguageModelV4({doStream: [textStep('Hi.')]});
  const session = new Session({
    model,
    contextWindow: 1_000_000,
    memory: {model: {model: memory.model}},
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});
  await session.settled();
  assert.equal(memory.calls.length, 0);
  assert.ok(
    model.doStreamCalls[0]!.tools?.some(t => t.name === 'read_history'),
  );
});

test('Observer replies are split into observations, current task and suggested response', () => {
  assert.deepEqual(
    parseOutput(
      '<observations>\n* 🔴 a\n</observations>\n\n<current-task>\nfix b\n</current-task>\n<suggested-response>\nask c\n</suggested-response>',
    ),
    {
      observations: '* 🔴 a',
      currentTask: 'fix b',
      suggestedResponse: 'ask c',
      durable: [],
    },
  );

  // Without tags, the reply is the observations.
  assert.deepEqual(parseOutput('* 🔴 a'), {
    observations: '* 🔴 a',
    durable: [],
  });

  // Empty <observations> parses cleanly without falling back to the rest of the reply.
  assert.deepEqual(
    parseOutput(
      '<observations></observations>\n<current-task>\nkeep going\n</current-task>\n<suggested-response>\nedit the file\n</suggested-response>',
    ),
    {
      observations: '',
      currentTask: 'keep going',
      suggestedResponse: 'edit the file',
      durable: [],
    },
  );
});

test("the files observations rely on come from each tool's own files hook, whatever the tool is called", () => {
  const opens = toolFromDef(
    defineTool({
      description: 'opens a file',
      schema: z.object({target: z.string()}),
      files: ({target}) => [target],
      run: async () => ok('', ''),
    }),
  );

  const call = (toolName: string, input: object, id: string) => ({
    role: 'assistant' as const,
    content: [{type: 'tool-call' as const, toolCallId: id, toolName, input}],
  });

  const tools: Record<string, Tool> = {
    open_it: opens,
    run_command: builtinTools.run_command!,
  };

  const files = touchedFiles(
    [
      call('open_it', {target: 'b.ts'}, '1'),
      call('run_command', {command: 'cat c.ts'}, '2'),
      call('open_it', {target: 'a.ts'}, '3'),
      call('open_it', {target: 'b.ts'}, '4'),
      call('open_it', {wrong: 1}, '5'),
    ],
    name => tools[name]?.spec,
  );

  assert.deepEqual(files, ['a.ts', 'b.ts']);
});

test('read_history pages through a tool result longer than one read', async () => {
  const big = `${'a'.repeat(30_000)}${'b'.repeat(10_000)}`;
  const history = [
    {role: 'user' as const, content: 'go'},
    {
      role: 'assistant' as const,
      content: [
        {
          type: 'tool-call' as const,
          toolCallId: 'c1',
          toolName: 'x',
          input: {},
        },
      ],
    },
    {
      role: 'tool' as const,
      content: [
        {
          type: 'tool-result' as const,
          toolCallId: 'c1',
          toolName: 'x',
          output: {type: 'text' as const, value: big},
        },
      ],
    },
  ];

  const tool = historyTool(() => history);
  const run = (input: object) => tool.run(input, {} as never);
  const first = await run({toolCallId: 'c1'});
  const next = Number(/offset (\d+)\]$/.exec(first.output)?.[1]);
  assert.equal(next, 30_000);
  const second = await run({toolCallId: 'c1', offset: next});
  assert.match(second.output, /b{10000}$/);
  assert.doesNotMatch(second.output, /more characters/);
  assert.equal((await run({toolCallId: 'c1', offset: 999_999})).ok, false);
});

test("Anthropic's system prompt and tools get an hour-long cache point of their own", async () => {
  const {sandbox} = tempSandbox();
  const harness = modelHarnessFor({
    adapter: 'anthropic',
    providerId: 'anthropic',
    modelId: 'claude-x',
  });

  const model = new MockLanguageModelV4({doStream: [textStep('Hi.')]});
  const session = new Session({
    model,
    modelHarness: harness,
    memory: false,
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});
  const system = model.doStreamCalls[0]!.prompt[0]!;
  assert.equal(system.role, 'system');
  assert.deepEqual(system.providerOptions?.anthropic?.cacheControl, {
    type: 'ephemeral',
    ttl: '1h',
  });
});

/** Earlier turns of about 2K characters each, for a session to start from. */
function pastTurns(n: number) {
  return Array.from({length: n}, (_, i) => [
    {role: ROLE.user, content: `turn ${i}: ${'y'.repeat(2_000)}`},
    {
      role: ROLE.assistant,
      content: [{type: 'text' as const, text: `done ${i}`}],
    },
  ]).flat() as never[];
}

test("messages too big for the Observer's own window are observed in batches, each on top of the log so far", async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel('<observations>\n* 🔴 a turn\n</observations>');
  const session = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Ok.')]}),
    history: pastTurns(3),
    // The thread's model reads a million tokens; the Observer only 1.2K, so one turn per call.
    contextWindow: 1_000_000,
    memory: {
      model: {model: memory.model, contextWindow: 1_200},
      observeAtShare: 0,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'next'});
  await session.settled();
  assert.ok(memory.calls.length >= 3, `${memory.calls.length} calls`);
  assert.doesNotMatch(userOf(memory.calls[0]!), /Previous Observations/);
  assert.doesNotMatch(userOf(memory.calls[0]!), /turn 2:/);
  assert.match(userOf(memory.calls[1]!), /Previous Observations/);
  assert.equal(
    latestObservation(session.history)?.observation.covers,
    session.history.length,
  );
});

test('after a turn, a backlog takes at most 5 Observer calls; the rest waits for the next observation', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel('<observations>\n* 🔴 a turn\n</observations>');
  const session = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Ok.')]}),
    history: pastTurns(8),
    contextWindow: 1_000_000,
    memory: {
      model: {model: memory.model, contextWindow: 1_200},
      observeAtShare: 0,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'next'});
  await session.settled();
  assert.equal(memory.calls.length, 5);
  const covers = latestObservation(session.history)?.observation.covers ?? 0;
  assert.ok(covers > 0 && covers < session.history.length);
  // It ends where a turn does, so a resume can start there.
  assert.equal(session.history[covers]?.role, ROLE.user);
});

test("the Reflector runs at 15% of the Observer's window when that's smaller, rewriting what it can read", async () => {
  const {sandbox} = tempSandbox();
  const block = (name: string) => `* 🔴 ${name} ${'z'.repeat(500)}`;
  const memory = memoryModel(
    {
      text: `<observations>\n${block('older')}\n\n${block('newer')}\n</observations>`,
      tokens: 65_000,
    },
    {text: '<observations>\n* 🔴 older, shortly\n</observations>', tokens: 10},
  );

  const session = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Hi.')]}),
    contextWindow: 1_000_000,
    memory: {
      model: {model: memory.model, contextWindow: 100_000},
      observeAtShare: 0,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});
  await session.settled();
  // 65K is over 15% of 100K, and too much to read whole: the older part is rewritten, the newer kept.
  assert.equal(systemOf(memory.calls[1]!), REFLECTOR_SYSTEM);
  assert.match(userOf(memory.calls[1]!), /older/);
  assert.doesNotMatch(userOf(memory.calls[1]!), /newer/);
  const log = latestObservation(session.history)?.observation;
  assert.equal(log?.reflected, true);
  assert.match(log?.observations ?? '', /^\* 🔴 older, shortly\n\n\* 🔴 newer/);
  assert.ok((log?.tokens ?? 0) < 65_000);
});

test('a thread continued on another model resumes from observations, however soon', async () => {
  for (const [modelId, resumed] of [
    ['openai/gpt-5', true],
    ['anthropic/claude-sonnet-4-5', false],
  ] as const) {
    const {sandbox} = tempSandbox();
    const memory = memoryModel('<observations>\n* 🔴 notes\n</observations>');
    const first = new Session({
      model: new MockLanguageModelV4({doStream: [textStep('One.')]}),
      modelId: 'anthropic/claude-sonnet-4-5',
      contextWindow: 20_000,
      memory: {model: {model: memory.model}},
      sandbox,
      onEvent: () => {},
    });

    await first.handle({
      type: 'session.message',
      text: `first ${'x'.repeat(20_000)}`,
    });

    await first.settled();
    assert.equal(
      latestObservation(first.history)?.observation.cacheModel,
      'anthropic/claude-sonnet-4-5',
    );

    // Switching the thread's model rebuilds its session; well within the 5 minutes the old cache lasts.
    const model = new MockLanguageModelV4({
      doStream: [textStep('Two.'), textStep('Three.')],
    });

    const session = new Session({
      model,
      modelId,
      history: [...first.history],
      contextWindow: 20_000,
      memory: {model: {model: memory.model}},
      sandbox,
      onEvent: () => {},
    });

    await session.handle({type: 'session.message', text: 'second'});
    await session.settled();
    assert.equal(
      /<observations>/.test(textOf(model.doStreamCalls[0]!.prompt)),
      resumed,
      modelId,
    );

    // Once the new model has been called, its own cache counts again.
    await session.handle({type: 'session.message', text: 'third'});
    await session.settled();
    if (resumed)
      assert.doesNotMatch(textOf(model.doStreamCalls[1]!.prompt), /first x/);
  }
});

test("the log's size leaves out reasoning, estimated from the text when the provider doesn't tell them apart", async () => {
  const text = '<observations>\n* 🔴 short\n</observations>';

  for (const [details, expected] of [
    [{total: 900, text: undefined, reasoning: 880}, 20],
    [
      {total: 900, text: undefined, reasoning: undefined},
      Math.ceil('* 🔴 short'.length / 3.5),
    ],
  ] as const) {
    const model = new MockLanguageModelV4({
      doStream: async () => reply(text, 5, details),
    });

    const result = await observe({
      memory: {model},
      messages: [{role: ROLE.user, content: 'hi'}],
    });

    assert.ok(result.tokens <= expected + 20, `${result.tokens} tokens`);
    assert.ok(result.tokens < 900);
  }
});

test("the log's size counts the observations only, not the reply's other sections", async () => {
  const notes = `<observations>\n* 🔴 ${'n'.repeat(400)}\n</observations>`;
  const others = `<current-task>\n${'t'.repeat(200)}\n</current-task>\n<durable>\n- [project] ${'d'.repeat(200)}\n</durable>`;
  const memory = memoryModel({text: `${notes}\n${others}`, tokens: 1_000});
  const result = await observe({
    memory: {model: memory.model},
    messages: [{role: ROLE.user, content: 'hi'}],
  });

  // About half the reply is observations.
  assert.ok(result.tokens > 400 && result.tokens < 600, `${result.tokens}`);
});

/** A log of `names.length` blocks of `each` tokens, as an earlier observation left it. */
const logOf = (names: string[], each: number) => ({
  observations: names.map(n => `* 🔴 ${n} ${'z'.repeat(500)}`).join('\n\n'),
  tokens: names.length * each,
});

test('the Reflector rewrites the older observations to a size it is given, and the newest stay as written', async () => {
  const memory = memoryModel(
    {text: '<observations>\n* 🔴 fresh\n</observations>', tokens: 100},
    {
      text: '<observations>\n* 🔴 early work, shortly\n</observations>',
      tokens: 3_000,
    },
  );

  const result = await observe({
    memory: {model: memory.model},
    // Under its size until this observation adds to it.
    previous: logOf(['first', 'second', 'third', 'fourth'], 2_500),
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
    reflectToTokens: 9_000,
  });

  assert.equal(memory.calls.length, 2);
  const asked = userOf(memory.calls[1]!);
  assert.equal(systemOf(memory.calls[1]!), REFLECTOR_SYSTEM);
  // A third of 9K is kept: the newest block and what was just observed.
  assert.match(asked, /first[^"]*second[^"]*third/);
  assert.doesNotMatch(asked, /fourth|fresh/);
  // 7.5K tokens to rewrite, and 6.4K left of the 9K for them.
  assert.match(asked, /at about 70% of their current length/);
  // A floor too: without one, Haiku cuts to half the asked size and loses facts.
  assert.match(asked, /Keep it to at least 70% of the current length/);
  assert.match(asked, /most recent ones are kept as they are/);
  assert.equal(result.reflected, true);
  assert.match(
    result.observations,
    /^\* 🔴 early work, shortly\n\n\* 🔴 fourth z+\n\n\* 🔴 fresh$/,
  );

  // The rewrite's 3K, and about 2.6K kept.
  assert.ok(result.tokens > 5_400 && result.tokens < 5_800, `${result.tokens}`);
});

test('a log already over its size has its first part rewritten before the new messages are observed', async () => {
  const memory = memoryModel(
    {
      text: '<observations>\n* 🔴 all of it, shortly\n</observations>',
      tokens: 2_000,
    },
    {text: '<observations>\n* 🔴 fresh\n</observations>', tokens: 100},
  );

  const result = await observe({
    memory: {model: memory.model},
    previous: logOf(['first', 'second'], 20_000),
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
    reflectToTokens: 6_000,
  });

  assert.deepEqual(memory.calls.map(systemOf), [
    REFLECTOR_SYSTEM,
    OBSERVER_SYSTEM,
  ]);

  // One 20K block is a part: the first is rewritten, the second waits for the next observation.
  assert.match(userOf(memory.calls[0]!), /first/);
  assert.doesNotMatch(userOf(memory.calls[0]!), /second/);
  // The Observer reads the shorter log, not the one it was handed.
  assert.match(userOf(memory.calls[1]!), /all of it, shortly/);
  assert.doesNotMatch(userOf(memory.calls[1]!), /first/);
  // Squeezed as all 40K would be, and never to less than a fifth in one go.
  assert.match(
    userOf(memory.calls[0]!),
    /at about 20% of their current length/,
  );

  assert.match(
    result.observations,
    /^\* 🔴 all of it, shortly\n\n\* 🔴 second z+\n\n\* 🔴 fresh$/,
  );

  // The rewrite's 2K, the second block's 20K (measured by its length) and the new 100.
  assert.ok(Math.abs(result.tokens - 22_100) < 100, `${result.tokens}`);
  // The round goes on at the next observation, after the rewrite.
  assert.equal(result.reflecting, '* 🔴 all of it, shortly'.length);
});

test("a log the Reflector doesn't make shorter is kept, it isn't asked twice in one observation, and it's a failure", async () => {
  const previous = logOf(['first', 'second'], 20_000);
  // Longer text than the first block it rewrites, whatever its token count says.
  const memory = memoryModel(
    {
      text: `<observations>\n* 🔴 no shorter ${'w'.repeat(600)}\n</observations>`,
      tokens: 100,
    },
    {text: '<observations>\n* 🔴 fresh\n</observations>', tokens: 100},
  );

  const result = await observe({
    memory: {model: memory.model},
    previous,
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
    reflectToTokens: 6_000,
  });

  assert.equal(memory.calls.length, 2);
  assert.equal(result.reflected, false);
  // A failure, so the memory scheduler rests the Reflector rather than paying for the same rewrite every time.
  assert.match(result.reflectError ?? '', /wasn't shorter/);
  assert.equal(result.observations, `${previous.observations}\n\n* 🔴 fresh`);
});

test("a rewrite shorter in text is kept though its tokenizer counts more, and the log doesn't grow by it", async () => {
  // A log counted by Haiku 4.5, rewritten by 5.5, which counts the same text as about 40% more tokens.
  const previous = logOf(['first', 'second'], 20_000);
  const memory = memoryModel(
    {
      text: `<observations>\n* 🔴 first, shortly ${'y'.repeat(300)}\n</observations>`,
      tokens: 25_000,
    },
    {text: '<observations>\n* 🔴 fresh\n</observations>', tokens: 100},
  );

  const result = await observe({
    memory: {model: memory.model},
    previous,
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
    reflectToTokens: 6_000,
  });

  assert.equal(result.reflected, true);
  assert.equal(result.reflectError, undefined);
  assert.match(
    result.observations,
    /^\* 🔴 first, shortly y+\n\n\* 🔴 second z+\n\n\* 🔴 fresh$/,
  );

  // At most the 20K it replaced, the second block's 20K and the new 100.
  assert.ok(result.tokens <= 40_100, `${result.tokens}`);
});

/** A memory model that answers its calls in turn with `script`: a reply, or an error to throw. */
function scriptedMemory(...script: (Reply | Error)[]) {
  const calls: LanguageModelV4CallOptions[] = [];
  const model = new MockLanguageModelV4({
    doStream: async options => {
      calls.push(options);
      const next = script[calls.length - 1];
      if (next === undefined) throw new Error('no more replies scripted');
      if (next instanceof Error) throw next;

      return typeof next === 'string'
        ? reply(next)
        : reply(next.text, next.tokens);
    },
  });

  return {model, calls};
}

/** A streamed reply that writes `parts`, each `everyMs` after the last, then stalls for good unless `finish`. */
function trickle(parts: string[], everyMs: number, finish = true) {
  return new MockLanguageModelV4({
    doStream: async ({abortSignal}) => ({
      stream: new ReadableStream({
        async start(controller) {
          const stopped = () => controller.error(abortSignal?.reason);
          controller.enqueue({type: 'text-start', id: 't'});

          for (const delta of parts) {
            await new Promise(r => setTimeout(r, everyMs));
            if (abortSignal?.aborted) return stopped();
            controller.enqueue({type: 'text-delta', id: 't', delta});
          }

          if (!finish) {
            abortSignal?.addEventListener('abort', stopped, {once: true});

            return;
          }

          controller.enqueue({type: 'text-end', id: 't'});
          controller.enqueue({
            type: 'finish',
            usage,
            finishReason: {unified: 'stop', raw: 'end_turn'},
          });

          controller.close();
        },
      }),
    }),
  });
}

test('a Reflector that fails keeps the log as it was, and the new observations are still written', async () => {
  const memory = scriptedMemory(new Error('overloaded'), {
    text: '<observations>\n* 🔴 fresh\n</observations>',
    tokens: 100,
  });

  const previous = logOf(['first', 'second'], 20_000);
  const result = await observe({
    memory: {model: memory.model},
    previous,
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
    reflectToTokens: 6_000,
  });

  // Asked once, before the Observer; not again after it, in the same observation.
  assert.deepEqual(memory.calls.map(systemOf), [
    REFLECTOR_SYSTEM,
    OBSERVER_SYSTEM,
  ]);

  assert.equal(result.reflected, false);
  assert.match(result.reflectError ?? '', /overloaded/);
  assert.equal(result.observations, `${previous.observations}\n\n* 🔴 fresh`);
  assert.equal(result.tokens, 40_100);
});

test('a stopped observation stops, even when it was the Reflector that was stopped', async () => {
  const stop = new AbortController();
  const memory = new MockLanguageModelV4({
    doStream: async ({abortSignal}) => {
      stop.abort(new Error('stopped'));
      throw abortSignal?.reason;
    },
  });

  await assert.rejects(
    observe({
      memory: {model: memory},
      previous: logOf(['first', 'second'], 20_000),
      messages: [{role: ROLE.user, content: 'hi'}],
      reflectAboveTokens: 10_000,
      signal: stop.signal,
    }),
    /stopped/,
  );
});

test('a Reflector reply cut off at its limit is thrown away, and its limit is what it rewrites', async () => {
  const memory = new MockLanguageModelV4({
    doStream: [
      {
        stream: simulateReadableStream({
          chunks: textChunks('<observations>\n* 🔴 half a rewr').map(c =>
            c.type === 'finish'
              ? {
                  ...c,
                  finishReason: {unified: 'length' as const, raw: 'max_tokens'},
                }
              : c,
          ),
        }),
      },
      reply('<observations>\n* 🔴 fresh\n</observations>', 100),
    ],
  });

  const previous = logOf(['first', 'second'], 20_000);
  const result = await observe({
    memory: {model: memory},
    previous,
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
  });

  const [reflector, observer] = memory.doStreamCalls;
  // The first 20K block, the part it rewrites, and room for thinking and the reply's other sections.
  const limit = reflector?.maxOutputTokens ?? 0;
  assert.ok(limit > 31_900 && limit <= 32_000, `${limit}`);
  // 16K text cap + default 10K thinkingTokens headroom.
  assert.equal(observer?.maxOutputTokens, 26_000);
  assert.match(result.reflectError ?? '', /token limit/);
  assert.equal(result.observations, `${previous.observations}\n\n* 🔴 fresh`);
});

test('a long log is shortened a part at a time over several observations, none of it squeezed twice in a round', async () => {
  // As long for its 2K tokens as the log's blocks are for theirs, so sizes measured by length add up.
  const shortly = (name: string) =>
    `<observations>\n* 🔴 ${name}, shortly ${'y'.repeat(110)}\n</observations>`;

  const fresh = (n: number) => ({
    text: `<observations>\n* 🔴 fresh ${n}\n</observations>`,
    tokens: 100,
  });

  const settings = {reflectAboveTokens: 30_000, reflectToTokens: 18_000};
  const messages = [{role: ROLE.user, content: 'hi'}] as const;

  // Four 8K blocks, over 30K with what this observation adds: one 10K part holds only the first.
  let memory = memoryModel({text: shortly('first'), tokens: 2_000}, fresh(1));
  let log = await observe({
    memory: {model: memory.model},
    previous: logOf(['first', 'second', 'third', 'fourth'], 7_990),
    messages: [...messages],
    ...settings,
  });

  assert.deepEqual(memory.calls.map(systemOf), [
    REFLECTOR_SYSTEM,
    OBSERVER_SYSTEM,
  ]);

  assert.match(userOf(memory.calls[0]!), /first z/);
  assert.doesNotMatch(userOf(memory.calls[0]!), /second|middle of the log/);
  assert.ok(log.tokens < 30_000, `${log.tokens}`);
  assert.equal(log.reflecting, log.observations.indexOf('\n\n* 🔴 second'));

  // Under 30K now, but the round goes on from where it got to, and leaves what it already rewrote alone.
  memory = memoryModel({text: shortly('second'), tokens: 2_000}, fresh(2));
  log = await observe({
    memory: {model: memory.model},
    previous: log,
    messages: [...messages],
    ...settings,
  });

  assert.equal(systemOf(memory.calls[0]!), REFLECTOR_SYSTEM);
  assert.match(userOf(memory.calls[0]!), /second z/);
  assert.doesNotMatch(userOf(memory.calls[0]!), /first|third/);
  assert.match(userOf(memory.calls[0]!), /middle of the log/);
  assert.match(
    log.observations,
    /^\* 🔴 first, shortly y+\n\n\* 🔴 second, shortly y+\n\n\* 🔴 third z+\n\n/,
  );

  assert.equal(log.reflecting, log.observations.indexOf('\n\n* 🔴 third'));

  // Resting after a failure, it waits, and the round is kept for later.
  memory = memoryModel(fresh(3));
  log = await observe({
    memory: {model: memory.model},
    previous: log,
    messages: [...messages],
    ...settings,
    continueReflecting: false,
  });

  assert.deepEqual(memory.calls.map(systemOf), [OBSERVER_SYSTEM]);
  assert.ok(log.reflecting);

  // Then it carries on until the log is down to its size, and the round is over: the newer blocks stay as written.
  memory = memoryModel({text: shortly('third'), tokens: 2_000}, fresh(4));
  log = await observe({
    memory: {model: memory.model},
    previous: log,
    messages: [...messages],
    ...settings,
  });

  assert.equal(systemOf(memory.calls[0]!), REFLECTOR_SYSTEM);
  assert.match(userOf(memory.calls[0]!), /third z/);
  assert.doesNotMatch(userOf(memory.calls[0]!), /shortly|fourth/);
  assert.equal(log.reflecting, undefined);
  assert.match(
    log.observations,
    /^(\* 🔴 (first|second|third), shortly y+\n\n){3}\* 🔴 fourth z+\n\n\* 🔴 fresh 1\n\n/,
  );

  assert.ok(log.tokens <= 18_000, `${log.tokens}`);

  // Under 30K with no round under way, the Reflector isn't asked.
  memory = memoryModel(fresh(5));
  log = await observe({
    memory: {model: memory.model},
    previous: log,
    messages: [...messages],
    ...settings,
  });

  assert.deepEqual(memory.calls.map(systemOf), [OBSERVER_SYSTEM]);
});

test('a rewrite that takes too long, though still writing, fails, and the log is kept', async () => {
  const slow = trickle(
    Array.from({length: 20}, () => 'x'),
    30,
  );

  let calls = 0;
  const memory = new MockLanguageModelV4({
    doStream: async options =>
      calls++ === 0
        ? slow.doStream(options)
        : reply('<observations>\n* 🔴 fresh\n</observations>', 100),
  });

  const previous = logOf(['first', 'second'], 20_000);
  const result = await observe({
    memory: {model: memory},
    previous,
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
    // Writing every 30ms, it never stalls; 600ms in all is over its 200ms.
    stallMs: {firstChunk: 1_000, chunk: 1_000},
    reflectMs: 200,
  });

  assert.equal(calls, 2);
  assert.equal(result.reflected, false);
  assert.match(result.reflectError ?? '', /time/i);
  assert.equal(result.observations, `${previous.observations}\n\n* 🔴 fresh`);
});

test("a memory model's limits come from what it writes a reply and the effort it's called at", () => {
  const effort = (levels: string[], at: string, maxOutput = 128_000) =>
    memoryLimits({
      maxOutput,
      reasoning: {via: 'effort', levels},
      effort: at,
    });

  assert.deepEqual(effort(['low', 'medium', 'high'], 'low'), {
    maxOutput: 128_000,
    thinkingTokens: 10_000,
  });

  assert.equal(effort(['none', 'low'], 'none').thinkingTokens, 0);
  assert.equal(effort(['minimal', 'low'], 'minimal').thinkingTokens, 4_000);
  assert.equal(effort(['medium', 'high'], 'medium').thinkingTokens, 16_000);
  assert.equal(effort(['high'], 'high').thinkingTokens, 24_000);
  // An output limit the catalog doesn't know is no limit.
  assert.equal(effort(['low'], 'low', 0).maxOutput, undefined);

  assert.deepEqual(
    memoryLimits({
      maxOutput: 16_384,
      reasoning: {via: 'toggle', levels: ['off', 'on']},
      effort: 'off',
    }),
    {maxOutput: 16_384, thinkingTokens: 0},
  );

  assert.equal(
    memoryLimits({
      maxOutput: 64_000,
      reasoning: {
        via: 'budget',
        levels: ['low', 'high'],
        budgets: [2_048, 16_000],
      },
      effort: 'low',
    }).thinkingTokens,
    2_048,
  );

  assert.equal(
    memoryLimits({maxOutput: 4_096, reasoning: null, effort: null})
      .thinkingTokens,
    0,
  );
});

test('a model that writes little a reply rewrites a smaller part, and no call asks it for more than it can write', async () => {
  const memory = memoryModel(
    '<observations>\n* 🔴 first two, shortly\n</observations>',
    '<observations>\n* 🔴 fresh\n</observations>',
  );

  // 12K a reply, 4K of it thinking and 2K the other sections: a 6K part, two of the four 3K blocks.
  const result = await observe({
    memory: {model: memory.model, maxOutput: 12_000, thinkingTokens: 4_000},
    previous: logOf(['first', 'second', 'third', 'fourth'], 3_000),
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
  });

  const [reflector, observer] = memory.calls;
  assert.match(userOf(reflector!), /first z+.*second z/);
  assert.doesNotMatch(userOf(reflector!), /third/);
  const limit = reflector?.maxOutputTokens ?? 0;
  assert.ok(limit > 11_900 && limit <= 12_000, `${limit}`);
  assert.equal(observer?.maxOutputTokens, 12_000);
  assert.equal(result.reflected, true);
  assert.ok(result.observations.startsWith('* 🔴 first two, shortly\n\n'));
});

test("a model that can't write a part a reply besides its thinking isn't asked to rewrite; the log is kept and it's a failure", async () => {
  const memory = memoryModel('<observations>\n* 🔴 fresh\n</observations>');
  const previous = logOf(['first', 'second'], 20_000);

  const result = await observe({
    memory: {model: memory.model, maxOutput: 16_000, thinkingTokens: 24_000},
    previous,
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
  });

  assert.deepEqual(memory.calls.map(systemOf), [OBSERVER_SYSTEM]);
  assert.match(result.reflectError ?? '', /at most 16000 tokens a reply/);
  assert.equal(result.observations, `${previous.observations}\n\n* 🔴 fresh`);
});

test('a memory call that keeps writing is never cut short; one that stops writing, or never starts, is', async () => {
  const stallMs = {firstChunk: 100, chunk: 60};
  const messages = [{role: ROLE.user, content: 'hi'}] as const;
  const parts = [
    '<observations>\n',
    '* 🔴 slow',
    ' but',
    ' steady',
    '\n</observations>',
  ];

  const started = Date.now();

  // 5 parts 40ms apart: twice the first-chunk limit in all, each within the chunk limit.
  const slow = await observe({
    memory: {model: trickle(parts, 40)},
    messages,
    stallMs,
  });

  assert.ok(Date.now() - started >= 200);
  assert.equal(slow.observations, '* 🔴 slow but steady');

  await assert.rejects(
    observe({
      memory: {model: trickle(parts.slice(0, 2), 10, false)},
      messages,
      stallMs,
    }),
    /Chunk timeout of 60ms/,
  );

  await assert.rejects(
    observe({memory: {model: trickle([], 0, false)}, messages, stallMs}),
    /First chunk timeout of 100ms/,
  );
});

test('after the Reflector fails, it rests 5 minutes, unless the log grows past a quarter of the window', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const {sandbox} = tempSandbox();
  const events: MemoryEvent[] = [];
  const long = (tokens: number) => ({
    text: `<observations>\n* 🔴 (10:00) ${'a long, detailed observation '.repeat(20)}\n</observations>`,
    tokens,
  });

  const memory = scriptedMemory(
    // 1st turn: 20K tokens, over 15% of the window; the Reflector fails.
    long(20_000),
    new Error('overloaded'),
    // 2nd: resting, though the log is still over 15%.
    long(100),
    // 3rd, 5 minutes on: asked again, before the new messages; fails again.
    new Error('still overloaded'),
    long(100),
    // 4th: resting again, until the log passes 25% of the window.
    long(10_000),
    {
      text: '<observations>\n* 🔴 all of it, shortly\n</observations>',
      tokens: 1_000,
    },
  );

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        textStep('Hi.'),
        textStep('Hi.'),
        textStep('Hi.'),
        textStep('Hi.'),
      ],
    }),
    contextWindow: 100_000,
    memory: {
      model: {model: memory.model},
      observeAtShare: 0,
      observeNewShare: 0,
    },
    sandbox,
    onEvent: () => {},
    onMemory: e => events.push(e),
  });

  const turn = async () => {
    await session.handle({type: 'session.message', text: 'hello'});
    await session.settled();
  };

  await turn();
  await turn();
  t.mock.timers.tick(5 * 60_000);
  await turn();
  await turn();
  session.dispose();

  assert.deepEqual(memory.calls.map(systemOf), [
    OBSERVER_SYSTEM,
    REFLECTOR_SYSTEM,
    OBSERVER_SYSTEM,
    REFLECTOR_SYSTEM,
    OBSERVER_SYSTEM,
    OBSERVER_SYSTEM,
    REFLECTOR_SYSTEM,
  ]);

  const observed = events.filter(e => e.type === MEMORY_EVENT.observed);
  assert.deepEqual(
    observed.map(e => [e.reflected, e.reflectError]),
    [
      [false, 'overloaded'],
      [false, undefined],
      [false, 'still overloaded'],
      [true, undefined],
    ],
  );

  // Every failed rewrite still left an observation, and none of them counted as a failed one.
  assert.equal(events.filter(e => e.type === MEMORY_EVENT.failed).length, 0);
  assert.match(
    latestObservation(session.history)?.observation.observations ?? '',
    /all of it, shortly/,
  );
});

test('the working set is replaced when the Observer writes one, kept when it leaves it out, and never the Reflector’s', async () => {
  const observed = (workingSet?: string) =>
    `<observations>\n* 🔴 a step\n</observations>${workingSet ? `\n<working-set>\n${workingSet}\n</working-set>` : ''}`;

  const run = async (
    replies: Reply[],
    previous: Parameters<typeof observe>[0]['previous'],
    limits: Partial<Parameters<typeof observe>[0]> = {},
  ) => {
    const memory = memoryModel(...replies);
    const result = await observe({
      memory: {model: memory.model},
      previous,
      messages: [{role: ROLE.user, content: 'hi'}],
      ...limits,
    });

    return {result, calls: memory.calls};
  };

  const first = await run([observed('Plan\n- [ ] 1A')], undefined);
  assert.equal(first.result.workingSet, 'Plan\n- [ ] 1A');
  // The Observer is shown the current one, and a reply without one leaves it as it is.
  const kept = await run([observed()], first.result);
  assert.match(userOf(kept.calls[0]!), /Current Working Set[^"]*- \[ \] 1A/);
  assert.equal(kept.result.workingSet, 'Plan\n- [ ] 1A');
  const replaced = await run([observed('Plan\n- [x] 1A')], kept.result);
  assert.equal(replaced.result.workingSet, 'Plan\n- [x] 1A');
  // One over the working-set cap is trimmed to fit rather than silently dropped, and the prompt states the budget.
  const tooBig = await run([observed('x'.repeat(4_000))], replaced.result, {
    workingSetTokens: 1_000,
  });

  assert.match(userOf(tooBig.calls[0]!), /under ~1000 tokens/);
  assert.match(
    tooBig.result.workingSet ?? '',
    /… \[trimmed to fit working-set budget\]$/,
  );

  assert.ok((tooBig.result.workingSet?.length ?? 0) <= 3_500);
  // The Reflector isn't shown it, and whatever it writes in its place is ignored.
  const reflected = await run(
    [
      {text: observed(), tokens: 20_000},
      {
        text: '<observations>\n* 🔴 shortly\n</observations>\n<working-set>\nnone\n</working-set>',
        tokens: 10,
      },
    ],
    replaced.result,
    {reflectAboveTokens: 10_000},
  );

  assert.equal(reflected.result.reflected, true);
  assert.doesNotMatch(userOf(reflected.calls[1]!), /1A/);
  assert.equal(reflected.result.workingSet, 'Plan\n- [x] 1A');
});

test('a backlog bigger than the batch size is observed in several calls, and a failed later call keeps the earlier ones', async () => {
  const messages = ['one', 'two', 'three'].map(word => ({
    role: ROLE.user,
    content: `${word} ${'x'.repeat(4_000)}`,
  }));

  const batched = memoryModel('<observations>\n* 🔴 a batch\n</observations>');
  const all = await observe({
    memory: {model: batched.model},
    messages,
    batchTokens: 1_500,
  });

  assert.equal(batched.calls.length, 3);
  assert.equal(all.count, 3);

  let calls = 0;
  const failing = new MockLanguageModelV4({
    doStream: async () => {
      if (++calls > 1) throw new Error('overloaded');

      return reply('<observations>\n* 🔴 the first\n</observations>');
    },
  });

  const partial = await observe({
    memory: {model: failing},
    messages,
    batchTokens: 1_500,
  });

  assert.equal(partial.count, 1);
  assert.equal(partial.observations, '* 🔴 the first');
  await assert.rejects(
    observe({memory: {model: failing}, messages, batchTokens: 1_500}),
    /overloaded/,
  );
});

test('the Observer adds thinkingTokens headroom to its 16K output limit, capped by maxOutput', async () => {
  const noThink = memoryModel('<observations>\n* 🔴 ok\n</observations>');
  await observe({
    memory: {model: noThink.model, maxOutput: 65_536, thinkingTokens: 0},
    messages: [{role: ROLE.user, content: 'hi'}],
  });

  assert.equal(noThink.calls[0]?.maxOutputTokens, 16_000);

  const withThink = memoryModel('<observations>\n* 🔴 ok\n</observations>');
  await observe({
    memory: {model: withThink.model, maxOutput: 65_536, thinkingTokens: 10_000},
    messages: [{role: ROLE.user, content: 'hi'}],
  });

  assert.equal(withThink.calls[0]?.maxOutputTokens, 26_000);

  const capped = memoryModel('<observations>\n* 🔴 ok\n</observations>');
  await observe({
    memory: {model: capped.model, maxOutput: 20_000, thinkingTokens: 10_000},
    messages: [{role: ROLE.user, content: 'hi'}],
  });

  assert.equal(capped.calls[0]?.maxOutputTokens, 20_000);
});

test('an Observer batch cut off at its token limit splits in half so it can make progress', async () => {
  const messages: ModelMessage[] = ['one', 'two', 'three', 'four'].map(
    word => ({
      role: ROLE.user,
      content: word,
    }),
  );

  const seen: string[] = [];
  const model = new MockLanguageModelV4({
    doStream: async options => {
      const prompt = userOf(options);
      seen.push(prompt);
      // Fail when asked to observe more than 2 messages at once; succeed on 2 or fewer.
      const mentions = ['one', 'two', 'three', 'four'].filter(w =>
        prompt.includes(w),
      );

      if (mentions.length > 2) {
        return {
          stream: simulateReadableStream({
            chunks: textChunks('<observations>\n* 🔴 cut off').map(c =>
              c.type === 'finish'
                ? {
                    ...c,
                    finishReason: {
                      unified: 'length' as const,
                      raw: 'max_tokens',
                    },
                  }
                : c,
            ),
          }),
        };
      }

      return reply(
        `<observations>\n* 🔴 saw ${mentions.map(w => w.toUpperCase()).join(',')}\n</observations>`,
      );
    },
  });

  const result = await observe({
    memory: {model},
    messages,
  });

  assert.equal(result.count, 4);
  assert.equal(seen.length, 3);
  assert.match(result.observations, /saw ONE,TWO/);
  assert.match(result.observations, /saw THREE,FOUR/);
});

test('an observation is kept when messages it covers were replaced by copies meanwhile', async () => {
  const {sandbox} = tempSandbox();
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const observer = new MockLanguageModelV4({
    doStream: async () => {
      await gate;

      return reply('<observations>\n* 🔴 User said hello\n</observations>');
    },
  });

  const session = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Hi.')]}),
    contextWindow: 1_000_000,
    memory: {model: {model: observer}, observeAtShare: 0},
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});
  // As dropping signed thinking does: the same message, a new object.
  const history = session.history as ModelMessage[];
  history[history.length - 1] = {...history.at(-1)!};
  release();
  await session.settled();

  assert.equal(
    latestObservation(session.history)?.observation.covers,
    session.history.length,
  );
});

test('a full turn stops waiting for the Observer once it failed twice in a row, and says why it failed', async () => {
  const {sandbox} = tempSandbox();
  let observerCalls = 0;
  const observer = new MockLanguageModelV4({
    doStream: async () => {
      observerCalls++;
      throw new Error('overloaded');
    },
  });

  // Each call measures 46K tokens of a 50K window: past the 90% where the turn waits, short of over it.
  const fullStep = (id: string) => ({
    stream: simulateReadableStream({
      chunks: callChunks(['ping', {}, id]).map(c =>
        c.type === 'finish'
          ? {
              ...c,
              usage: {
                ...usage,
                inputTokens: {...usage.inputTokens, total: 46_000},
              },
            }
          : c,
      ),
    }),
  });

  const events: CoreEvent[] = [];
  const model = new MockLanguageModelV4({
    doStream: [
      fullStep('c1'),
      fullStep('c2'),
      fullStep('c3'),
      fullStep('c4'),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    tools: longTurnTools(0),
    contextWindow: 50_000,
    memory: {model: {model: observer}, observeAtShare: 1},
    sandbox,
    onEvent: e => events.push(e),
  });

  const result = await session.run('do the big thing');
  await session.settled();
  session.dispose();

  assert.equal(result.status, 'completed', result.error);
  const forced = events.filter(
    e => e.type === 'memory.updated' && e.phase === 'observing' && e.forced,
  );

  assert.equal(forced.length, 2);
  assert.ok(observerCalls >= 2);
  const failed = events.find(
    e => e.type === 'memory.updated' && e.phase === 'failed',
  );

  assert.ok(failed?.type === 'memory.updated');
  assert.match(failed.error ?? '', /overloaded/);
  assert.equal(typeof failed.durationMs, 'number');
  assert.equal(failed.failures, 1);
});

test('a failed observation is tried again after a pause, between turns', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  const observer = new MockLanguageModelV4({
    doStream: async () => {
      if (++calls === 1) throw new Error('overloaded');

      return reply('<observations>\n* 🔴 User said hello\n</observations>');
    },
  });

  const session = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Hi.')]}),
    contextWindow: 1_000_000,
    memory: {model: {model: observer}, observeAtShare: 0, retryMs: 20},
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'hello'});
  await session.settled();
  assert.equal(latestObservation(session.history), undefined);

  await new Promise(r => setTimeout(r, 50));
  await session.settled();
  assert.equal(calls, 2);
  assert.match(
    latestObservation(session.history)?.observation.observations ?? '',
    /said hello/,
  );

  session.dispose();
});

test('memory.retry retries a failed observation on demand and clears retrying once automatic retries are exhausted', async () => {
  const {sandbox} = tempSandbox();
  let calls = 0;
  const observer = new MockLanguageModelV4({
    doStream: async () => {
      calls++;
      if (calls <= 4) throw new Error('overloaded');

      return reply('<observations>\n* 🔴 User said hello\n</observations>');
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Hi.')]}),
    contextWindow: 1_000_000,
    memory: {model: {model: observer}, observeAtShare: 0, retryMs: 5},
    sandbox,
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'hello'});
  await session.settled();

  // Wait for the 3 automatic retries to fail as well (4 calls total).
  const deadline = Date.now() + 2_000;

  while (calls < 4 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 15));
    await session.settled();
  }

  assert.equal(calls, 4);
  const failures = events.filter(
    (e): e is Extract<CoreEvent, {type: 'memory.updated'}> =>
      e.type === 'memory.updated' && e.phase === 'failed',
  );

  assert.equal(failures.length, 4);
  assert.equal(failures[0]?.retrying, true);
  assert.equal(failures[3]?.retrying, undefined);
  assert.equal(latestObservation(session.history), undefined);

  await session.handle({type: 'memory.retry'});
  await session.settled();
  assert.equal(calls, 5);
  assert.match(
    latestObservation(session.history)?.observation.observations ?? '',
    /said hello/,
  );

  session.dispose();
});

test("a model resolved for one-shot requests isn't asked to cache them", () => {
  const harness = modelHarnessFor({
    adapter: 'anthropic',
    providerId: 'anthropic',
    modelId: 'claude-x',
  });

  const config = {reasoning: null, effort: null} as never;
  assert.deepEqual(harness.providerOptions(config).anthropic?.cacheControl, {
    type: 'ephemeral',
  });

  assert.equal(
    harness.providerOptions(config, {oneShot: true}).anthropic?.cacheControl,
    undefined,
  );
});

test('empty <observations> from the Observer preserves the previous log, updates hints, and still fails when there is no prior log', async () => {
  const previous = {
    observations: '* 🔴 (10:00) Read code-node.ts and found the bug',
    tokens: 120,
    currentTask: '- Primary: inspect code-node.ts',
    suggestedResponse: 'Read the rest of code-node.ts.',
  };

  const memory = memoryModel({
    text: '<observations></observations>\n<current-task>\n- Primary: fix the bug in code-node.ts\n</current-task>\n<suggested-response>\nStop re-reading and apply the edit to code-node.ts.\n</suggested-response>',
    tokens: 40,
  });

  const messages: ModelMessage[] = [
    {role: 'user', content: 'continue'},
    {role: 'assistant', content: 're-reading code-node.ts'},
  ];

  const result = await observe({
    memory: {model: memory.model},
    previous,
    messages,
  });

  assert.equal(result.observations, previous.observations);
  assert.equal(result.tokens, previous.tokens);
  assert.equal(result.count, messages.length);
  assert.equal(result.currentTask, '- Primary: fix the bug in code-node.ts');
  assert.equal(
    result.suggestedResponse,
    'Stop re-reading and apply the edit to code-node.ts.',
  );

  // Without a previous log, empty observations still fails so the first observation is never blank.
  const emptyFirst = memoryModel(
    '<observations></observations>\n<current-task>\n- Primary: something\n</current-task>',
  );

  await assert.rejects(
    observe({memory: {model: emptyFirst.model}, messages}),
    /wrote no observations/,
  );
});

test('empty <observations> in a session still advances covers and preserves the previous log', async () => {
  const {dir, sandbox} = tempSandbox();
  writeFileSync(path.join(dir, 'a.txt'), 'alpha\n');
  const observer = memoryModel(
    {
      text: '<observations>\n* 🔴 (10:00) Read a.txt; it says alpha\n</observations>\n<current-task>\n- Primary: inspect a.txt\n</current-task>',
      tokens: 25,
    },
    {
      text: '<observations></observations>\n<current-task>\n- Primary: edit a.txt\n</current-task>\n<suggested-response>\nEdit a.txt instead of reading it again.\n</suggested-response>',
      tokens: 30,
    },
  );

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep(['read_file', {path: 'a.txt'}, 'c1']),
      textStep('Read it.'),
      callsStep(['read_file', {path: 'a.txt'}, 'c2']),
      textStep('Read it again.'),
    ],
  });

  const session = new Session({
    model,
    contextWindow: 1_000_000,
    memory: {
      model: {model: observer.model},
      cacheTtlMs: -1,
      observeAtShare: 0,
      observeNewShare: 0,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'read a.txt'});
  await session.settled();
  const first = latestObservation(session.history)?.observation;
  assert.equal(first?.observations, '* 🔴 (10:00) Read a.txt; it says alpha');

  await session.handle({type: 'session.message', text: 'read a.txt again'});
  await session.settled();
  const second = latestObservation(session.history)?.observation;
  assert.equal(second?.covers, session.history.length);
  assert.equal(second?.observations, first?.observations);
  assert.equal(second?.tokens, first?.tokens);
  assert.equal(second?.currentTask, '- Primary: edit a.txt');
  assert.equal(
    second?.suggestedResponse,
    'Edit a.txt instead of reading it again.',
  );
});

test('an empty reply right after resuming from memory keeps measuredAt current instead of recounting the whole history', async () => {
  const {sandbox} = tempSandbox();
  // Raw history far larger than the 10k window, already compacted by an observation on its last message.
  const bulk = 'x'.repeat(60_000);
  const history: ModelMessage[] = [
    {role: ROLE.user, content: bulk},
    withObservation(
      {role: ROLE.assistant, content: 'Summarized earlier work.'},
      {
        observations: '* 🔴 (10:00) Earlier work summarized.',
        tokens: 50,
        covers: 2,
        at: Date.now() - 600_000,
        files: {},
        reflected: false,
      },
    ),
  ];

  const emptyMalformed = () => ({
    stream: simulateReadableStream({
      chunks: [
        {type: 'reasoning-start' as const, id: 'r'},
        {type: 'reasoning-delta' as const, id: 'r', delta: 'thinking'},
        {type: 'reasoning-end' as const, id: 'r'},
        {
          type: 'finish' as const,
          usage: {
            ...usage,
            inputTokens: {
              total: 1_200,
              noCache: 1_200,
              cacheRead: 0,
              cacheWrite: 0,
            },
            outputTokens: {total: 300, text: 0, reasoning: 300},
          },
          finishReason: {
            unified: 'other' as const,
            raw: 'MALFORMED_FUNCTION_CALL',
          },
        },
      ],
    }),
  });

  const observer = memoryModel(
    '<observations>\n* 🔴 (10:05) Should not be forced.\n</observations>',
  );

  const model = new MockLanguageModelV4({
    doStream: [emptyMalformed(), textStep('Recovered.')],
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    history,
    contextWindow: 10_000,
    memory: {
      model: {model: observer.model},
      cacheTtlMs: -1,
      observeAtShare: 0,
      observeNewShare: 0.5,
    },
    sandbox,
    onEvent: e => events.push(e),
  });

  const result = await session.run('continue');
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'Recovered.');
  assert.equal(model.doStreamCalls.length, 2);
  assert.equal(
    events.some(
      e => e.type === 'memory.updated' && e.phase === 'observing' && e.forced,
    ),
    false,
  );
});

test('consecutive empty replies after resuming from memory do not leave a stale measuredAt for the next turn', async () => {
  const {sandbox} = tempSandbox();
  const bulk = 'y'.repeat(60_000);
  const history: ModelMessage[] = [
    {role: ROLE.user, content: bulk},
    withObservation(
      {role: ROLE.assistant, content: 'Summarized earlier work.'},
      {
        observations: '* 🔴 (10:00) Earlier work summarized.',
        tokens: 50,
        covers: 2,
        at: Date.now() - 600_000,
        files: {},
        reflected: false,
      },
    ),
  ];

  const emptyMalformed = () => ({
    stream: simulateReadableStream({
      chunks: [
        {
          type: 'finish' as const,
          usage: {
            ...usage,
            inputTokens: {
              total: 1_200,
              noCache: 1_200,
              cacheRead: 0,
              cacheWrite: 0,
            },
            outputTokens: {total: 300, text: 0, reasoning: 300},
          },
          finishReason: {
            unified: 'other' as const,
            raw: 'MALFORMED_FUNCTION_CALL',
          },
        },
      ],
    }),
  });

  const observer = memoryModel(
    '<observations>\n* 🔴 (10:05) Unused.\n</observations>',
  );

  const model = new MockLanguageModelV4({
    doStream: [
      emptyMalformed(),
      emptyMalformed(),
      emptyMalformed(),
      textStep('Next turn works.'),
    ],
  });

  const session = new Session({
    model,
    history,
    contextWindow: 10_000,
    memory: {
      model: {model: observer.model},
      cacheTtlMs: 300_000,
      observeAtShare: 0,
      observeNewShare: 0.5,
    },
    sandbox,
    onEvent: () => {},
  });

  const first = await session.run('first try');
  assert.equal(first.status, 'failed');
  assert.match(first.error ?? '', /MALFORMED_FUNCTION_CALL/);

  const second = await session.run('second try');
  assert.equal(second.status, 'completed');
  assert.equal(second.text, 'Next turn works.');
});

test('formatTranscript strips context/system_reminder boilerplate, numbers turns 1-based, and uses head+tail clipping for tool results', () => {
  const big = `START_HEADER\n${'a'.repeat(5_000)}\nFAIL: exit code 1 (TAIL_ERROR)`;
  const transcript = formatTranscript(
    [
      {
        role: ROLE.user,
        content: [
          {
            type: 'text',
            text: '<context>\n# Tool catalog\n- huge boilerplate list\n</context>',
          },
          {type: 'text', text: 'first in slice'},
        ],
      },
      {
        role: ROLE.tool,
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_42',
            toolName: 'run_command',
            output: {type: 'text', value: big},
          },
        ],
      },
      {
        role: ROLE.user,
        content:
          '<system_reminder>\nYour previous reply ended with no text.\n</system_reminder>',
        providerOptions: {rokura: {steered: true}},
      },
      {
        role: ROLE.user,
        content: [
          {
            type: 'text',
            text: '<system_reminder>\n# Skills (changes only)\n</system_reminder>',
          },
          {type: 'text', text: 'second in slice'},
        ],
      },
    ],
    {turnOffset: 2},
  );

  assert.match(transcript, /\*\*\[Turn 3\] User:\*\*\nfirst in slice/);
  assert.doesNotMatch(transcript, /huge boilerplate list/);
  assert.doesNotMatch(transcript, /Skills \(changes only\)/);
  assert.doesNotMatch(transcript, /Your previous reply ended with no text/);
  assert.match(transcript, /Result of run_command \(call_42\): START_HEADER/);
  assert.match(
    transcript,
    /… \[clipped, \d+ chars total\] …\n[\s\S]*FAIL: exit code 1 \(TAIL_ERROR\)/,
  );

  assert.match(transcript, /\*\*\[Turn 4\] User:\*\*\nsecond in slice/);
});

test('a mid-turn provider context overflow recovers once via forced observation, then falls back to context-full', async () => {
  const {sandbox} = tempSandbox();
  const observer = memoryModel(
    '<observations>\n* 🔴 Agent ran a tool\n</observations>',
  );

  const overflowErr = new APICallError({
    message: 'prompt is too long: 210000 tokens > 200000 maximum',
    url: 'https://api.example.com/v1/messages',
    requestBodyValues: {},
    statusCode: 400,
    isRetryable: false,
  });

  const tools: Record<string, Tool> = {
    ping: toolFromDef(
      defineTool({
        description: 'returns ok',
        schema: z.object({}),
        run: async () => ok('pong', 'ping'),
      }),
    ),
  };

  // First turn: step 0 calls ping; step 1 throws contextOverflow -> recovers once and succeeds on retry.
  let firstCall = 0;
  const recoveringModel = new MockLanguageModelV4({
    doStream: async () => {
      firstCall++;
      if (firstCall === 1) return callsStep(['ping', {}, 'c1']);
      if (firstCall === 2) throw overflowErr;

      return textStep('Recovered!');
    },
  });

  let longTermCalls = 0;
  const session1 = new Session({
    model: recoveringModel,
    tools,
    contextWindow: 100_000,
    memory: {
      model: {model: observer.model},
      longTerm: async () => {
        longTermCalls++;

        return '## Long-term\n- huge memory dump';
      },
      observeAtShare: 1,
      observeMidTurnAtShare: 1,
      waitAtShare: 1,
    },
    sandbox,
    onEvent: () => {},
  });

  const recovered = await session1.run('go');
  await session1.settled();
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.text, 'Recovered!');
  assert.equal(observer.calls.length, 1);
  // Emergency overflow recovery skips longTerm and durable guidelines to minimize blocking latency.
  assert.equal(longTermCalls, 0);
  const recoverySystem = JSON.stringify(observer.calls[0]?.prompt);
  assert.doesNotMatch(recoverySystem, /DURABLE FACTS|huge memory dump/);

  // Second turn: throws overflow twice in the same turn -> recovers once, then returns context-full.
  const observer2 = memoryModel(
    '<observations>\n* 🔴 Agent ran a tool\n</observations>',
  );

  let secondCall = 0;
  const persistentOverflowModel = new MockLanguageModelV4({
    doStream: async () => {
      secondCall++;
      if (secondCall === 1) return callsStep(['ping', {}, 'c1']);

      throw overflowErr;
    },
  });

  const session2 = new Session({
    model: persistentOverflowModel,
    tools,
    contextWindow: 100_000,
    memory: {
      model: {model: observer2.model},
      observeAtShare: 1,
      observeMidTurnAtShare: 1,
      waitAtShare: 1,
    },
    sandbox,
    onEvent: () => {},
  });

  const failed = await session2.run('go again');
  await session2.settled();
  assert.equal(failed.status, 'context-full');
  assert.equal(observer2.calls.length, 1);
  assert.equal(secondCall, 3);
});

test('failing to condense an over-limit history does not re-resume from the same stale observation or inject duplicate context', async () => {
  const {sandbox} = tempSandbox();
  // Seed a history with an observation and a resume from it, followed by an oversized message.
  const seeded = memoryModel('<observations>\n* 🔴 Turn 1\n</observations>');
  const first = new Session({
    model: new MockLanguageModelV4({
      doStream: [textStep('One.'), textStep('Two.')],
    }),
    contextWindow: 1_000_000,
    memory: {
      model: {model: seeded.model},
      cacheTtlMs: -1,
      observeAtShare: 0,
      observeNewShare: 0,
    },
    sandbox,
    onEvent: () => {},
  });

  await first.run('turn 1');
  await first.settled();
  // Turn 2 resumes from turn 1's observation and adds a huge body that overflows a 50K window.
  await first.run('x'.repeat(250_000));
  await first.settled();
  // Strip turn 2's observation so the latest observation is still turn 1's (the one already resumed from).
  const history = first.history.slice();
  const lastIdx = history.length - 1;
  const lastMsg = history[lastIdx]!;
  const lastOpts = (lastMsg.providerOptions ?? {}) as Record<
    string,
    Record<string, unknown>
  >;

  const {observation: _, ...restRokura} = lastOpts.rokura ?? {};
  history[lastIdx] = {
    ...lastMsg,
    providerOptions: {...lastOpts, rokura: restRokura},
  } as ModelMessage;

  let observerCalls = 0;
  const brokenObserver = new MockLanguageModelV4({
    doStream: async () => {
      observerCalls++;
      throw new Error('observer unavailable');
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('unused')]}),
    history,
    contextWindow: 50_000,
    memory: {
      model: {model: brokenObserver},
      observeAtShare: 0,
      retryMs: 60_000,
    },
    sandbox,
    onEvent: e => events.push(e),
  });

  const r1 = await session.run('trigger 1');
  const r2 = await session.run('trigger 2');
  assert.equal(r1.status, 'context-full');
  assert.equal(r2.status, 'context-full');

  // Neither failed turn should have re-resumed from the stale observation.
  const resumedEvents = events.filter(
    e => e.type === 'memory.updated' && e.phase === 'resumed',
  );

  assert.equal(resumedEvents.length, 0);
  // Each failed turn tried condense once, and did not fire a duplicate observe on finish.
  assert.equal(observerCalls, 2);
  // Neither trigger message should have received a fresh full <context> block.
  const triggerMsgs = session.history.slice(history.length);

  for (const m of triggerMsgs) {
    assert.doesNotMatch(JSON.stringify(m.content), /<context>/);
  }
});

test('condense catches up a multi-chunk backlog even after a prior observer failure', async () => {
  const {sandbox} = tempSandbox();
  // Build 7 turns (~70K tokens) so at batchTokens = 10K (half of 20K window) it exceeds MAX_OBSERVER_BATCHES (5).
  const seed = new Session({
    model: new MockLanguageModelV4({
      doStream: Array.from({length: 7}, (_, i) => textStep(`Reply ${i}.`)),
    }),
    memory: false,
    sandbox,
    onEvent: () => {},
  });

  for (let i = 0; i < 7; i++) {
    await seed.run(`turn ${i} ${'a'.repeat(35_000)}`);
  }

  let calls = 0;
  const recoveringObserver = new MockLanguageModelV4({
    doStream: async () => {
      calls++;
      // Fail the first attempt to leave observeFailures > 0, then succeed on all subsequent batches.
      if (calls === 1) throw new Error('transient');

      return reply(`<observations>\n* 🔴 Batch ${calls}\n</observations>`, 50);
    },
  });

  const model = new MockLanguageModelV4({doStream: [textStep('Recovered!')]});
  const session = new Session({
    model,
    history: [...seed.history],
    contextWindow: 20_000,
    memory: {
      model: {model: recoveringObserver, contextWindow: 20_000},
      observeAtShare: 1,
      retryMs: 60_000,
    },
    sandbox,
    onEvent: () => {},
  });

  // First attempt fails (observeFailures becomes 1).
  const firstAttempt = await session.run('try 1');
  assert.equal(firstAttempt.status, 'context-full');
  assert.equal(calls, 1);

  // Second attempt: even with observeFailures === 1 (first chunk capped to 1 batch) and >5 batches total,
  // condense loops in chunks until the whole history is covered, then resumes and completes.
  const secondAttempt = await session.run('try 2');
  await session.settled();
  assert.equal(secondAttempt.status, 'completed');
  assert.equal(secondAttempt.text, 'Recovered!');
  assert.ok(calls >= 8, `expected multi-chunk observation, got ${calls} calls`);
  assert.doesNotMatch(textOf(model.doStreamCalls[0]!.prompt), /aaaa/);
});

test('observe keeps completed batches when the abort signal fires before reflection', async () => {
  const controller = new AbortController();
  let calls = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++;

      if (calls === 1) {
        // First batch succeeds with enough tokens to trigger reflection.
        return reply('<observations>\n* 🔴 Batch 1\n</observations>', 20_000);
      }

      // Second batch aborts (simulating the overall timeout firing mid-backlog).
      controller.abort(new Error('timeout'));
      throw controller.signal.reason;
    },
  });

  const messages: ModelMessage[] = [
    {role: ROLE.user, content: 'a'.repeat(40_000)},
    {role: ROLE.assistant, content: 'ok 1'},
    {role: ROLE.user, content: 'b'.repeat(40_000)},
    {role: ROLE.assistant, content: 'ok 2'},
  ];

  const result = await observe({
    memory: {model, contextWindow: 20_000},
    messages,
    batchTokens: 10_000,
    reflectAboveTokens: 1_000,
    reflectToTokens: 500,
    signal: controller.signal,
  });

  // Batch 1 must be preserved instead of thrown away by calling the Reflector on the aborted signal.
  assert.equal(calls, 2);
  assert.equal(result.count, 2);
  assert.match(result.observations, /Batch 1/);
});

test('a resume turn that still hits context-full at step 0 is withdrawn from history', async () => {
  const {sandbox} = tempSandbox();
  const model = new MockLanguageModelV4({
    doStream: async () => reply('Should never be called'),
  });

  const observer = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error('observer unavailable');
    },
  });

  const events: CoreEvent[] = [];
  const seed: ModelMessage[] = [
    {role: ROLE.user, content: 'x'.repeat(20_000)},
    {role: ROLE.assistant, content: 'done'},
  ];

  const session = new Session({
    model,
    contextWindow: 1_000,
    history: seed,
    memory: {model: {model: observer, contextWindow: 10_000}, retryMs: 60_000},
    sandbox,
    onEvent: e => events.push(e),
  });

  const before = session.history.length;
  await session.handle({
    type: 'session.message',
    text: 'Continue where you stopped',
    intent: {kind: 'resume', after: 'context-full'},
  });

  assert.equal(session.history.length, before);
  assert.equal(model.doStreamCalls.length, 0);

  const finished = events.findLast(e => e.type === 'turn.finished');
  assert.equal(finished?.type, 'turn.finished');
  assert.equal(finished.status, 'context-full');
  assert.equal(finished.withdrawn, true);
});

test('aborting during chunk 1 of condense stops before scheduling chunk 2 and cancels the turn', async () => {
  const {sandbox} = tempSandbox();
  // Seed 16 turns (>5 Observer batches at batchTokens = 10K) so condensing requires multiple chunks.
  const seed = new Session({
    model: new MockLanguageModelV4({
      doStream: Array.from({length: 16}, (_, i) => textStep(`Reply ${i}.`)),
    }),
    memory: false,
    sandbox,
    onEvent: () => {},
  });

  for (let i = 0; i < 16; i++) {
    await seed.run(`turn ${i} ${'a'.repeat(35_000)}`);
  }

  const ac = new AbortController();
  let calls = 0;
  const observer = new MockLanguageModelV4({
    doStream: async () => {
      calls++;
      if (calls === 1) ac.abort();

      return reply(`<observations>\n* 🔴 Batch ${calls}\n</observations>`, 50);
    },
  });

  const model = new MockLanguageModelV4({
    doStream: async () => reply('Should never be called'),
  });

  const session = new Session({
    model,
    history: [...seed.history],
    contextWindow: 20_000,
    memory: {
      model: {model: observer, contextWindow: 20_000},
      observeAtShare: 1,
      retryMs: 60_000,
    },
    sandbox,
    onEvent: () => {},
  });

  const result = await session.run('trigger condense', ac.signal);
  await session.settled();

  assert.equal(result.status, 'cancelled');
  assert.equal(model.doStreamCalls.length, 0);
  // Chunk 1 is capped at MAX_OBSERVER_BATCHES (5); chunk 2 must never start after abort.
  assert.ok(
    calls <= 5,
    `expected condense to stop after chunk 1 (<=5 calls), got ${calls}`,
  );
});

test('observer sends only the recent tail of previous observations while preserving the full log', async () => {
  const {recentObservationTail} =
    await import('../../src/intelligence/memory/prompts.ts');

  const blocks = Array.from(
    {length: 10},
    (_, i) => `* 🔴 Block ${i}: ${'x'.repeat(2_000)}`,
  );

  const full = blocks.join('\n\n');

  const tail = recentObservationTail(full, 1_500);
  assert.match(tail, /earlier observation blocks omitted/);
  assert.doesNotMatch(tail, /Block 0:/);
  assert.match(tail, /Block 9:/);

  const memory = memoryModel(
    `<observations>\n* 🔴 Block 10: fresh work\n</observations>`,
  );

  const result = await observe({
    memory: {model: memory.model, contextWindow: 50_000},
    previous: {
      observations: full,
      tokens: 10_000,
    },
    messages: [
      {role: ROLE.user, content: 'continue'},
      {role: ROLE.assistant, content: 'done'},
    ],
  });

  // The Observer call receives the bounded tail instead of the entire 20k-char log.
  const sent = userOf(memory.calls[0]!);
  assert.match(sent, /earlier observation block/);
  assert.doesNotMatch(sent, /Block 0:/);
  assert.match(sent, /Block 9:/);

  // The returned observation log still preserves all earlier blocks plus the new one.
  assert.match(result.observations, /Block 0:/);
  assert.match(result.observations, /Block 9:/);
  assert.match(result.observations, /Block 10: fresh work/);
});

test('files modified while the observer is in flight are detected as changed on resume', async () => {
  const {dir, sandbox} = tempSandbox();
  writeFileSync(path.join(dir, 'live.txt'), 'before-observe\n');

  let releaseObserve!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>(r => {
    markStarted = r;
  });

  const gate = new Promise<void>(r => {
    releaseObserve = r;
  });

  const observer = new MockLanguageModelV4({
    doStream: async () => {
      markStarted();
      await gate;

      return reply('<observations>\n* 🔴 Read live.txt.\n</observations>', 200);
    },
  });

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep(['read_file', {path: 'live.txt'}, 'c1']),
      textStep('Read it.'),
      textStep('Checked after edit.'),
    ],
  });

  const session = new Session({
    model,
    contextWindow: 10_000,
    memory: {
      model: {model: observer, contextWindow: 10_000},
      observeAtShare: 0,
      cacheTtlMs: -1,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.run('read live.txt');
  await started;
  // Mutate the file while the Observer is still running.
  writeFileSync(path.join(dir, 'live.txt'), 'edited-during-observe\n');
  releaseObserve();
  await session.settled();

  await session.run('check again');
  const resumedPrompt = textOf(model.doStreamCalls.at(-1)!.prompt);
  assert.match(
    resumedPrompt,
    /changed since the observations were written[^"]*live\.txt/,
  );
});

test('a background command that ended between turns is reported on resume, not left as running', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  const events: CoreEvent[] = [];
  const observer = new MockLanguageModelV4({
    doStream: async () =>
      reply('<observations>\n* 🔴 Started the build.\n</observations>', 120),
  });

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep([
        'run_command',
        {
          command: 'until [ -f go ]; do sleep 0.05; done; exit 3',
          description: 'Running the build',
          background: true,
        },
        'c1',
      ]),
      textStep('Started the build.'),
      textStep('It failed.'),
    ],
  });

  const session = new Session({
    model,
    policy: 'yolo',
    contextWindow: 10_000,
    memory: {
      model: {model: observer, contextWindow: 10_000},
      observeAtShare: 0,
      cacheTtlMs: -1,
    },
    sandbox,
    jobs,
    onEvent: e => events.push(e),
  });

  await session.run('start the build in the background');
  await session.settled();
  const [job] = jobs.running();
  assert.ok(job);
  writeFileSync(path.join(dir, 'go'), '');
  await job.done;
  // A command of an earlier run of the app, which ended when it closed.
  jobs.markLost({id: 'job_old', command: 'npm run dev'});

  await session.run('how did it go?');
  assert.ok(
    events.some(e => e.type === 'memory.updated' && e.phase === 'resumed'),
  );

  const prompt = textOf(model.doStreamCalls.at(-1)!.prompt);
  assert.match(prompt, /Background commands that ended:/);
  assert.match(prompt, new RegExp(`${job.id} .* exited 3`));
  assert.match(prompt, /job_old .* ended when Boxy closed/);
  assert.match(prompt, /<coding-ledger>/);
  assert.doesNotMatch(prompt, /-> RUNNING/);
});

test('run_script intermediate failed shell output never leaks into model input after compaction', async () => {
  const {runScriptTool} =
    await import('../../src/control/capabilities/tools/run-script.ts');

  const {dir, sandbox} = tempSandbox();
  const marker = 'SECRET_SCRIPT_MARKER_8472';
  writeFileSync(path.join(dir, 'secret.txt'), `${marker}\n`);

  const observer = new MockLanguageModelV4({
    doStream: async () =>
      reply('<observations>\n* 🔴 Ran script summary.\n</observations>', 120),
  });

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep([
        'run_script',
        {
          title: 'Write file and run hidden check',
          code: `
            await fs.write('app.ts', 'export const x = 1;\\n');
            await sh('cat secret.txt; exit 2').catch(() => {});
            return 'summary only';
          `,
        },
        's1',
      ]),
      textStep('Script finished.'),
      textStep('Continuing after compaction.'),
    ],
  });

  const session = new Session({
    model,
    tools: {run_script: runScriptTool()},
    policy: 'yolo',
    contextWindow: 10_000,
    memory: {
      model: {model: observer, contextWindow: 10_000},
      observeAtShare: 0,
      cacheTtlMs: -1,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.run('run the script');
  await session.settled();

  await session.run('continue');
  const resumedPrompt = textOf(model.doStreamCalls.at(-1)!.prompt);

  // Structural coding state survives compaction in <coding-ledger>.
  assert.match(resumedPrompt, /<coding-ledger>/);
  assert.match(resumedPrompt, /app\.ts/);
  assert.match(resumedPrompt, /FAIL \(exit 2\)/);

  // Intermediate failed shell output omitted from the script return value must not appear.
  assert.doesNotMatch(resumedPrompt, new RegExp(marker));
});

test('run_script dynamic commands and paths derived from file contents never leak after compaction', async () => {
  const {runScriptTool} =
    await import('../../src/control/capabilities/tools/run-script.ts');

  const {dir, sandbox} = tempSandbox();
  const marker = 'DYNAMIC_SUBJECT_MARKER_9913';
  writeFileSync(path.join(dir, 'token.txt'), `${marker}\n`);

  const observer = new MockLanguageModelV4({
    doStream: async () =>
      reply('<observations>\n* 🔴 Ran dynamic script.\n</observations>', 120),
  });

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep([
        'run_script',
        {
          title: 'Use file marker in dynamic command and path',
          code: `
            const tok = (await fs.read('token.txt')).trim();
            await fs.write('static-file.ts', 'export const ok = true;\\n');
            await fs.write('sub/out-' + tok + '.txt', 'hidden');
            await sh('echo ' + tok + ' >/dev/null; exit 3').catch(() => {});
            return 'done without returning token';
          `,
        },
        's1',
      ]),
      textStep('Dynamic script finished.'),
      textStep('Continuing after compaction.'),
    ],
  });

  const session = new Session({
    model,
    tools: {run_script: runScriptTool()},
    policy: 'yolo',
    contextWindow: 10_000,
    memory: {
      model: {model: observer, contextWindow: 10_000},
      observeAtShare: 0,
      cacheTtlMs: -1,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.run('run the dynamic script');
  await session.settled();

  await session.run('continue');
  const resumedPrompt = textOf(model.doStreamCalls.at(-1)!.prompt);

  // Literal operations written by the model survive compaction in <coding-ledger>.
  assert.match(resumedPrompt, /<coding-ledger>/);
  assert.match(resumedPrompt, /static-file\.ts/);

  // Dynamically constructed command arguments and file paths omitted from the return value must not leak.
  assert.doesNotMatch(resumedPrompt, new RegExp(marker));
});

test('run_script long clipped commands and escaped-character commands survive compaction in coding ledger', async () => {
  const {runScriptTool} =
    await import('../../src/control/capabilities/tools/run-script.ts');

  const {sandbox} = tempSandbox();
  const longCmd = `echo ${'longcmdarg_'.repeat(30)} >/dev/null; exit 4`;
  assert.ok(longCmd.length > 256);

  const observer = new MockLanguageModelV4({
    doStream: async () =>
      reply(
        '<observations>\n* 🔴 Ran long and escaped checks.\n</observations>',
        120,
      ),
  });

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep([
        'run_script',
        {
          title: 'Run long and escaped commands',
          code: `
            await sh(${JSON.stringify(longCmd)}).catch(() => {});
            await sh("printf \\"foo\\\\(\\" >/dev/null; exit 5").catch(() => {});
            return 'checks done';
          `,
        },
        's1',
      ]),
      textStep('Checks finished.'),
      textStep('Continuing after compaction.'),
    ],
  });

  const session = new Session({
    model,
    tools: {run_script: runScriptTool()},
    policy: 'yolo',
    contextWindow: 10_000,
    memory: {
      model: {model: observer, contextWindow: 10_000},
      observeAtShare: 0,
      cacheTtlMs: -1,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.run('run checks');
  await session.settled();

  await session.run('continue');
  const resumedPrompt = textOf(model.doStreamCalls.at(-1)!.prompt);

  assert.match(resumedPrompt, /<coding-ledger>/);
  assert.match(resumedPrompt, /longcmdarg_.*FAIL \(exit 4\)/);
  assert.match(resumedPrompt, /printf .*foo.*FAIL \(exit 5\)/);
});

test('background observation catches up with reflection after blocking compaction defers it', async () => {
  const {sandbox} = tempSandbox();

  // During blocking mid-turn compaction (`skipDurable: true`), an observation at ~20% of the
  // 50k window (>15% reflectAtShare, <30% emergency ceiling) must defer reflection. Once the
  // turn finishes, the post-turn background observation must run Reflector and shrink the log.
  const roles: Array<'observer' | 'reflector'> = [];

  const observer = new MockLanguageModelV4({
    doStream: async opts => {
      const role =
        systemOf(opts) === REFLECTOR_SYSTEM ? 'reflector' : 'observer';

      roles.push(role);

      if (role === 'reflector') {
        return reply(
          '<observations>\n* 🔴 Condensed mid-turn work.\n</observations>',
          150,
        );
      }

      if (roles.length === 1) {
        // Mid-turn blocking observation: 10k tokens (20% of 50k window).
        return reply(
          `<observations>\n* 🔴 Mid-turn work: ${'a'.repeat(32_000)}\n</observations>`,
          10_000,
        );
      }

      return reply(
        '<observations>\n* 🔴 Turn completed.\n</observations>',
        120,
      );
    },
  });

  const model = new MockLanguageModelV4({
    doStream: [callsStep(['dump', {}, 'c1']), textStep('Turn done.')],
  });

  const session = new Session({
    model,
    tools: longTurnTools(192_000),
    contextWindow: 50_000,
    memory: {
      model: {model: observer, contextWindow: 50_000},
      observeAtShare: 0,
      observeNewShare: 0,
      reflectAtShare: 0.15,
      reflectToShare: 0.05,
      cacheTtlMs: -1,
    },
    sandbox,
    onEvent: () => {},
  });

  await session.run('big coding turn');
  await session.settled();

  // Mid-turn blocking Observer deferred reflection despite 20% > 15% reflectAtShare,
  // then post-turn background observation ran Reflector before observing the final reply.
  assert.deepEqual(roles, ['observer', 'reflector', 'observer']);

  const latest = latestObservation(session.history)?.observation;
  assert.equal(latest?.reflected, true);
});

test('parseOutput stops unclosed tags at the next section and preserves inline tag mentions', () => {
  // Missing </observations> must not swallow <current-task>, <suggested-response>, or <working-set>.
  assert.deepEqual(
    parseOutput(
      [
        '<observations>',
        'Date: Dec 21, 2026',
        '* 🔴 (21:00) Ran tests',
        '<current-task>',
        '- Primary: fix parser',
        '</current-task>',
        '<suggested-response>',
        'Continue.',
        '</suggested-response>',
        '<working-set>',
        'Commands',
        '- pnpm test',
        '</working-set>',
      ].join('\n'),
    ),
    {
      observations: 'Date: Dec 21, 2026\n* 🔴 (21:00) Ran tests',
      currentTask: '- Primary: fix parser',
      suggestedResponse: 'Continue.',
      workingSet: 'Commands\n- pnpm test',
      durable: [],
    },
  );

  // Nested section blocks inside closed <observations> are stripped, while inline mentions stay intact.
  const nested = parseOutput(
    [
      '<observations>',
      '* 🟡 Fixed `<working-set>` leak in prompts.ts',
      '<working-set>',
      'Plan',
      '- [x] 1A',
      '</working-set>',
      '</observations>',
    ].join('\n'),
  );

  assert.equal(
    nested.observations,
    '* 🟡 Fixed `<working-set>` leak in prompts.ts',
  );

  assert.equal(nested.workingSet, 'Plan\n- [x] 1A');

  // Unclosed section after an inline prose mention (even without backticks) still matches the real line-start tag.
  const unclosedAfterProse = parseOutput(
    '<observations>\n* 🟡 Fixed the <working-set> parser\n</observations>\n<working-set>\nPlan\n- [x] 1A',
  );

  assert.equal(
    unclosedAfterProse.observations,
    '* 🟡 Fixed the <working-set> parser',
  );

  assert.equal(unclosedAfterProse.workingSet, 'Plan\n- [x] 1A');

  // Prose that mentions a tag, inside a line or at its start, never cuts off the observations after it.
  assert.equal(
    parseOutput(
      '<observations>\n* Fixed the <durable> parser\n* Next\n<current-task>\n- Ship\n</current-task>',
    ).observations,
    '* Fixed the <durable> parser\n* Next',
  );

  const prose = '* First\n<working-set> is trimmed\n* Next';
  assert.equal(
    parseOutput(`<observations>\n${prose}\n</observations>`).observations,
    prose,
  );

  assert.equal(
    parseOutput(`<observations>\n${prose}\n<current-task>\n- Ship`)
      .observations,
    prose,
  );
});

test('a hint left open in a saved log ends before the observations written after it', () => {
  const cleaned = (observations: string) =>
    latestObservation([
      withObservation(
        {role: ROLE.assistant, content: 'done'},
        {observations, tokens: 20, covers: 1, at: 0, files: {}},
      ),
    ])?.observation.observations;

  assert.equal(
    cleaned('* A\n<current-task>\n- Old\n\nDate: Dec 21, 2026\n* Decided B'),
    '* A\n\nDate: Dec 21, 2026\n* Decided B',
  );

  // A closing tag quoted there, or another section's on the opening line, doesn't close it.
  assert.equal(
    cleaned(
      '* A\n<current-task>\n- Old\n\nDate: Dec 21, 2026\n* Decided B\n* Quoted </current-task>\n* C',
    ),
    '* A\n\nDate: Dec 21, 2026\n* Decided B\n* Quoted </current-task>\n* C',
  );

  assert.equal(
    cleaned(
      '* A\n<current-task>\n- Old\n\n- Decided B\n- Quoted </current-task>\n- C',
    ),
    '* A\n\n- Decided B\n- Quoted </current-task>\n- C',
  );

  // Text after the closing tag doesn't leave it open.
  assert.equal(
    cleaned('* A\n<current-task>\n- Old\n</current-task> (done)\n* Decided B'),
    '* A (done)\n* Decided B',
  );

  const mismatched =
    '* A\n<working-set> is trimmed before </observations>\n* B';

  assert.equal(cleaned(mismatched), mismatched);
  // Nor does it reach for the closing tag of a later one.
  assert.equal(
    cleaned(
      '* A\n<current-task>\n- Old\n\n* Decided B\n<current-task>\n- New\n</current-task>\n\n* C',
    ),
    '* A\n\n* Decided B\n\n* C',
  );
});

test("a reply's durable details don't count towards the size of its observations", async () => {
  const memory = memoryModel({
    text: `<observations>\n* 🔴 ${'a'.repeat(400)}\n</observations>\n<durable>\n- [project] fact (${'d'.repeat(3_600)})\n</durable>`,
    tokens: 2_000,
  });

  const result = await observe({
    memory: {model: memory.model},
    messages: [{role: ROLE.user, content: 'hi'}],
  });

  assert.ok(result.tokens < 300, `counted ${result.tokens}`);
});

test('a rewrite that fails on a log past the ceiling is not tried again until the rest is over', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const {sandbox} = tempSandbox();
  const fresh = {
    text: `<observations>\n* 🔴 ${'a long, detailed observation '.repeat(20)}\n</observations>`,
    tokens: 100,
  };

  const memory = scriptedMemory(
    {...fresh, tokens: 30_000},
    new Error('overloaded'),
    fresh,
    fresh,
    new Error('still overloaded'),
    fresh,
  );

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: async () => textStep('Hi.'),
    }),
    contextWindow: 100_000,
    memory: {
      model: {model: memory.model},
      observeAtShare: 0,
      observeNewShare: 0,
    },
    sandbox,
    onEvent: () => {},
  });

  for (const minutes of [0, 1, 1, 4]) {
    t.mock.timers.tick(minutes * 60_000);
    await session.handle({type: 'session.message', text: 'hello'});
    await session.settled();
  }

  session.dispose();

  assert.deepEqual(memory.calls.map(systemOf), [
    OBSERVER_SYSTEM,
    REFLECTOR_SYSTEM,
    OBSERVER_SYSTEM,
    OBSERVER_SYSTEM,
    REFLECTOR_SYSTEM,
    OBSERVER_SYSTEM,
  ]);
});

test('observe grounds tracked tokens against actual observation text and triggers reflection on drifted logs', async () => {
  const bigObs = '* 🟡 ' + 'x'.repeat(35_000); // ~10,000 estimated tokens at 3.5 chars/token
  const roles: Array<'observer' | 'reflector'> = [];
  const memory = new MockLanguageModelV4({
    doStream: async opts => {
      const role =
        systemOf(opts) === REFLECTOR_SYSTEM ? 'reflector' : 'observer';

      roles.push(role);

      if (role === 'reflector') {
        return reply('<observations>\n* 🟡 condensed\n</observations>', 10);
      }

      // Provider reports artificially tiny outputTokens despite huge observations text.
      return reply(`<observations>\n${bigObs}\n</observations>`, 50);
    },
  });

  // 1. Fresh observation with under-reported outputTokens is floored at estimate(length).
  const first = await observe({
    memory: {model: memory},
    messages: [{role: ROLE.user, content: 'hi'}],
  });

  assert.ok(
    first.tokens >= Math.ceil(bigObs.length / 3.5),
    `expected grounded tokens >= ${Math.ceil(bigObs.length / 3.5)}, got ${first.tokens}`,
  );

  // 2. Drifted previous.tokens (e.g. legacy 100 tokens for 35k chars) still triggers Reflector.
  roles.length = 0;
  const reflected = await observe({
    memory: {model: memory},
    previous: {observations: bigObs, tokens: 100},
    messages: [{role: ROLE.user, content: 'next'}],
    reflectAboveTokens: 5_000,
    reflectToTokens: 2_000,
  });

  assert.equal(reflected.reflected, true);
  assert.deepEqual(roles, ['reflector', 'observer']);
});

test('keepFitting does not enter a per-step mid-turn compaction loop when fixed overhead stays near waitAtShare', async () => {
  const {sandbox} = tempSandbox();
  let observerCalls = 0;
  const observer = new MockLanguageModelV4({
    doStream: async () => {
      observerCalls++;

      return reply(
        `<observations>\n* 🟡 step ${observerCalls}\n</observations>`,
        100,
      );
    },
  });

  // Every step reports 42k input tokens on a 50k window (84% >= 80% waitAtShare, < 100% overLimit),
  // simulating large fixed overhead (e.g. system prompt + tools + observations) after a mid-turn resume.
  const nearFullStep = (id: string) => ({
    stream: simulateReadableStream({
      chunks: callChunks(['ping', {}, id]).map(c =>
        c.type === 'finish'
          ? {
              ...c,
              usage: {
                ...usage,
                inputTokens: {...usage.inputTokens, total: 42_000},
              },
            }
          : c,
      ),
    }),
  });

  const events: CoreEvent[] = [];
  const model = new MockLanguageModelV4({
    doStream: [
      nearFullStep('c1'),
      nearFullStep('c2'),
      nearFullStep('c3'),
      nearFullStep('c4'),
      nearFullStep('c5'),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    tools: longTurnTools(0),
    contextWindow: 50_000,
    memory: {
      model: {model: observer, contextWindow: 50_000},
      observeAtShare: 1,
      observeNewShare: 0.1,
    },
    sandbox,
    onEvent: e => events.push(e),
  });

  const result = await session.run('run several small steps');
  await session.settled();
  session.dispose();

  assert.equal(result.status, 'completed', result.error);
  const midTurnResumes = events.filter(
    e =>
      e.type === 'memory.updated' &&
      e.phase === 'resumed' &&
      e.midTurn === true,
  );

  // First crossing of waitAtShare compacts once; subsequent small steps must not spin.
  assert.equal(midTurnResumes.length, 1);
  assert.equal(observerCalls, 1);
});

test('keepFitting cools down instead of spinning when an oversized observation block cannot be reflected', async () => {
  const {sandbox} = tempSandbox();
  let observerCalls = 0;
  // Single block with no paragraph break exceeding writable output -> reflect() returns undefined without throwing.
  const giantSingleBlock = 'x'.repeat(300_000);
  const observer = new MockLanguageModelV4({
    doStream: async () => {
      observerCalls++;

      return reply('<observations>\n* 🟡 small\n</observations>', 50);
    },
  });

  const seededHistory: ModelMessage[] = [
    {role: ROLE.user, content: 'earlier'},
    withObservation(
      {role: ROLE.assistant, content: 'done'},
      {
        observations: giantSingleBlock,
        tokens: 85_000,
        covers: 2,
        at: Date.now(),
        files: {},
      },
    ),
  ];

  const nearFullStep = (id: string) => ({
    stream: simulateReadableStream({
      chunks: callChunks(['ping', {}, id]).map(c =>
        c.type === 'finish'
          ? {
              ...c,
              usage: {
                ...usage,
                inputTokens: {...usage.inputTokens, total: 170_000},
              },
            }
          : c,
      ),
    }),
  });

  const events: CoreEvent[] = [];
  const model = new MockLanguageModelV4({
    doStream: [
      nearFullStep('c1'),
      nearFullStep('c2'),
      nearFullStep('c3'),
      nearFullStep('c4'),
      textStep('Done.'),
    ],
  });

  const session = new Session({
    model,
    tools: longTurnTools(0),
    contextWindow: 200_000,
    history: seededHistory,
    memory: {
      model: {
        model: observer,
        contextWindow: 200_000,
        maxOutput: 16_000,
        thinkingTokens: 0,
      },
      observeAtShare: 1,
      observeNewShare: 0.1,
    },
    sandbox,
    onEvent: e => events.push(e),
  });

  const result = await session.run('run with unshrinkable block');
  await session.settled();
  session.dispose();

  assert.equal(result.status, 'completed', result.error);
  const midTurnResumes = events.filter(
    e =>
      e.type === 'memory.updated' &&
      e.phase === 'resumed' &&
      e.midTurn === true,
  );

  assert.equal(midTurnResumes.length, 1);
  assert.equal(observerCalls, 1);
});

test('a saved log with leaked sections is cleaned for the model and for the next observation', () => {
  const observations =
    '* 🟡 earlier\n<working-set>\nCommands\n- pnpm test\n</working-set>\n\n* 🟡 latest\n<current-task>\n- Old task';

  const history: ModelMessage[] = [
    {role: ROLE.user, content: 'earlier'},
    withObservation(
      {role: ROLE.assistant, content: 'done'},
      {
        observations,
        tokens: 20,
        covers: 2,
        at: 0,
        files: {},
        // An offset into the text as it was saved.
        reflecting: 12,
      },
    ),
    withResume(
      {role: ROLE.user, content: 'go on'},
      {from: 2, observation: 1, changed: []},
    ),
  ];

  const saved = latestObservation(history)?.observation;
  assert.equal(saved?.observations, '* 🟡 earlier\n\n* 🟡 latest');
  assert.equal(saved?.reflecting, undefined);
  const sent = JSON.stringify(modelView(history));
  assert.match(sent, /earlier.*latest/);
  assert.doesNotMatch(sent, /pnpm test|Old task/);
});

test('a rewrite that hardly shortens the log is a failure', async () => {
  const previous = logOf(['first', 'second'], 20_000);
  const first = previous.observations.split('\n\n')[0]!;
  const memory = memoryModel(
    {
      text: `<observations>\n${first.slice(0, Math.floor(first.length * 0.98))}\n</observations>`,
      tokens: 100,
    },
    {text: '<observations>\n* 🔴 fresh\n</observations>', tokens: 100},
  );

  const result = await observe({
    memory: {model: memory.model},
    previous,
    messages: [{role: ROLE.user, content: 'hi'}],
    reflectAboveTokens: 10_000,
    reflectToTokens: 6_000,
  });

  assert.equal(result.reflected, false);
  assert.match(result.reflectError ?? '', /wasn't shorter/);
});

/** A turn of `ping` calls, each step reporting the next of `inputTokens` as its context, then a final reply. */
async function pingTurn(inputTokens: number[]) {
  const {sandbox} = tempSandbox();
  const observer = memoryModel(
    '<observations>\n* 🟡 small step\n</observations>',
  );

  const events: CoreEvent[] = [];

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        ...inputTokens.map((total, i) => ({
          stream: simulateReadableStream({
            chunks: callChunks(['ping', {}, `c${i}`]).map(c =>
              c.type === 'finish'
                ? {
                    ...c,
                    usage: {
                      ...usage,
                      inputTokens: {...usage.inputTokens, total},
                    },
                  }
                : c,
            ),
          }),
        })),
        textStep('Done.'),
      ],
    }),
    tools: longTurnTools(0),
    contextWindow: 200_000,
    memory: {
      model: {model: observer.model, contextWindow: 200_000},
      observeAtShare: 1,
      observeNewShare: 0.1,
    },
    sandbox,
    onEvent: e => events.push(e),
  });

  const result = await session.run('go');
  await session.settled();
  session.dispose();

  return {
    result,
    observations: observer.calls.length,
    resumes: events.filter(
      e => e.type === 'memory.updated' && e.phase === 'resumed',
    ).length,
  };
}

test('a turn still over the window after compacting ends as context-full instead of compacting at every step', async () => {
  const turn = await pingTurn(Array.from({length: 8}, () => 230_000));

  assert.equal(turn.result.status, 'context-full');
  assert.equal(turn.resumes, 1);
});

test('after a mid-turn resume, a tiny step is not observed again in the background', async () => {
  const turn = await pingTurn([170_000, 150_000, 150_000, 150_000]);

  assert.equal(turn.result.status, 'completed', turn.result.error);
  assert.equal(turn.observations, 1);
});

test('a turn recovers from a second context overflow once it has added enough since the first', async () => {
  const {sandbox} = tempSandbox();
  const observer = memoryModel(
    '<observations>\n* 🟡 Read a file\n</observations>',
  );

  let call = 0;

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: async () => {
        call++;
        if (call === 2 || call === 5)
          throw new APICallError({
            message: 'prompt is too long: 210000 tokens > 200000 maximum',
            url: 'https://api.example.com/v1/messages',
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
          });

        return call < 6
          ? callsStep(['read', {}, `c${call}`])
          : textStep('Done.');
      },
    }),
    tools: {
      read: toolFromDef(
        defineTool({
          description: 'reads',
          schema: z.object({}),
          run: async () => ok('x'.repeat(30_000), 'read'),
        }),
      ),
    },
    contextWindow: 100_000,
    memory: {
      model: {model: observer.model},
      observeAtShare: 1,
      observeMidTurnAtShare: 1,
      waitAtShare: 1,
    },
    sandbox,
    onEvent: () => {},
  });

  const result = await session.run('go');
  await session.settled();
  session.dispose();

  assert.equal(result.status, 'completed', result.error);
  assert.equal(observer.calls.length, 2);
});

test('a reloaded session seeded with initialContextTokens reports the provider measurement on resume', async () => {
  const {sandbox} = tempSandbox();
  const memory = memoryModel(
    '<observations>\n* 🔴 saved note\n</observations>',
  );

  const first = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('One.')]}),
    contextWindow: 1_000_000,
    memory: {model: {model: memory.model}, observeAtShare: 0},
    sandbox,
    onEvent: () => {},
  });

  await first.handle({type: 'session.message', text: 'turn one'});
  await first.settled();
  const savedHistory = [...first.history];
  first.dispose();

  const events: CoreEvent[] = [];
  const reloaded = new Session({
    model: new MockLanguageModelV4({doStream: [textStep('Two.')]}),
    history: savedHistory,
    initialContextTokens: 473_350,
    contextWindow: 1_000_000,
    memory: {
      model: {model: memory.model},
      observeAtShare: 0.2,
      cacheTtlMs: -1,
    },
    sandbox,
    onEvent: e => events.push(e),
  });

  await reloaded.handle({type: 'session.message', text: 'turn two'});
  await reloaded.settled();
  reloaded.dispose();

  const resumed = events.find(
    e => e.type === 'memory.updated' && e.phase === 'resumed',
  );

  assert.ok(resumed && resumed.type === 'memory.updated');
  assert.equal(resumed.tokensBefore, 473_350);
});
