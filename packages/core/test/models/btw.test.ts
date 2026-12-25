import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ModelMessage} from 'ai';
import {MockLanguageModelV4, simulateReadableStream} from 'ai/test';

import {MAX_SEND_TOOL_RESULT_CHARS} from '../../src/control/loop/history.ts';
import {
  buildBtwMessages,
  modelHarnessFor,
  streamBtwAnswer,
} from '../../src/index.ts';
import {
  toolImageOutput,
  userContent,
} from '../../src/intelligence/attachments.ts';
import {withContextState} from '../../src/intelligence/context/context-block.ts';

test('buildBtwMessages snapshots history without mutating it and closes unanswered tool calls', () => {
  const history: ModelMessage[] = [
    {role: 'user', content: 'Run the tests'},
    {
      role: 'assistant',
      content: [
        {type: 'text', text: 'Running tests now.'},
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: 'run_command',
          input: {command: 'pnpm test'},
        },
      ],
    },
  ];

  const beforeLen = history.length;
  const messages = buildBtwMessages(history, 'What package manager is this?');

  // Original history is untouched.
  assert.equal(history.length, beforeLen);

  // Unanswered tool call is closed with a synthetic tool result before the /btw user turn.
  const roles = messages.map(m => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'user']);

  const last = messages.at(-1)!;
  assert.equal(last.role, 'user');
  assert.ok(
    typeof last.content === 'string' &&
      last.content.includes('What package manager is this?') &&
      last.content.includes('/btw'),
  );
});

test('streamBtwAnswer streams deltas without tools and returns full text', async () => {
  let receivedMessages: unknown;
  let receivedTools: unknown;

  const model = new MockLanguageModelV4({
    doStream: async options => {
      receivedMessages = options.prompt;
      receivedTools = options.tools;

      return {
        stream: simulateReadableStream({
          chunks: [
            {type: 'text-start', id: 't1'},
            {type: 'text-delta', id: 't1', delta: 'It uses '},
            {type: 'text-delta', id: 't1', delta: 'pnpm.'},
            {type: 'text-end', id: 't1'},
            {
              type: 'finish',
              finishReason: {unified: 'stop', raw: 'stop'},
              usage: {
                inputTokens: {
                  total: 12,
                  noCache: 12,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 4, text: 4, reasoning: 0},
              },
            },
          ],
        }),
      };
    },
  });

  const history: ModelMessage[] = [{role: 'user', content: 'Hello'}];

  const deltas: string[] = [];
  const full = await streamBtwAnswer({
    model,
    history,
    question: 'Which package manager?',
    onDelta: d => deltas.push(d),
  });

  assert.equal(full, 'It uses pnpm.');
  assert.deepEqual(deltas, ['It uses ', 'pnpm.']);
  assert.equal(receivedTools, undefined);
  assert.ok(Array.isArray(receivedMessages) && receivedMessages.length >= 2);
});

test("a side question stands alone, so it asks for no cache points on the thread's workspace", async () => {
  let prompt: unknown;

  const model = new MockLanguageModelV4({
    doStream: async options => {
      prompt = options.prompt;

      return {
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'finish',
              finishReason: {unified: 'stop', raw: 'stop'},
              usage: {
                inputTokens: {
                  total: 1,
                  noCache: 1,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 0, text: 0, reasoning: 0},
              },
            },
          ],
        }),
      };
    },
  });

  const text = '<context>\nRules\n\nFiles\n</context>';
  const history = [
    withContextState(
      {role: 'user', content: [{type: 'text', text}]},
      {},
      true,
      text.indexOf('Rules') + 'Rules'.length,
    ),
  ];

  for (const config of [
    {adapter: 'anthropic', providerId: 'anthropic', modelId: 'claude'},
    {adapter: 'openai', providerId: 'openai', modelId: 'gpt-6'},
  ] as const) {
    await streamBtwAnswer({
      model,
      harness: modelHarnessFor(config),
      history,
      question: 'Which rules?',
      onDelta: () => {},
    });

    const first = (
      prompt as {
        role: string;
        content: {text: string; providerOptions?: unknown}[];
      }[]
    ).find(m => m.role === 'user');

    assert.deepEqual(
      first?.content.map(part => [part.text, part.providerOptions]),
      [[text, undefined]],
    );
  }
});

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function captureModel(onPrompt: (prompt: unknown) => void) {
  return new MockLanguageModelV4({
    doStream: async options => {
      onPrompt(options.prompt);

      return {
        stream: simulateReadableStream({
          chunks: [
            {type: 'text-start', id: 't1'},
            {type: 'text-delta', id: 't1', delta: 'ok'},
            {type: 'text-end', id: 't1'},
            {
              type: 'finish',
              finishReason: {unified: 'stop', raw: 'stop'},
              usage: {
                inputTokens: {
                  total: 5,
                  noCache: 5,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {total: 1, text: 1, reasoning: 0},
              },
            },
          ],
        }),
      };
    },
  });
}

test('streamBtwAnswer resolves tool and user rokura-attachment refs when readAttachment is provided', async () => {
  let receivedPrompt: unknown;
  const model = captureModel(p => {
    receivedPrompt = p;
  });

  const userMsg = await userContent(
    'Check this mockup',
    [
      {
        id: 'user-img-1',
        name: 'mockup.png',
        mediaType: 'image/png',
        size: PNG_1X1.length,
      },
    ],
    async () => new Uint8Array(PNG_1X1),
    {image: true, pdf: true},
  );

  const history: ModelMessage[] = [
    {role: 'user', content: userMsg},
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call-shot',
          toolName: 'browser_screenshot',
          input: {},
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-shot',
          toolName: 'browser_screenshot',
          output: toolImageOutput('Screenshot captured', [
            {id: 'shot-1', mediaType: 'image/png'},
          ]),
        },
      ],
    },
  ];

  const readIds: string[] = [];
  const answer = await streamBtwAnswer({
    model,
    harness: modelHarnessFor({
      adapter: 'anthropic',
      providerId: 'anthropic',
      modelId: 'claude-opus-5-6',
    }),
    history,
    question: 'What did the screenshot show?',
    readAttachment: async id => {
      readIds.push(id);

      return new Uint8Array(PNG_1X1);
    },
    modelInputs: {image: true, pdf: true},
    onDelta: () => {},
  });

  assert.equal(answer, 'ok');
  assert.deepEqual(readIds, ['user-img-1', 'shot-1']);
  assert.ok(!JSON.stringify(receivedPrompt).includes('rokura-attachment:'));
});

test('streamBtwAnswer strips rokura-attachment refs to text notes when no readAttachment is provided', async () => {
  let receivedPrompt: unknown;
  const model = captureModel(p => {
    receivedPrompt = p;
  });

  const userMsg = await userContent(
    'See attached',
    [
      {
        id: 'user-img-2',
        name: 'diagram.png',
        mediaType: 'image/png',
        size: PNG_1X1.length,
      },
    ],
    async () => new Uint8Array(PNG_1X1),
    {image: true, pdf: true},
  );

  const history: ModelMessage[] = [
    {role: 'user', content: userMsg},
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call-shot',
          toolName: 'browser_screenshot',
          input: {},
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-shot',
          toolName: 'browser_screenshot',
          output: toolImageOutput('Screenshot captured', [
            {id: 'shot-2', mediaType: 'image/png'},
          ]),
        },
      ],
    },
  ];

  const answer = await streamBtwAnswer({
    model,
    history,
    question: 'What tool ran?',
    onDelta: () => {},
  });

  assert.equal(answer, 'ok');
  const serialized = JSON.stringify(receivedPrompt);
  assert.ok(!serialized.includes('rokura-attachment:'));
  assert.ok(serialized.includes('diagram.png'));
  assert.ok(serialized.includes('browser_screenshot'));
});

test('streamBtwAnswer resolves images before openai-compatible moveToolMedia and respects modelInputs', async () => {
  let compatPrompt: unknown;
  const compatModel = captureModel(p => {
    compatPrompt = p;
  });

  const history: ModelMessage[] = [
    {role: 'user', content: 'Take a screenshot'},
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call-shot',
          toolName: 'browser_screenshot',
          input: {},
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-shot',
          toolName: 'browser_screenshot',
          output: toolImageOutput('Screenshot captured', [
            {id: 'shot-3', mediaType: 'image/png'},
          ]),
        },
      ],
    },
  ];

  await streamBtwAnswer({
    model: compatModel,
    harness: modelHarnessFor({
      adapter: 'openai-compatible',
      providerId: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4',
    }),
    history,
    question: 'What is on screen?',
    readAttachment: async () => new Uint8Array(PNG_1X1),
    modelInputs: {image: true, pdf: false},
    onDelta: () => {},
  });

  const compatJson = JSON.stringify(compatPrompt);
  assert.ok(!compatJson.includes('rokura-attachment:'));

  let textOnlyPrompt: unknown;
  const textOnlyModel = captureModel(p => {
    textOnlyPrompt = p;
  });

  await streamBtwAnswer({
    model: textOnlyModel,
    history,
    question: 'What is on screen?',
    readAttachment: async () => new Uint8Array(PNG_1X1),
    modelInputs: {image: false, pdf: false},
    onDelta: () => {},
  });

  const textOnlyJson = JSON.stringify(textOnlyPrompt);
  assert.ok(!textOnlyJson.includes('rokura-attachment:'));
  assert.ok(textOnlyJson.includes("doesn't take images"));
});

test('streamBtwAnswer caps oversized tool results before sending', async () => {
  let receivedPrompt: unknown;
  const model = captureModel(p => {
    receivedPrompt = p;
  });

  const huge = 'x'.repeat(MAX_SEND_TOOL_RESULT_CHARS + 50_000);
  const history: ModelMessage[] = [
    {role: 'user', content: 'Dump logs'},
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call-dump',
          toolName: 'run_script',
          input: {},
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-dump',
          toolName: 'run_script',
          output: {type: 'text', value: huge},
        },
      ],
    },
  ];

  await streamBtwAnswer({
    model,
    history,
    question: 'Done?',
    onDelta: () => {},
  });

  const serialized = JSON.stringify(receivedPrompt);
  assert.ok(serialized.includes('characters omitted'));
  assert.ok(serialized.length < huge.length);
});
