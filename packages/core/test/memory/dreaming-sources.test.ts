import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {
  MemoryChange,
  MemoryEntry,
  MemoryProposalInput,
  MemoryScope,
  MemoryStore,
} from '@n8n-werk/protocol';
import {MockLanguageModelV4} from 'ai/test';

import {dream, parseDream} from '../../src/index.ts';
import {alignLabels} from '../../src/intelligence/memory/classify.ts';
import {
  aroundTurn,
  checkPriority,
  recheckAfter,
} from '../../src/intelligence/memory/dreaming.ts';

const DAY = 24 * 60 * 60_000;
const now = Date.UTC(2026, 10, 7);

const entry = (id: string, over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id,
  text: `Entry ${id} says something`,
  topic: 'general',
  scope: {kind: 'repo', remote: 'github.com/acme/api'},
  source: 'thread:t1',
  origin: 'agent',
  confidence: 'observed',
  status: 'active',
  createdAt: now - 60 * DAY,
  updatedAt: now - 60 * DAY,
  version: 1,
  ...over,
});

test('facts from outside or from code are checked sooner than what the user said', () => {
  assert.equal(recheckAfter(entry('a', {origin: 'tool'})), 7 * DAY);
  assert.equal(
    recheckAfter(
      entry('a', {evidence: {kind: 'other', from: 'web:https://x.dev'}}),
    ),
    7 * DAY,
  );

  assert.equal(
    recheckAfter(
      entry('a', {evidence: {kind: 'file-read', from: 'file:src/a.ts'}}),
    ),
    14 * DAY,
  );

  assert.equal(
    recheckAfter(entry('a', {evidence: {kind: 'user-said', from: 'user'}})),
    30 * DAY,
  );
});

test('check priority: not due is 0, and what gets read goes first', () => {
  const fresh = entry('a', {checkedAt: now - DAY});
  assert.equal(checkPriority(fresh, now), 0);

  const due = entry('b', {checkedAt: now - 40 * DAY});
  assert.ok(checkPriority(due, now, 10) > checkPriority(due, now, 0));
  // Never checked beats checked long ago at the same age.
  assert.ok(
    checkPriority(entry('c'), now) >
      checkPriority(entry('d', {checkedAt: now - 60 * DAY}), now),
  );
});

test('the source is shown around the turn an entry came from', () => {
  const text = Array.from(
    {length: 30},
    (_, i) => `[turn ${i + 1}] User: message ${i + 1}`,
  ).join('\n');

  const w = aroundTurn(text, 20, 200);
  assert.ok(w.includes('[turn 19]'));
  assert.ok(w.includes('[turn 20]'));
  assert.ok(!w.includes('[turn 2]'));
  // Without a turn: the end.
  assert.ok(aroundTurn(text, undefined, 100).includes('[turn 30]'));
});

test('MOVE files an entry under a system and removes it here; LINK links both ways', () => {
  const a = entry('a', {evidence: {kind: 'other', from: 'mcp:hex'}});
  const b = entry('b');
  const out = parseDream(
    'MOVE a | system:Hex\nLINK b, a',
    [a, b],
    a.scope,
    'dream:x',
  );

  const add = out.find(p => p.change.kind === 'add')!;
  assert.deepEqual(add.scope, {kind: 'system', name: 'hex'});
  assert.equal(
    add.change.kind === 'add' && add.change.fields.evidence?.from,
    'mcp:hex',
  );

  assert.ok(
    out.some(p => p.change.kind === 'remove' && p.change.entryId === 'a'),
  );

  // a was claimed by the move, so only b gets its link.
  const links = out.filter(
    p => p.change.kind === 'update' && p.change.fields.links,
  );

  assert.deepEqual(
    links.map(p => p.change.kind === 'update' && p.change.entryId),
    ['b'],
  );
});

test('ADD only counts patterns from conversations that were shown, at most two', () => {
  const out = parseDream(
    [
      'ADD testing | Runs tests before every commit | t9',
      'ADD testing | Asks for short replies | t2, t3',
      'ADD style | Prefers named exports | t2',
      'ADD style | A third pattern | t3',
    ].join('\n'),
    [entry('a')],
    {kind: 'user'},
    'dream:x',
    {recent: new Set(['t2', 't3']), now},
  );

  assert.equal(out.length, 2);
  assert.equal(out[0]!.source, 'thread:t2');
  assert.equal(
    out[0]!.change.kind === 'add' && out[0]!.change.fields.confidence,
    'inferred',
  );
});

test('a system label needs a usable name, else it is elsewhere', () => {
  const [hex, none] = alignLabels(
    [
      {
        index: 1,
        kind: 'gotcha',
        about: 'system',
        system: 'Hex',
        sameAs: 0,
        why: 'x',
      },
      {
        index: 2,
        kind: 'gotcha',
        about: 'system',
        system: '',
        sameAs: 0,
        why: 'x',
      },
    ],
    2,
    [],
  );

  assert.equal(hex!.about, 'system');
  assert.equal(hex!.system, 'hex');
  assert.equal(none!.about, 'elsewhere');
});

// Tidying: what a run is told about each entry, and which of its changes wait for the user

/**
 * A model that answers with `lines`, and a store that records what was applied and what was proposed. Each entry in
 * `waiting` has a suggestion the user hasn't answered.
 */
function tidy(entries: MemoryEntry[], lines: string[], waiting: string[] = []) {
  const applied: MemoryChange[] = [];
  const proposed: MemoryChange[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{type: 'text', text: lines.join('\n')}],
      finishReason: {unified: 'stop', raw: 'stop'},
      usage: {
        inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
        outputTokens: {total: 5, text: 5, reasoning: 0},
      },
      warnings: [],
    }),
  });

  const store = {
    find: async () => entries,
    reads: async () => ({}),
    proposals: async () =>
      waiting.map(entryId => ({change: {kind: 'remove', entryId}})),
    apply: async (_scope: MemoryScope, change: MemoryChange) => {
      applied.push(change);

      return null;
    },
    propose: async (p: MemoryProposalInput) => {
      proposed.push(p.change);
    },
  } as unknown as MemoryStore;

  const asked = () =>
    JSON.stringify(model.doGenerateCalls.at(-1)?.prompt ?? '');

  return {model, store, applied, proposed, asked};
}

test('a run is told which entries name code that is gone, and marks them out of date', async () => {
  const a = entry('a', {text: 'Memory is filtered by `pickLastingFacts()`'});
  const b = entry('b', {text: 'Tests run with pnpm test'});
  const t = tidy([a, b], ['STALE a | names code that is gone']);
  const result = await dream({
    store: t.store,
    scope: a.scope,
    model: {model: t.model},
    runId: 'x',
    gone: async () => ({a: ['pickLastingFacts']}),
  });

  assert.match(t.asked(), /\[gone from the code: pickLastingFacts\]/);
  assert.doesNotMatch(t.asked(), /pnpm test \[gone/);
  // Marking an entry out of date waits for the user, in a project's memory too.
  assert.deepEqual(t.proposed, [
    {kind: 'update', entryId: 'a', fields: {}, status: 'stale'},
  ]);

  assert.equal(result.applied, 0);
  assert.equal(result.proposed, 1);
});

test('in a project, a rewording is made directly; a merge, or a rewrite that says something else, waits', async () => {
  const a = entry('a', {
    text: 'Run host tests with pnpm test in packages/host',
    topic: 'testing',
  });

  const b = entry('b', {text: 'Host tests use node --test', topic: 'testing'});
  const c = entry('c', {text: 'Releases go out from main', topic: 'releases'});
  const d = entry('d', {text: 'Desktop builds need the sandbox off'});
  const t = tidy(
    [a, b, c, d],
    [
      'REWRITE a | testing | In packages/host, run host tests with pnpm test',
      'REWRITE c | releases | Releases go out from main; also the DMG is signed with the team cert',
      'MERGE b, d | testing | Host tests use node --test and builds need the sandbox off',
    ],
  );

  await dream({
    store: t.store,
    scope: a.scope,
    model: {model: t.model},
    runId: 'x',
  });

  assert.deepEqual(
    t.applied.map(ch => ch.kind !== 'add' && ch.entryId),
    ['a'],
  );

  assert.deepEqual(
    t.proposed.map(ch => [ch.kind, ch.kind !== 'add' && ch.entryId]),
    [
      ['update', 'c'],
      ['update', 'b'],
      ['remove', 'd'],
    ],
  );
});

test('a merge or a move naming an entry with an unanswered suggestion is left out whole; the rest of the run is not', async () => {
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(id => entry(id));
  const t = tidy(
    [a!, b!, c!, d!, e!],
    [
      // The kept entry waits, then a dropped one.
      'MERGE a, b | testing | What a and b say',
      'MERGE c, a | testing | What c and a say',
      'MOVE a | system:hex',
      'CUES a | hex, cells',
      'LINK a, d',
      'MERGE b, c | testing | What b and c say',
      'MOVE e | system:hex',
    ],
    ['a'],
  );

  await dream({
    store: t.store,
    scope: a!.scope,
    model: {model: t.model},
    runId: 'x',
  });

  assert.deepEqual(
    t.proposed.map(ch => [ch.kind, ch.kind !== 'add' && ch.entryId]),
    [
      ['update', 'b'],
      ['remove', 'c'],
    ],
  );

  assert.deepEqual(
    t.applied.map(ch => (ch.kind === 'add' ? ch.fields.text : ch.entryId)),
    ['d', e!.text, 'e'],
  );
});

test('a rule gets the moments it applies at, directly even in the user’s memory, and only when it has none', async () => {
  const user: MemoryScope = {kind: 'user'};
  const a = entry('a', {
    scope: user,
    text: 'After any UI change, always show a working preview',
  });

  const b = entry('b', {
    scope: user,
    text: 'Commit only staged changes',
    when: ['commit'],
  });

  const t = tidy([a, b], ['WHEN a | ui-edit, deploy', 'WHEN b | pr']);

  await dream({
    store: t.store,
    scope: user,
    model: {model: t.model},
    runId: 'x',
  });

  assert.match(t.asked(), /Commit only staged changes \[when: commit\]/);
  assert.deepEqual(t.applied, [
    {kind: 'update', entryId: 'a', fields: {when: ['ui-edit']}},
  ]);

  assert.deepEqual(t.proposed, []);
});

test('ids the model shortens are read as the entry they start, and a CORE naming none leaves the core set', () => {
  const es = [
    entry('m_f7b230b2-67ee-44a9-b071-e3ea9df040f3', {core: true}),
    entry('m_283c7e7f-ee3a-4bce-ace9-e2d5b48e661c'),
    entry('m_283c7e00-0000-4bce-ace9-e2d5b48e661c'),
  ];

  const out = parseDream(
    [
      'STALE m_f7b230b2 | superseded',
      // Two entries start this way, so it names neither.
      'STALE m_283c7e | ambiguous',
      'CORE m_nothere, m_00000000',
    ].join('\n'),
    es,
    es[0]!.scope,
    'dream:x',
  );

  assert.deepEqual(
    out.map(p => p.change.kind !== 'add' && p.change.entryId),
    ['m_f7b230b2-67ee-44a9-b071-e3ea9df040f3'],
  );
});

test('topics come from the fixed list or ones 3 entries share', () => {
  const es = ['a', 'b', 'c', 'd'].map(id => entry(id));
  const out = parseDream(
    [
      'RETOPIC a | preview-system',
      'RETOPIC b | testing',
      'RETOPIC c | queue-mode',
      'RETOPIC d | queue-mode',
      'REWRITE a | ui-state | Entry a says something else entirely now',
    ].join('\n'),
    es,
    es[0]!.scope,
    'dream:x',
    {topics: new Set(['testing', 'queue-mode-old'])},
  );

  const topics = Object.fromEntries(
    out.map(p => [
      p.change.kind !== 'add' && p.change.entryId,
      p.change.kind !== 'remove' && p.change.fields.topic,
    ]),
  );

  // The RETOPIC claimed a first, and one entry is not enough for a new topic.
  assert.equal(topics.a, undefined);
  assert.equal(topics.b, 'testing');
  // Two entries are not enough for a new topic.
  assert.equal(topics.c, undefined);
  assert.equal(topics.d, undefined);
});

test('a | inside a text is part of the text, and the run is timed and recorded', async () => {
  const a = entry('a', {text: 'Pipe output to grep a|b'});
  const b = entry('b');
  const t = tidy(
    [a, b],
    ['REWRITE a | tools | Pipe the output to grep | then sort'],
  );

  const calls: unknown[] = [];

  await dream({
    store: t.store,
    scope: a.scope,
    model: {model: t.model, id: 'm1', onCall: call => calls.push(call)},
    runId: 'x',
  });

  assert.match(t.asked(), /grep a\/b/);
  const change = [...t.applied, ...t.proposed][0]!;
  assert.equal(
    change.kind === 'update' && change.fields.text,
    'Pipe the output to grep / then sort',
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(
    {...(calls[0] as object), at: 0, ms: 0},
    {
      kind: 'dream',
      model: 'm1',
      ok: true,
      inputTokens: 10,
      outputTokens: 5,
      at: 0,
      ms: 0,
    },
  );
});

test('in the user’s own memory, filing is done directly and what changes an entry waits for them', async () => {
  const user: MemoryScope = {kind: 'user'};
  const a = entry('a', {scope: user, text: 'Only commit staged changes'});
  const b = entry('b', {
    scope: user,
    text: 'Wants approvals reachable from the browser view',
  });

  const t = tidy(
    [a, b],
    [
      'RETOPIC a | git-workflow',
      'CUES a | commit, git, stage, push',
      'STALE b | a feature they wanted, not a way of working',
    ],
  );

  await dream({
    store: t.store,
    scope: user,
    model: {model: t.model},
    runId: 'x',
  });

  assert.deepEqual(t.applied, [
    {kind: 'update', entryId: 'a', fields: {topic: 'git-workflow'}},
    {
      kind: 'update',
      entryId: 'a',
      fields: {cues: ['commit', 'git', 'stage', 'push']},
    },
  ]);

  assert.deepEqual(t.proposed, [
    {kind: 'update', entryId: 'b', fields: {}, status: 'stale'},
  ]);
});

// A named project's memory (a group scope): a flat list, and what the user pinned is theirs

const group: MemoryScope = {kind: 'group', workspaceId: 'p', groupId: 'g'};
const inGroup = (id: string, over: Partial<MemoryEntry> = {}) =>
  entry(id, {scope: group, topic: 'project', ...over});

test("a named project's memory is never filed under topics, added to or moved out of; merges and stale marks stay", async () => {
  const entries = [
    inGroup('a', {text: 'The launch is on the 3rd of March'}),
    inGroup('b', {text: 'Launch date: 3 March'}),
    inGroup('c', {text: 'The staging database is called loft'}),
    inGroup('d', {text: 'Hex dashboards refresh nightly'}),
    inGroup('e', {text: 'Billing moved to Stripe last year'}),
    inGroup('f', {text: 'QA signs off on Thursdays'}),
  ];

  const t = tidy(entries, [
    'RETOPIC c | architecture',
    'MOVE d | system:hex',
    'PROFILE Works in small steps and likes short answers.',
    'ADD workflow | Always asks for a plan first | t1',
    'MERGE a, b | releases | The launch is on 3 March',
    'STALE e | superseded',
    'REWRITE f | pr-process | On Thursdays QA signs off',
  ]);

  const result = await dream({
    store: t.store,
    scope: group,
    model: {model: t.model},
    runId: 'x',
    transcript: async () => 'a conversation',
    recentThreads: async () => ['t1'],
  });

  // Only the rewording that keeps its words is made directly, and without the topic the model named.
  assert.deepEqual(t.applied, [
    {
      kind: 'update',
      entryId: 'f',
      fields: {text: 'On Thursdays QA signs off'},
    },
  ]);

  // The merge and the stale mark wait for the user; nothing else was taken.
  assert.deepEqual(t.proposed, [
    {
      kind: 'update',
      entryId: 'a',
      fields: {text: 'The launch is on 3 March'},
    },
    {kind: 'remove', entryId: 'b'},
    {kind: 'update', entryId: 'e', fields: {}, status: 'stale'},
  ]);

  assert.equal(result.applied, 1);
  assert.equal(result.proposed, 3);

  // And it isn't asked to: no topics to pick from, no RETOPIC, MOVE, PROFILE or ADD in what it's told.
  assert.match(t.asked(), /scope: group/);
  assert.doesNotMatch(t.asked(), /topics: architecture/);
  assert.doesNotMatch(t.asked(), /RETOPIC|MOVE <id>|PROFILE|ADD <topic>/);
  assert.match(t.asked(), /MERGE entries that say the same thing/);

  // Elsewhere the same answer still files and moves.
  const elsewhere = parseDream(
    'RETOPIC c | architecture\nMOVE d | system:hex',
    entries,
    {kind: 'workspace', workspaceId: 'p'},
    'dream:x',
  );

  assert.equal(elsewhere.length, 3);
  assert.deepEqual(
    parseDream(
      'RETOPIC c | architecture\nMOVE d | system:hex',
      entries,
      group,
      'dream:x',
    ),
    [],
  );
});

test("in a named project's memory, a change to what a pinned entry says waits for the user; elsewhere it is made directly", async () => {
  const lines = [
    'REWRITE a | project | In packages/host, run host tests with pnpm test',
    'REWRITE b | project | In packages/core, run core tests with pnpm test',
    'CUES a | host, tests, pnpm',
  ];

  const pair = (scope: MemoryScope) => [
    entry('a', {
      scope,
      text: 'Run host tests with pnpm test in packages/host',
      pinned: true,
    }),
    entry('b', {scope, text: 'Run core tests with pnpm test in packages/core'}),
  ];

  const g = tidy(pair(group), lines);
  await dream({
    store: g.store,
    scope: group,
    model: {model: g.model},
    runId: 'x',
  });

  // The pinned entry's rewording waits; its cues (bookkeeping) and the other entry's rewording don't.
  assert.deepEqual(
    g.proposed.map(ch => ch.kind !== 'add' && ch.entryId),
    ['a'],
  );

  assert.deepEqual(
    g.applied.map(ch => [
      ch.kind !== 'add' && ch.entryId,
      ch.kind === 'update' && Object.keys(ch.fields).join(),
    ]),
    [
      ['b', 'text'],
      ['a', 'cues'],
    ],
  );

  assert.match(g.asked(), /\[pinned by the user\]/);

  // As before in a workspace's memory: pinned or not, a rewording that keeps the words is made directly.
  const workspace: MemoryScope = {kind: 'workspace', workspaceId: 'p'};
  const w = tidy(pair(workspace), lines);
  await dream({
    store: w.store,
    scope: workspace,
    model: {model: w.model},
    runId: 'x',
  });

  assert.deepEqual(w.proposed, []);
  assert.equal(w.applied.length, 3);
  assert.doesNotMatch(w.asked(), /\[pinned by the user\]/);
});
