import assert from 'node:assert/strict';
import {mock, test} from 'node:test';

import {projectProgress, projectScope} from '@n8n-werk/protocol/host-api/types';

mock.module(
  new URL(
    '../src/renderer/src/features/sidebar/project-tree.css',
    import.meta.url,
  ).href,
  {exports: {default: ''}},
);

test('project progress excludes canceled tickets and tasks and counts completed work', () => {
  const tickets = [{state: 'done'}, {state: 'active'}, {state: 'canceled'}];
  const tasks = [
    {completed: true},
    {completed: false},
    {completed: false, remoteStatus: {type: 'canceled'}},
  ];

  assert.deepEqual(projectProgress(tickets, tasks), {done: 2, total: 4});
  assert.deepEqual(projectProgress([{state: 'canceled'}], []), {
    done: 0,
    total: 0,
  });
});

test('legacy projects are active and archived projects stay out of other scopes', () => {
  assert.equal(projectScope({}), 'active');
  assert.equal(projectScope({status: 'completed'}), 'completed');
  assert.equal(projectScope({status: 'canceled'}), 'completed');
  assert.equal(projectScope({status: 'completed', archivedAt: 1}), 'archived');
});

test('the leader falls back to a pinned thread of the same project', async () => {
  const {projectLeadThreadId} =
    await import('@n8n-werk/protocol/host-api/types');

  const threads = [
    {
      id: 'other',
      workspaceId: 'w',
      workspaceGroupId: 'other',
      pinned: true,
      archivedAt: null,
    },
    {
      id: 'leader',
      workspaceId: 'w',
      workspaceGroupId: 'g',
      pinned: true,
      archivedAt: null,
    },
  ];

  assert.equal(projectLeadThreadId('w', {id: 'g'}, threads), 'leader');
  assert.equal(
    projectLeadThreadId('w', {id: 'g', leadThreadId: 'leader'}, threads),
    'leader',
  );
});

test('project collection filters by search and scope and switches to the status board', async t => {
  const {createElement} = await import('react');
  const {answerHost, load, render, settle, type} = await import('./page.ts');
  const originalCustomEvent = globalThis.CustomEvent;
  Object.assign(globalThis, {CustomEvent: window.CustomEvent});
  t.after(() => Object.assign(globalThis, {CustomEvent: originalCustomEvent}));
  answerHost({
    openOverview: async () => {},
    getWorktreeStatus: async () => ({git: false}),
  });

  const {GroupPage} = await load<{
    GroupPage: import('react').ComponentType<Record<string, unknown>>;
  }>('features/workspace-groups/page.tsx');

  const {openGroupPage} = await load<{
    openGroupPage: (w: string, create?: boolean, tab?: string) => void;
  }>('features/workspace-groups/state.ts');

  const group = (id: string, status?: string, archivedAt?: number) => ({
    id,
    name: id,
    status,
    archivedAt,
    description: '',
    notes: '',
    worktreeIds: [],
    issueIds: [],
    linearProjectIds: [],
  });

  const project = {
    id: 'collection-w',
    name: 'Workspace',
    worktrees: [],
    sources: [],
    groups: [
      {...group('Alpha'), taskIds: ['missing']},
      group('Beta', 'completed'),
      group('Gamma', 'paused', 1),
    ],
  };

  openGroupPage(project.id, false, 'All projects');
  const ui = await render(
    createElement(GroupPage, {
      project,
      workspace: {threads: [], workspaces: [project], placements: ['local']},
      todos: {snapshot: {tasks: []}, loading: false},
      create: false,
    }),
  );

  t.after(() => ui.unmount());
  assert.match(ui.text(), /Alpha/);
  assert.match(ui.text(), /0\/0/);
  assert.doesNotMatch(ui.text(), /Beta|Gamma/);
  await type(
    ui.find<HTMLInputElement>('input[aria-label="Search projects"]')!,
    'none',
  );

  assert.match(ui.text(), /No projects found/);
  await type(
    ui.find<HTMLInputElement>('input[aria-label="Search projects"]')!,
    '',
  );

  await settle(() => ui.button('Board').click());
  assert.match(ui.text(), /Planned/);
  const boardCard = ui.find<HTMLButtonElement>('section button')!;
  assert.ok(boardCard);
  assert.match(boardCard.textContent ?? '', /Alpha/);
  assert.ok(boardCard.classList.contains('flex-col'));
  assert.ok(
    boardCard
      .closest('section')
      ?.parentElement?.classList.contains(
        'grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))]',
      ),
  );

  assert.doesNotMatch(ui.text(), /Canceled/);
  await settle(() => ui.button('Completed').click());
  assert.match(ui.text(), /Beta/);
  assert.doesNotMatch(ui.text(), /Planned/);
  await settle(() => ui.button('Archived').click());
  assert.match(ui.text(), /Gamma/);
});

test('sidebar project selection follows the open surface without expanding a project tree', async t => {
  const {createElement} = await import('react');
  const {answerHost, load, render, settle} = await import('./page.ts');
  const originalCustomEvent = globalThis.CustomEvent;
  Object.assign(globalThis, {CustomEvent: window.CustomEvent});
  t.after(() => Object.assign(globalThis, {CustomEvent: originalCustomEvent}));
  const reordered: string[][] = [];
  answerHost({
    getSettings: async () => ({featureFlags: {}}),
    openOverview: async () => {},
    reorderWorkspaceGroups: async (_workspace: string, ids: string[]) => {
      reordered.push(ids);
    },
  });

  const {ProjectFolders} = await load<{
    ProjectFolders: import('react').ComponentType<Record<string, unknown>>;
  }>('features/sidebar/project-folder.tsx');

  const {selectGroup, openGroupPage} = await load<{
    selectGroup: (w: string, g: string) => void;
    openGroupPage: (w: string, create?: boolean, tab?: string) => void;
  }>('features/workspace-groups/state.ts');

  const group = (id: string) => ({
    id,
    name:
      id === 'default'
        ? 'No project'
        : id === 'a'
          ? 'Alpha'
          : id === 'b'
            ? 'Beta'
            : 'Hidden',
    description: '',
    notes: '',
    issueIds: [],
    linearProjectIds: [],
    worktreeIds: [],
  });

  const groups = [
    group('a'),
    {...group('hidden'), status: 'completed'},
    group('b'),
  ];

  const project = {id: 'w', groups, worktrees: [], sources: []};
  const sections = [group('default'), ...groups].map(group => ({
    group,
    visibleThreads: [],
    visibleWorktrees: [],
  }));

  selectGroup('w', 'a');
  const ui = await render(
    createElement(
      ProjectFolders,
      {
        project,
        sections,
        folders: {
          folds: new Set(),
          setFolded: () => {},
          reveal: () => {},
          newProject: () => {},
        },
      },
      ((section: {group: {id: string}}) =>
        createElement(
          'div',
          null,
          section.group.id === 'a'
            ? 'Nested project thread'
            : 'Unassigned tree',
        )) as unknown as import('react').ReactNode,
    ),
  );

  t.after(() => ui.unmount());
  const button = ui.find<HTMLButtonElement>('button[title="Alpha"]')!;
  assert.ok(button);
  assert.equal(button.getAttribute('aria-current'), null);
  assert.doesNotMatch(ui.text(), /Nested project thread/);
  assert.match(ui.text(), /Unassigned tree/);
  assert.doesNotMatch(ui.text(), /Hidden/);
  await settle(() =>
    button.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'ArrowDown',
        altKey: true,
        shiftKey: true,
        bubbles: true,
      }),
    ),
  );

  assert.deepEqual(reordered, [['b', 'hidden', 'a']]);
  await settle(() => button.click());
  assert.equal(button.getAttribute('aria-current'), 'page');
  await settle(() => openGroupPage('w', false, 'All projects'));
  assert.equal(button.getAttribute('aria-current'), null);
});

test('Projects in the project column opens the project collection and releases the thread view', async t => {
  const {createElement} = await import('react');
  const {answerHost, load, render, settle, until} = await import('./page.ts');
  const oldEvent = globalThis.CustomEvent;
  Object.assign(globalThis, {CustomEvent: window.CustomEvent});
  t.after(() => Object.assign(globalThis, {CustomEvent: oldEvent}));
  answerHost({
    getSettings: async () => ({featureFlags: {projects: true, board: true}}),
    openOverview: async () => {},
    getWorktreeStatus: async () => ({git: false}),
  });

  const {ProjectColumn} = await load<{
    ProjectColumn: import('react').ComponentType<Record<string, unknown>>;
  }>('features/sidebar/project-column.tsx');

  const {useGroupPage} = await load<{
    useGroupPage: (id: string) => {tab?: string} | null;
  }>('features/workspace-groups/state.ts');

  const Probe = () =>
    createElement(
      'output',
      {'data-route': ''},
      useGroupPage('column-w')?.tab ?? 'none',
    );

  let opened = 0;
  const project = {
    id: 'column-w',
    name: 'Workspace',
    groups: [],
    sources: [{kind: 'folder', path: '/demo'}],
    worktrees: [],
  };

  const workspace = {
    threads: [],
    workspaces: [project],
    placements: ['local'],
    activeWorkspaceId: 'column-w',
    activeThreadId: null,
    overview: false,
    board: false,
  };

  const ui = await render(
    createElement(
      'div',
      null,
      createElement(ProjectColumn, {
        project,
        workspace,
        onEditProject: () => {},
        onOpenThread: () => {
          opened++;
        },
      }),
      createElement(Probe),
    ),
  );

  t.after(() => ui.unmount());
  await until(() => !!ui.find('button') && ui.text().includes('Projects'));
  assert.ok(
    ui.button('Projects').parentElement?.classList.contains('grid-cols-1'),
  );

  assert.ok(ui.button('Projects').classList.contains('justify-start'));
  await settle(() => ui.button('Projects').click());
  assert.equal(ui.find('[data-route]')?.textContent, 'All projects');
  assert.equal(ui.button('Projects').getAttribute('aria-current'), 'page');
  assert.equal(opened, 1);
});
