import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {modelHarnessFor} from '@n8n-werk/core';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {connectInMemory, createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

interface Part {
  text?: string;
  providerOptions?: Record<string, unknown>;
}

interface Sent {
  providerOptions?: Record<string, Record<string, unknown> | undefined>;
  prompt: {role: string; content: Part[] | string}[];
  tools?: unknown;
}

/** A language model that answers every call with one word and keeps what it was sent. */
function recordingModel() {
  const sent: Sent[] = [];

  return {
    sent,
    model: {
      specificationVersion: 'v4',
      provider: 'fake',
      modelId: 'fake',
      supportedUrls: {},
      async doGenerate() {
        throw new Error('unused');
      },
      async doStream(options: Sent) {
        sent.push(options);

        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({type: 'text-start', id: 't'});
              c.enqueue({type: 'text-delta', id: 't', delta: 'ok'});
              c.enqueue({type: 'text-end', id: 't'});
              c.enqueue({
                type: 'finish',
                usage,
                finishReason: {unified: 'stop', raw: 'stop'},
              });

              c.close();
            },
          }),
        };
      },
    },
  };
}

function folder(file: string): string {
  const root = mkdtempSync(path.join(tmpdir(), 'loop-cache-key-work-'));
  writeFileSync(path.join(root, 'AGENTS.md'), 'Use the project tools.');
  writeFileSync(path.join(root, file), '');

  return root;
}

test("a project's threads and forks send one cache key and the same tools, system prompt and first part; another project sends its own key", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'loop-cache-key-'));
  const host = await createHost({
    env: {...testEnv(dataDir), mcp: 'disabled'},
    loadCatalog: false,
  });

  const roots = new Map<string, string>();

  const rootOf = (workspaceId: string) => {
    const root = roots.get(workspaceId);
    assert.ok(root);

    return root;
  };

  let modelId = 'gpt-6';
  const {model, sent} = recordingModel();

  host.context.runtime = workspaceId =>
    ({
      model,
      modelHarness: modelHarnessFor({
        adapter: 'openai',
        providerId: 'openai',
        modelId,
      }),
      sandbox: new LocalSandbox({root: rootOf(workspaceId), isolation: 'none'}),
      inputs: {image: true, pdf: false},
      label: 'fake',
    }) as never;

  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  try {
    const project = async (name: string) => {
      const root = folder(`${name}.ts`);
      const before = new Set(host.context.store.workspaces.map(p => p.id));

      await client.invoke('createWorkspace', {
        name,
        sources: [{kind: 'folder', path: root}],
      });

      const made = host.context.store.workspaces.find(p => !before.has(p.id));
      assert.ok(made);
      roots.set(made.id, root);

      return made.id;
    };

    /** Runs one turn and gives back the request that carried `text`: its key and its first message's parts. */
    const turn = async (
      id: string,
      text: string,
      start: () => Promise<unknown>,
    ) => {
      const finished = new Promise<void>(resolve => {
        const off = client.on('event', event => {
          if (event.sessionId !== id || event.type !== 'turn.finished') return;
          off();
          resolve();
        });
      });

      await start();
      await finished;

      const request = sent.find(r =>
        r.prompt.some(
          m =>
            m.role === 'user' &&
            Array.isArray(m.content) &&
            m.content.some(part => part.text === text),
        ),
      );

      assert.ok(request, `no request carried "${text}"`);
      const first = request.prompt.find(m => m.role === 'user')?.content;
      assert.ok(Array.isArray(first));

      return {
        id,
        key: request.providerOptions?.openai?.promptCacheKey,
        before: [
          request.tools,
          request.prompt.filter(m => m.role === 'system'),
        ],
        parts: first,
      };
    };

    const start = (workspaceId: string, text: string) => {
      const id = randomUUID();

      return turn(id, text, () =>
        client.invoke('startThread', {
          workspaceId,
          id,
          text,
          attachments: [],
          autoTitle: false,
          observeOnFinish: false,
        }),
      );
    };

    const one = await project('one');
    const two = await project('two');
    const a = await start(one, 'first thread');
    writeFileSync(path.join(rootOf(one), 'later.ts'), '');
    const b = await start(one, 'second thread');
    const c = await start(two, 'other project');

    assert.equal(a.key, one);
    assert.equal(b.key, one);
    assert.equal(c.key, two);

    const titles = (part?: Part) =>
      [...(part?.text ?? '').matchAll(/^# (.+)$/gm)].map(m => m[1]);

    const [shared, own, typed] = a.parts;
    assert.equal(a.parts.length, 3);

    assert.deepEqual(
      a.parts.map(part => part.providerOptions),
      [
        {openai: {promptCacheBreakpoint: {mode: 'explicit'}}},
        undefined,
        undefined,
      ],
    );

    assert.deepEqual(titles(shared), [
      'Skills',
      'Long-term memory',
      'Tool catalog',
    ]);

    assert.ok(!shared?.text?.includes(a.id));
    assert.deepEqual(b.parts[0], shared);
    assert.deepEqual(b.before, a.before);

    assert.deepEqual(titles(own), [
      'Environment',
      'Top-level entries',
      'Pull request footer',
      'Pages',
      'Project instructions',
    ]);

    assert.match(own?.text ?? '', /Use the project tools\.\n<\/context>$/);
    assert.ok(own?.text?.includes(`pages/${a.id}/`));
    assert.equal(typed?.text, 'first thread');
    const ownOfB = b.parts[1]?.text ?? '';
    assert.ok(ownOfB.includes(`pages/${b.id}/`));
    assert.match(ownOfB, /later\.ts/);

    const known = new Set(host.context.store.threads.map(t => t.id));

    await client.invoke('forkThread', a.id, 1);

    const fork = host.context.store.threads.find(t => !known.has(t.id));
    assert.ok(fork);

    const forked = await turn(fork.id, 'in the fork', () =>
      client.invoke('messageThread', fork.id, {
        text: 'in the fork',
        attachments: [],
      }),
    );

    assert.equal(forked.key, one);
    assert.deepEqual(forked.parts, a.parts);
    assert.deepEqual(forked.before, a.before);

    const savedBot = await client.invoke('saveBot', null, {
      name: 'Scout',
      job: 'Watch CI.',
      mcpServers: [],
      access: {},
      policy: 'ask',
      routines: [],
    });

    roots.set(savedBot.workspaceId, rootOf(one));

    const botTurn = await turn(savedBot.threadId, 'bot check', () =>
      client.invoke('messageThread', savedBot.threadId, {
        text: 'bot check',
        attachments: [],
      }),
    );

    assert.equal(botTurn.key, savedBot.workspaceId);
    assert.ok(!titles(botTurn.parts[0]).includes('Bots'));
    assert.ok(titles(botTurn.parts[1]).includes('Bots'));

    modelId = 'gpt-5.5';
    const older = await start(one, 'older model');
    assert.equal(older.key, older.id);
  } finally {
    client.close();
    host.dispose();
  }
});
