import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';

import {sessionTools} from '../src/composition/tools.ts';
import {createHost} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** A host with one custom model (so no network/catalog model is needed) and one thread on it, in a git repo. */
async function setup() {
  const base = mkdtempSync(join(tmpdir(), 'loop-commit-attribution-'));
  const app = join(base, 'app');
  mkdirSync(app);
  sh(app, 'init', '-q', '-b', 'main');
  sh(app, 'config', 'user.email', 't@t');
  sh(app, 'config', 'user.name', 't');
  writeFileSync(join(app, 'a.txt'), 'one\n');
  sh(app, 'add', '.');
  sh(app, 'commit', '-qm', 'init');

  const host = await createHost({
    env: testEnv(join(base, 'data')),
    loadCatalog: false,
  });

  const {settings, store} = host.context;

  const credentialId = settings.addCredential(
    {
      name: 'Provider key',
      providerId: 'custom',
      adapter: 'openai-compatible',
      baseURL: 'https://provider.test/v1',
      apiKey: 'test-key',
    },
    listProviders(snapshotCatalog()),
  );

  const [modelId] = settings.addModels(
    [
      {
        kind: 'custom',
        name: 'Self Model (Bifrost)',
        modelId: 'self-model',
        credentialId,
        contextWindow: 8000,
        reasoning: ['high', 'low'],
      },
    ],
    snapshotCatalog(),
  );

  settings.update({commitAttribution: true, defaultModelId: modelId});

  const project = store.createWorkspace({
    name: 'app',
    sources: [{kind: 'folder', path: app}],
  });

  // Thread effort wins over the model's own (null here without reasoning defaults).
  const thread = store.createThread(
    project.id,
    't',
    modelId,
    undefined,
    'local',
    {
      effort: 'high',
    },
  );

  store.setActive(project.id, thread.id);

  return {host, app, id: thread.id, workspaceId: project.id, modelId: modelId!};
}

test('commitAttributionFor labels the thread model (Bifrost stripped, thread effort) and tracks subagents', async () => {
  const {host, id} = await setup();

  try {
    const tracker = host.context.commitAttributionFor(id);
    assert.equal(
      host.context.commitAttributionFor(id),
      tracker,
      'same tracker per thread',
    );

    assert.deepEqual(tracker.trailers(), {
      selfLabel: 'Self Model (high)',
      assistedLabels: [],
    });

    tracker.recordSubagent('Helper (Bifrost)', 'low');
    tracker.recordSubagent('Self Model', 'high');
    assert.deepEqual(tracker.trailers()?.assistedLabels, ['Helper (low)']);

    const note = await tracker.noteSource().check({moment: 'turn'});
    assert.match(note?.text ?? '', /Co-Authored-By: Self Model \(high\)/);
    assert.match(note?.text ?? '', /Assisted-By: Helper \(low\)/);

    host.context.settings.update({commitAttribution: false});
    assert.equal(tracker.trailers(), null);
  } finally {
    await host.dispose(0);
  }
});

test('UI commitStaged appends attribution trailers and spends the assisted credit', async () => {
  const {host, app, id, workspaceId} = await setup();

  try {
    const tracker = host.context.commitAttributionFor(id);
    tracker.recordSubagent('Helper', 'low');

    writeFileSync(join(app, 'a.txt'), 'changed\n');
    await host.handlers.stagePaths(id, ['a.txt']);
    await host.handlers.commitStaged(id, 'feat: change a');

    const body = sh(app, 'log', '-1', '--format=%B');
    assert.match(body, /feat: change a/);
    assert.match(
      body,
      /Co-Authored-By: Self Model \(high\) <noreply@n8n-werk\.local>/,
    );

    assert.match(body, /Assisted-By: Helper \(low\) <noreply@n8n-werk\.local>/);

    // The credit is spent: a follow-up commit carries only the self trailer.
    assert.deepEqual(tracker.trailers(), {
      selfLabel: 'Self Model (high)',
      assistedLabels: [],
    });

    writeFileSync(join(app, 'a.txt'), 'changed again\n');
    await host.handlers.stagePaths(id, ['a.txt']);
    await host.handlers.commitStaged(id, 'feat: again');
    const body2 = sh(app, 'log', '-1', '--format=%B');
    assert.match(body2, /Co-Authored-By: Self Model/);
    assert.doesNotMatch(body2, /Assisted-By:/);

    // A checkout (Place) commit gets no trailers, even though a tracker exists.
    tracker.recordSubagent('Helper', 'low');
    writeFileSync(join(app, 'a.txt'), 'place\n');
    await host.handlers.stagePaths({workspaceId, worktreeId: null}, ['a.txt']);
    await host.handlers.commitStaged(
      {workspaceId, worktreeId: null},
      'feat: place',
    );

    const body3 = sh(app, 'log', '-1', '--format=%B');
    assert.doesNotMatch(body3, /Co-Authored-By:|Assisted-By:/);
    assert.deepEqual(
      tracker.trailers()?.assistedLabels,
      ['Helper (low)'],
      'Place commit does not spend credit',
    );
  } finally {
    await host.dispose(0);
  }
});

test('trailers the suggestCommitMessage handler appends carry self + assisted labels', async () => {
  const {host, id} = await setup();

  try {
    // generateCommitMessage needs a live model call (covered in core); here assert exactly what the handler
    // branches on: trailers() non-null with both labels, so appendCommitTrailers is applied to its message.
    const tracker = host.context.commitAttributionFor(id);
    tracker.recordSubagent('Helper', 'low');
    const trailers = tracker.trailers();
    assert.ok(trailers);
    const {appendCommitTrailers} = await import('@n8n-werk/core');
    const out = appendCommitTrailers(
      'feat: x',
      trailers.selfLabel,
      trailers.assistedLabels,
    );

    assert.match(out, /Co-Authored-By: Self Model \(high\)/);
    assert.match(out, /Assisted-By: Helper \(low\)/);
  } finally {
    await host.dispose(0);
  }
});

test('the agent is told the pull request footer for the model its thread is on now', async () => {
  const {host, id, workspaceId} = await setup();

  try {
    const {settings, store} = host.context;
    const {sections} = await sessionTools(host.context)(workspaceId, id);
    const footer = sections?.find(s => s.title === 'Pull request footer');
    const first = settings.modelFor(store.thread(id)?.modelId)!;
    assert.equal(
      await footer?.refreshContext?.(),
      `---\n<sub>Made with [**Boxy**](https://github.com/bernajaber/boxy) · ${first.providerName} · Self Model</sub>`,
    );

    const [other] = settings.addModels(
      [
        {
          kind: 'custom',
          name: 'Other Model',
          modelId: 'other-model',
          credentialId: first.credentialId!,
          contextWindow: 8000,
          reasoning: [],
        },
      ],
      snapshotCatalog(),
    );

    await host.handlers.selectModel(other!);
    assert.match((await footer?.refreshContext?.()) ?? '', /· Other Model</);
    assert.doesNotMatch(host.context.prFooterFor(), /·/);
  } finally {
    await host.dispose(0);
  }
});
