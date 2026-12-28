import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

interface ConverterModule {
  parseClaudeSession(
    jsonlText: string,
    fallbackId?: string,
  ): {
    sessionId: string;
    title: string;
    cwd: string | null;
    gitBranch: string | null;
    turns: {usage: {inputTokens: number; outputTokens: number}}[];
  };
  convertSessionToLoopBundle(
    parsed: unknown,
    opts?: {homeDir?: string; includeTools?: boolean; maxToolOutput?: number},
  ): {
    bytes: Uint8Array;
    manifest: {
      title: string;
      turns: number;
      repos: {folder: string; branch: string | null; commit: string | null}[];
    };
  };
}

const SCRIPT_PATH = path.resolve(
  import.meta.dirname,
  '../../../scripts/claude-code-to-loop.mjs',
);

const loadConverter = () =>
  import(pathToFileURL(SCRIPT_PATH).href) as Promise<ConverterModule>;

const SAMPLE_CLAUDE_JSONL = [
  JSON.stringify({
    type: 'custom-title',
    customTitle: 'Fix login redirect bug',
    sessionId: 'cc-sess-1234',
  }),
  JSON.stringify({
    type: 'user',
    sessionId: 'cc-sess-1234',
    cwd: '/Users/alice/code/webapp',
    gitBranch: 'fix/login',
    timestamp: '2026-12-01T10:00:00.000Z',
    message: {
      role: 'user',
      content: 'Why does /Users/alice/code/webapp/src/auth.ts redirect twice?',
    },
  }),
  JSON.stringify({
    type: 'assistant',
    sessionId: 'cc-sess-1234',
    timestamp: '2026-12-01T10:00:02.000Z',
    message: {
      role: 'assistant',
      usage: {input_tokens: 1200, output_tokens: 80},
      content: [
        {type: 'thinking', thinking: 'Let me read auth.ts first.'},
        {type: 'text', text: 'Let me check `src/auth.ts`.'},
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'Read',
          input: {file_path: '/Users/alice/code/webapp/src/auth.ts'},
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'user',
    sessionId: 'cc-sess-1234',
    timestamp: '2026-12-01T10:00:03.000Z',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: 'export function login() { redirect("/home"); }',
        },
      ],
    },
  }),
  // Sidechain record should be skipped
  JSON.stringify({
    type: 'assistant',
    sessionId: 'cc-sess-1234',
    isSidechain: true,
    message: {role: 'assistant', content: 'subagent chatter'},
  }),
  JSON.stringify({
    type: 'assistant',
    sessionId: 'cc-sess-1234',
    timestamp: '2026-12-01T10:00:05.000Z',
    message: {
      role: 'assistant',
      usage: {input_tokens: 1500, output_tokens: 120},
      content: [
        {
          type: 'text',
          text: 'The middleware and handler both call `redirect()`.',
        },
      ],
    },
  }),
  JSON.stringify({
    type: 'user',
    sessionId: 'cc-sess-1234',
    timestamp: '2026-12-01T10:01:00.000Z',
    message: {
      role: 'user',
      content: 'Great, please remove the duplicate redirect.',
    },
  }),
  JSON.stringify({
    type: 'assistant',
    sessionId: 'cc-sess-1234',
    timestamp: '2026-12-01T10:01:04.000Z',
    message: {
      role: 'assistant',
      usage: {input_tokens: 1800, output_tokens: 90},
      content: [{type: 'text', text: 'Done - removed the duplicate redirect.'}],
    },
  }),
].join('\n');

test('converts a Claude Code session into a .loopthread accepted by readThreadBundle and importThreadBundle', async () => {
  const {readThreadBundle, importThreadBundle} =
    await import('../src/thread-bundle/import.ts');

  const {WorkspaceStore} = await import('../src/stores/workspace-store.ts');

  const {parseClaudeSession, convertSessionToLoopBundle} =
    await loadConverter();

  const parsed = parseClaudeSession(SAMPLE_CLAUDE_JSONL, 'fallback-id');
  assert.equal(parsed.title, 'Fix login redirect bug');
  assert.equal(parsed.turns.length, 2);
  assert.equal(parsed.gitBranch, 'fix/login');

  const {bytes, manifest} = convertSessionToLoopBundle(parsed, {
    homeDir: '/Users/alice',
  });

  assert.equal(manifest.turns, 2);
  assert.deepEqual(manifest.repos, [
    {folder: '$project', branch: 'fix/login', commit: null},
  ]);

  // Must parse cleanly through Loop's real zip + manifest validator.
  const bundle = readThreadBundle(bytes);
  assert.equal(bundle.manifest.title, 'Fix login redirect bug');
  assert.equal(bundle.manifest.turns, 2);

  // Must import cleanly into a real WorkspaceStore with path rewriting.
  const bobHome = mkdtempSync(path.join(tmpdir(), 'loop-cc-import-'));
  const bobRepo = path.join(bobHome, 'work', 'webapp');
  mkdirSync(bobRepo, {recursive: true});

  const store = await WorkspaceStore.open(null, path.join(bobHome, 'data'));
  const project = store.createWorkspace({
    name: 'webapp',
    sources: [{kind: 'folder', path: bobRepo}],
  });

  const settings = {
    model: () => undefined,
    modelFor: () => ({
      id: 'anthropic/claude-sonnet-4-5',
      name: 'Claude Sonnet',
    }),
  } as never;

  const meta = await importThreadBundle(
    {store, settings, homeDir: bobHome},
    bundle,
    project.id,
  );

  assert.equal(meta.title, 'Fix login redirect bug');
  assert.equal(meta.inheritedTurns, 2);
  assert.equal(meta.imported?.turns, 2);

  const data = await store.loadThread(meta.id);
  // Path placeholder was rewritten to Bob's checkout.
  const firstTurn = data.events.find(e => e.type === 'turn.started');
  assert.equal(
    firstTurn?.type === 'turn.started' && firstTurn.text,
    `Why does ${bobRepo}/src/auth.ts redirect twice?`,
  );

  // Tool call was preserved in events with its result, and sidechain was excluded.
  const toolStarted = data.events.find(e => e.type === 'tool.started');
  const toolFinished = data.events.find(e => e.type === 'tool.finished');
  assert.ok(toolStarted && toolStarted.type === 'tool.started');
  assert.equal(toolStarted.tool, 'Read');
  assert.ok(toolFinished && toolFinished.type === 'tool.finished');
  assert.equal(toolFinished.ok, true);
  assert.ok(toolFinished.output?.includes('export function login'));

  const allText = JSON.stringify(data);
  assert.ok(!allText.includes('subagent chatter'));

  // History has clean alternating user/assistant messages with tool summary folded in.
  assert.equal(data.history.length, 4);
  assert.deepEqual(
    data.history.map(m => m.role),
    ['user', 'assistant', 'user', 'assistant'],
  );

  assert.ok(
    typeof data.history[1]?.content === 'string' &&
      data.history[1].content.includes('[Claude Code tools used: Read:'),
  );
});

test('a message saved as several records counts its tokens once', async () => {
  const {parseClaudeSession} = await loadConverter();
  const block = (id: string | undefined, text: string) => ({
    type: 'assistant',
    message: {
      ...(id && {id}),
      usage: {input_tokens: 100, output_tokens: 50},
      content: [{type: 'text', text}],
    },
  });

  const {turns} = parseClaudeSession(
    [
      {type: 'user', message: {content: 'Why?'}},
      block('msg_1', 'one'),
      block('msg_1', 'two'),
      block('msg_2', 'three'),
      block(undefined, 'four'),
      block(undefined, 'five'),
    ]
      .map(r => JSON.stringify(r))
      .join('\n'),
  );

  assert.deepEqual(
    turns.map(t => t.usage),
    [{inputTokens: 400, outputTokens: 200}],
  );
});

test('CLI converts a jsonl file to a valid .loopthread file on disk', async () => {
  const {readThreadBundle} = await import('../src/thread-bundle/import.ts');
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-cc-cli-'));
  const inFile = path.join(dir, 'cc-sess-1234.jsonl');
  const outFile = path.join(dir, 'converted.loopthread');
  writeFileSync(inFile, SAMPLE_CLAUDE_JSONL, 'utf8');

  execFileSync(process.execPath, [SCRIPT_PATH, inFile, '-o', outFile], {
    encoding: 'utf8',
  });

  const bundle = readThreadBundle(readFileSync(outFile));
  assert.equal(bundle.manifest.title, 'Fix login redirect bug');
  assert.equal(bundle.manifest.turns, 2);
});
