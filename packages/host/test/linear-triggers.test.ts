import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {BranchPr} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../src/app-context';
import {parsePr} from '../src/git/branch-pr';
import {
  createLinearTriggers,
  inheritedLinearLineage,
} from '../src/issues/linear-triggers';
import type {ThreadMeta} from '../src/stores/workspace/types';

const pr: BranchPr = {
  number: 1,
  url: 'https://github.com/a/b/pull/1',
  title: 'Change',
  state: 'open',
  createdAt: 2000,
};

function setup(success = true, projectsOn = true) {
  const thread: ThreadMeta = {
    id: 't',
    workspaceId: 'p',
    title: 'Work',
    placement: 'local',
    worktreeId: 'w',
    createdAt: 100,
    updatedAt: 100,
    issue: {id: 'APP-1', source: 'start'},
  };

  const threads = [thread];
  const groups = [
    {id: 'default', worktreeIds: [] as string[], autoLinearStatus: false},
    {id: 'g', worktreeIds: ['w'], autoLinearStatus: true},
  ];

  const events = [{type: 'turn.started'}];
  const calls: string[] = [];
  const ctx = {
    env: {},
    settings: {featureFlag: (id: string) => id === 'projects' && projectsOn},
    threads: {cachedEvents: () => events},
    store: {
      threads,
      thread: () => thread,
      workspace: () => ({groups}),
      updateThread: (_: string, patch: Partial<ThreadMeta>) =>
        Object.assign(thread, patch),
    },
  } as unknown as AppContext;

  const start = () =>
    createLinearTriggers(
      ctx,
      (_, workspaceId) => {
        calls.push('refresh ' + workspaceId);
      },
      async (_, id, target) => {
        calls.push(target + ' ' + id);

        return success;
      },
      1000,
    );

  return {thread, threads, groups, events, calls, start, triggers: start()};
}

test('one live first turn, serialized with a new PR; neither event retries after restart', async () => {
  const {triggers, start, calls, threads, thread} = setup();
  threads.unshift({...thread, id: 'follow-up', createdAt: 3000});
  const first = triggers.turnStarted('t');
  await triggers.turnStarted('t');
  await triggers.worktreePr('p', 'w', pr);
  await first;
  await start().turnStarted('t');
  await start().threadPr('t', pr);
  assert.deepEqual(calls, [
    'started APP-1',
    'refresh p',
    'review APP-1',
    'refresh p',
  ]);
});

test('existing turns and previously open PRs do not backfill; a draft becoming ready counts', async () => {
  const {triggers, events, calls} = setup();
  events.push({type: 'turn.started'});
  await triggers.turnStarted('t');
  const old = {...pr, createdAt: 999};
  await triggers.threadPr('t', old);
  await triggers.threadPr('t', {...old, state: 'draft'});
  assert.deepEqual(calls, []);
  await triggers.threadPr('t', old);
  assert.deepEqual(calls, ['review APP-1', 'refresh p']);
});

test('explicit Linear only; respect disabled Default for an unassigned checkout', async () => {
  const {thread, triggers, calls} = setup();

  for (const source of ['branch', 'message', 'pr'] as const) {
    thread.issue = {source, id: 'APP-1'};
    await triggers.turnStarted('t');
    await triggers.threadPr('t', pr);
  }

  thread.issue = {source: 'user', provider: 'github', id: 'APP-1'};
  await triggers.turnStarted('t');
  thread.issue = {source: 'user', provider: 'linear', id: 'APP-1'};
  thread.worktreeId = null;
  await triggers.turnStarted('t');
  await triggers.threadPr('t', pr);
  assert.deepEqual(calls, []);
  assert.equal(thread.linearProgress, undefined);
});

test('replacement threads inherit Linear issue and confirmed linearProgress after context-full (E1)', () => {
  const original: ThreadMeta = {
    id: 't-old',
    workspaceId: 'p',
    title: 'Work',
    placement: 'local',
    worktreeId: 'w',
    createdAt: 100,
    updatedAt: 200,
    issue: {id: 'JAB-84', source: 'start', provider: 'linear'},
    linearProgress: {started: true},
  };

  // Same worktree after context-full inherits issue and linearProgress.
  assert.deepEqual(
    inheritedLinearLineage([original], {
      workspaceId: 'p',
      worktreeId: 'w',
      isContextFull: id => id === 't-old',
    }),
    {
      issue: {id: 'JAB-84', source: 'start', provider: 'linear'},
      linearProgress: {started: true},
    },
  );

  // Without context-full/interrupted/archived or startedBy, a new sibling thread does not inherit.
  assert.equal(
    inheritedLinearLineage([original], {
      workspaceId: 'p',
      worktreeId: 'w',
      isContextFull: () => false,
    }),
    undefined,
  );

  // Linked continuation (startedBy) in the same worktree inherits issue and linearProgress.
  assert.deepEqual(
    inheritedLinearLineage([original], {
      workspaceId: 'p',
      worktreeId: 'w',
      startedBy: 't-old',
    }),
    {
      issue: {id: 'JAB-84', source: 'start', provider: 'linear'},
      linearProgress: {started: true},
    },
  );
});

test('records linearProgress only after MCP confirmation; failed moves can retry later', async () => {
  let ok = false;
  const thread: ThreadMeta = {
    id: 't',
    workspaceId: 'p',
    title: 'Work',
    placement: 'local',
    worktreeId: 'w',
    createdAt: 100,
    updatedAt: 100,
    issue: {id: 'APP-1', source: 'user'},
  };

  const threads = [thread];
  const groups = [{id: 'g', worktreeIds: ['w'], autoLinearStatus: true}];
  const events = [{type: 'turn.started'}];
  const calls: string[] = [];
  const ctx = {
    env: {},
    settings: {featureFlag: (id: string) => id === 'projects'},
    threads: {cachedEvents: () => events},
    store: {
      threads,
      thread: () => thread,
      workspace: () => ({groups}),
      updateThread: (_: string, patch: Partial<ThreadMeta>) =>
        Object.assign(thread, patch),
    },
  } as unknown as AppContext;

  const triggers = createLinearTriggers(
    ctx,
    (_, workspaceId) => {
      calls.push('refresh ' + workspaceId);
    },
    async (_, id, target) => {
      calls.push(target + ' ' + id);

      return ok;
    },
    1000,
  );

  await triggers.turnStarted('t');
  assert.equal(thread.linearProgress?.started, undefined);
  assert.deepEqual(calls, ['started APP-1']);

  ok = true;
  await triggers.turnStarted('t');
  assert.equal(thread.linearProgress?.started, true);
  assert.deepEqual(calls, ['started APP-1', 'started APP-1', 'refresh p']);

  // Once confirmed, it does not fire again.
  await triggers.turnStarted('t');
  assert.deepEqual(calls, ['started APP-1', 'started APP-1', 'refresh p']);

  // Ambiguous worktree PRs are still ignored.
  threads.push({...thread, id: 'other', issue: {source: 'start', id: 'APP-2'}});
  await triggers.worktreePr('p', 'w', pr);
  assert.deepEqual(calls, ['started APP-1', 'started APP-1', 'refresh p']);
});

test('advances to completed when a PR is merged and does not backfill old merges', async () => {
  const {thread, triggers, calls} = setup();

  // Already merged before boot: ignored.
  await triggers.threadPr('t', {
    ...pr,
    state: 'merged',
    createdAt: 500,
    closedAt: 900,
  });

  assert.deepEqual(calls, []);
  assert.equal(thread.linearProgress?.completed, undefined);

  // Merged after boot: advances to completed and records confirmation.
  await triggers.threadPr('t', {
    ...pr,
    state: 'merged',
    createdAt: 500,
    closedAt: 2500,
  });

  assert.deepEqual(calls, ['completed APP-1', 'refresh p']);
  assert.equal(thread.linearProgress?.completed, true);

  // Repeated poll does not re-trigger.
  await triggers.threadPr('t', {
    ...pr,
    state: 'merged',
    createdAt: 500,
    closedAt: 2500,
  });

  assert.deepEqual(calls, ['completed APP-1', 'refresh p']);
});

test('main-checkout threads sharing one PR are ambiguous; a lone one moves', async () => {
  const {thread, threads, groups, triggers, calls} = setup();
  for (const g of groups) g.autoLinearStatus = true;
  thread.worktreeId = null;
  // A worktree thread and another workspace's thread do not share this checkout.
  threads.push(
    {...thread, id: 'tree', worktreeId: 'w'},
    {...thread, id: 'elsewhere', workspaceId: 'q'},
    {...thread, id: 'other', issue: {source: 'start', id: 'APP-2'}},
  );

  await triggers.threadPr('t', pr);
  assert.deepEqual(calls, []);
  threads.pop();
  await triggers.threadPr('t', pr);
  assert.deepEqual(calls, ['review APP-1', 'refresh p']);
});

test('gh creation time distinguishes a new PR from an old poll result', () => {
  assert.equal(
    parsePr(JSON.stringify({...pr, createdAt: '1970-01-01T00:00:02Z'}))
      ?.createdAt,
    2000,
  );
});
