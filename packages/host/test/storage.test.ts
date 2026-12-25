import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import type {SessionInfo} from '@n8n-werk/protocol/host-api/types';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {BINDINGS, BindingBackend} from '../src/data/host-bindings.ts';
import {MemoryBackend} from '../src/data/memory-backend.ts';
import {memoryStorage} from '../src/data/memory-storage.ts';
import {hostId} from '../src/host-id.ts';
import {connectInMemory, createHost, type Host} from '../src/index.ts';
import {testEnv} from './host-env.ts';

/** A model that answers "ok", so a turn ends on its own. */
function fakeRuntime(host: Host, work: string): void {
  host.context.runtime = () =>
    ({
      model: {
        specificationVersion: 'v4',
        provider: 'fake',
        modelId: 'fake',
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error('unused');
        },
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({type: 'text-start', id: 't'});
              c.enqueue({type: 'text-delta', id: 't', delta: 'ok'});
              c.enqueue({type: 'text-end', id: 't'});
              c.enqueue({
                type: 'finish',
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: {total: 1, text: 1, reasoning: 0},
                },
                finishReason: {unified: 'stop', raw: 'stop'},
              });

              c.close();
            },
          }),
        }),
      },
      sandbox: new LocalSandbox({root: work, isolation: 'none'}),
      inputs: {image: true, pdf: false},
      label: 'fake',
    }) as never;
}

test('a turn is in the usage ledger once, recorded or imported from before the ledger', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-storage-')));
  const work = join(dataDir, 'project');
  mkdirSync(work);
  const storage = memoryStorage();

  const open = () =>
    createHost({env: testEnv(dataDir), loadCatalog: false, storage});

  const host = await open();
  fakeRuntime(host, work);
  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  await client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: work}],
  });

  const projectId = host.context.store.projects[0]!.id;
  const threadId = randomUUID();

  const finished = new Promise<void>(resolve =>
    client.on('event', e => {
      if (e.type === 'turn.finished') resolve();
    }),
  );

  // Started without opening it, as the CLI does: opening a thread loads the ledger, which imports too.
  await client.invoke('startThread', {
    projectId,
    id: threadId,
    text: 'hello',
    attachments: [],
  });

  await finished;
  // The fake model skips the metering middleware, so the call is recorded by hand.
  host.context.usage.record({
    v: 1,
    at: Date.now(),
    feature: 'agent',
    threadId,
    projectId,
    modelId: 'fake/fake',
    modelName: 'Fake',
    providerId: 'fake',
    apiModel: 'fake',
    status: 'ok',
    usage: null,
    price: null,
    cost: null,
  });

  assert.equal((await host.context.usage.spend(threadId))?.calls, 1);
  await host.context.usage.flush();
  client.close();
  await host.dispose(1000);

  // As an app from before the ledger left it: the call is only in its thread's log.
  await storage.documents.write('usage/imported.json', '');
  for (const stream of await storage.logs.streams('usage/'))
    await storage.logs.replace(stream, []);

  const upgraded = await open();
  const spend = await upgraded.context.usage.spend(threadId);
  assert.deepEqual([spend?.calls, spend?.approximate], [1, true]);
  await upgraded.dispose(1000);
});

// The seam Postgres plugs into: a host given other storage keeps everything there, and none of it in the old files.
test('a host on other storage keeps everything there and nothing in the data folder files', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-storage-')));
  const work = join(dataDir, 'project');
  mkdirSync(work);
  const storage = memoryStorage();

  const first = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage,
  });

  fakeRuntime(first, work);
  const client = connectInMemory(
    first.dispatcher(() => ({}) as never),
    first.events,
  );

  await client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: work}],
  });

  const project = first.context.store.projects[0]!;

  const finished = new Promise<void>(resolve =>
    client.on('event', e => {
      if (e.type === 'turn.finished') resolve();
    }),
  );

  await client.invoke('sendMessage', {text: 'hello', attachments: []});
  await finished;
  const session = (await client.invoke('getSession')) as SessionInfo;
  const threadId = session.threadId!;

  first.context.settings.update({policy: 'ask'});
  // The fake model skips the metering middleware, so the call is recorded by hand.
  first.context.usage.record({
    v: 1,
    at: Date.now(),
    feature: 'agent',
    threadId,
    projectId: project.id,
    modelId: 'fake/fake',
    modelName: 'Fake',
    providerId: 'fake',
    apiModel: 'fake',
    status: 'ok',
    usage: null,
    price: null,
    cost: null,
  });

  const entry = await first.context.memory.apply(
    {kind: 'user'},
    {
      kind: 'add',
      fields: {text: 'Prefers short answers.', confidence: 'observed'},
    },
    'user',
  );

  client.close();
  await first.dispose(1000);

  // None of what the host saves went to the files the app has always used.
  for (const file of [
    'workspace.json',
    'settings.json',
    'auth.json',
    'memory/memory.json',
    'memory/history.jsonl',
    `threads/${threadId}.json`,
    `threads/${threadId}.journal.jsonl`,
  ])
    assert.ok(!existsSync(join(dataDir, file)), `${file} isn't written`);

  const usageDir = join(dataDir, 'usage');
  assert.deepEqual(existsSync(usageDir) ? readdirSync(usageDir) : [], []);
  // Only this computer's own id stays in the folder (with the project and an empty threads folder made up front).
  assert.deepEqual(
    readdirSync(dataDir)
      .filter(f => f !== 'project')
      .sort(),
    ['host-id', 'threads'],
  );

  assert.deepEqual(readdirSync(join(dataDir, 'threads')), []);
  assert.ok(await storage.documents.read('settings.json'));
  assert.ok(
    (await storage.logs.streams('usage/')).length > 0,
    'the call is in the ledger',
  );

  // A second host on the same storage finds all of it.
  const second = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage,
  });

  assert.equal(second.context.store.project(project.id)?.name, 'demo');
  assert.equal(second.context.settings.policy, 'ask');
  assert.equal(
    (await second.context.memory.get(entry!.id))?.text,
    'Prefers short answers.',
  );

  assert.ok(
    await second.context.usage.spend(threadId),
    'the thread keeps its spend',
  );

  const again = connectInMemory(
    second.dispatcher(() => ({}) as never),
    second.events,
  );

  await again.invoke('openThread', threadId);
  const reopened = (await again.invoke('getSession')) as SessionInfo;
  assert.ok(
    reopened.events.some(e => e.type === 'turn.finished'),
    'the conversation comes back',
  );

  again.close();
  await second.dispose(1000);
});

// What follows the account can't hold this computer's paths: those live in host bindings, and nowhere else.
test('saved records hold no paths of this computer outside its host bindings', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-paths-')));
  const work = join(dataDir, 'project');
  mkdirSync(work);
  const rows = new MemoryBackend();
  const storage = {
    ...memoryStorage(),
    workspace: new BindingBackend(rows, hostId(dataDir)),
  };

  const host = await createHost({
    env: testEnv(dataDir),
    loadCatalog: false,
    storage,
  });

  fakeRuntime(host, work);
  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  await client.invoke('createProject', {
    name: 'demo',
    sources: [{kind: 'folder', path: work}],
  });

  const project = host.context.store.projects[0]!;
  const finished = new Promise<void>(resolve =>
    client.on('event', e => {
      if (e.type === 'turn.finished') resolve();
    }),
  );

  await client.invoke('sendMessage', {
    text: 'hello',
    attachments: [
      {
        name: 'notes.txt',
        mediaType: 'text/plain',
        data: new TextEncoder().encode('hi'),
      },
    ],
  });

  await finished;
  const threadId = ((await client.invoke('getSession')) as SessionInfo)
    .threadId!;

  await host.context.memory.apply(
    {kind: 'project', projectId: project.id},
    {
      kind: 'add',
      fields: {text: 'Tests run with pnpm.', confidence: 'observed'},
    },
    'user',
  );

  client.close();
  await host.dispose(1000);

  const found: string[] = [];

  const scan = (where: string, value: unknown) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text.includes(dataDir)) found.push(`${where}: ${text.slice(0, 400)}`);
  };

  for (const kind of ['projects', 'threads', 'selection'])
    for (const row of await rows.load(kind)) scan(kind, row);
  for (const [name, doc] of storage.documents.docs) scan(name, doc.text);
  for (const [name, lines] of storage.logs.logs) scan(name, lines.join('\n'));
  // The model's own conversation is content: it names the folders the agent worked in, as the agent saw them.
  scan('events', (await storage.threadLog.read(threadId)).events);
  scan('journal', await storage.threadLog.journal(threadId));

  assert.deepEqual(found, []);
  assert.ok(
    ((await rows.load(BINDINGS)) as {sources: Record<string, string>}[]).some(
      b => Object.values(b.sources).includes(work),
    ),
    "the project's folder is in this host's binding",
  );
});
