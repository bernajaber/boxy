import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {CoreEvent} from '@n8n-werk/protocol';

import {importAgentSession} from '../src/handlers/agent-sessions-import';
import {WorkspaceStore} from '../src/stores/workspace-store';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const mockSettings = {
  model: () => undefined,
  modelFor: () => ({id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet'}),
} as never;

const SAMPLE_JSONL = [
  JSON.stringify({
    type: 'user',
    sessionId: '981fc5f4-9535-4b02-8f42-72cc9d55caac',
    cwd: '/tmp/sample-project',
    gitBranch: 'feat/import',
    timestamp: '2026-12-03T18:00:00.000Z',
    message: {role: 'user', content: 'Inspect package.json and summarize'},
  }),
  JSON.stringify({
    type: 'assistant',
    sessionId: '981fc5f4-9535-4b02-8f42-72cc9d55caac',
    timestamp: '2026-12-03T18:00:02.000Z',
    message: {
      role: 'assistant',
      usage: {input_tokens: 120, output_tokens: 45},
      content: [
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'Read',
          input: {file_path: '/tmp/sample-project/package.json'},
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'user',
    sessionId: '981fc5f4-9535-4b02-8f42-72cc9d55caac',
    timestamp: '2026-12-03T18:00:03.000Z',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: '{"name":"sample","version":"1.0.0"}',
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'assistant',
    sessionId: '981fc5f4-9535-4b02-8f42-72cc9d55caac',
    timestamp: '2026-12-03T18:00:05.000Z',
    message: {
      role: 'assistant',
      usage: {input_tokens: 200, output_tokens: 60},
      content: [
        {type: 'text', text: 'This is the `sample` package at version 1.0.0.'},
      ],
    },
  }),
  // Sidechain record should be ignored
  JSON.stringify({
    type: 'user',
    isSidechain: true,
    sessionId: '981fc5f4-9535-4b02-8f42-72cc9d55caac',
    timestamp: '2026-12-03T18:00:06.000Z',
    message: {role: 'user', content: 'Subagent internal prompt'},
  }),
  JSON.stringify({
    type: 'custom-title',
    customTitle: 'Inspect package.json',
    timestamp: '2026-12-03T18:00:07.000Z',
  }),
].join('\n');

test('importAgentSession creates a Loop thread with provenance, events, and history', async () => {
  const dir = makeTempDir('loop-agent-import-');

  try {
    const projectDir = join(dir, 'project');
    mkdirSync(projectDir, {recursive: true});
    const dataDir = join(dir, 'data');
    const sessionFile = join(dir, '981fc5f4-9535-4b02-8f42-72cc9d55caac.jsonl');
    writeFileSync(sessionFile, SAMPLE_JSONL, 'utf8');

    const store = await WorkspaceStore.open(null, dataDir);
    const project = store.createWorkspace({
      name: 'sample-project',
      sources: [{kind: 'folder', path: projectDir}],
    });

    const meta = await importAgentSession(
      {store, settings: mockSettings},
      sessionFile,
      'claude',
      project.id,
    );

    assert.equal(meta.title, 'Inspect package.json');
    assert.equal(meta.inheritedTurns, 1);
    assert.ok(meta.imported);
    assert.equal(meta.imported.turns, 1);
    assert.equal(meta.imported.noContext, true);
    assert.deepEqual(meta.imported.source, {
      kind: 'agent-session',
      agent: 'claude',
      sessionId: '981fc5f4-9535-4b02-8f42-72cc9d55caac',
      filePath: sessionFile,
    });

    assert.deepEqual(meta.imported.repos, [
      {folder: '/tmp/sample-project', branch: 'feat/import', commit: null},
    ]);

    const data = await store.loadThread(meta.id);
    assert.equal(data.history.length, 2);
    assert.equal(data.history[0]?.role, 'user');
    assert.equal(data.history[1]?.role, 'assistant');
    assert.match(
      String(data.history[1]?.content),
      /\[Claude Code tools used: Read:/,
    );

    const eventTypes = data.events.map(e => e.type);
    assert.deepEqual(eventTypes, [
      'turn.started',
      'tool.started',
      'tool.finished',
      'assistant.delta',
      'turn.finished',
    ]);

    for (const ev of data.events) {
      const parsed = CoreEvent.safeParse(ev);
      assert.equal(
        parsed.success,
        true,
        `Event failed CoreEvent schema: ${JSON.stringify(ev)}`,
      );

      assert.equal(ev.sessionId, meta.id);
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a message saved as several records counts its tokens once', async () => {
  const dir = makeTempDir('loop-agent-import-usage-');

  try {
    // Claude Code writes a record per content block, each with the message's id and usage.
    const assistant = (id: string | undefined, input: number, output: number) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          ...(id && {id}),
          usage: {input_tokens: input, output_tokens: output},
          content: [{type: 'text', text: 'x'}],
        },
      });

    const user = (text: string) =>
      JSON.stringify({type: 'user', message: {content: text}});

    const sessionFile = join(dir, 'session.jsonl');
    writeFileSync(
      sessionFile,
      [
        user('First'),
        assistant('msg_1', 100, 50),
        assistant('msg_1', 100, 50),
        assistant('msg_1', 100, 50),
        assistant('msg_2', 200, 70),
        user('Second'),
        assistant('msg_3', 300, 80),
        assistant(undefined, 10, 5),
        assistant(undefined, 10, 5),
      ].join('\n'),
    );

    const store = await WorkspaceStore.open(null, join(dir, 'data'));
    const project = store.createWorkspace({name: 'p', sources: []});
    const meta = await importAgentSession(
      {store, settings: mockSettings},
      sessionFile,
      'claude',
      project.id,
    );

    const {events} = await store.loadThread(meta.id);
    assert.deepEqual(
      events.flatMap(e =>
        e.type === 'turn.finished'
          ? [[e.usage.inputTokens, e.usage.outputTokens]]
          : [],
      ),
      [
        [300, 120],
        [320, 90],
      ],
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('importAgentSession rejects unsupported agents and empty sessions', async () => {
  const dir = makeTempDir('loop-agent-import-err-');

  try {
    const projectDir = join(dir, 'project');
    mkdirSync(projectDir, {recursive: true});
    const dataDir = join(dir, 'data');
    const emptyFile = join(dir, 'empty.jsonl');
    writeFileSync(emptyFile, '', 'utf8');

    const store = await WorkspaceStore.open(null, dataDir);
    const project = store.createWorkspace({
      name: 'sample-project',
      sources: [{kind: 'folder', path: projectDir}],
    });

    await assert.rejects(
      () =>
        importAgentSession(
          {store, settings: mockSettings},
          emptyFile,
          'codex',
          project.id,
        ),
      /not supported yet/,
    );

    await assert.rejects(
      () =>
        importAgentSession(
          {store, settings: mockSettings},
          emptyFile,
          'claude',
          project.id,
        ),
      /no conversation turns/,
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
