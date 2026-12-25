import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';

import {createVertexAnthropic} from '@ai-sdk/google-vertex/anthropic';
import type {Sandbox} from '@n8n-werk/protocol';
import {wrapLanguageModel} from 'ai';
import {z} from 'zod';

import {
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {Session} from '../../src/control/loop/session.ts';
import {modelHarnessFor} from '../../src/intelligence/models/harness/registry.ts';
import {guardedFetch} from './budget.js';

const modelId = 'claude-opus-5-5';

function unavailable(): never {
  throw new Error('Host access disabled');
}

// Session builds a workspace snapshot even when watching is off. Never mount the host.
const sandbox: Sandbox = {
  mounts: [{name: 'Harbor', path: '.'}],
  platform: {os: 'linux', release: 'container', shell: '/bin/bash'},
  description:
    'Harbor container. Snapshot unavailable; use shell to inspect the actual workspace. Only shell is available.',
  readDir: async () => [],
  readAbsolute: async () => unavailable(),
  run: async () => unavailable(),
  resolve: unavailable,
  locate: unavailable,
  readFile: unavailable,
  writeFile: unavailable,
  stat: unavailable,
  exec: unavailable,
  isolate: unavailable,
};

const input = createInterface({input: process.stdin, crlfDelay: Infinity});
const lines = input[Symbol.asyncIterator]();

async function receive(field: 'instruction' | 'output'): Promise<string> {
  const line = await lines.next();
  if (line.done) throw new Error('EOF waiting for ' + field);
  const value = JSON.parse(line.value)?.[field];
  if (typeof value !== 'string') throw new Error('Expected string: ' + field);

  return value;
}

async function main() {
  const instruction = await receive('instruction');
  const vertex = createVertexAnthropic({
    project: 'instance-ai-494613',
    location: 'global',
    fetch: guardedFetch,
  });

  const controller = new AbortController();
  // Session disables SDK retries but can itself retry failed or empty streams.
  // Only an actual Harbor response authorizes another inference.
  const budgetDir = process.env.TB41_BUDGET_DIR;
  const uncapped = Boolean(
    budgetDir && existsSync(join(budgetDir, 'uncapped')),
  );

  let canRequest = true;
  const model = wrapLanguageModel({
    model: vertex(modelId),
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({params}) => {
        if (!uncapped && !canRequest) throw new Error('Model retries disabled');
        canRequest = false;

        return {...params, maxOutputTokens: uncapped ? 128_000 : 16_384};
      },
    },
  });

  const shell = toolFromDef({
    description:
      'Execute a shell command in the Harbor task container and return its output.',
    schema: z.object({command: z.string()}),
    async run({command}) {
      try {
        process.stdout.write(JSON.stringify({command}) + '\n');
        const output = await receive('output');
        canRequest = true;

        return ok(output, command);
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    },
  });

  const session = new Session({
    model,
    modelId: 'anthropic/' + modelId,
    modelHarness: modelHarnessFor({
      adapter: 'anthropic',
      providerId: 'anthropic',
      modelId,
    }),
    providerOptions: {
      anthropic: {
        effort: 'max',
        thinking: {type: 'adaptive'},
        cacheControl: {type: 'ephemeral'},
      },
    },
    sandbox,
    policy: 'yolo',
    tools: {shell},
    memory: false,
    watchWorkspace: false,
    onEvent(event) {
      if (
        !uncapped &&
        event.type === 'model.status' &&
        event.phase === 'retrying'
      ) {
        controller.abort(new Error(event.reason ?? 'Model retries disabled'));
      }
    },
  });

  try {
    const result = await session.run(instruction, controller.signal);
    controller.signal.throwIfAborted();
    if (result.status !== 'completed')
      throw new Error(result.error ?? result.status);
    process.stdout.write(JSON.stringify({done: true}) + '\n');
  } finally {
    session.dispose();
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  input.close();
}
