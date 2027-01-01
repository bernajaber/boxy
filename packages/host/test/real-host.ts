import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {localSandboxes} from '@n8n-werk/sandbox';

import {connectInMemory, createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

/**
 * Says "working on it" at once, then ends its answer. While `hold` is set it waits for the turn to be stopped instead of
 * ending, and while `silent` is set it does so without a word. Given a `call`, it makes it first, once.
 */
function fakeModel() {
  const model = {
    hold: false,
    silent: false,
    call: undefined as {toolName: string; input: object} | undefined,
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream({abortSignal}: {abortSignal?: AbortSignal}) {
      const {hold, silent, call} = model;
      model.call = undefined;

      return {
        stream: new ReadableStream({
          start(c) {
            abortSignal?.addEventListener('abort', () =>
              c.error(abortSignal.reason),
            );

            if (silent) return;
            c.enqueue({type: 'text-start', id: 't'});
            c.enqueue({type: 'text-delta', id: 't', delta: 'working on it'});
            if (hold) return;
            c.enqueue({type: 'text-end', id: 't'});
            if (call)
              c.enqueue({
                type: 'tool-call',
                toolCallId: 'call',
                toolName: call.toolName,
                input: JSON.stringify(call.input),
              });

            const reason = call ? 'tool-calls' : 'stop';
            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified: reason, raw: reason},
            });

            c.close();
          },
        }),
      };
    },
  };

  return model;
}

/** A host with its own settings, sessions and files, a project and a model; only the model's answers are made up. */
export async function realHost(
  t: TestContext,
  opts?: {isolation?: Parameters<typeof localSandboxes>[0]},
) {
  const dir = mkdtempSync(join(tmpdir(), 'boxy-real-host-'));
  const folder = join(dir, 'project');
  mkdirSync(folder);
  const env = testEnv(join(dir, 'data'));
  const host = await createHost({
    env: opts?.isolation
      ? {...env, sandboxes: localSandboxes(opts.isolation)}
      : env,
    loadCatalog: false,
  });

  t.after(async () => {
    await host.dispose(1000);
    rmSync(dir, {recursive: true, force: true});
  });

  const {context: ctx} = host;
  const model = fakeModel();
  const runtime = ctx.runtime.bind(ctx);
  ctx.runtime = ((...args: Parameters<typeof runtime>) => ({
    ...runtime(...args),
    model,
    memoryModel: undefined,
  })) as unknown as typeof ctx.runtime;

  const events: CoreEvent[] = [];
  host.events.subscribe((name, payload) => {
    if (name === 'event') events.push(payload as CoreEvent);
  });

  /** Waits for what the host does in its own time. */
  const until = async (check: () => boolean) => {
    const deadline = performance.now() + 20_000;

    while (!check()) {
      if (performance.now() > deadline)
        throw new Error(`Never came true: ${check}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };

  const addModel = () => {
    const catalog = snapshotCatalog();
    const credentialId = ctx.settings.addCredential(
      {
        name: 'Local',
        providerId: 'custom',
        adapter: 'openai-compatible',
        baseURL: 'http://127.0.0.1:9/v1',
        apiKey: 'x',
      },
      listProviders(catalog),
    );

    return ctx.settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Local model',
          modelId: 'local',
          credentialId,
          contextWindow: 100_000,
          reasoning: [],
        },
      ],
      catalog,
    )[0]!;
  };

  const modelId = addModel();
  const project = ctx.store.createWorkspace({
    name: 'demo',
    sources: [{kind: 'folder', path: folder}],
  });

  return {
    ctx,
    model,
    modelId,
    addModel,
    project,
    folder,
    until,
    client: connectInMemory(
      host.dispatcher(() => ({}) as never),
      host.events,
    ),
    /** The messages that started a turn in the thread, in order. */
    started: (threadId: string) =>
      events.flatMap(e =>
        e.sessionId === threadId && e.type === 'turn.started' ? [e.text] : [],
      ),
    /** Whether the thread's latest turn has said something. */
    talking: (threadId: string) =>
      events.findLast(
        e => e.sessionId === threadId && e.type !== 'context.updated',
      )?.type === 'assistant.delta',
    /** The approval card the thread waits on, if any. */
    card(threadId: string) {
      const last = events.findLast(e => e.sessionId === threadId);

      return last?.type === 'approval.request' ? last : undefined;
    },
    /** The thread has no turn starting, running or winding down. */
    quiet: (threadId: string) =>
      !ctx.isStartingTurn(threadId) &&
      !ctx.threads.running(threadId) &&
      ctx.threads.status(threadId) === 'idle',
  };
}
