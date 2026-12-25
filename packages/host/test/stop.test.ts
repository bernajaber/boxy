import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {connectInMemory, createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

type ModelReply = Awaited<ReturnType<MockLanguageModelV4['doStream']>>;
type Chunk =
  ModelReply['stream'] extends ReadableStream<infer Part> ? Part : never;

const reply = (
  unified: 'stop' | 'tool-calls',
  chunks: Chunk[],
): ModelReply => ({
  stream: simulateReadableStream({
    chunks: [
      ...chunks,
      {type: 'finish', usage, finishReason: {unified, raw: unified}},
    ],
  }),
});

interface Script {
  title: string;
  code: string;
  background?: boolean;
}

/** A real host with one thread, whose model runs `scripts` in its first reply and then says it's done. */
async function scriptHost(t: TestContext, scripts: Script[]) {
  const dir = mkdtempSync(join(tmpdir(), 'werk-stop-'));
  const folder = join(dir, 'project');
  mkdirSync(folder);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({error: {message: 'offline'}}, {status: 401}),
  );

  const host = await createHost({
    env: {
      ...testEnv(join(dir, 'data')),
      featureFlags: {scriptMode: true},
    },
    loadCatalog: false,
  });

  const {context: ctx} = host;
  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
    {json: true},
  );

  t.after(async () => {
    client.close();
    await host.dispose();
    rmSync(dir, {recursive: true, force: true});
  });

  const events: CoreEvent[] = [];
  const waiting = new Set<() => void>();
  host.events.subscribe((name, value) => {
    if (name !== 'event') return;
    events.push(value as CoreEvent);
    for (const check of waiting) check();
  });

  /** The first event that `matches`, now or once it comes. */
  const event = (matches: (e: CoreEvent) => boolean) =>
    new Promise<CoreEvent>(resolve => {
      const check = () => {
        const found = events.find(matches);
        if (!found) return;
        waiting.delete(check);
        resolve(found);
      };

      waiting.add(check);
      check();
    });

  const credentialId = ctx.settings.addCredential(
    {
      name: 'Test',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'http://127.0.0.1:9/v1',
      apiKey: 'x',
    },
    listProviders(snapshotCatalog()),
  );

  const [modelId] = ctx.settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Test',
        modelId: 'test-model',
        credentialId,
        contextWindow: 64_000,
        reasoning: [],
      },
    ],
    snapshotCatalog(),
  );

  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? reply(
            'tool-calls',
            scripts.map((input, i) => ({
              type: 'tool-call',
              toolCallId: `c${i + 1}`,
              toolName: 'run_script',
              input: JSON.stringify(input),
            })),
          )
        : reply('stop', [
            {type: 'text-start', id: 't'},
            {type: 'text-delta', id: 't', delta: 'Done.'},
            {type: 'text-end', id: 't'},
          ]),
  });

  const runtime = ctx.runtime.bind(ctx);
  t.mock.method(ctx, 'runtime', (...args: Parameters<typeof runtime>) => ({
    ...runtime(...args),
    model,
  }));

  const project = ctx.store.createProject({
    name: 'p',
    sources: [{kind: 'folder', path: folder}],
  });

  const thread = ctx.store.createThread(project.id, 'stop', modelId);

  return {ctx, client, event, events, folder, thread};
}

test('after Stop, a background script the agent had lined up does not start', async t => {
  const {ctx, client, event, events, folder, thread} = await scriptHost(t, [
    {title: 'slow', code: 'log("up"); await new Promise(() => {});'},
    {
      title: 'later',
      background: true,
      code: 'await fs.write("later.txt", "x")',
    },
  ]);

  await client.invoke('messageThread', thread.id, {
    text: 'go',
    attachments: [],
  });

  await event(e => e.type === 'tool.started' && e.callId === 'c1');
  await client.invoke('sendToThread', thread.id, {type: 'session.cancel'});
  await event(e => e.type === 'turn.finished');

  assert.ok(!events.some(e => e.type === 'tool.started' && e.callId === 'c2'));
  assert.equal(existsSync(join(folder, 'later.txt')), false);
  assert.equal(ctx.threads.status(thread.id), 'idle');
});

for (const decision of ['approve', 'reject'] as const)
  test(`a thread is idle again once the card of a script that outlived its turn is answered: ${decision}`, async t => {
    const {ctx, client, event, folder, thread} = await scriptHost(t, [
      {
        title: 'later',
        background: true,
        code: `while (!(await fs.list()).includes('go.txt')) await new Promise(r => setTimeout(r, 20));
await fs.write("later.txt", "x")`,
      },
    ]);

    ctx.store.updateThread(thread.id, {policy: 'ask'});
    await client.invoke('messageThread', thread.id, {
      text: 'go',
      attachments: [],
    });

    await event(e => e.type === 'turn.finished');
    assert.equal(ctx.threads.status(thread.id), 'idle');

    writeFileSync(join(folder, 'go.txt'), '');
    const card = await event(e => e.type === 'approval.request');
    assert.equal(ctx.threads.status(thread.id), 'waiting');
    await client.invoke('sendToThread', thread.id, {
      type: 'approval.respond',
      requestId: card.type === 'approval.request' ? card.requestId : '',
      decision,
    });

    await event(e => e.type === 'approval.resolved');
    assert.equal(ctx.threads.status(thread.id), 'idle');
  });
