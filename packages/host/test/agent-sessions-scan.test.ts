import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {AGENT_SESSION_ID_PATTERN} from '@n8n-werk/protocol/host-api/agent-sessions';

import {
  parseClaudeSessionFile,
  parseCodexSessionFile,
  readSessionTranscript,
  scanAgentSessions,
  searchAgentSessions,
  sessionInScope,
} from '../src/handlers/agent-sessions-scan.ts';

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

test('parses a Claude session file: custom title wins over the first prompt, and cwd comes from the records', async () => {
  const dir = tmp('loop-claude-');
  const id = 'b84043c0-acca-43c5-a55d-e77d6ed9145a';
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({type: 'session-owner', sessionId: id}),
      JSON.stringify({
        type: 'user',
        cwd: '/Users/raul/Projects/n8n',
        message: {role: 'user', content: 'hello there'},
      }),
      JSON.stringify({type: 'custom-title', customTitle: 'My renamed title'}),
    ].join('\n') + '\n',
  );

  const session = await parseClaudeSessionFile(file, Date.now());
  assert.ok(session);
  assert.equal(session.id, id);
  assert.equal(session.agent, 'claude');
  assert.equal(session.title, 'My renamed title');
  assert.equal(session.cwd, '/Users/raul/Projects/n8n');
});

test('a Claude session with no custom title falls back to the first real prompt, skipping an AGENTS.md injection', async () => {
  const dir = tmp('loop-claude-');
  const id = '11111111-1111-1111-1111-111111111111';
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'user',
        cwd: '/Users/raul/Projects/n8n',
        message: {
          role: 'user',
          content:
            '# AGENTS.md instructions for /Users/raul/Projects/n8n\n\n<INSTRUCTIONS>...',
        },
      }),
      JSON.stringify({
        type: 'user',
        cwd: '/Users/raul/Projects/n8n',
        message: {role: 'user', content: 'what should the title be'},
      }),
    ].join('\n') + '\n',
  );

  const session = await parseClaudeSessionFile(file, Date.now());
  assert.ok(session);
  assert.equal(session.title, 'what should the title be');
});

test('parses a Codex session file: title from session_meta, cwd from turn_context', async () => {
  const dir = tmp('loop-codex-');
  const id = '019dbe63-49e9-7981-a655-04942a027a3e';
  const file = join(dir, `rollout-2026-04-24T09-27-51-${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: {
          session_id: id,
          cwd: '/Users/raul/Projects/n8n',
          title: 'Fix the build',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '# AGENTS.md instructions for /Users/raul/Projects/n8n\n\n<INSTRUCTIONS>...',
            },
          ],
        },
      }),
    ].join('\n') + '\n',
  );

  const session = await parseCodexSessionFile(file, Date.now());
  assert.ok(session);
  assert.equal(session.id, id);
  assert.equal(session.agent, 'codex');
  assert.equal(session.title, 'Fix the build');
  assert.equal(session.cwd, '/Users/raul/Projects/n8n');
});

test('a Codex session with no meta title falls back to the first real user prompt, skipping the AGENTS.md injection', async () => {
  const dir = tmp('loop-codex-');
  const id = '019dbe63-49e9-7981-a655-04942a027a3f';
  const file = join(dir, `rollout-2026-04-24T09-27-51-${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: {session_id: id, cwd: '/repo'},
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>...',
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {type: 'message', role: 'user', content: 'please fix the bug'},
      }),
    ].join('\n') + '\n',
  );

  const session = await parseCodexSessionFile(file, Date.now());
  assert.ok(session);
  assert.equal(session.title, 'please fix the bug');
});

test('a bad filename (no matching rollout pattern, or an id with non-id characters) is not a session', async () => {
  const dir = tmp('loop-codex-');
  const file = join(dir, 'rollout-2026-04-24T09-27-51-not-an-id;rm -rf.jsonl');
  writeFileSync(file, '');
  assert.equal(await parseCodexSessionFile(file, Date.now()), null);
});

test('sessionInScope matches a cwd inside, or equal to, one of the checkout folders', () => {
  const dirs = ['/Users/raul/Projects/n8n'];
  assert.equal(sessionInScope('/Users/raul/Projects/n8n', dirs), true);
  assert.equal(sessionInScope('/Users/raul/Projects/n8n/apps/cli', dirs), true);
  assert.equal(sessionInScope('/Users/raul/Projects/other', dirs), false);
  assert.equal(sessionInScope(null, dirs), false);
});

test('the session id pattern refuses shell metacharacters, so a bad id never reaches a command string', () => {
  assert.equal(
    AGENT_SESSION_ID_PATTERN.test('b84043c0-acca-43c5-a55d-e77d6ed9145a'),
    true,
  );

  assert.equal(AGENT_SESSION_ID_PATTERN.test('abc; rm -rf /'), false);
  assert.equal(AGENT_SESSION_ID_PATTERN.test('$(whoami)'), false);
  assert.equal(AGENT_SESSION_ID_PATTERN.test('id with spaces'), false);
});

test("a Claude sdk-cli one-shot call (this app's own title/commit-message generator) is hidden, not a real session", async () => {
  const dir = tmp('loop-claude-');
  const id = '22222222-2222-2222-2222-222222222222';
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'user',
        entrypoint: 'sdk-cli',
        cwd: '/Users/raul/Projects/n8n',
        message: {
          role: 'user',
          content: 'Generate a short git branch name for this diff',
        },
      }),
    ].join('\n') + '\n',
  );

  assert.equal(await parseClaudeSessionFile(file, Date.now()), null);
});

test('a Claude session from an interactive entrypoint is kept', async () => {
  const dir = tmp('loop-claude-');
  const id = '33333333-3333-3333-3333-333333333333';
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'user',
        entrypoint: 'cli',
        cwd: '/Users/raul/Projects/n8n',
        message: {role: 'user', content: 'fix the failing test'},
      }),
    ].join('\n') + '\n',
  );

  const session = await parseClaudeSessionFile(file, Date.now());
  assert.ok(session);
  assert.equal(session.title, 'fix the failing test');
});

test('a Codex codex_exec one-shot call is hidden, not a real session', async () => {
  const dir = tmp('loop-codex-');
  const id = '019dbe63-49e9-7981-a655-04942a027a40';
  const file = join(dir, `rollout-2026-04-24T09-27-51-${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: {session_id: id, cwd: '/repo', originator: 'codex_exec'},
      }),
    ].join('\n') + '\n',
  );

  assert.equal(await parseCodexSessionFile(file, Date.now()), null);
});

test('a Codex session from an interactive originator is kept', async () => {
  const dir = tmp('loop-codex-');
  const id = '019dbe63-49e9-7981-a655-04942a027a41';
  const file = join(dir, `rollout-2026-04-24T09-27-51-${id}.jsonl`);
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: {
          session_id: id,
          cwd: '/repo',
          originator: 'codex_cli',
          title: 'Fix the bug',
        },
      }),
    ].join('\n') + '\n',
  );

  const session = await parseCodexSessionFile(file, Date.now());
  assert.ok(session);
  assert.equal(session.title, 'Fix the bug');
});

test('searchAgentSessions matches a session body (not just its title) and returns a snippet', async () => {
  const home = tmp('loop-home-');
  const claudeDir = join(home, '.claude', 'projects', 'bucket');
  mkdirSync(claudeDir, {recursive: true});
  const id = '44444444-4444-4444-4444-444444444444';
  writeFileSync(
    join(claudeDir, `${id}.jsonl`),
    [
      JSON.stringify({
        type: 'user',
        cwd: '/repo',
        message: {role: 'user', content: 'what should the title be'},
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {type: 'text', text: 'the frobnicator is broken on startup'},
          ],
        },
      }),
    ].join('\n') + '\n',
  );

  const matches = await searchAgentSessions(
    home,
    {scope: 'all', checkoutDirs: []},
    'frobnicator',
  );

  const [match] = matches;
  assert.ok(match);
  assert.equal(match.id, id);
  assert.match(match.snippet, /frobnicator/);

  // Case doesn't matter, and a query JSON escapes on disk (a quote) still matches.
  const scope = {scope: 'all', checkoutDirs: []} as const;
  assert.equal(
    (await searchAgentSessions(home, scope, 'FROBNICATOR')).length,
    1,
  );

  writeFileSync(
    join(claudeDir, '66666666-6666-6666-6666-666666666666.jsonl'),
    JSON.stringify({
      type: 'user',
      cwd: '/repo',
      message: {role: 'user', content: 'rename it to "widget"'},
    }) + '\n',
  );

  assert.equal(
    (await searchAgentSessions(home, scope, 'to "widget"')).length,
    1,
  );
});

test('searchAgentSessions returns nothing for a query no session body contains', async () => {
  const home = tmp('loop-home-');
  const claudeDir = join(home, '.claude', 'projects', 'bucket');
  mkdirSync(claudeDir, {recursive: true});
  writeFileSync(
    join(claudeDir, '55555555-5555-5555-5555-555555555555.jsonl'),
    JSON.stringify({
      type: 'user',
      cwd: '/repo',
      message: {role: 'user', content: 'unrelated text'},
    }) + '\n',
  );

  const matches = await searchAgentSessions(
    home,
    {scope: 'all', checkoutDirs: []},
    'frobnicator',
  );

  assert.deepEqual(matches, []);
});

const EVERYTHING = {scope: 'all', checkoutDirs: []} as const;

/** Writes a Claude session of one user turn per text; `escape` rewrites each line, e.g. to escape letters in it. */
function writeSession(
  home: string,
  n: number,
  texts: readonly string[],
  escape = (line: string) => line,
): string {
  const dir = join(home, '.claude', 'projects', 'bucket');
  mkdirSync(dir, {recursive: true});
  const file = join(dir, `session-${n}.jsonl`);
  writeFileSync(
    file,
    texts
      .map(content =>
        escape(JSON.stringify({type: 'user', message: {content}})),
      )
      .join('\n') + '\n',
  );

  return file;
}

test('searchAgentSessions finds the same sessions with ripgrep as without it', async () => {
  const home = tmp('loop-home-');
  writeSession(home, 1, ['run C:\\new "now" a.*b [x](y) --help']);
  writeSession(home, 2, ['TAKSİ ΟΔΟΣ Straße CAFÉ 日本語 😀']);

  writeSession(home, 3, ['caf\u00e9 "x" and/or'], line =>
    line.replace('\u00e9', '\\u00e9').replace('/', '\\/'),
  );

  writeSession(home, 4, [...Array<string>(4000).fill('filler'), 'too late']);
  writeSession(home, 5, [`${'long '.repeat(5000)} hidden`]);

  const expected: Record<string, number[]> = {
    now: [1],
    'c:\\NEW "NOW"': [1],
    'a.*b [x](y)': [1],
    'a.b': [],
    '--help': [1],
    taksi: [2],
    'taksi\u0307': [2],
    οδοσ: [],
    οδος: [2],
    STRAßE: [2],
    café: [2],
    'café "x"': [3],
    '"x" and/or': [3],
    'and/or': [],
    '日本語 😀': [2],
    'too late': [],
    hidden: [],
    absent: [],
  };

  for (const rg of [undefined, join(home, 'no-such-rg')])
    for (const [query, sessions] of Object.entries(expected)) {
      const found = await searchAgentSessions(home, EVERYTHING, query, rg);
      assert.deepEqual(
        found.map(m => m.id).sort(),
        sessions.map(n => `session-${n}`),
        `${query} (${rg ? 'without' : 'with'} ripgrep)`,
      );
    }
});

test('searchAgentSessions still finds sessions when ripgrep fails after printing some of them', async () => {
  const home = tmp('loop-home-');
  writeSession(home, 1, ['the frobnicator']);
  const rg = join(home, 'rg');
  writeFileSync(rg, "#!/bin/sh\nprintf 'other.jsonl\\0'\nexit 2\n", {
    mode: 0o755,
  });

  const found = await searchAgentSessions(home, EVERYTHING, 'frob', rg);
  assert.equal(found.length, 1);
});

test('a session file that changed since the last scan is read again', async () => {
  const home = tmp('loop-home-');
  const file = writeSession(home, 1, ['first title']);
  const titles = async () =>
    (await scanAgentSessions(home, EVERYTHING)).map(s => s.title);

  assert.deepEqual(await titles(), ['first title']);

  // Same time, another size; then the same size, another time.
  utimesSync(file, 1000, 1000);
  assert.deepEqual(await titles(), ['first title']);

  writeSession(home, 1, ['a longer title']);
  utimesSync(file, 1000, 1000);
  assert.deepEqual(await titles(), ['a longer title']);

  writeSession(home, 1, ['another title!']);
  utimesSync(file, 2000, 2000);
  assert.deepEqual(await titles(), ['another title!']);
});

test('readSessionTranscript collapses a tool call to one line and keeps user/assistant text', async () => {
  const dir = tmp('loop-claude-');
  const file = join(dir, '66666666-6666-6666-6666-666666666666.jsonl');
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'user',
        message: {role: 'user', content: 'please run the tests'},
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {type: 'text', text: "I'll run them now"},
            {type: 'tool_use', name: 'Bash', input: {command: 'npm test'}},
          ],
        },
      }),
    ].join('\n') + '\n',
  );

  const transcript = await readSessionTranscript(file, 'claude');
  assert.deepEqual(transcript, {
    entries: [
      {role: 'user', text: 'please run the tests'},
      {role: 'assistant', text: "I'll run them now"},
      {role: 'tool', text: 'Called Bash'},
    ],
    truncated: false,
  });
});

test("text Claude Code adds itself (isMeta, e.g. a skill's body) is not the user's: not the title, transcript or a search hit", async () => {
  const home = tmp('loop-home-');
  const claudeDir = join(home, '.claude', 'projects', 'bucket');
  mkdirSync(claudeDir, {recursive: true});
  const file = join(claudeDir, '88888888-8888-8888-8888-888888888888.jsonl');
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'user',
        isMeta: true,
        cwd: '/repo',
        message: {role: 'user', content: 'Base directory for this skill: /x'},
      }),
      JSON.stringify({
        type: 'user',
        cwd: '/repo',
        message: {role: 'user', content: 'start the app'},
      }),
    ].join('\n') + '\n',
  );

  const session = await parseClaudeSessionFile(file, Date.now());
  assert.equal(session?.title, 'start the app');
  assert.deepEqual(await readSessionTranscript(file, 'claude'), {
    entries: [{role: 'user', text: 'start the app'}],
    truncated: false,
  });

  assert.deepEqual(
    await searchAgentSessions(
      home,
      {scope: 'all', checkoutDirs: []},
      'base directory',
    ),
    [],
  );
});

test('readSessionTranscript reports truncated when the file has more lines than the read cap', async () => {
  const dir = tmp('loop-claude-');
  const file = join(dir, '77777777-7777-7777-7777-777777777777.jsonl');
  const lines = Array.from({length: 5001}, () =>
    JSON.stringify({type: 'user', message: {role: 'user', content: ''}}),
  );

  writeFileSync(file, lines.join('\n') + '\n');

  const transcript = await readSessionTranscript(file, 'claude');
  assert.equal(transcript.truncated, true);
});

test('readSessionTranscript reports truncated when a session has more entries than the entry cap', async () => {
  const dir = tmp('loop-claude-');
  const file = join(dir, '88888888-8888-8888-8888-888888888888.jsonl');
  const lines = Array.from({length: 501}, (_, i) =>
    JSON.stringify({
      type: 'user',
      message: {role: 'user', content: `message ${i}`},
    }),
  );

  writeFileSync(file, lines.join('\n') + '\n');

  const transcript = await readSessionTranscript(file, 'claude');
  assert.equal(transcript.entries.length, 500);
  assert.equal(transcript.truncated, true);
});
