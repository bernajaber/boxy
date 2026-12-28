import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync, writeFileSync} from 'node:fs';
import type {Server} from 'node:http';
import {registerHooks} from 'node:module';
import {join} from 'node:path';
import {mock, test, type TestContext} from 'node:test';
import {pathToFileURL} from 'node:url';

import type {
  AppSettings,
  AppState,
  SessionInfo,
} from '@n8n-werk/protocol/host-api/types';
import {type ComponentType, createElement} from 'react';

import {load, openHost, render, settle, until} from './page.ts';

const renderer = (path: string) =>
  pathToFileURL(join(import.meta.dirname, '../src/renderer/src', path)).href;

// The whole app is loaded: without its styles, and without what only Vite defines (see `page.ts`).
registerHooks({
  load: (url, context, next) =>
    url.endsWith('.css')
      ? {format: 'commonjs', source: '', shortCircuit: true}
      : next(url, context),
});

mock.module(renderer('app/titlebar.tsx'), {exports: {Titlebar: () => null}});
mock.module(renderer('lib/branding.ts'), {
  exports: {useBranding: () => 'default'},
});

const TURNS = 150;

/** The app on a real host, showing an archived thread too long to load whole; `short` is another archived one. */
async function openArchived(t: TestContext) {
  const {createFakeModel} = (await import(
    new URL(
      '../../../.agents/skills/verify-werk/fake-model/server.mjs',
      import.meta.url,
    ).href
  )) as {createFakeModel: () => Server};

  const server = createFakeModel();
  await new Promise<void>(up => server.listen(0, '127.0.0.1', up));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseURL = `http://127.0.0.1:${address.port}`;
  const topics = {say: '{"topics": []}'};
  await fetch(`${baseURL}/__fake/script`, {
    method: 'POST',
    body: JSON.stringify({script: {turns: [topics, topics]}}),
  });

  const {dataDir, call} = await openHost();
  const {credentials} = (await call('addCredential', {
    name: 'Fake',
    providerId: 'custom',
    adapter: 'openai-compatible',
    baseURL,
    apiKey: 'fake',
  })) as AppSettings;

  await call('addModels', [
    {
      kind: 'custom',
      name: 'Fake',
      modelId: 'fake-main',
      credentialId: credentials[0]!.id,
      contextWindow: 200_000,
      reasoning: [],
    },
  ]);

  const work = join(dataDir, 'work');
  mkdirSync(work);
  await call('createWorkspace', {
    name: 'demo',
    sources: [{kind: 'folder', path: work}],
  });

  const session = async () => (await call('getSession')) as SessionInfo;
  const {workspaces} = (await call('getAppState')) as AppState;
  const sessions = join(dataDir, '.claude', 'projects', 'work');
  mkdirSync(sessions, {recursive: true});

  /** An archived thread with this many turns, brought in from another agent's session. */
  const archived = async (turns: number) => {
    const file = join(sessions, `${randomUUID()}.jsonl`);
    const records = Array.from({length: turns}, (_, i) => [
      {type: 'user', message: {content: `ask ${i + 1}`}},
      {type: 'assistant', message: {content: `answer ${i + 1}`}},
    ]);

    writeFileSync(
      file,
      records
        .flat()
        .map(r => JSON.stringify(r))
        .join('\n'),
    );

    await call('importAgentSession', file, 'claude', workspaces[0]!.id);
    const id = (await session()).threadId!;
    await call('archiveThreads', [id], true);

    return id;
  };

  const short = await archived(3);
  const long = await archived(TURNS);
  await call('openThread', long);
  assert.ok((await session()).omittedFinishedTurns, 'only its end is loaded');

  // As in a browser: there is no main process to answer the desktop's own calls.
  Object.assign(window.n8nWerk.capabilities, {local: false});
  const {App} = await load<{App: ComponentType}>('app/app.tsx');
  const app = await render(createElement(App));
  t.after(() => app.unmount());
  await until(() => app.text().includes(`answer ${TURNS}`));

  return {app, session, long, short};
}

test('forking a long archived thread keeps all of its turns, those not loaded included', async t => {
  const {app, session, long} = await openArchived(t);
  await settle(() => app.button('Fork').click());

  let forked = await session();

  await until(() => {
    void session().then(s => {
      forked = s;
    });

    return forked.threadId !== long;
  });

  const finished = forked.events.filter(e => e.type === 'turn.finished').length;
  assert.equal((forked.omittedFinishedTurns ?? 0) + finished, TURNS);
  assert.match(JSON.stringify(forked.events), new RegExp(`"ask ${TURNS}"`));
});

test('a thread being opened cannot be forked at the turns of the one before it', async t => {
  const {app, short} = await openArchived(t);
  const {OPEN_THREAD_EVENT} = await load<{OPEN_THREAD_EVENT: string}>(
    'lib/host.ts',
  );

  // Its session has not come yet: what is known of it is that it is archived.
  await settle(() =>
    window.dispatchEvent(
      new window.CustomEvent(OPEN_THREAD_EVENT, {detail: short}),
    ),
  );

  assert.doesNotMatch(app.text(), new RegExp(`answer ${TURNS}`));
  assert.ok(app.button('Restore'));
  assert.throws(() => app.button('Fork'), /0 buttons/);
});
