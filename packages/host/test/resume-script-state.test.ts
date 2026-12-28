import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {LocalSandbox} from '@n8n-werk/sandbox';

import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

interface Message {
  role: string;
  content: string | {type: string}[];
}

const usage = {
  inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 1, text: 1, reasoning: 0},
};

async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1_000 && !done(); i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(done(), `Timed out: ${what}`);
}

test('a turn that goes on after a restart knows that what its scripts kept is gone', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'werk-script-state-'));
  mkdirSync(join(dataDir, 'project'));
  let restarted = false;
  let thinking = false;
  let last: Message[] | undefined;

  // Keeps something in `state` with one script, and reads it with the next. The app restarts in between.
  const model = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake',
    supportedUrls: {},
    async doStream({
      prompt,
      abortSignal,
    }: {
      prompt: Message[];
      abortSignal?: AbortSignal;
    }) {
      const ran = prompt.filter(m => m.role === 'tool').length;

      if (ran === 1 && !restarted) {
        thinking = true;

        await new Promise((_, reject) =>
          abortSignal?.addEventListener('abort', () =>
            reject(abortSignal.reason),
          ),
        );
      }

      // Before it writes the script that reads what the first one kept.
      if (ran === 1) last = prompt;
      const code = [
        "state.sent = 'Ann and Bob';",
        "return state.sent ?? 'nobody yet';",
      ][ran];

      return {
        stream: new ReadableStream({
          start(c) {
            if (code)
              c.enqueue({
                type: 'tool-call',
                toolCallId: `call-${ran}`,
                toolName: 'run_script',
                input: JSON.stringify({title: 'A script', code}),
              });

            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified: code ? 'tool-calls' : 'stop', raw: 'x'},
            });

            c.close();
          },
        }),
      };
    },
  };

  const launch = async () => {
    const host = await createHost({
      env: {...testEnv(dataDir), mcp: 'disabled', globalSkills: false},
      loadCatalog: false,
      picksUpThreads: true,
    });

    host.context.runtime = () =>
      ({
        model,
        sandbox: new LocalSandbox({
          root: join(dataDir, 'project'),
          isolation: 'none',
        }),
        inputs: {image: true, pdf: false},
        label: 'fake',
      }) as never;

    return host;
  };

  let host = await launch();

  try {
    const {context} = host;
    const project = context.store.createWorkspace({
      name: 'p',
      sources: [{kind: 'folder', path: join(dataDir, 'project')}],
    });

    const {id} = context.store.createThread(
      project.id,
      't',
      undefined,
      undefined,
      'local',
      {policy: 'yolo'} as never,
    );

    await context.store.flush();
    await context.startTurn(id, {text: 'go', attachments: []});
    await until(() => thinking, 'the first script ran');

    // As an update does.
    context.threads.goOnAfterRestart();
    await host.dispose(1_000);
    restarted = true;
    host = await launch();
    await until(() => last !== undefined, 'the turn went on');

    // What the model was told since its first script: results and notes, not its own calls.
    const from = last!.findIndex(m => m.role === 'tool');
    const told = JSON.stringify(
      last!.slice(from).filter(m => m.role !== 'assistant'),
    );

    assert.match(
      told,
      /Ann and Bob|\bstate\b|Boxy (closed|restarted)/,
      'the model is not told that `state` is empty',
    );
  } finally {
    await host.dispose(1_000);
    rmSync(dataDir, {recursive: true, force: true});
  }
});
