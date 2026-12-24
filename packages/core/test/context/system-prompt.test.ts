import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {LanguageModelV4StreamPart} from '@ai-sdk/provider';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {type ModelMessage, simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {type ExtraTools, modelHarnessFor, Session} from '../../src/index.ts';
import {catalogContext} from '../../src/intelligence/context/catalog.ts';
import {
  buildContext,
  type ContextSection,
  renderContext,
  renderReminder,
  renderWorkspace,
  stateOf,
} from '../../src/intelligence/context/context-block.ts';
import {promptSizes} from '../../src/intelligence/context/context-breakdown.ts';
import {
  buildSystemPrompt,
  type PromptSection,
} from '../../src/intelligence/context/system-prompt.ts';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'rokura-prompt-'));
const sandboxIn = (dir: string) =>
  new LocalSandbox({root: dir, isolation: 'none'});

test('sessions without mounts include live context but no checkout or shell', async () => {
  const sections = await buildContext(
    {
      sandbox: Object.defineProperty(sandboxIn(tmpdir()), 'mounts', {
        value: [],
      }),
      policy: 'ask',
      sections: [
        {
          slot: 'app',
          title: 'Project status',
          refreshContext: async () => 'Child running',
        },
      ],
    },
    {snapshots: true},
  );

  assert.deepEqual(
    sections.map(s => s.title),
    ['Environment', 'Project status'],
  );

  assert.doesNotMatch(sections[0]!.body, /Workspace root|shell commands/);
  assert.equal(sections[1]?.body, 'Child running');

  const model = new MockLanguageModelV4({doStream: [reply('ok')]});
  const session = new Session({
    model,
    sandbox: Object.defineProperty(sandboxIn(tmpdir()), 'mounts', {value: []}),
    memory: 'compaction-only',
    tools: {},
    onEvent: () => {},
  });

  await session.run('Check progress');
  session.dispose();
  assert.equal(model.doStreamCalls.length, 1);
  assert.equal(session.history.at(-1)?.role, 'assistant');
});

test('a reload keeps the same catalog preview when two names have the same numeric value', () => {
  const names = Array.from({length: 24}, (_, i) => 'a' + i);
  const preview = (last: string[]) =>
    catalogContext([
      {
        name: 'service',
        tools: Object.fromEntries([...names, ...last].map(name => [name, {}])),
      },
    ]);

  const before = preview(['t1', 't01']);
  assert.equal(preview(['t01', 't1']), before);
  assert.match(before, /t01, … \+1 more/);
});

test("running jobs stay after a subagent's cached workspace instructions", () => {
  const {text, prefixChars} = renderWorkspace(
    [
      {
        title: 'Project instructions',
        body: 'Use the project tools.',
        kind: 'rules',
      },
      {title: 'Background commands', body: 'Job 42'},
    ],
    {cacheRules: true},
  );

  assert.match(text.slice(0, prefixChars), /Use the project tools\.$/);
  assert.match(text.slice(prefixChars), /# Background commands\nJob 42/);
});

test('a thread is told what its project shares first, the same in each, then its folder and what is its own, and the instructions last', () => {
  const thread = (
    root: string,
    date: string,
    files: string,
  ): ContextSection[] => [
    {
      title: 'Environment',
      body: `- Workspace root: ${root}\n- Today's date: ${date}`,
    },
    {title: 'Top-level entries', body: files, snapshot: true},
    {title: 'Git status', body: `Branch: main\n?? ${files}`, snapshot: true},
    {title: 'Skills', body: '- deploy: Ships it.'},
    {title: 'Pages', body: `Pages folder: pages${root}/`, own: true},
    {title: 'Long-term memory', body: '- Deploys go out on Tuesdays.'},
    {title: 'Tool catalog', body: '- linear: issues'},
    {
      title: 'Project instructions',
      body: 'Use the project tools.',
      kind: 'rules',
    },
  ];

  const shared =
    '<context>\n# Skills\n- deploy: Ships it.\n\n# Long-term memory\n- Deploys go out on Tuesdays.\n\n# Tool catalog\n- linear: issues';

  const own =
    "\n\n# Environment\n- Workspace root: /repo\n- Today's date: Monday\n\n# Top-level entries\na.ts\n\n# Git status\nBranch: main\n?? a.ts\n\n# Pages\nPages folder: pages/repo/";

  const rules = '\n\n# Project instructions\nUse the project tools.';

  assert.deepEqual(renderWorkspace(thread('/repo', 'Monday', 'a.ts')), {
    text: `${shared}${own}${rules}\n</context>`,
    prefixChars: shared.length,
  });

  const other = renderWorkspace(thread('/repo-worktree', 'Tuesday', 'b.ts'));
  assert.equal(other.text.slice(0, other.prefixChars), shared);
  assert.match(
    other.text.slice(other.prefixChars),
    /repo-worktree[^]*Tuesday[^]*b\.ts[^]*Use the project tools\.\n<\/context>$/,
  );

  assert.deepEqual(
    renderWorkspace(thread('/repo', 'Monday', 'a.ts'), {cacheRules: true}),
    {
      text: `${shared}${rules}${own}\n</context>`,
      prefixChars: shared.length + rules.length,
    },
  );
});

test('each section is told once, with a blank line after the cached part even when it ends in a tag', () => {
  const sections: ContextSection[] = [
    {title: 'Environment', body: '- Workspace root: /repo'},
    {title: 'Notes', body: 'both', snapshot: true, own: true},
    {title: 'Long-term memory', body: '<memory>Ships on Tuesdays.</memory>'},
    {
      title: 'Project instructions',
      body: 'Use tabs.\n<!-- END -->',
      kind: 'rules',
    },
  ];

  const memory = '# Long-term memory\n<memory>Ships on Tuesdays.</memory>';
  const rules = '# Project instructions\nUse tabs.\n<!-- END -->';
  const folder = '# Environment\n- Workspace root: /repo\n\n# Notes\nboth';

  assert.deepEqual(renderWorkspace(sections), {
    text: `<context>\n${memory}\n\n${folder}\n\n${rules}\n</context>`,
    prefixChars: `<context>\n${memory}`.length,
  });

  assert.deepEqual(renderWorkspace(sections, {cacheRules: true}), {
    text: `<context>\n${memory}\n\n${rules}\n\n${folder}\n</context>`,
    prefixChars: `<context>\n${memory}\n\n${rules}`.length,
  });
});

test("with nothing shared there's nothing to cache, and with nothing else the whole block is", () => {
  assert.deepEqual(
    renderWorkspace([
      {title: 'Environment', body: '- Workspace root: /repo'},
      {title: 'Top-level entries', body: 'a.ts', snapshot: true},
      {title: 'Project instructions', body: 'Use tabs.', kind: 'rules'},
    ]),
    {
      text: '<context>\n# Environment\n- Workspace root: /repo\n\n# Top-level entries\na.ts\n\n# Project instructions\nUse tabs.\n</context>',
      prefixChars: 0,
    },
  );

  const {text, prefixChars} = renderWorkspace([
    {title: 'Skills', body: '- deploy'},
  ]);

  assert.equal(text, '<context>\n# Skills\n- deploy\n</context>');
  assert.equal(text.slice(prefixChars), '\n</context>');
});

test('the system prompt holds fixed guidance in a fixed order, and nothing about the project', () => {
  const prompt = buildSystemPrompt(
    [
      {slot: 'app', title: "Boxy's own setup", body: 'app'},
      {slot: 'mcp', title: 'MCP servers', context: '- fx: connected'},
      {slot: 'bot', title: 'Bots', body: 'bots'},
      {
        slot: 'skills',
        title: 'Skills',
        body: 'skills',
        context: '- deploy: Ships it.',
      },
    ],
    undefined,
    {catalog: true},
  );

  const headings = prompt.split('\n').filter(l => l.startsWith('# '));
  assert.deepEqual(headings, [
    '# How to work',
    '# Working on code',
    '# Acting in outside services',
    '# Your reply',
    '# Context',
    '# Tool catalog',
    '# Skills',
    '# Bots',
    "# Boxy's own setup",
  ]);

  assert.doesNotMatch(
    prompt,
    /deploy|fx: connected|Workspace root|Today's date/,
  );
});

test("the system prompt leaves how to call a tool to the tool's own description", () => {
  const prompt = buildSystemPrompt(undefined, undefined, {catalog: true});

  // Each of these is said by a built-in tool's description, which the model always has.
  assert.doesNotMatch(
    prompt,
    /multi_edit|write_file|command_output|command_stop|nohup|sed -i|pkill/,
  );

  // A subagent's role has no sections for kinds of work it doesn't do.
  const sub = buildSystemPrompt([], {intro: 'Sub.', howToWork: '- Read.'});
  assert.doesNotMatch(sub, /Working on code|outside services|Your reply/);
});

test("a section's habit joins How to work after the first bullet, only while its section is there", () => {
  const habits = (prompt: string) =>
    prompt.split('# How to work\n')[1]!.split('\n\n')[0]!.split('\n');

  const plain = habits(buildSystemPrompt());
  const withAgents = habits(
    buildSystemPrompt([
      {slot: 'agents', title: 'Subagents', body: 'b', howToWork: 'Delegate.'},
    ]),
  );

  assert.deepEqual(withAgents, [plain[0], '- Delegate.', ...plain.slice(1)]);
  assert.ok(!plain.includes('- Delegate.'));
});

test("the context gives the environment, git status, sections' facts and instructions; snapshots only when asked", async () => {
  const dir = tmp();
  execFileSync('git', ['init', '-q', '-b', 'main'], {cwd: dir});
  writeFileSync(path.join(dir, 'new.txt'), 'hi');
  writeFileSync(path.join(dir, 'AGENTS.md'), 'Use tabs.');
  const sections: PromptSection[] = [
    {slot: 'skills', title: 'Skills', body: 'guidance', context: '- deploy'},
  ];

  const inputs = {
    sandbox: sandboxIn(dir),
    policy: 'ask' as const,
    sections,
    namespaces: [],
  };

  const full = await buildContext(inputs, {snapshots: true});
  assert.deepEqual(
    full.map(s => s.title),
    [
      'Environment',
      'Top-level entries',
      'Git status',
      'Skills',
      'Tool catalog',
      'Project instructions',
    ],
  );

  const text = renderContext(full);
  assert.match(text, /^<context>\n# Environment\n- Workspace root: /);
  assert.match(text, new RegExp(`Today's date: .*${new Date().getFullYear()}`));
  assert.match(
    text,
    /Branch: No commits yet on main\n\?\? AGENTS\.md\n\?\? new\.txt/,
  );

  assert.match(
    text,
    /# Project instructions\n.*they win\.\n## AGENTS\.md\nUse tabs\./,
  );

  const later = await buildContext(inputs, {snapshots: false});
  assert.deepEqual(
    later.map(s => s.title),
    ['Environment', 'Skills', 'Tool catalog', 'Project instructions'],
  );

  // Nothing tracked changed, so there's nothing to remind of; snapshots never come back.
  assert.equal(renderReminder(stateOf(full), later), undefined);

  // The instructions count as rules, the skills list as skills; the rest of the context as system.
  const sizes = promptSizes('system', full);
  assert.equal(
    sizes.rules,
    `# Project instructions\n${full.at(-1)!.body}\n\n`.length,
  );

  assert.ok(
    sizes.skills > 0 && sizes.mcp > 0 && sizes.system > 'system'.length,
  );

  assert.equal(
    sizes.inMessages,
    sizes.system - 'system'.length + sizes.rules + sizes.skills + sizes.mcp,
  );
});

test('the context marks the sections that are about the thread alone, and they are told after what the project shares', async () => {
  const dir = tmp();
  writeFileSync(path.join(dir, 'AGENTS.md'), 'Use tabs.');

  const full = await buildContext(
    {
      sandbox: sandboxIn(dir),
      policy: 'ask',
      sections: [
        {slot: 'skills', title: 'Skills', context: '- deploy'},
        {slot: 'app', title: 'Pages', context: 'pages/t1/', own: true},
        {
          slot: 'memory',
          title: 'Long-term memory',
          context: '- Ships on Tuesdays.',
        },
      ],
      namespaces: [],
      jobs: [{id: 'job_1', command: 'pnpm dev', startedAt: 0}] as never,
    },
    {snapshots: true},
  );

  assert.deepEqual(
    full.map(s => [s.title, !!s.own, !!s.snapshot]),
    [
      ['Environment', false, false],
      ['Top-level entries', false, true],
      ['Skills', false, false],
      ['Pages', true, false],
      ['Long-term memory', false, false],
      ['Tool catalog', false, false],
      ['Project instructions', false, false],
      ['Background commands', false, false],
    ],
  );

  const {text, prefixChars} = renderWorkspace(full);
  assert.equal(
    text.slice(0, prefixChars),
    '<context>\n# Skills\n- deploy\n\n# Long-term memory\n- Ships on Tuesdays.\n\n# Tool catalog\nNo deferred tools are available.',
  );

  assert.match(
    text.slice(prefixChars),
    /^\n\n# Environment\n[^]*\n\n# Top-level entries\n[^]*\n\n# Pages\npages\/t1\/\n\n# Project instructions\n[^]*they win\.\n## AGENTS\.md\nUse tabs\.\n\n# Background commands\n[^]*job_1[^]*\n<\/context>$/,
  );
});

test("outside a git repository there's no git status", async () => {
  const sections = await buildContext(
    {sandbox: sandboxIn(tmp()), policy: 'ask'},
    {snapshots: true},
  );

  assert.ok(!sections.some(s => s.title === 'Git status'));
});

const usage = {
  inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
  outputTokens: {total: 5, text: 5, reasoning: 0},
};

const reply = (text: string) => ({
  stream: simulateReadableStream<LanguageModelV4StreamPart>({
    chunks: [
      {type: 'text-start', id: 't'},
      {type: 'text-delta', id: 't', delta: text},
      {type: 'text-end', id: 't'},
      {type: 'finish', usage, finishReason: {unified: 'stop', raw: 'end_turn'}},
    ],
  }),
});

const userTexts = (m: ModelMessage | undefined) =>
  m?.role === 'user' && Array.isArray(m.content)
    ? m.content.flatMap(p => (p.type === 'text' ? [p.text] : []))
    : [];

test('independent ephemeral runs mark and route the same rules before checkout and task data', async t => {
  const model = new MockLanguageModelV4({doStream: [reply('ok'), reply('ok')]});
  const modelHarness = modelHarnessFor({
    adapter: 'openai',
    providerId: 'openai',
    modelId: 'gpt-5.6',
  });

  for (const task of ['finder', 'verifier']) {
    const dir = tmp();
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    writeFileSync(path.join(dir, 'AGENTS.md'), 'shared rule');
    writeFileSync(path.join(dir, task), '');
    const session = new Session({
      model,
      modelHarness,
      sandbox: sandboxIn(dir),
      policy: 'read-only',
      ephemeral: true,
      workspaceKey: `ephemeral-project-${task}`,
      onEvent: () => {},
    });

    await session.run(task);
  }

  const [first, second] = model.doStreamCalls.map(call => {
    const user = call.prompt.find(m => m.role === 'user');
    const prefix = user?.content[0];
    assert.ok(prefix?.type === 'text' && prefix.text.includes('shared rule'));
    assert.ok(prefix.providerOptions?.openai?.promptCacheBreakpoint);
    const key = call.providerOptions?.openai?.promptCacheKey;
    assert.ok(key);

    return {prefix, key};
  });

  assert.ok(first && second);
  assert.deepEqual(first, second);
});

test('a session gives the context once, then only reminders of what changed, with the same system prompt throughout', async () => {
  const dir = tmp();
  let skills = '- deploy: Ships it.';
  const load = async (): Promise<ExtraTools> => ({
    tools: {},
    sections: [
      {
        slot: 'skills',
        title: 'Skills',
        body: 'Skills guidance.',
        context: skills,
      },
    ],
  });

  const model = new MockLanguageModelV4({
    doStream: [reply('a'), reply('b'), reply('c'), reply('d')],
  });

  const opts = {
    model,
    sandbox: sandboxIn(dir),
    loadTools: load,
    onEvent: () => {},
  };

  const session = new Session(opts);

  await session.handle({type: 'session.message', text: 'first'});
  const [context, typed] = userTexts(session.history[0]);
  const shared =
    '<context>\n# Skills\n- deploy: Ships it.\n\n# Tool catalog\nNo deferred tools are available.';

  assert.ok(context!.startsWith(`${shared}\n\n# Environment\n`));
  assert.match(context!, /\n\n# Top-level entries\n\(empty\)\n<\/context>$/);
  assert.equal(typed, 'first');

  const kept = (
    session.history[0]?.providerOptions as
      | {rokura?: Record<string, unknown>}
      | undefined
  )?.rokura;

  assert.equal(kept?.contextPrefixChars, shared.length);
  assert.equal(kept?.contextFull, true);
  assert.equal(kept?.contextWorkspaceKey, undefined);

  // Nothing changed: the next message goes as typed.
  await session.handle({type: 'session.message', text: 'second'});
  assert.equal(session.history[2]?.content, 'second');

  // A skill was added and the tools reloaded: a reminder gives only the diff, not the unchanged items.
  skills = '- deploy: Ships it.\n- review: Reviews code.';
  session.reloadTools();
  await session.handle({type: 'session.message', text: 'third'});
  const [reminder, third] = userTexts(session.history[4]);
  assert.match(
    reminder!,
    /^<system_reminder>\n.*replaces what was said before\.\n\n# Skills \(changes only\)\n- added: review: Reviews code\.\n<\/system_reminder>$/,
  );

  assert.doesNotMatch(reminder!, /deploy|Environment|Top-level|Tool catalog/);
  assert.equal(third, 'third');

  // A session resumed from the saved history knows what was said, and doesn't say it again.
  const resumed = new Session({...opts, history: [...session.history]});
  await resumed.handle({type: 'session.message', text: 'fourth'});
  assert.equal(resumed.history.at(-2)?.content, 'fourth');

  const systems = model.doStreamCalls.map(c => JSON.stringify(c.prompt[0]));
  assert.equal(new Set(systems).size, 1);
  assert.doesNotMatch(systems[0]!, /deploy|Workspace root/);
});

test("a project's threads send the same marked first part under one cache key, whatever their folders hold", async () => {
  const harness = modelHarnessFor({
    adapter: 'openai',
    providerId: 'openai',
    modelId: 'gpt-6',
  });

  const thread = async (
    id: string,
    file: string,
    {
      workspaceKey,
      history,
    }: {workspaceKey?: string; history?: ModelMessage[]} = {},
  ) => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'AGENTS.md'), 'Use the project tools.');
    writeFileSync(path.join(dir, file), '');
    const model = new MockLanguageModelV4({doStream: [reply('ok')]});
    const session = new Session({
      id,
      model,
      modelHarness: harness,
      ...(workspaceKey ? {workspaceKey} : {}),
      ...(history ? {history} : {}),
      sandbox: sandboxIn(dir),
      loadTools: async () => ({
        tools: {},
        sections: [
          {slot: 'skills', title: 'Skills', context: '- deploy: Ships it.'},
          {
            slot: 'app',
            title: 'Pages',
            context: `This thread's pages folder: pages/${id}/`,
            own: true,
          },
          {
            slot: 'memory',
            title: 'Long-term memory',
            context: '- Deploys go out on Tuesdays.',
          },
        ],
      }),
      onEvent: () => {},
    });

    await session.handle({type: 'session.message', text: `task of ${id}`});
    const call = model.doStreamCalls[0];
    const user = call?.prompt.find(m => m.role === 'user');
    assert.ok(call && user);
    const saved = [...session.history];
    session.dispose();

    return {
      dir,
      saved,
      key: call.providerOptions?.openai?.promptCacheKey,
      parts: user.content.map(part => {
        assert.equal(part.type, 'text');

        return part;
      }),
    };
  };

  const project = {workspaceKey: 'project-1'};
  const one = await thread('thread-1', 'a.ts', project);
  const other = await thread('thread-2', 'b.ts', project);
  const [shared, own, typed] = one.parts;
  assert.ok(shared && own && typed);
  assert.equal(one.parts.length, 3);

  assert.deepEqual(
    one.parts.map(part => part.providerOptions),
    [
      {openai: {promptCacheBreakpoint: {mode: 'explicit'}}},
      undefined,
      undefined,
    ],
  );

  assert.equal(
    shared.text,
    '<context>\n# Skills\n- deploy: Ships it.\n\n# Long-term memory\n- Deploys go out on Tuesdays.\n\n# Tool catalog\nNo deferred tools are available.',
  );

  assert.match(own.text, /^\n\n# Environment\n- Workspace root: /);
  assert.ok(own.text.includes(path.basename(one.dir)));
  assert.match(
    own.text,
    /\n# Top-level entries\nAGENTS\.md\na\.ts\n\n# Pages\nThis thread's pages folder: pages\/thread-1\/\n\n# Project instructions\n[^]*\nUse the project tools\.\n<\/context>$/,
  );

  assert.equal(typed.text, 'task of thread-1');

  assert.deepEqual(other.parts[0], shared);
  assert.match(
    other.parts[1]?.text ?? '',
    /\n# Top-level entries\nAGENTS\.md\nb\.ts\n/,
  );

  assert.notEqual(other.dir, one.dir);
  assert.equal(one.key, 'project-1');
  assert.equal(other.key, 'project-1');

  const [first] = one.saved;
  assert.ok(first?.role === 'user' && Array.isArray(first.content));
  assert.deepEqual(
    first.content.map(part => part.type === 'text' && part.text),
    [shared.text + own.text, typed.text],
  );

  assert.ok(first.content.every(part => !part.providerOptions));

  const alone = await thread('thread-3', 'c.ts');
  assert.equal(alone.key, 'thread-3');

  const copy = await thread('thread-5', 'a.ts', {
    ...project,
    history: one.saved,
  });

  assert.equal(copy.key, 'project-1');

  const moved = await thread('thread-1', 'a.ts', {
    workspaceKey: 'project-2',
    history: one.saved,
  });

  assert.equal(moved.key, 'project-1');
  const older = await thread('thread-3', 'c.ts', {
    ...project,
    history: alone.saved,
  });

  assert.equal(older.key, 'thread-3');
});

test("a thread whose first turn failed before its context was told still uses its project's cache key", async () => {
  const dir = tmp();
  const model = new MockLanguageModelV4({doStream: [reply('ok')]});
  let loads = 0;
  const session = new Session({
    id: 'thread-1',
    model,
    modelHarness: modelHarnessFor({
      adapter: 'openai',
      providerId: 'openai',
      modelId: 'gpt-6',
    }),
    workspaceKey: 'project-1',
    sandbox: sandboxIn(dir),
    loadTools: async () => {
      if (!loads++) throw new Error('no tools yet');

      return {tools: {}, sections: []};
    },
    onEvent: () => {},
  });

  await session.handle({type: 'session.message', text: 'first'});
  assert.equal(model.doStreamCalls.length, 0);
  await session.handle({type: 'session.message', text: 'second'});
  session.dispose();

  assert.deepEqual(
    session.history.map(m => m.role),
    ['user', 'user', 'assistant'],
  );

  assert.equal(
    model.doStreamCalls[0]?.providerOptions?.openai?.promptCacheKey,
    'project-1',
  );
});

test('renderReminder emits per-item diffs for bullet lists (added, updated, removed) and caps large tool catalog namespaces', async () => {
  const before = stateOf([
    {
      title: 'Skills',
      body: [
        '- build: Builds the app.',
        '- deploy: Ships it.',
        '- lint: Runs oxlint.',
        '- test: Runs unit tests.',
      ].join('\n'),
    },
  ]);

  const diff = renderReminder(before, [
    {
      title: 'Skills',
      body: [
        '- build: Builds the app.',
        '- deploy: Ships it.',
        '- lint: Runs oxlint and oxfmt.',
        '- review: Reviews diffs.',
      ].join('\n'),
    },
  ]);

  assert.match(diff ?? '', /# Skills \(changes only\)/);
  assert.match(diff ?? '', /- updated: lint: Runs oxlint and oxfmt\./);
  assert.match(diff ?? '', /- added: review: Reviews diffs\./);
  assert.match(diff ?? '', /- removed: test: Runs unit tests\./);
  assert.doesNotMatch(diff ?? '', /build|deploy/);

  // Tool catalog caps long namespaces with a truncation hint.
  const manyTools = Object.fromEntries(
    Array.from({length: 30}, (_, i) => [`tool_${i + 1}`, {}]),
  );

  const sections = await buildContext(
    {
      sandbox: sandboxIn(tmp()),
      policy: 'ask',
      namespaces: [{name: 'linear', summary: 'MCP server', tools: manyTools}],
    },
    {snapshots: false},
  );

  const catalog = sections.find(s => s.title === 'Tool catalog')?.body ?? '';
  assert.match(catalog, /tool_1, .*tool_25, … \+5 more; use find_tools/);
  assert.doesNotMatch(catalog, /tool_26/);
});

test('catalogContext expands small inline object shapes in compact signatures', () => {
  const out = catalogContext(
    [
      {
        name: 'display',
        tools: {
          show_page: {
            spec: {
              jsonSchema: {
                type: 'object',
                required: ['title'],
                properties: {
                  title: {type: 'string'},
                  pages: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['file', 'label'],
                      properties: {
                        file: {type: 'string'},
                        label: {type: 'string'},
                        width: {type: 'integer'},
                      },
                    },
                  },
                  big: {
                    type: 'object',
                    properties: {
                      a: {type: 'string'},
                      b: {type: 'string'},
                      c: {type: 'string'},
                      d: {type: 'string'},
                      e: {type: 'string'},
                      f: {type: 'string'},
                    },
                  },
                },
              },
            },
          },
        },
      },
    ],
    true,
  );

  assert.ok(
    out.includes(
      'show_page(title: string, pages?: {file: string, label: string, width?: integer}[], big?: object)',
    ),
  );

  assert.match(out, /still call find_tools when parameters are truncated/);
});

test('catalogContext shows an option count for enums too long to list in compact signatures', () => {
  const out = catalogContext(
    [
      {
        name: 'loop',
        tools: {
          werk_threads: {
            spec: {
              jsonSchema: {
                type: 'object',
                required: ['action'],
                properties: {
                  action: {
                    type: 'string',
                    enum: [
                      'start',
                      'message',
                      'update',
                      'list',
                      'show',
                      'schedule',
                    ],
                  },
                  mode: {enum: ['a', 'b', 'c', 'd', 'e', 'f', 'g']},
                  level: {enum: [1, 2, 3, 4, 5, 6]},
                  limit: {
                    type: ['integer', 'null'],
                    enum: [1, 2, 3, 4, 5, 6, null],
                  },
                  stage: {
                    type: 'string',
                    enum: ['todo', 'doing', 'review', 'done', 'archived'],
                  },
                },
              },
            },
          },
        },
      },
    ],
    true,
  );

  assert.ok(
    out.includes(
      'werk_threads(action: string(6 options), mode?: string(7 options), level?: any(6 options), limit?: any(7 options), stage?: "todo"|"doing"|"review"|"done"|"archived")',
    ),
  );

  assert.match(out, /you can skip find_tools; .*shown as \(N options\)/);

  const direct = catalogContext(
    [
      {
        name: 'loop',
        tools: {
          werk_threads: {spec: {jsonSchema: {type: 'object', properties: {}}}},
        },
      },
    ],
    false,
  );

  assert.match(
    direct,
    /call it directly with call_tool .*shown as \(N options\)/,
  );
});
