import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ImportScan} from '@n8n-werk/protocol/host-api/imports';

import {
  appBreakdown,
  appsWithItems,
  appsWithNewItems,
  chosenItems,
  detectedApps,
  nextSkippedProjects,
  emptyChoices,
  formatRelativeActivity,
  hasNewItems,
  folderHints,
  importNotice,
  type ImportChoices,
  kindPreview,
  namesPreview,
  shownItems,
  toSelection,
} from '../src/renderer/src/features/onboarding/import-choices.ts';

const scan: ImportScan = {
  apps: [
    {id: 'claude-code', name: 'Claude Code'},
    {id: 'cursor', name: 'Cursor'},
    {id: 'opencode', name: 'opencode'},
  ],
  connections: [
    {id: 'linear', name: 'linear', from: ['cursor']},
    {id: 'morph', name: 'morph', from: ['claude-code', 'cursor']},
    {id: 'notion', name: 'notion', from: ['cursor']},
  ],
  projects: [
    {id: '/p/app', name: 'app', from: ['claude-code'], path: '/p/app'},
  ],
  skills: [{id: 'hex', name: 'hex', from: ['cursor']}],
};

/** Every app with something in it, picked. */
const allChosen = (from: ImportScan): ImportChoices => ({
  ...emptyChoices(),
  apps: appsWithItems(from),
});

test('emptyChoices starts with no apps selected and nothing queued to import', () => {
  const choices = emptyChoices();

  assert.equal(choices.apps.size, 0);
  assert.deepEqual(toSelection(scan, choices), {
    connections: [],
    projects: [],
    skills: [],
  });

  const withClaude = {...choices, apps: new Set(['claude-code'] as const)};
  assert.deepEqual(toSelection(scan, withClaude), {
    connections: ['morph'],
    projects: ['/p/app'],
    skills: [],
  });
});

test('everything found is chosen to start with, from the apps that have something', () => {
  const choices = allChosen(scan);

  assert.deepEqual([...appsWithItems(scan)].sort(), ['claude-code', 'cursor']);
  assert.deepEqual(toSelection(scan, choices), {
    connections: ['linear', 'morph', 'notion'],
    projects: ['/p/app'],
    skills: ['hex'],
  });
});

test('leaving an app out drops what only it has', () => {
  const choices = {...allChosen(scan), apps: new Set(['claude-code'] as const)};

  assert.deepEqual(
    shownItems(scan, 'connections', choices.apps).map(i => i.id),
    ['morph'],
  );

  assert.deepEqual(toSelection(scan, choices), {
    connections: ['morph'],
    projects: ['/p/app'],
    skills: [],
  });
});

test('a kind switched off, or an item left out, is not imported', () => {
  const all = allChosen(scan);

  const choices = {
    ...all,
    kinds: {...all.kinds, projects: false},
    skipped: {...all.skipped, connections: new Set(['notion'])},
  };

  assert.deepEqual(
    chosenItems(scan, 'connections', choices).map(i => i.id),
    ['linear', 'morph'],
  );

  assert.deepEqual(toSelection(scan, choices), {
    connections: ['linear', 'morph'],
    projects: [],
    skills: ['hex'],
  });
});

test('what Boxy already has is shown last and never selected', () => {
  const mixed: ImportScan = {
    ...scan,
    apps: [...scan.apps, {id: 'codex', name: 'Codex'}],
    connections: [
      {id: 'hex', name: 'hex', from: ['codex'], existing: true},
      ...scan.connections,
      {id: 'slack', name: 'slack', from: ['cursor'], existing: true},
    ],
  };

  const choices = allChosen(mixed);

  // An app whose servers are all here already has nothing to pick it for.
  assert.ok(appsWithItems(mixed).has('codex'));
  assert.ok(!appsWithNewItems(mixed).has('codex'));

  assert.deepEqual(
    shownItems(mixed, 'connections', choices.apps).map(i => i.id),
    ['linear', 'morph', 'notion', 'hex', 'slack'],
  );

  assert.deepEqual(toSelection(mixed, choices).connections, [
    'linear',
    'morph',
    'notion',
  ]);

  assert.equal(hasNewItems(mixed), true);
  assert.equal(
    hasNewItems({
      ...mixed,
      connections: mixed.connections.filter(c => c.existing),
      projects: [],
      skills: [],
    }),
    false,
  );

  assert.equal(kindPreview(['a', 'b'], 2, 0), 'a, b');
  assert.equal(kindPreview(['a', 'b'], 2, 9), 'a, b · 9 already added');
  assert.equal(kindPreview([], 2, 9), 'None selected · 9 already added');
  assert.equal(kindPreview([], 0, 9), 'Already in Boxy');
});

test('previews and the notice read naturally', () => {
  assert.equal(namesPreview([]), 'None selected');
  assert.equal(namesPreview(['a', 'b']), 'a, b');
  assert.equal(namesPreview(['a', 'b', 'c', 'd', 'e']), 'a, b, c and 2 more');

  const nothing = {
    connections: 0,
    projects: 0,
    skills: 0,
    signIns: 0,
    problems: [],
  };

  assert.equal(importNotice(nothing), undefined);

  assert.deepEqual(
    importNotice({...nothing, connections: 13, projects: 11, skills: 1}),
    {
      tone: 'done',
      title: 'Imported 13 connections, 11 workspaces and 1 skill.',
      lines: [],
    },
  );

  // One notice says it all: what came over, what didn't and why, and what comes next.
  const problem = (name: string) => ({name, reason: 'the disk is full'});
  assert.deepEqual(
    importNotice({
      ...nothing,
      connections: 2,
      signIns: 1,
      problems: ['a', 'b', 'c', 'd', 'e'].map(problem),
    }),
    {
      tone: 'warning',
      title: 'Imported 2 connections.',
      lines: [
        "Couldn't import a: the disk is full.",
        "Couldn't import b: the disk is full.",
        "Couldn't import c: the disk is full.",
        "2 more couldn't be imported.",
        '1 connection may ask you to sign in on first use.',
      ],
    },
  );

  assert.equal(
    importNotice({...nothing, problems: [problem('a')]})?.title,
    'Nothing was imported',
  );
});

test('workspaces of the same name are told apart by as few folders as it takes', () => {
  const at = (path: string) => ({
    id: path,
    name: path.split('/').at(-1)!,
    from: ['cursor' as const],
    path,
  });

  assert.deepEqual(
    [
      ...folderHints([
        at('/code/client-a/web'),
        at('/code/client-b/web'),
        at('/code/api'),
        at('/x/apps/site'),
        at('/y/apps/site'),
      ]),
    ],
    [
      ['/code/client-a/web', 'client-a'],
      ['/code/client-b/web', 'client-b'],
      ['/x/apps/site', 'x/apps'],
      ['/y/apps/site', 'y/apps'],
    ],
  );
});

test('nextSkippedProjects pre-selects up to 5 new projects and leaves older ones unchecked', () => {
  const many: ImportScan = {
    ...scan,
    projects: [
      {
        id: '/p/existing',
        name: 'existing',
        from: ['claude-code'],
        path: '/p/existing',
        existing: true,
      },
      ...Array.from({length: 8}, (_, i) => ({
        id: `/p/repo-${i + 1}`,
        name: `repo-${i + 1}`,
        from: ['claude-code' as const],
        path: `/p/repo-${i + 1}`,
      })),
    ],
  };

  const untouched = (from: ImportScan) =>
    nextSkippedProjects(from, new Set(['claude-code']), new Set(), new Set());

  const skipped = untouched(many);
  assert.deepEqual([...skipped], ['/p/repo-6', '/p/repo-7', '/p/repo-8']);

  // Fewer than or equal to 5 fresh projects selects all of them.
  const few: ImportScan = {...many, projects: many.projects.slice(0, 6)};
  assert.equal(untouched(few).size, 0);
});

test('formatRelativeActivity formats timestamps into short labels', () => {
  const now = Date.UTC(2026, 11, 21, 12, 0, 0);
  const day = 24 * 60 * 60 * 1000;

  assert.equal(formatRelativeActivity(undefined, now), undefined);
  assert.equal(formatRelativeActivity(now - 2 * 60 * 60 * 1000, now), 'today');
  assert.equal(formatRelativeActivity(now - 5 * day, now), '5d ago');
  assert.equal(formatRelativeActivity(now - 65 * day, now), '2mo ago');
  assert.equal(formatRelativeActivity(now - 400 * day, now), '1y ago');
});

test('appBreakdown summarizes new items per app and falls back when all are already added', () => {
  assert.equal(appBreakdown(scan, 'claude-code'), '1 connection · 1 workspace');
  assert.equal(appBreakdown(scan, 'cursor'), '3 connections · 1 skill');

  const alreadyAdded: ImportScan = {
    ...scan,
    connections: [{id: 'hex', name: 'hex', from: ['opencode'], existing: true}],
  };

  assert.equal(appBreakdown(alreadyAdded, 'opencode'), 'Already in Boxy');
});

test('nextSkippedProjects keeps explicit choices and caps newly exposed projects', () => {
  const multiApp: ImportScan = {
    ...scan,
    projects: [
      {id: '/p/a1', name: 'a1', from: ['claude-code'], path: '/p/a1'},
      {id: '/p/a2', name: 'a2', from: ['claude-code'], path: '/p/a2'},
      ...Array.from({length: 8}, (_, i) => ({
        id: `/p/b${i + 1}`,
        name: `b${i + 1}`,
        from: ['cursor' as const],
        path: `/p/b${i + 1}`,
      })),
    ],
  };

  // User explicitly reviewed a1 (kept) and a2 (unchecked), then turns on cursor with 8 projects.
  const skipped = nextSkippedProjects(
    multiApp,
    new Set(['claude-code', 'cursor']),
    new Set(['/p/a2']),
    new Set(['/p/a1', '/p/a2']),
  );

  // a1 stays selected (1) + 4 from cursor (b1..b4) = 5 total; a2 and b5..b8 are skipped.
  assert.deepEqual([...skipped].sort(), [
    '/p/a2',
    '/p/b5',
    '/p/b6',
    '/p/b7',
    '/p/b8',
  ]);
});

test('an app whose data could not be read is listed and says so', () => {
  const partly: ImportScan = {
    ...scan,
    apps: [
      {id: 'claude-code', name: 'Claude Code', unreadable: 'data'},
      {id: 'cursor', name: 'Cursor', unreadable: 'settings'},
      {id: 'opencode', name: 'opencode'},
      {id: 'codex', name: 'Codex', unreadable: 'settings'},
      {id: 'orca', name: 'Orca', unreadable: 'data'},
    ],
  };

  assert.deepEqual(
    detectedApps(partly).map(a => a.id),
    ['claude-code', 'cursor', 'codex', 'orca'],
  );

  assert.equal(
    appBreakdown(partly, 'codex'),
    "Couldn't read its settings file. Check it for mistakes",
  );

  assert.equal(
    appBreakdown(partly, 'cursor'),
    '3 connections · 1 skill · check its settings file for mistakes',
  );

  assert.equal(appBreakdown(partly, 'orca'), "Couldn't read its data");
  assert.equal(
    appBreakdown(partly, 'claude-code'),
    "1 connection · 1 workspace · some data couldn't be read",
  );

  assert.ok(!appsWithNewItems(partly).has('orca'));
});
