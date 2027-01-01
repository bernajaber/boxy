import assert from 'node:assert/strict';
import {test} from 'node:test';

import {appTools} from '@n8n-werk/core';
import {AppProposal} from '@n8n-werk/protocol';

import type {AppContext} from '../src/app-context';
import {threadWorktreeHost} from '../src/worktrees/thread-move';

function fixture(projects = true) {
  const group = {id: 'g', name: 'Launch', worktreeIds: ['one']};
  const project = {
    id: 'ws',
    name: 'Product',
    sources: [],
    groups: [group],
    worktrees: [
      {id: 'one', name: 'Search', repos: []},
      {id: 'two', name: 'API', repos: [{branch: 'feat/api'}]},
    ],
  };

  const thread = {
    workspaceId: 'ws',
    worktreeId: 'one' as string | null,
  };

  const writes: unknown[] = [];
  const retargets: string[] = [];
  const host = threadWorktreeHost(
    {
      // A move between projects changes membership only: no thread's sandbox follows it.
      threads: {retarget: (id: string) => retargets.push(id)},
      store: {
        thread: () => thread,
        workspace: () => project,
        refresh: async () => {},
        moveWorktreesToGroup: (...args: unknown[]) => writes.push(args),
      },
      settings: {
        featureFlag: (id: string) => projects && id === 'projects',
        worktreeCopy: [],
      },
      effectivePlacement: () => 'local',
      broadcastWorkspace: () => writes.push('broadcast'),
    } as unknown as AppContext,
    't',
  );

  const tool = (auto = false) =>
    appTools({worktree: host, projects, autoApprove: {worktree: () => auto}})
      .deferred![0]!.tools.werk_worktree!;

  return {project, thread, writes, retargets, host, tool};
}

const move = {
  action: 'move_to_project',
  to: 'Launch',
  worktree: 'feat/api',
} as const;

test('werk_worktree lists memberships and moves only the approved tree, without switching this thread', async () => {
  const {host, writes, tool} = fixture();
  const shown = await host.show();
  assert.match(shown, /Search .*current.* in Launch/);
  assert.match(shown, /API .*feat\/api.* in No project/);
  const chat = tool();
  const approval = await chat.policy.approval!(move, {} as never);
  assert.ok(approval?.action.kind === 'app');
  assert.equal(approval.decision, 'ask');
  const proposal = AppProposal.parse(approval.action.proposal);
  assert.ok(
    proposal.domain === 'worktree' && proposal.action === 'move_to_project',
  );

  assert.equal(proposal.worktreeId, 'two');
  assert.deepEqual(
    approval.revise!({kind: 'app', proposal: {...proposal, worktreeId: 'one'}}),
    approval.action,
  );

  assert.deepEqual(writes, []);
  const result = await chat.run(move, {approved: approval.action} as never);
  assert.equal(result.ok, true);
  assert.deepEqual(writes, [['ws', 'g', ['two']], 'broadcast']);
});

test('with projects off, show lists other worktrees without memberships, and moves between projects are refused', async () => {
  const {host, thread, tool, writes} = fixture(false);
  const shown = await host.show();
  assert.match(
    shown,
    /Other places: main \(the main checkout\), API \(feat\/api\)\./,
  );

  assert.doesNotMatch(shown, /Launch|No project|Projects in workspace/);
  thread.worktreeId = null;
  assert.match(await host.show(), /Other places: Search .*API/);
  assert.equal(tool().spec.parse(move).ok, false);
  await assert.rejects(host.plan(move), /Projects is turned off/);
  assert.deepEqual(writes, []);
});

test('omitting worktree moves the current tree to default under the existing auto-approval setting', async () => {
  const {host, tool, writes} = fixture();
  const allowed = await tool(true).policy.approval!(
    {action: move.action, to: 'default'},
    {} as never,
  );

  assert.equal(allowed?.decision, 'allow');
  assert.ok(allowed?.action.kind === 'app');
  assert.ok(allowed.action.proposal.domain === 'worktree');
  await host.apply(allowed.action.proposal);
  assert.deepEqual(writes, [['ws', 'default', ['one']], 'broadcast']);
});

test('project moves refuse ambiguous, unknown and main checkout targets', async () => {
  const {host, thread, project} = fixture();
  thread.worktreeId = null;
  await assert.rejects(
    host.plan({action: move.action, to: 'g'}),
    /main checkout/,
  );

  await assert.rejects(
    host.plan({...move, worktree: 'unknown'}),
    /No worktree/,
  );

  await assert.rejects(host.plan({...move, to: 'unknown'}), /No project/);
  project.groups.push({id: 'g2', name: 'LAUNCH', worktreeIds: []});
  await assert.rejects(host.plan(move), /Ambiguous project/);
  project.worktrees[0]!.name = 'feat/api';
  await assert.rejects(host.plan({...move, to: 'g'}), /Ambiguous worktree/);
});

test('approval cannot follow a thread to another workspace or overwrite a newer assignment', async () => {
  const {host, project, writes} = fixture();
  const plan = await host.plan(move);
  assert.ok(plan.action === 'move_to_project');
  const approved = {...plan, domain: 'worktree' as const};
  project.id = 'other';
  await assert.rejects(host.apply(approved), /changed workspaces/);
  project.id = 'ws';
  project.groups.push({id: 'g2', name: 'New', worktreeIds: ['two']});
  await assert.rejects(host.apply(approved), /changed since/);
  assert.deepEqual(writes, []);
});

test('apply(create) uses exclusive(wait=true) and awaits worktree:create hooks', async () => {
  const {mkdtempSync, realpathSync, writeFileSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const path = await import('node:path');
  const {execFileSync} = await import('node:child_process');
  const {GitLocks} = await import('../src/git/git-locks');
  const {WorkspaceStore} = await import('../src/stores/workspace-store');

  const dir = mkdtempSync(path.join(tmpdir(), 'loop-move-'));
  const store = await WorkspaceStore.open(null, dir);
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'move-repo-')));
  const runGit = (...args: string[]) =>
    execFileSync('git', args, {cwd: repo, encoding: 'utf8'}).trim();

  runGit('init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  runGit('add', '.');
  runGit('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');

  const ws = store.createWorkspace({
    name: 'MoveApp',
    sources: [{kind: 'folder', path: repo}],
  });

  const t1 = store.createThread(ws.id, 'T1', 'm1', undefined, 'local');
  const t2 = store.createThread(ws.id, 'T2', 'm1', undefined, 'local');

  const hookCalls: {worktreeId: string | null; trigger: string}[] = [];
  const ctx = {
    store,
    env: {dataDir: path.join(dir, 'data')},
    gitLocks: new GitLocks(),
    threads: {
      retarget: () => {},
      invalidate: () => {},
      cachedEvents: () => [],
    },
    scripts: {
      runHooksForTrigger: async (
        place: {worktreeId: string | null},
        trigger: string,
      ) => {
        await new Promise(r => setTimeout(r, 30));
        hookCalls.push({worktreeId: place.worktreeId, trigger});
      },
    },
    settings: {
      featureFlag: () => false,
      worktreeCopy: [],
    },
    bots: {ofThread: () => undefined, ofWorkspace: () => undefined},
    effectivePlacement: () => 'local',
    broadcastWorkspace: () => {},
    broadcastSession: () => {},
  } as unknown as AppContext;

  const h1 = threadWorktreeHost(ctx, t1.id);
  const h2 = threadWorktreeHost(ctx, t2.id);

  const [p1, p2] = await Promise.all([
    h1.plan({action: 'create', branch: 'feat/move-par-1'}),
    h2.plan({action: 'create', branch: 'feat/move-par-2'}),
  ]);

  assert.equal(p1.action, 'create');
  assert.equal(p2.action, 'create');

  await Promise.all([
    h1.apply({...p1, domain: 'worktree', carry: false}),
    h2.apply({...p2, domain: 'worktree', carry: false}),
  ]);

  assert.equal(
    hookCalls.filter(c => c.trigger === 'worktree:create').length,
    2,
    'both concurrent apply(create) calls must succeed and await worktree:create hooks',
  );

  const wts = store.workspace(ws.id)!.worktrees ?? [];
  assert.equal(wts.length, 2, 'two distinct worktrees must be created');
  assert.deepEqual(wts.map(w => w.repos[0]?.branch).sort(), [
    'feat/move-par-1',
    'feat/move-par-2',
  ]);

  const {existsSync} = await import('node:fs');

  for (const w of wts) {
    assert.equal(
      existsSync(w.repos[0]!.path),
      true,
      'each created worktree checkout must exist on disk',
    );
  }

  assert.notEqual(
    store.thread(t1.id)?.worktreeId,
    store.thread(t2.id)?.worktreeId,
    'each thread must land in its own distinct worktree',
  );
});
