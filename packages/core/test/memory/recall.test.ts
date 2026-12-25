import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import type {
  CoreEvent,
  MemoryEntry,
  MemoryScope,
  MemoryStore,
} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {type ModelMessage, simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  callsSubject,
  commandWords,
  messageWords,
  momentsOf,
  placesIn,
  memoryTools,
  parseDream,
  recallMemory,
  ok,
  runScriptTool,
  Session,
  toolFromDef,
  type ToolNamespace,
  type ToolProvider,
} from '../../src/index.ts';
import {alignLabels, cueWords} from '../../src/intelligence/memory/classify.ts';
import {
  preActionSubject,
  recallNote,
} from '../../src/intelligence/memory/recall.ts';

const repo: MemoryScope = {kind: 'repo', remote: 'github.com/acme/api'};
const user: MemoryScope = {kind: 'user'};
const hex: MemoryScope = {kind: 'system', name: 'hex'};

let n = 0;

const entry = (text: string, over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: `m_0000000${++n}`,
  text,
  topic: 'general',
  scope: repo,
  source: 'thread:t1',
  origin: 'agent',
  confidence: 'observed',
  status: 'active',
  createdAt: Date.UTC(2026, 9, 1),
  updatedAt: Date.UTC(2026, 9, 1),
  version: 1,
  ...over,
});

const staged = entry('Only commit staged changes, never stage files yourself', {
  scope: user,
  cues: ['commit', 'git', 'push'],
});

const tables = entry('Dislikes bordered tables; prefers a minimal look', {
  scope: user,
  cues: ['ui', 'design', 'table', 'layout'],
});

const dmg = entry('Building the desktop DMG must run outside the sandbox', {
  topic: 'release',
});

const hooks = entry('Pre-commit hooks run oxlint and oxfmt on staged files');
const models = entry('New models default to a 200k context window cap');
const dashboards = entry('Dashboards are published from the app builder', {
  scope: hex,
});

const all = [staged, tables, dmg, hooks, models, dashboards];
const texts = (
  text: string,
  extra: Parameters<typeof recallMemory>[0] | {} = {},
) => recallMemory({entries: all, text, ...extra}).map(r => r.entry.text);

test('recall finds an entry by its cues even when its own words are not in the message', () => {
  assert.deepEqual(texts('Tidy the settings page layout a bit'), [tables.text]);
});

test('recall needs two of an entry’s words, or one cue; one shared word is not enough', () => {
  assert.deepEqual(texts('Is the sandbox slow today?'), []);
  assert.deepEqual(texts('Build the desktop DMG for me'), [dmg.text]);
  assert.deepEqual(texts('What is the weather like'), []);
});

test('recall ranks what the message is most about first, and strength breaks near ties', () => {
  assert.deepEqual(texts('commit and push this'), [staged.text]);
  // The entry more of the message is about comes first.
  assert.deepEqual(texts('commit the staged files, hooks run oxlint'), [
    hooks.text,
    staged.text,
  ]);

  const boosted = recallMemory({
    entries: all,
    text: 'commit the staged files, hooks run oxlint',
    strength: id => (id === staged.id ? 3 : 1),
  });

  assert.equal(boosted[0]!.entry.id, staged.id);
});

test('an outside system’s entries come up only when the work touches it', () => {
  assert.deepEqual(texts('Publish the dashboards'), []);
  assert.deepEqual(texts('Publish the dashboards in Hex'), [dashboards.text]);
  // A tool of its was just called: its entries count without a matching word.
  assert.deepEqual(texts('', {systems: ['hex']}), [dashboards.text]);
});

test('recall leaves out what the caller excludes and what is not active', () => {
  assert.deepEqual(
    texts('commit the staged files, hooks run oxlint', {
      exclude: (e: MemoryEntry) => e.id === staged.id,
    }),
    [hooks.text],
  );

  assert.deepEqual(
    recallMemory({
      entries: [{...dmg, status: 'stale'}],
      text: 'Build the desktop DMG',
    }),
    [],
  );
});

test('a step’s calls say which systems were touched and which commands ran', () => {
  assert.deepEqual(
    callsSubject([
      {tool: 'call_tool', input: {namespace: 'Hex', tool: 'run_cell'}},
      {tool: 'mcp__linear__get_issue', input: {}},
      {tool: 'run_command', input: {command: 'git commit -m "x"'}},
      {tool: 'read_file', input: {path: 'packages/core/src/memory.ts'}},
    ]),
    {
      text: 'git commit',
      systems: ['hex', 'linear'],
      places: ['core'],
      moments: ['commit'],
    },
  );
});

test('a rule for a moment comes up then, whatever words are used, ahead of the rest', () => {
  const preview = entry('After any UI change, show a working preview', {
    scope: user,
    when: ['ui-edit'],
  });

  const moments = momentsOf([
    {tool: 'edit_file', input: {path: 'apps/desktop/src/renderer/Card.tsx'}},
  ]);

  assert.deepEqual(moments, ['ui-edit']);
  assert.deepEqual(
    recallMemory({entries: [...all, preview], text: '', moments}).map(
      r => r.entry.text,
    ),
    [preview.text],
  );

  // Not at other moments, and not for a file that isn't UI.
  assert.deepEqual(
    momentsOf([{tool: 'edit_file', input: {path: 'packages/core/src/a.ts'}}]),
    [],
  );

  assert.deepEqual(
    momentsOf([
      {tool: 'run_command', input: {command: 'cd x && git commit -m "y"'}},
    ]),
    ['commit'],
  );

  assert.deepEqual(momentsOf([], 'open a PR for this'), ['pr']);
});

test('an entry about another package does not come up for work in this one', () => {
  const agents = entry(
    'Tests in packages/instance-ai need the mock server: pnpm test',
    {
      cues: ['test', 'mock'],
    },
  );

  const recall = (places: string[]) =>
    recallMemory({
      entries: [agents],
      text: 'pnpm test mock',
      places,
    }).map(r => r.entry.id);

  assert.deepEqual(recall(['@n8n/agents', 'agents']), []);
  assert.deepEqual(recall(['instance-ai']), [agents.id]);
  assert.deepEqual(recall([]), [agents.id]);
  assert.deepEqual(placesIn('cd packages/@n8n/agents && pnpm test'), [
    '@n8n/agents',
  ]);
});

test('cues every command has do not bring an entry up on their own', () => {
  const cloud = entry(
    'Cloud work comes back as ordinary git branches to merge',
    {
      cues: ['cloud', 'git', 'branch', 'merge'],
    },
  );

  const words = commandWords();
  const recall = (text: string) =>
    recallMemory({
      entries: [cloud, ...all],
      text,
      everyday: words.everyday,
    }).map(r => r.entry.id);

  assert.deepEqual(recall('git merge\ngit branch'), []);
  assert.deepEqual(recall('git merge cloud'), [cloud.id]);

  // An everyday word doesn't make a second cue: "run" plus a common "status" isn't two reasons.
  const monitor = entry(
    'Prefers monitoring long-running eval workflows with periodic status checks',
    {cues: ['eval', 'workflow', 'status', 'long', 'running']},
  );

  const statusBar = entry('The status bar shows the model', {
    cues: ['status', 'bar', 'model'],
  });

  const statusPage = entry('The status page lists every provider outage', {
    cues: ['status', 'page', 'outage'],
  });

  const asked = messageWords(['run', 'running']);
  const ask = (text: string) =>
    recallMemory({
      entries: [monitor, statusBar, statusPage, ...all],
      text,
      everyday: asked.everyday,
    }).map(r => r.entry.id);

  assert.ok(!ask('Run git status and tell me the state').includes(monitor.id));
  assert.deepEqual(ask('check the status of the running eval'), [monitor.id]);

  // Words that turn up in most of a thread's messages become everyday too.
  const said = messageWords();
  for (let i = 0; i < 6; i++) said.add(`fix the status bar ${i}`);
  assert.equal(said.everyday('bar'), true);
  assert.equal(said.everyday('cloud'), false);
});

const actions = (command: string) =>
  callsSubject([{tool: 'run_command', input: {command}}]).text;

test('a command counts for what it does, not the paths it does it to', () => {
  // Looking around is not something a convention or gotcha is about.
  assert.equal(
    actions(
      'cd apps/desktop/src/renderer/src && grep -n "className=" components/ui/menu.tsx | head -20',
    ),
    '',
  );

  assert.equal(
    actions('cd packages/host && pnpm test test/memory-watch.test.ts 2>&1'),
    'pnpm test',
  );

  assert.equal(
    actions('CI=1 npx vite build --config ../../previews/vite.config.mts'),
    'npx vite build',
  );

  // Quoted text and what a heredoc carries are the command's data.
  assert.equal(
    actions(
      'git add -A && git commit -m "Fix the menu styles" && git push origin main',
    ),
    'git add\ngit commit\ngit push origin',
  );

  assert.equal(
    actions("git commit -F - <<'EOF'\nThreads can now be archived\nEOF"),
    'git commit',
  );
});

test('a long quoted script cut short does not hang reading the command', () => {
  // Cut at 600 characters, the quote never closes; every `\n` and `\t` in it used to double the work.
  const script = Array.from(
    {length: 40},
    (_, i) => `print(f"row {i}:\\t{rows[${i}]}\\n")`,
  ).join('; ');

  const started = performance.now();

  assert.equal(
    actions(
      `ssh -o ConnectTimeout=10 research-operator-sa 'python3 -c "${script}"'`,
    ),
    'ssh research-operator-sa',
  );

  assert.ok(performance.now() - started < 100);

  // In a shell, a backslash inside single quotes is just a backslash.
  assert.equal(actions("printf 'a\\' && git push"), 'git push');
  assert.equal(actions('echo "say \\"hi\\"" && git push'), 'git push');
});

// Precision: entries and messages modelled on real threads, where sharing words used to be enough

const screenshots = entry(
  'Reports UI issues with screenshots; expects quick visual fixes and reports back when something is still wrong',
  {scope: user},
);

const evals = entry(
  'Prefers monitoring long-running eval workflows with periodic status checks and summary results after completion',
  {scope: user},
);

const menus = entry(
  'Renderer menus share styles in apps/desktop/src/renderer/src/components/ui/menu-styles.ts; use these for new floating lists.',
);

const scanner = entry(
  'Personal data scanner: email regex and Luhn-checked card numbers; in packages/host/src/pii-scan.ts',
);

const hostTests = entry(
  'Host tests run with `pnpm test` in packages/host (node --test); `vitest run` does not work there.',
);

const typecheck = entry(
  'Desktop typecheck: cd apps/desktop && npx tsc --noEmit -p .; lint single files with npx oxlint <file>.',
);

const engine = entry(
  'Engine v2 is in development and disabled by default; not on production; defaults to v1 for new workflows',
);

const opus = entry(
  "Use the full model ID 'anthropic/claude-opus-5-5', not the shorthand 'anthropic/opus-5-5'.",
);

const rows = entry(
  'Job processor sets execution status to running when a worker picks up the job',
);

const real = [
  ...all,
  screenshots,
  evals,
  menus,
  scanner,
  hostTests,
  typecheck,
  engine,
  opus,
  rows,
];

const recalls = (
  text: string,
  extra: Partial<Parameters<typeof recallMemory>[0]> = {},
) => recallMemory({entries: real, text, ...extra}).map(r => r.entry.text);

test('a message brings up the entries it is about', () => {
  assert.deepEqual(
    recalls('Default context window should be 200k for every model'),
    [models.text],
  );

  assert.deepEqual(recalls('is engine v2 on production?'), [engine.text]);
  assert.deepEqual(
    recalls('so if we change the model to opus, what is the command?'),
    [opus.text],
  );

  assert.deepEqual(recalls('Tidy the settings page layout a bit'), [
    tables.text,
  ]);
});

test('sharing a few common words with an entry is not being about it', () => {
  // "reports back", "come back with a report".
  assert.deepEqual(
    recalls('yes, do deep research and come back with a simple report'),
    [],
  );

  // "long", "status", "check" spread over a question about something else.
  assert.deepEqual(recalls('how long did the whole thing take?'), []);
  assert.deepEqual(
    recalls('can we check and come back with more confidence?'),
    [],
  );

  // What the app writes for the user when a turn is retried.
  assert.deepEqual(
    recalls(
      'Your previous turn failed partway because of an error calling the model, not because of anything you did. Continue the task from where you left off. Calls that were cut off say so in their results: check the current state of anything that was in progress before redoing it.',
    ),
    [],
  );
});

test('a long message about something else does not bring up an entry it merely contains words of', () => {
  assert.deepEqual(
    recalls(
      'I want to be able to create automations here: every morning I want to run a thing on a schedule. It should sit above projects in the sidebar and have its own page with a list of runs, each with its status, and a way to pause one. Draft me a preview of how the page and the row for each automation could look before you build anything.',
    ),
    [],
  );
});

test('what the user pasted is not what they asked', () => {
  assert.deepEqual(
    recalls(
      'Pulling main failed:\n```\nerror: cannot pull with rebase: You have unstaged changes.\nerror: Please commit or stash them.\n```\nWork out why and get the branch up to date.',
    ),
    [],
  );
});

test('paths in a command do not bring up every entry that names a file', () => {
  const step = (command: string) =>
    recallMemory({
      entries: real,
      ...callsSubject([{tool: 'run_command', input: {command}}]),
      limit: 2,
    }).map(r => r.entry.text);

  assert.deepEqual(
    step(
      'ls apps packages apps/desktop/src apps/desktop/src/renderer/src/components/ui packages/host/src | head -100',
    ),
    [],
  );

  assert.deepEqual(
    step(
      'sed -n 1,80p packages/host/src/pii-scan.ts; cat apps/desktop/package.json',
    ),
    [],
  );

  assert.deepEqual(step('git commit -m "Tidy the renderer menu styles"'), [
    staged.text,
  ]);

  assert.deepEqual(
    step('cd apps/desktop && npx tsc --noEmit -p . && npx oxlint src/main'),
    [typecheck.text],
  );
});

test('a message too short to say what it is about is read with the thread’s subject', () => {
  assert.deepEqual(recalls('ok do it'), []);
  assert.deepEqual(
    recalls('ok do it', {context: 'Is engine v2 enabled on production yet'}),
    [engine.text],
  );

  // A message that says enough is read on its own.
  assert.deepEqual(
    recalls('Rename the sidebar section and move the icon left', {
      context: 'Is engine v2 enabled on production yet',
    }),
    [],
  );
});

test('the note says where each entry belongs and keeps its details', () => {
  const note = recallNote([
    {...dmg, details: [{key: 'command', value: 'pnpm dist'}]},
    {...staged, confidence: 'inferred'},
  ]);

  assert.match(note, /^From long-term memory/);
  assert.match(
    note,
    /outside the sandbox \{command: pnpm dist\} \[project; id: /,
  );

  assert.match(note, /\[yours; id: m_\d+; inferred\]/);
});

// The memory provider's note source

function provider(entries: MemoryEntry[], recalled: string[][] = []) {
  const store = {
    find: async ({scopes}: {scopes: MemoryScope[]}) =>
      entries.filter(e => scopes.some(s => s.kind === e.scope.kind)),
    scopes: async () => [{scope: hex, count: 1}],
    watch: () => () => {},
  } as unknown as MemoryStore;

  return memoryTools({
    store,
    threadId: 't1',
    project: repo,
    onRecalled: ids => recalled.push(ids),
    strength: () => ({}),
  });
}

test('the memory provider tells deterministic moment and outside-system entries once, without speculative keyword noise', async () => {
  const recalled: string[][] = [];
  const commitRule = {...staged, when: ['commit' as const]};
  const [source] = (
    await provider(
      [commitRule, tables, dmg, hooks, models, dashboards],
      recalled,
    )
  ).notes!;

  assert.equal(source!.withContext, true);

  // Speculative keyword match with no `when` trigger or outside system does NOT inject noise.
  const quiet = await source!.check({
    moment: 'turn',
    text: 'what is the default context window cap for new models?',
  });

  assert.equal(quiet, undefined);

  const first = await source!.check({moment: 'turn', text: 'commit this'});
  assert.match(first!.text, /Only commit staged changes/);
  assert.deepEqual(recalled[0]!.slice(0, 1), [commitRule.id]);

  // What was told is in the key the thread keeps, so the same message tells nothing new.
  const again = await source!.check({
    moment: 'turn',
    text: 'commit this',
    last: first!.key,
  });

  assert.equal(again, undefined);

  const step = await source!.check({
    moment: 'step',
    calls: [{tool: 'call_tool', input: {namespace: 'hex', tool: 'run_cell'}}],
    last: first!.key,
  });

  assert.match(step!.text, /Dashboards are published/);
  assert.equal(
    await source!.check({moment: 'step', calls: [], last: step!.key}),
    undefined,
  );
});

test('routine commands without moment or system triggers do not inject speculative memories', async () => {
  const many = Array.from({length: 10}, (_, i) =>
    entry(`Gotcha ${i} about the frobnicate${i} tool`, {
      cues: [`frobnicate${i}`],
    }),
  );

  const [source] = (await provider(many)).notes!;
  let told = 0;

  for (let i = 0; i < 10; i++) {
    const note = await source!.check({
      moment: 'step',
      calls: [{tool: 'run_command', input: {command: `frobnicate${i} --go`}}],
    });

    if (note) told += note.recalled?.length ?? 0;
  }

  assert.equal(told, 0);
});

test('when-tagged core rules still fire on their trigger moment once per thread', async () => {
  const [source] = (
    await provider([{...staged, core: true, when: ['commit']}, hooks])
  ).notes!;

  const note = await source!.check({
    moment: 'turn',
    text: 'Please commit staged files',
  });

  assert.match(note!.text, /Only commit staged changes/);
  assert.doesNotMatch(note!.text, /Pre-commit hooks/);
});

// The session gives the note with the first message's context, and later in a reminder

const reply = (text: string) => ({
  stream: simulateReadableStream<LanguageModelV4StreamPart>({
    chunks: [
      {type: 'text-start', id: 't'},
      {type: 'text-delta', id: 't', delta: text},
      {type: 'text-end', id: 't'},
      {
        type: 'finish',
        usage: {
          inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
          outputTokens: {total: 5, text: 5, reasoning: 0},
        },
        finishReason: {unified: 'stop', raw: 'end_turn'},
      },
    ],
  }),
});

const userTexts = (history: readonly ModelMessage[]) =>
  history.flatMap(m =>
    m.role === 'user'
      ? [
          typeof m.content === 'string'
            ? m.content
            : m.content.map(p => (p.type === 'text' ? p.text : '')).join(''),
        ]
      : [],
  );

test('a thread’s first message carries triggered moment rules, and a later one a reminder', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-recall-'));
  const triggered = [
    {...staged, when: ['commit' as const]},
    tables,
    {...dmg, when: ['release' as const]},
    hooks,
    models,
    dashboards,
  ];

  const tools = await provider(triggered);
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [reply('ok'), reply('ok'), reply('ok')],
    }),
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: async () => tools,
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'Please commit this'});
  await session.handle({
    type: 'session.message',
    text: 'Now bump version and release the desktop DMG',
  });

  await session.handle({type: 'session.message', text: 'Commit again please'});
  const [first, second, third] = userTexts(session.history);

  assert.match(first!, /^<context>/);
  assert.match(
    first!,
    /<\/context>\n<system_reminder>\nFrom long-term memory[\s\S]*Only commit staged changes/,
  );

  assert.match(second!, /<system_reminder>[\s\S]*outside the sandbox/);
  assert.doesNotMatch(second!, /Only commit staged changes/);
  // Already told in this thread.
  assert.doesNotMatch(third!, /From long-term memory/);
});

test('the thread says which entries were brought up, and a message the app wrote brings up none', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-recall-'));
  const commitRule = {...staged, when: ['commit' as const]};
  const tools = await provider([
    commitRule,
    tables,
    dmg,
    hooks,
    models,
    dashboards,
  ]);

  const events: CoreEvent[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({doStream: [reply('ok'), reply('ok')]}),
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: async () => tools,
    onEvent: e => events.push(e),
  });

  // Written by the app when a turn is retried: the same words every time, whatever the thread is about.
  await session.handle({
    type: 'session.message',
    text: 'Your previous turn failed. Commit and push again from where you left off.',
    intent: {kind: 'resume', after: 'failed'},
  });

  assert.equal(events.filter(e => e.type === 'memory.recalled').length, 0);
  assert.doesNotMatch(userTexts(session.history)[0]!, /From long-term memory/);

  await session.handle({type: 'session.message', text: 'Please commit this'});
  const recalled = events.filter(e => e.type === 'memory.recalled');
  assert.equal(recalled.length, 1);
  assert.deepEqual(recalled[0]!.moment, 'turn');
  assert.deepEqual(recalled[0]!.entries, [
    {id: commitRule.id, text: commitRule.text, where: 'yours'},
  ]);

  // After the turn started, so it belongs to that turn.
  const started = events.findLastIndex(e => e.type === 'turn.started');
  assert.ok(events.indexOf(recalled[0]!) > started);
});

test('a turn stopped before the agent does anything is still taken back when memory brought something up', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-recall-'));
  const tools = await provider([
    {...staged, when: ['commit' as const]},
    tables,
    dmg,
    hooks,
    models,
    dashboards,
  ]);

  const events: CoreEvent[] = [];
  const session: Session = new Session({
    model: new MockLanguageModelV4({doStream: [reply('never seen')]}),
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    // The user stops while the tools are still loading, before the model has been called.
    loadTools: async () => {
      session.cancel();

      return tools;
    },
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'Please commit this'});
  assert.equal(events.filter(e => e.type === 'memory.recalled').length, 1);
  const finished = events.at(-1);
  assert.equal(finished?.type === 'turn.finished' && finished.withdrawn, true);
  assert.equal(session.history.length, 0);
});

// Cues and the profile, from the classifier and dreaming

test('cues are single lowercase words, each once', () => {
  assert.deepEqual(cueWords(['Git Commit', 'commit', 'UI', 'x', '']), [
    'git',
    'commit',
    'ui',
  ]);

  const [label] = alignLabels(
    [
      {
        index: 1,
        kind: 'preference',
        about: 'user',
        sameAs: 0,
        cues: ['Commit', 'git push'],
        why: '',
      },
    ],
    1,
    [],
  );

  assert.deepEqual(label!.cues, ['commit', 'git', 'push']);
});

test('dreaming fills in missing cues and writes the user’s profile, which only PROFILE may change', () => {
  const mine = [1, 2, 3, 4, 5].map(i =>
    entry(`Preference number ${i}`, {id: `u${i}`, scope: user}),
  );

  const withCues = {...mine[1]!, cues: ['plan']};
  const out = parseDream(
    [
      'CUES u1 | Commit, git, push',
      'CUES u2 | other, words',
      'PROFILE Works in small steps. Wants previews, not diagrams.',
    ].join('\n'),
    [mine[0]!, withCues, ...mine.slice(2)],
    user,
    'dream:x',
  );

  assert.deepEqual(
    out.map(p => p.change),
    [
      {
        kind: 'update',
        entryId: 'u1',
        fields: {cues: ['commit', 'git', 'push']},
      },
      {
        kind: 'add',
        fields: {
          text: 'Works in small steps. Wants previews, not diagrams.',
          topic: 'profile',
          core: true,
          confidence: 'inferred',
          evidence: {
            kind: 'other',
            note: 'A summary of the entries about the user.',
          },
        },
      },
    ],
  );

  const profile = entry('Old summary', {
    id: 'p1',
    scope: user,
    topic: 'profile',
    core: true,
  });

  const next = parseDream(
    'STALE p1 | old\nMERGE p1, u1 | general | merged\nPROFILE New summary.\nCORE u1',
    [profile, ...mine],
    user,
    'dream:x',
  );

  assert.deepEqual(
    next.map(p => p.change),
    [
      {kind: 'update', entryId: 'p1', fields: {text: 'New summary.'}},
      {kind: 'update', entryId: 'u1', fields: {core: true}},
    ],
  );

  // A project's memory has no profile, and too few entries say too little.
  assert.deepEqual(parseDream('PROFILE x y z', mine, repo, 'dream:x'), []);
  assert.deepEqual(
    parseDream('PROFILE x y z', mine.slice(0, 2), user, 'dream:x'),
    [],
  );
});

// Phase 2: toldThisTurn/told dedup, Layer 1 preparatory cues, and Layer 2 pre-execution soft-block

test('toldThisTurn clears unconditionally on empty-text turns and told deduplicates moment rules cleanly', async () => {
  const commitRule = entry('Commit only staged files', {
    scope: user,
    when: ['commit'],
    core: true,
  });

  const [source] = (await provider([commitRule])).notes!;

  // Turn 1: rule is recalled on a commit step
  const first = await source!.check({
    moment: 'step',
    calls: [{tool: 'run_command', input: {command: 'git commit -m "a"'}}],
  });

  assert.ok(first);
  assert.match(first.text, /Commit only staged files/);

  // Same turn: suppressed by toldThisTurn even if `last` wasn't passed
  const sameTurn = await source!.check({
    moment: 'step',
    calls: [{tool: 'run_command', input: {command: 'git commit -m "b"'}}],
  });

  assert.equal(sameTurn, undefined);

  // Next turn with empty text (e.g. intent turn): must STILL clear toldThisTurn before early return
  const emptyTurn = await source!.check({moment: 'turn', text: ''});
  assert.equal(emptyTurn, undefined);

  // Without `last` (fresh history): toldThisTurn was cleared so it can fire again
  const afterClear = await source!.check({
    moment: 'step',
    calls: [{tool: 'run_command', input: {command: 'git commit -m "c"'}}],
  });

  assert.ok(afterClear);

  // With `last` (same thread history): `told` deduplicates moment rules across turns and never duplicates IDs in key
  const deduped = await source!.check({
    moment: 'step',
    calls: [{tool: 'run_command', input: {command: 'git commit -m "d"'}}],
    last: first.key,
  });

  assert.equal(deduped, undefined);
  assert.equal(new Set(first.key.split(',')).size, first.key.split(',').length);
});

test('Layer 1 preparatory signals recall commit/pr/release and outside-system rules early', async () => {
  const commitRule = entry('Commit only staged files', {
    scope: user,
    when: ['commit'],
  });

  const prRule = entry('Approve low-risk PRs', {
    scope: user,
    when: ['pr'],
  });

  const releaseRule = entry('Run desktop build outside sandbox for releases', {
    scope: repo,
    when: ['release'],
  });

  // Preparatory command cues in momentsOf
  assert.deepEqual(
    momentsOf([{tool: 'run_command', input: {command: 'git add src/a.ts'}}]),
    ['commit'],
  );

  assert.deepEqual(
    momentsOf([{tool: 'run_command', input: {command: 'git diff --staged'}}]),
    ['commit'],
  );

  assert.deepEqual(
    momentsOf([{tool: 'run_command', input: {command: 'gh pr view 123'}}]),
    ['pr'],
  );

  assert.deepEqual(
    momentsOf([{tool: 'run_command', input: {command: 'git tag v1.2.3'}}]),
    ['release'],
  );

  // Turn-start intent cues
  assert.deepEqual(momentsOf([], 'Please review a pr for me'), ['pr']);
  assert.deepEqual(momentsOf([], 'Let us bump version next'), ['release']);
  assert.deepEqual(momentsOf([], 'Check my staged files'), ['commit']);

  // `find_tools({namespace: 'hex'})` recalls outside-system `hex` entries before `call_tool` is called
  const [source] = (
    await provider([commitRule, prRule, releaseRule, dashboards])
  ).notes!;

  const foundHex = await source!.check({
    moment: 'step',
    calls: [{tool: 'find_tools', input: {namespace: 'hex'}}],
  });

  assert.ok(foundHex);
  assert.match(foundHex.text, /Dashboards are published/);

  // `git add` recalls the `commit` moment rule early
  const stagedNote = await source!.check({
    moment: 'step',
    calls: [{tool: 'run_command', input: {command: 'git add foo.ts'}}],
    last: foundHex.key,
  });

  assert.ok(stagedNote);
  assert.match(stagedNote.text, /Commit only staged files/);
});

const toolCallReply = (
  calls: Array<{id: string; name: string; input: Record<string, unknown>}>,
) => ({
  stream: simulateReadableStream<LanguageModelV4StreamPart>({
    chunks: [
      ...calls.map(c => ({
        type: 'tool-call' as const,
        toolCallId: c.id,
        toolName: c.name,
        input: JSON.stringify(c.input),
      })),
      {
        type: 'finish',
        usage: {
          inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
          outputTokens: {total: 5, text: 5, reasoning: 0},
        },
        finishReason: {unified: 'tool-calls', raw: 'tool_use'},
      },
    ],
  }),
});

test('a corrected commit rule and its undo each pause the action exactly once within one turn', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-rule-retry-'));
  const rule = entry('Original rule', {scope: user, when: ['commit']});
  const tools = await provider([rule]);
  const pauses: string[] = [];
  let step = 0;
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: async () => {
        step++;
        if (step > 4) return reply('Done.');
        rule.text = step <= 2 ? 'Revised rule' : 'Original rule';

        return toolCallReply([
          {
            id: `c${step}`,
            name: 'run_command',
            input: {command: 'git commit --dry-run'},
          },
        ]);
      },
    }),
    policy: 'yolo',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: async () => tools,
    onEvent(e) {
      if (e.type === 'tool.finished' && e.summary === 'Paused for memory rules')
        pauses.push(e.callId);
    },
  });

  await session.handle({type: 'session.message', text: 'Please commit'});
  assert.deepEqual(pauses, ['c1', 'c3']);
});

test('Layer 2 soft-blocks a pre-action call once before execution, preserves mixed-batch order, and runs on retry', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-pre-action-'));
  writeFileSync(path.join(dir, 'note.txt'), 'hello from note\n');

  const commitRule = entry(
    'Never commit unstaged files; check git status first',
    {
      scope: user,
      when: ['commit'],
    },
  );

  const tools = await provider([commitRule]);
  const events: CoreEvent[] = [];

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        // Step 1: mixed batch - read_file should run, git commit should be soft-blocked once
        toolCallReply([
          {id: 'c1', name: 'read_file', input: {path: 'note.txt'}},
          {
            id: 'c2',
            name: 'run_command',
            input: {command: 'git commit -m "test"'},
          },
        ]),
        // Step 2: retry the same git commit - now rule is in `told`, so it executes normally (no second block)
        toolCallReply([
          {
            id: 'c3',
            name: 'run_command',
            input: {command: 'git commit -m "test"'},
          },
        ]),
        reply('Done.'),
      ],
    }),
    policy: 'yolo',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: async () => tools,
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'wrap up the work'});

  // Step 1 results: c1 ran and returned file contents, c2 was soft-blocked with the rule, in original order [c1, c2]
  const toolMessages = session.history.filter(m => m.role === 'tool');
  assert.equal(toolMessages.length, 2);

  const step1Parts = toolMessages[0]!.content as Array<{
    toolCallId: string;
    output: {value: string};
  }>;

  assert.deepEqual(
    step1Parts.map(p => p.toolCallId),
    ['c1', 'c2'],
  );

  assert.match(step1Parts[0]!.output.value, /hello from note/);
  assert.match(
    step1Parts[1]!.output.value,
    /Action paused before execution[\s\S]*Never commit unstaged files/,
  );

  // Step 2 retry: c3 was NOT soft-blocked a second time (it actually executed in the sandbox)
  const step2Parts = toolMessages[1]!.content as Array<{
    toolCallId: string;
    output: {value: string};
  }>;

  assert.equal(step2Parts[0]!.toolCallId, 'c3');
  assert.doesNotMatch(
    step2Parts[0]!.output.value,
    /Action paused before execution/,
  );

  // memory.recalled emitted once for the pre-action rule, and tool.started/tool.finished are balanced
  const recalled = events.filter(e => e.type === 'memory.recalled');
  assert.equal(recalled.length, 1);
  assert.equal(recalled[0]!.moment, 'step');
  assert.equal(recalled[0]!.entries[0]!.id, commitRule.id);

  const finishedByCall = new Map(
    events.filter(e => e.type === 'tool.finished').map(e => [e.callId, e]),
  );

  assert.equal(finishedByCall.get('c1')?.ok, true);
  assert.equal(finishedByCall.get('c2')?.ok, false);
  assert.equal(finishedByCall.get('c2')?.summary, 'Paused for memory rules');
  assert.notEqual(finishedByCall.get('c3')?.summary, 'Paused for memory rules');
});

type Calls = Parameters<typeof toolCallReply>[0];

/** A session whose model runs these scripts (or makes these calls), one per step, in script mode; and what the model was told after each. */
async function scriptSession(
  rules: MemoryEntry[],
  scripts: (string | {code: string; background: true} | Calls)[],
  extra: ToolProvider = {tools: {}},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-script-rules-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, {cwd: dir, encoding: 'utf8'}).trim();

  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git('add', '.');

  const memory = await provider(rules);
  const events: CoreEvent[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        ...scripts.map((script, i) =>
          toolCallReply(
            Array.isArray(script)
              ? script
              : [
                  {
                    id: `c${i}`,
                    name: 'run_script',
                    input: {
                      title: 's',
                      ...(typeof script === 'string' ? {code: script} : script),
                    },
                  },
                ],
          ),
        ),
        reply('Done.'),
      ],
    }),
    policy: 'yolo',
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    loadTools: async () => ({
      ...memory,
      ...extra,
      notes: [...(memory.notes ?? []), ...(extra.notes ?? [])],
      tools: {
        ...memory.tools,
        run_script: runScriptTool({namespaces: extra.deferred ?? []}),
      },
    }),
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'wrap up the work'});

  return {
    git,
    told: session.history
      .filter(m => m.role === 'tool')
      .map(m =>
        (m.content as {output: {value: string}}[])
          .map(part => part.output.value)
          .join('\n'),
      ),
    recalled: events.flatMap(e =>
      e.type === 'memory.recalled' ? e.entries.map(r => r.id) : [],
    ),
  };
}

const commits = (git: (...args: string[]) => string) =>
  git('rev-list', '--all', '--count');

test('a commit in a script waits once until the model has read the rule for it', async () => {
  const rule = entry('Write commit messages in English', {
    scope: user,
    when: ['commit'],
  });

  const script = `const r = await sh(['git', 'commit', '-m', 'test']); return r.ok;`;
  const {git, told, recalled} = await scriptSession([rule], [script, script]);

  assert.equal(told.length, 2);
  assert.match(told[0]!, /paused before it ran/);
  assert.match(told[0]!, /Write commit messages in English/);
  assert.match(told[1]!, /true/);
  assert.doesNotMatch(told[1]!, /Write commit messages in English/);
  assert.equal(commits(git), '1');
  assert.deepEqual(recalled, [rule.id]);
});

test('the rule reaches the model also when the script hides that a commit waited, and none slips through', async () => {
  const rule = entry('Write commit messages in English', {
    scope: user,
    when: ['commit'],
  });

  const {git, told, recalled} = await scriptSession(
    [rule],
    [
      `await fs.write('b.txt', 'b');
for (let i = 0; i < 3; i++) await sh('git commit -m test').catch(() => null);
return 'all good';`,
    ],
  );

  assert.match(told[0]!, /all good/);
  assert.equal(told[0]!.split('Write commit messages in English').length, 2);
  assert.equal(commits(git), '0');
  assert.deepEqual(recalled, [rule.id]);
});

test('the rule for a commit in a background script comes when the agent checks on that script', async () => {
  const rule = entry('Write commit messages in English', {
    scope: user,
    when: ['commit'],
  });

  const commit = `await sh('git commit -m test');`;
  const {git, told, recalled} = await scriptSession(
    [rule],
    [
      {code: commit, background: true},
      // Another script that runs meanwhile has nothing to do with it.
      `while ((await bg.list())[0].status === 'running') await new Promise(r => setTimeout(r, 5));
return 'another';`,
      `return (await bg.wait((await bg.list())[0].id)).status;`,
      commit,
    ],
  );

  assert.match(told[1]!, /another/);
  assert.doesNotMatch(told[1]!, /paused|Write commit messages/);
  assert.match(told[2]!, /failed/);
  assert.match(told[2]!, /Write commit messages in English/);
  assert.equal(commits(git), '1');
  assert.deepEqual(recalled, [rule.id]);
});

test('a rule read since a background script was held is not told again, nor taken back to an older version', async () => {
  const rule = entry('Commit rule, version 1', {scope: user, when: ['commit']});
  const commit = `await sh('git commit -m test');`;
  const settled = `while ((await bg.list())[0].status === 'running') await new Promise(r => setTimeout(r, 5));`;
  const {git, told, recalled} = await scriptSession(
    [rule],
    [
      {code: commit, background: true},
      settled,
      `await call('test', 'update', {text: 'Commit rule, version 2'}); await sh('git add .');`,
      `return (await bg.wait((await bg.list())[0].id)).status;`,
      commit,
    ],
    {
      tools: {},
      deferred: [
        {
          name: 'test',
          summary: 'Test',
          tools: {
            update: toolFromDef({
              description: 'Changes the rule',
              readOnly: true,
              schema: z.object({text: z.string()}),
              async run({text}) {
                rule.text = text;

                return ok('', '');
              },
            }),
          },
        },
      ],
    },
  );

  assert.match(told[2]!, /version 2/);
  assert.match(told[3]!, /failed/);
  assert.doesNotMatch(told[3]!, /version/);
  assert.equal(commits(git), '1');
  assert.deepEqual(recalled, [rule.id]);
});

test('sources are asked about calls to come only when there are any', async () => {
  const asked: number[] = [];
  const {told} = await scriptSession(
    [],
    [[{id: 'c', name: 'run_script', input: {title: 's', code: 'return 1;'}}]],
    {
      tools: {},
      notes: [
        {
          id: 'counts',
          at: ['pre-step'],
          check: ({calls = []}) => void asked.push(calls.length),
        },
      ],
    },
  );

  assert.equal(told.length, 1);
  assert.deepEqual(asked, [1]);
});

test('a rule that holds a script and a call beside it is told once', async () => {
  const fact = entry('Dashboards are published from the staging copy', {
    scope: hex,
  });

  const {told} = await scriptSession(
    [fact],
    [
      [
        {
          id: 'script',
          name: 'run_script',
          input: {title: 's', code: `return await call('hex', 'publish', {});`},
        },
        {
          id: 'direct',
          name: 'call_tool',
          input: {namespace: 'hex', tool: 'publish', args: {}},
        },
      ],
    ],
    {
      tools: {},
      deferred: [
        {
          name: 'hex',
          summary: 'Hex',
          tools: {
            publish: toolFromDef({
              description: 'Publish',
              readOnly: true,
              schema: z.object({}),
              run: async () => ok('published', 'Published'),
            }),
          },
        },
      ],
    },
  );

  assert.equal(told[0]!.split('from the staging copy').length, 2);
  assert.doesNotMatch(told[0]!, /published\b(?! from)/);
});

test('the steps of a script count as calls of their own, but not those that were refused', () => {
  const step = (tool: string, subject: string, status: 'ok' | 'denied') => ({
    tool: 'run_script',
    input: {code: '…'},
    meta: {scriptSteps: [{tool, subject, status}]},
  });

  const staged = step('run_command', 'git add .', 'ok');
  assert.deepEqual(callsSubject([staged]).moments, ['commit']);
  assert.deepEqual(
    callsSubject([step('run_command', 'git add .', 'denied')]).moments,
    [],
  );

  assert.deepEqual(callsSubject([step('call_tool', 'hex.run', 'ok')]).systems, [
    'hex',
  ]);

  // What was searched for is not a place that was worked in.
  assert.deepEqual(
    callsSubject([step('search', 'packages/core/src', 'ok')]).places,
    [],
  );
});

test('a call to an outside system from a script waits for what is known of that system', async () => {
  const fact = entry('Dashboards are published from the staging copy', {
    scope: {kind: 'system', name: 'hex'},
  });

  let ran = 0;
  const deferred: ToolNamespace[] = [
    {
      name: 'hex',
      summary: 'Hex',
      tools: {
        publish: toolFromDef({
          description: 'Publish',
          readOnly: true,
          schema: z.object({}),
          async run() {
            ran++;

            return ok('published', 'Published');
          },
        }),
      },
    },
  ];

  const script = `return await call('hex', 'publish', {});`;
  const {told} = await scriptSession([fact], [script, script], {
    tools: {},
    deferred,
  });

  assert.match(told[0]!, /Dashboards are published from the staging copy/);
  assert.match(told[1]!, /published/);
  assert.equal(ran, 1);
});

test('what a script did brings up the rules for it, as the same calls on their own do', async () => {
  const ui = entry('Check both themes after a UI change', {
    scope: user,
    when: ['ui-edit'],
  });

  const commit = entry('Commit only staged files', {
    scope: user,
    when: ['commit'],
  });

  const {told} = await scriptSession(
    [ui, commit],
    [
      `await fs.write('src/button.tsx', 'x'); return 1;`,
      `await sh('git add .'); return 2;`,
      `await fs.read('a.txt'); return 3;`,
    ],
  );

  assert.match(told[0]!, /Check both themes/);
  assert.match(told[1]!, /Commit only staged files/);
  assert.doesNotMatch(told[2]!, /From long-term memory/);
});

test('options with a value before the subcommand do not hide a commit, a pull request or a release', () => {
  const moments = (command: string) =>
    preActionSubject([{tool: 'run_command', input: {command}}]).moments;

  for (const command of [
    'git -C /repo commit -m x',
    'git -c user.name=a commit',
    'git -C "/my repo" commit -m "x y"',
    'git -c user.name="A B" commit',
    'git --git-dir /r/.git --work-tree /r commit',
    'A="b c" git commit',
    'git -C "$DIR"/sub commit -m x',
    '"$BIN"/git commit',
  ])
    assert.deepEqual(moments(command), ['commit'], command);

  for (const command of [
    'gh -R a/b pr create',
    'gh -R "a/b" pr create',
    'gh pr -R a/b create',
    'gh --repo=a/b pr create',
  ])
    assert.deepEqual(moments(command), ['pr'], command);

  for (const command of [
    'npm --prefix "a" publish',
    'npm --prefix packages/a publish',
    'pnpm --filter @acme/a publish',
    'pnpm -C packages/a publish',
  ])
    assert.deepEqual(moments(command), ['release'], command);

  // A path ends what the command does, also when a part of it is quoted.
  for (const command of [
    'node "$DIR"/script.js release',
    'bash "$ROOT"/scripts/check.sh publish',
    'git -C commit status',
  ])
    assert.deepEqual(moments(command), [], command);

  assert.deepEqual(moments('git log --grep commit'), []);
});
