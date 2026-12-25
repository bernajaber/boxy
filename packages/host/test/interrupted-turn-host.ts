import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {openStorage} from '../src/data/pg/open-storage.ts';
import {createHost, type HostOptions} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const usage = {
  inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 1, text: 1, reasoning: 0},
};

/** Answers with each reply in turn: text, a file to read, or nothing at all until the turn is stopped. */
export type Reply = {text: string} | {readFile: string} | 'hang';

export function fakeModel(replies: Reply[]) {
  return new MockLanguageModelV4({
    doStream: async ({abortSignal}) => {
      const reply = replies.shift() ?? {text: 'Done'};

      return {
        stream: new ReadableStream({
          start(c) {
            if (reply === 'hang') {
              abortSignal?.addEventListener('abort', () =>
                c.error(abortSignal.reason),
              );

              return;
            }

            if ('readFile' in reply)
              c.enqueue({
                type: 'tool-call',
                toolCallId: 'call',
                toolName: 'read_file',
                input: JSON.stringify({path: reply.readFile}),
              });
            else {
              c.enqueue({type: 'text-start', id: 't'});
              c.enqueue({type: 'text-delta', id: 't', delta: reply.text});
              c.enqueue({type: 'text-end', id: 't'});
            }

            const unified = 'readFile' in reply ? 'tool-calls' : 'stop';
            c.enqueue({
              type: 'finish',
              usage,
              finishReason: {unified, raw: unified},
            });

            c.close();
          },
        }),
      };
    },
  });
}

export async function openHost(
  dir: string,
  model: MockLanguageModelV4,
  options: Partial<HostOptions> = {},
) {
  const host = await createHost({
    env: testEnv(dir),
    loadCatalog: false,
    ...options,
  });

  host.context.runtime = () =>
    ({
      model,
      sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
      inputs: {image: true, pdf: false},
      label: 'fake',
    }) as never;

  return host;
}

// Run as a process of its own, to be killed in the middle of a turn: `interrupted-turn-host.ts <data folder>`.
if (process.argv[1] === import.meta.filename) {
  const dir = process.argv[2]!;
  const {storage} = await openStorage(dir, true);
  const host = await openHost(
    dir,
    fakeModel([{readFile: 'notes.txt'}, 'hang']),
    {
      storage,
      ownsDataDir: true,
    },
  );

  const {store} = host.context;
  const project = store.createProject({
    name: 'Site',
    sources: [{kind: 'folder', path: dir}],
  });

  const {id} = store.createThread(project.id, 'Deploy');
  await store.flush();
  await host.context.startTurn(id, {text: 'deploy the site', attachments: []});

  const poll = setInterval(async () => {
    const journal = await storage.threadLog.journal(id);
    if (!JSON.stringify(journal).includes('tool.finished')) return;
    if (!journal.some(e => e.checkpoint?.messages.some(m => m.role === 'tool')))
      return;
    clearInterval(poll);
    process.send!(id);
  }, 20);
}
