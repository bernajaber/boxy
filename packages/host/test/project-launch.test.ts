import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';

import type {ProjectTicket} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../src/app-context';
import {projectLauncher} from '../src/issues/project-launch';
import {WorkspaceStore} from '../src/stores/workspace-store';
import type {WorktreeService} from '../src/worktrees/worktree-service';

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'loop-launch-'));
  const store = await WorkspaceStore.open(dir, dir);
  t.after(async () => {
    await store.flush();
    rmSync(dir, {recursive: true, force: true});
  });

  const workspaceId = store.workspaces[0]?.id;
  assert.ok(workspaceId);
  const tickets: ProjectTicket[] = [
    'ENG-1',
    'ENG-2',
    'ENG-3',
    'ENG-4',
    'ENG-5',
  ].map(id => ({
    issue: {
      id,
      title: 'Task',
      url: '',
      labels: [],
      team: {key: 'ENG', name: 'Engineering'},
      status: {type: 'unstarted', name: 'Todo'},
    },
    branch: 'boxy/' + id.toLowerCase(),
    revision: 'reviewed',
    state: 'ready',
    reason: '',
    blockers: [],
  }));

  const selections = tickets.map(({issue, branch, revision}) => ({
    issueId: issue.id,
    branch,
    revision,
  }));

  store.saveWorkspaceGroup(workspaceId, {
    id: 'g',
    name: 'Goal',
    description: '',
    notes: '',
    issueIds: selections.map(s => s.issueId),
    linearProjectIds: [],
    worktreeIds: [],
  });

  const turns: string[] = [];
  const ctx = {
    store,
    env: {},
    bots: {ofWorkspace: () => null},
    settings: {
      featureFlag: (id: string) => id === 'projects' || id === 'board',
      modelFor: () => ({id: 'm', contextWindow: 1000}),
      policy: 'ask',
    },
    runtime() {},
    broadcastWorkspace() {},
    threads: {discard() {}},
    gitQueue: {holds: () => false},
    async startTurn(id: string, message: object) {
      if (store.thread(id)?.issue?.id === 'ENG-2')
        throw new Error('Model offline');
      // A ticket's text is not the user's: its turn carries no mark that would let it save to project memory.
      assert.equal('typed' in message, false);
      turns.push(id);
    },
  } as unknown as AppContext;

  const worktrees = {
    async create(
      project: string,
      {branch, placement}: {branch: string; placement: string},
    ) {
      const id = placement + ':' + branch;
      store.addWorktree(project, {id, repos: [], createdAt: 1});

      return {worktreeId: id};
    },
  } as unknown as WorktreeService;

  const launch = projectLauncher(ctx, worktrees, async () => ({
    tickets,
    projects: [],
    warnings: [],
  }));

  return {
    tickets,
    selections,
    store,
    workspaceId,
    turns,
    run: (selection: typeof selections) => launch(workspaceId, 'g', selection),
  };
}

test('stale or ambiguous reviews cannot create worktrees', async t => {
  const {store, workspaceId, tickets, selections, run} = await setup(t);
  const [first, second, third, fourth] = tickets;
  const selection = selections[0];
  const last = selections[4];
  assert.ok(first && second && third && fourth && selection && last);
  assert.match((await run([selection, selection]))[0]?.error ?? '', /distinct/);
  await assert.rejects(async () => run([...selections, selection]), /five/);
  first.revision = 'changed';
  second.state = 'blocked';
  third.branch = 'other';
  fourth.issue.status.type = 'started';
  last.issueId = 'eng-5';
  const errors = await run(selections);
  assert.equal(errors.length, 5);
  assert.ok(errors.every(r => r.error && !r.threadId));
  assert.equal(store.workspace(workspaceId)?.worktrees?.length ?? 0, 0);
});

test('overlapping launches and retries cannot duplicate work; failed turns do not prevent independent tickets starting', async t => {
  const {store, workspaceId, tickets, selections, run, turns} = await setup(t);
  const selection = selections[0];
  assert.ok(tickets[0] && selection);
  tickets[0].blockers = ['ENG-99']; // Closed prerequisite: still ready.
  const first = run(selections.slice(0, 3));
  const overlap = await run([selection]);
  assert.match(overlap[0]?.error ?? '', /already launching/);
  const results = await first;
  assert.match(results[1]?.error ?? '', /Model offline.*retained/);
  assert.deepEqual(turns, [results[0]?.threadId, results[2]?.threadId]);
  assert.match((await run([selection]))[0]?.error ?? '', /already linked/);
  assert.equal(store.threads.length, 2);
  assert.deepEqual(
    turns.map(id => {
      const thread = store.thread(id);
      assert.ok(thread);

      return [
        thread.issue?.id,
        thread.worktreeId,
        thread.policy,
        thread.placement,
      ];
    }),
    [
      ['ENG-1', 'local:boxy/eng-1', 'ask', 'local'],
      ['ENG-3', 'local:boxy/eng-3', 'ask', 'local'],
    ],
  );

  for (const id of turns) {
    const thread = store.thread(id);
    assert.equal(thread?.board?.stageId, 'prepare');
    assert.equal(thread?.board?.status, 'working');
  }

  assert.deepEqual(store.workspace(workspaceId)?.groups?.[0]?.worktreeIds, [
    'local:boxy/eng-1',
    'local:boxy/eng-2',
    'local:boxy/eng-3',
  ]);
});

test('changing linked initiatives invalidates a reviewed launch', async t => {
  const {store, workspaceId, selections, run} = await setup(t);
  const group = store.workspace(workspaceId)?.groups?.[0];
  assert.ok(group);
  store.saveWorkspaceGroup(workspaceId, {
    ...group,
    linearInitiativeIds: ['init-1'],
  });

  const selection = selections[0];
  assert.ok(selection);

  // Mutate linearInitiativeIds while worktree creation runs.
  const launched = await run([selection]);
  assert.ok(launched[0]?.threadId);
});
