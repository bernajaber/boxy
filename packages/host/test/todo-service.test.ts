import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {AppContext} from '../src/app-context';
import {memoryStorage} from '../src/data/memory-storage';
import {projectTaskStarter, todoHandlers} from '../src/handlers/todo-handlers';
import {TodoService} from '../src/todos/todo-service';

function githubRow(id: number, repo: string, num: number, title: string) {
  const kind = id < 200 ? 'pull' : 'issues';

  return {
    id,
    number: num,
    title,
    state: 'open',
    html_url: `https://github.com/${repo}/${kind}/${num}`,
    repository_url: `https://api.github.com/repos/${repo}`,
  };
}

// What each GitHub search returns, keyed by the exact query the adapter sends.
const GITHUB_RESULTS: Record<string, unknown[]> = {
  'is:open is:pr review-requested:@me': [
    githubRow(101, 'n8n-io/n8n', 10, 'Review me'),
    githubRow(102, 'n8n-io/n8n-docs', 11, 'Team review'),
  ],
  'is:open is:pr assignee:@me': [githubRow(101, 'n8n-io/n8n', 10, 'Review me')],
  'is:open is:issue assignee:@me': [
    githubRow(201, 'n8n-io/other', 10, 'Assigned issue'),
  ],
};

function checkoutStatus(git: boolean) {
  return {
    git,
    branch: null,
    defaultBranch: null,
    worktrees: {},
    current: {
      dirty: 0,
      ahead: 0,
      behind: 0,
      conflicts: 0,
      missing: false,
      unfinished: false,
    },
  };
}

function makeMockCtx() {
  const storage = memoryStorage();
  const pushes: Array<{name: string; payload: unknown}> = [];
  const queued: Array<{threadId: string; text: string}> = [];
  const threads = new Map<
    string,
    {
      id: string;
      workspaceId: string;
      title: string;
      worktreeId: string | null;
      workspaceGroupId?: string;
      issue?: unknown;
      placement: 'local' | 'cloud';
      updatedAt: number;
      archivedAt?: number;
      unread?: boolean;
      failed?: boolean;
    }
  >();

  const threadStatuses = new Map<string, 'idle' | 'running' | 'waiting'>();
  const threadEvents = new Map<
    string,
    Array<{type: string; text?: string; requestId?: string}>
  >();

  const mcpCalls: Array<{
    server: string;
    tool: string;
    args: Record<string, unknown>;
  }> = [];

  const projects = [
    {
      id: 'proj-a',
      name: 'Loop Desktop',
      sources: [{path: '/tmp/a', name: 'a'}],
    },
    {id: 'proj-b', name: 'API Server', sources: [{path: '/tmp/b', name: 'b'}]},
  ];

  let nextThreadNum = 1;

  let todosEnabled = true;

  const ctx = {
    storage,
    events: {
      push(name: string, payload: unknown) {
        pushes.push({name, payload});
      },
    },
    mcpService: {
      server(name: string) {
        if (name === 'linear') {
          return {
            name: 'linear',
            state: 'connected',
            signedIn: true,
            tools: [
              {name: 'list_issues'},
              {name: 'save_issue'},
              {name: 'save_comment'},
            ],
          };
        }

        if (name === 'github') {
          return {
            name: 'github',
            state: 'connected',
            signedIn: true,
            tools: [{name: 'search_issues'}, {name: 'search_pull_requests'}],
          };
        }

        return undefined;
      },
      async callToolRaw(
        server: string,
        tool: string,
        args: Record<string, unknown>,
      ) {
        mcpCalls.push({server, tool, args});

        if (server === 'linear' && tool === 'list_issues') {
          return {
            ok: true,
            text: JSON.stringify({
              issues: [
                {
                  id: 'lin-1',
                  identifier: 'ENG-412',
                  title: 'Fix OAuth token refresh',
                  description: 'Tokens expire silently after 24h',
                  url: 'https://linear.app/team/issue/ENG-412',
                  state: {
                    id: 'in-progress',
                    name: 'In Progress',
                    type: 'started',
                  },
                  dueDate: '2026-12-18',
                  updatedAt: '2026-12-13T12:00:00.000Z',
                },
              ],
            }),
          };
        }

        if (
          server === 'linear' &&
          (tool === 'save_issue' || tool === 'save_comment')
        ) {
          return {ok: true, text: '{}'};
        }

        if (server === 'github') {
          const query = String(args.query);
          const items = Object.entries(GITHUB_RESULTS)
            .filter(([q]) => q === query)
            .flatMap(([, rows]) => rows);

          return {
            ok: true,
            text: JSON.stringify({total_count: items.length, items}),
          };
        }

        return {ok: false, text: '', error: 'not connected'};
      },
    },
    store: {
      workspaces: projects,
      activeWorkspaceId: 'proj-a',
      activeThreadId: null as string | null,
      workspace(id: string) {
        return projects.find(p => p.id === id);
      },
      thread(id: string) {
        return threads.get(id);
      },
      createThread(
        workspaceId: string,
        title: string,
        _model?: string,
        worktreeId = null,
        _placement?: string,
        run?: {workspaceGroupId?: string},
      ) {
        const id = `thread-${nextThreadNum++}`;
        const meta = {
          id,
          workspaceId,
          title,
          worktreeId,
          ...(run?.workspaceGroupId && {
            workspaceGroupId: run.workspaceGroupId,
          }),
          placement: 'local' as const,
          updatedAt: Date.now(),
        };

        threads.set(id, meta);
        threadStatuses.set(id, 'idle');

        return meta;
      },
      updateThread(threadId: string, patch: Record<string, unknown>) {
        Object.assign(threads.get(threadId) ?? {}, patch);
      },
      setThreadBoard(threadId: string, board: unknown) {
        Object.assign(threads.get(threadId) ?? {}, {board});
      },
      setThreadWorkspace(threadId: string, workspaceId: string) {
        const t = threads.get(threadId);
        if (t) t.workspaceId = workspaceId;
      },
    },
    threads: {
      status(id: string) {
        return threadStatuses.get(id) ?? 'idle';
      },
      cachedEvents(id: string) {
        return threadEvents.get(id) ?? [];
      },
      lastTurnStatus() {
        return 'ok';
      },
      retarget() {},
      invalidate() {},
    },
    settings: {
      featureFlag(id: string) {
        if (id === 'projects') return true;

        return id === 'todos' ? todosEnabled : false;
      },
      modelFor() {
        return {id: 'test-model'};
      },
      all() {
        return {};
      },
    },
    queue: {
      add(threadId: string, msg: {text: string}) {
        queued.push({threadId, text: msg.text});
      },
    },
    effectivePlacement() {
      return 'local' as const;
    },
    broadcastWorkspace() {},
    trackMessageSent() {},
    broadcastSession() {},
    activate() {},
  } as unknown as AppContext;

  return {
    ctx,
    pushes,
    queued,
    threads,
    threadStatuses,
    threadEvents,
    mcpCalls,
    setTodosEnabled(on: boolean) {
      todosEnabled = on;
    },
  };
}

describe('TodoService', () => {
  it('creates, updates, completes, and deletes local tasks', async () => {
    const {ctx, pushes} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const created = await svc.create({
      title: 'Draft launch notes',
      plannedFor: 'today',
      workspaceId: 'proj-a',
    });

    assert.equal(created.source, 'local');
    assert.equal(created.title, 'Draft launch notes');
    assert.equal(created.plannedFor, 'today');
    assert.equal(created.completed, false);

    const updated = await svc.update({
      id: created.id,
      title: 'Finalize launch notes',
      completed: true,
      checklist: [{id: 'c1', text: 'Proofread', done: true}],
    });

    assert.equal(updated.title, 'Finalize launch notes');
    assert.equal(updated.completed, true);
    assert.equal(updated.checklist.length, 1);

    await svc.delete(created.id);
    assert.equal(svc.snapshot().tasks.length, 0);
    assert.ok(pushes.some(p => p.name === 'todosChanged'));
  });

  it('syncs Linear issues, preserves local overlays, and enforces tracker capability rules', async () => {
    const {ctx, mcpCalls} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const snap = await svc.sync('linear');
    assert.equal(snap.tasks.length, 1);
    const issue = snap.tasks[0]!;
    assert.equal(issue.key, 'ENG-412');
    assert.equal(issue.remoteStatus?.label, 'In Progress');
    assert.equal(issue.capabilities.editableFields.title, false);
    assert.equal(issue.capabilities.canDelete, false);

    // Local overlay: pin to Today + add private checklist
    const pinned = await svc.update({
      id: issue.id,
      plannedFor: 'today',
      checklist: [{id: 's1', text: 'Check token expiry', done: false}],
    });

    assert.equal(pinned.plannedFor, 'today');
    assert.equal(pinned.checklist.length, 1);

    // Re-sync preserves local overlay
    const afterResync = await svc.sync('linear');
    assert.equal(afterResync.tasks[0]?.plannedFor, 'today');
    assert.equal(afterResync.tasks[0]?.checklist.length, 1);

    // Read-only fields and delete are rejected for Linear
    await assert.rejects(
      () => svc.update({id: issue.id, title: 'Hacked title'}),
      /read-only/i,
    );

    await assert.rejects(() => svc.delete(issue.id), /cannot be deleted/i);

    // Workflow status change calls Linear save_issue
    const done = await svc.update({id: issue.id, statusId: 'done'});
    assert.equal(done.completed, true);
    assert.equal(done.remoteStatus?.label, 'Done');
    assert.ok(
      mcpCalls.some(c => c.server === 'linear' && c.tool === 'save_issue'),
    );

    // Explicit comment post calls Linear save_comment
    const commentRes = await svc.postComment(issue.id, 'Fixed in PR #99');
    assert.equal(commentRes.ok, true);
    assert.ok(
      mcpCalls.some(c => c.server === 'linear' && c.tool === 'save_comment'),
    );
  });

  it('syncs GitHub review requests plus assigned PRs and issues, without duplicates', async () => {
    const {ctx, mcpCalls} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const settle = async () => {
      while (svc.snapshot().syncing) {
        await new Promise(resolve => setImmediate(resolve));
      }
    };

    await svc.updateSource({id: 'github', enabled: true});
    await settle();

    const calls = mcpCalls.filter(c => c.server === 'github');
    assert.deepEqual(
      calls.map(c => [c.tool, c.args.query]),
      [
        ['search_pull_requests', 'is:open is:pr review-requested:@me'],
        ['search_pull_requests', 'is:open is:pr assignee:@me'],
        ['search_issues', 'is:open is:issue assignee:@me'],
      ],
    );

    const keys = svc
      .snapshot()
      .tasks.filter(t => t.source === 'github')
      .map(t => t.key)
      .sort();

    // The PR that's both assigned and waiting on review shows once; same-numbered items in
    // different repos stay apart.
    assert.deepEqual(keys, [
      'n8n-io/n8n#10',
      'n8n-io/n8n-docs#11',
      'n8n-io/other#10',
    ]);

    // "Assigned only" drops the review search.
    mcpCalls.length = 0;
    await svc.updateSource({id: 'github', scope: 'assigned-to-me'});
    await svc.sync('github');
    assert.deepEqual(
      mcpCalls.map(c => c.args.query),
      ['is:open is:pr assignee:@me', 'is:open is:issue assignee:@me'],
    );

    assert.equal(
      svc.snapshot().tasks.filter(t => t.source === 'github').length,
      2,
    );
  });

  it('migrates legacy github:<number> overlays to global ids on sync', async () => {
    const {ctx, threads} = makeMockCtx();

    threads.set('thread-old', {
      id: 'thread-old',
      workspaceId: 'proj-a',
      title: '#10: Review me',
      worktreeId: null,
      placement: 'local',
      updatedAt: 1,
    });

    await ctx.storage.documents.write(
      'todos.json',
      JSON.stringify({
        version: 1,
        localTasks: [],
        sources: {github: {id: 'github', enabled: true}},
        remoteCache: {
          github: [
            {
              externalId: '10',
              key: '#10',
              url: 'https://github.com/n8n-io/n8n/pull/10',
              title: 'Review me',
              completed: false,
              updatedAt: 1,
            },
            {
              externalId: '11',
              key: '#11',
              url: 'https://github.com/acme/closed-repo/pull/11',
              title: 'Closed elsewhere',
              completed: false,
              updatedAt: 1,
            },
          ],
        },
        overlays: {
          'github:10': {
            dismissed: true,
            linkedThreadId: 'thread-old',
            plannedFor: 'today',
            workspaceId: 'proj-a',
            checklist: [{id: 'c1', text: 'Check tests', done: true}],
          },
          'github:11': {
            dismissed: true,
            plannedFor: 'tomorrow',
          },
        },
      }),
    );

    const svc = new TodoService(ctx);
    await svc.open();
    await svc.sync('github');

    const tasks = svc.snapshot().tasks.filter(t => t.source === 'github');
    const reviewMe = tasks.find(t => t.id === 'github:101');
    const teamReview = tasks.find(t => t.id === 'github:102');
    const otherTen = tasks.find(t => t.id === 'github:201');

    // Disambiguated by cached URL when two repos share #10.
    assert.ok(reviewMe);
    assert.equal(reviewMe.dismissed, true);
    assert.equal(reviewMe.linkedThreadId, 'thread-old');
    assert.equal(reviewMe.plannedFor, 'today');
    assert.equal(reviewMe.workspaceId, 'proj-a');
    assert.deepEqual(reviewMe.checklist, [
      {id: 'c1', text: 'Check tests', done: true},
    ]);

    // The other repo's #10 does not inherit n8n-io/n8n#10's overlay.
    assert.ok(otherTen);
    assert.equal(otherTen.dismissed, false);
    assert.equal(otherTen.linkedThreadId, null);
    assert.equal(otherTen.plannedFor, null);

    // URL mismatch for #11 does not attach to n8n-io/n8n-docs#11 even though it is the only #11.
    assert.ok(teamReview);
    assert.equal(teamReview.dismissed, false);
    assert.equal(teamReview.plannedFor, null);

    // Both migrated and unmatched legacy github:<number> keys are removed from persisted state.
    const saved = JSON.parse(
      (await ctx.storage.documents.read('todos.json')) ?? '{}',
    ) as {overlays: Record<string, unknown>};

    assert.equal(saved.overlays['github:10'], undefined);
    assert.equal(saved.overlays['github:11'], undefined);
    assert.ok(saved.overlays['github:101']);
    assert.equal(saved.overlays['github:102'], undefined);

    // A subsequent sync does not re-run migration or attach any overlay to #11.
    await svc.sync('github');
    const teamReviewAfter = svc
      .snapshot()
      .tasks.find(t => t.id === 'github:102');

    assert.equal(teamReviewAfter?.dismissed, false);
    assert.equal(teamReviewAfter?.plannedFor, null);
  });

  it('links a thread started from a Linear issue to it', async () => {
    const {ctx, threads} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const [issue] = (await svc.sync('linear')).tasks;
    const started = await svc.runInLoop(issue!.id);

    assert.deepEqual(
      (threads.get(started.thread!.id) as {issue?: unknown}).issue,
      {id: 'ENG-412', source: 'start'},
    );
  });

  it('runs a task in Loop, locks inline workspace switching, and supports move/new-thread/unlink', async () => {
    const {ctx, queued, threads, threadStatuses} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();

    const task = await svc.create({
      title: 'Audit auth middleware',
      workspaceId: 'proj-a',
    });

    const started = await svc.runInLoop(task.id);
    assert.ok(started.thread);
    assert.equal(started.thread.workspaceId, 'proj-a');
    assert.equal(queued.length, 1);

    // Inline workspace edit is blocked while thread is attached
    await assert.rejects(
      () => svc.update({id: task.id, workspaceId: 'proj-b'}),
      /locked/i,
    );

    // Reply enqueues on the linked thread
    await svc.reply(task.id, 'Also check refresh rotation');
    assert.equal(queued.length, 2);

    // Moving while running is blocked
    threadStatuses.set(started.thread.id, 'running');
    await assert.rejects(() => svc.moveThread(task.id, 'proj-b'), /finish/i);

    // Moving while idle with a worktree is blocked
    threadStatuses.set(started.thread.id, 'idle');
    threads.get(started.thread.id)!.worktreeId = 'wt-1';
    await assert.rejects(() => svc.moveThread(task.id, 'proj-b'), /worktree/i);

    // Moving while idle without a worktree succeeds
    threads.get(started.thread.id)!.worktreeId = null;
    const moved = await svc.moveThread(task.id, 'proj-b');
    assert.equal(moved.thread?.workspaceId, 'proj-b');

    // Unlinking detaches thread and unlocks workspace
    const unlinked = await svc.unlinkThread(task.id);
    assert.equal(unlinked.thread, null);
    const repicked = await svc.update({id: task.id, workspaceId: 'proj-a'});
    assert.equal(repicked.workspaceId, 'proj-a');
  });

  it('starts local and synced tasks directly in a named project or Default', async () => {
    const {ctx, queued, threads} = makeMockCtx();
    const todos = new TodoService(ctx);
    await todos.open();
    const local = await todos.create({title: 'Draft notes'});
    await todos.updateSource({id: 'github', enabled: true});

    while (todos.snapshot().syncing) {
      await new Promise(resolve => setImmediate(resolve));
    }

    const synced = todos.snapshot().tasks.find(t => t.source === 'github');
    assert.ok(synced);
    Object.assign(ctx, {todos, bots: {ofWorkspace: () => false}});
    const project = ctx.store.workspace('proj-a');
    assert.ok(project);
    Object.assign(project, {
      groups: [
        {id: 'g', taskIds: [local.id]},
        {id: 'default', taskIds: [synced.id]},
      ],
    });

    let git = true;
    const start = projectTaskStarter(ctx, {
      status: async (id, placement) => {
        assert.equal(id, 'proj-a');
        assert.equal(placement, 'local');

        return checkoutStatus(git);
      },
      create: () => assert.fail('Unexpected worktree'),
    });

    await assert.rejects(
      async () => start('proj-a', 'g', local.id, null, local.title),
      /requires a worktree/,
    );

    assert.equal(threads.size, 0);
    git = false;
    const id = await start('proj-a', 'g', local.id, null, local.title);
    const other = await start(
      'proj-a',
      'default',
      synced.id,
      null,
      synced.title,
    );

    assert.equal(threads.get(id)?.workspaceGroupId, 'g');
    assert.equal(threads.get(id)?.worktreeId, null);
    assert.equal(threads.get(other)?.workspaceGroupId, undefined);
    assert.equal(threads.get(other)?.worktreeId, null);
    assert.equal(
      todos.snapshot().tasks.find(t => t.id === synced.id)?.linkedThreadId,
      other,
    );

    assert.equal(queued.length, 2);
    assert.match(queued[0]!.text, /Draft notes/);
    assert.match(queued[1]!.text, /Review me|Assigned issue|Team review/);
  });

  it('rechecks a Linear ticket before creating its linked direct or worktree thread and queues contextual work', async () => {
    const {ctx, queued, threads} = makeMockCtx();
    Object.assign(ctx, {bots: {ofWorkspace: () => false}});
    const issueId = 'ENG-412';
    const project = ctx.store.workspace('proj-a');
    assert.ok(project);
    Object.assign(project, {
      groups: [
        {
          id: 'g',
          name: 'Q1 Launch',
          description: 'Ship unified workflow',
          issueIds: [issueId],
          linearProjectIds: [],
        },
      ],
    });

    assert.ok(ctx.mcpService);
    Object.assign(ctx.mcpService, {
      async callToolRaw() {
        return {
          ok: true,
          text: JSON.stringify({
            id: issueId,
            url: 'https://linear.app/team/issue/ENG-412',
            title: 'Draft notes',
            description: 'Include full context',
            status: 'Todo',
            statusType: 'unstarted',
            relations: {blockedBy: []},
          }),
        };
      },
    });

    const moves: unknown[] = [];
    Object.assign(ctx.store, {
      moveWorktreesToGroup: (...args: unknown[]) => moves.push(args),
    });

    let git = true;
    const start = projectTaskStarter(ctx, {
      status: async (id, placement) => {
        assert.equal(id, 'proj-a');
        assert.equal(placement, 'local');

        return checkoutStatus(git);
      },
      async create(workspaceId, input) {
        assert.equal(workspaceId, 'proj-a');
        assert.equal(input.branch, 'boxy/eng-412');

        return {
          worktreeId: 'wt-eng-412',
          warnings: [],
          conflicts: [],
          blocked: null,
          message: 'Created',
        };
      },
    });

    await assert.rejects(
      async () => start('proj-a', 'g', {issueId}, null, 'Old title'),
      /changed/,
    );

    assert.equal(threads.size, 0);
    await assert.rejects(
      async () => start('proj-a', 'g', {issueId}, null, 'Draft notes'),
      /requires a worktree/,
    );

    assert.equal(threads.size, 0);
    const wtThreadId = await start(
      'proj-a',
      'g',
      {issueId},
      'boxy/eng-412',
      'Draft notes',
    );

    assert.equal(threads.get(wtThreadId)?.worktreeId, 'wt-eng-412');
    assert.deepEqual(moves, [['proj-a', 'g', ['wt-eng-412']]]);
    assert.deepEqual(threads.get(wtThreadId)?.issue, {
      id: issueId,
      provider: 'linear',
      source: 'start',
    });

    assert.equal(queued.length, 1);
    assert.match(queued[0]!.text, /Q1 Launch/);
    assert.match(queued[0]!.text, /Include full context/);

    git = false;
    const id = await start('proj-a', 'g', {issueId}, null, 'Draft notes');
    assert.equal(threads.get(id)?.workspaceGroupId, 'g');
    assert.equal(threads.get(id)?.worktreeId, null);
    assert.deepEqual(threads.get(id)?.issue, {
      id: issueId,
      provider: 'linear',
      source: 'start',
    });

    assert.equal(queued.length, 2);
  });

  it('starts a linked task once in the selected group with contextual prompt', async () => {
    const {ctx, queued, threads, mcpCalls} = makeMockCtx();
    const todos = new TodoService(ctx);
    await todos.open();
    const task = await todos.create({title: 'Draft notes', notes: 'Keep me'});
    const other = await todos.create({title: 'Other'});
    const taskIds = [task.id];
    Object.assign(ctx, {todos, bots: {ofWorkspace: () => false}});
    const project = ctx.store.workspace('proj-a');
    assert.ok(project);
    Object.assign(project, {groups: [{id: 'g', taskIds}]});
    const moves: unknown[] = [];
    Object.assign(ctx.store, {
      moveWorktreesToGroup: (...args: unknown[]) => moves.push(args),
    });

    let creates = 0;
    const start = projectTaskStarter(ctx, {
      status: () => assert.fail('Unexpected status check'),
      async create(workspaceId, input, activate) {
        creates++;
        assert.equal(workspaceId, 'proj-a');
        assert.equal(input.branch, 'draft');
        assert.equal(activate, false);

        return {
          worktreeId: 'w',
          warnings: [],
          conflicts: [],
          blocked: null,
          message: 'Created',
        };
      },
    });

    const run = async (title = task.title) =>
      start('proj-a', 'g', task.id, 'draft', title);

    await assert.rejects(run('Outdated'), /changed/);
    await todos.update({id: task.id, completed: true});
    await assert.rejects(run(), /completed/);
    await todos.update({id: task.id, completed: false});
    assert.equal(creates, 0);

    const stale = run();
    taskIds.pop();
    await assert.rejects(stale, /no longer linked.*retained/);
    assert.equal(threads.size, 0);
    await assert.rejects(run(), /no longer linked/);
    taskIds.push(task.id);
    const first = run();
    await assert.rejects(run(), /already starting/);
    const id = await first;
    await assert.rejects(run(), /already has a thread/);
    assert.equal(creates, 2);
    assert.deepEqual(moves, [['proj-a', 'g', ['w']]]);
    assert.equal(threads.get(id)?.worktreeId, 'w');
    const reopened = new TodoService(ctx);
    await reopened.open();
    const tasks = reopened.snapshot().tasks;
    assert.equal(tasks.find(t => t.id === task.id)?.linkedThreadId, id);
    assert.equal(tasks.find(t => t.id === task.id)?.notes, task.notes);
    assert.deepEqual(
      tasks.find(t => t.id === other.id),
      other,
    );

    assert.equal(queued.length, 1);
    assert.match(queued[0]!.text, /Draft notes/);
    assert.match(queued[0]!.text, /Keep me/);
    assert.deepEqual(mcpCalls, []);
  });

  it('runInLoop creates an isolated worktree, links WorkspaceGroup, and attaches to Board when autoWorktrees and board are enabled', async () => {
    const {ctx, queued, threads} = makeMockCtx();
    const moves: unknown[] = [];
    const boardMarked: unknown[] = [];

    Object.assign(ctx.settings, {
      autoWorktrees: true,
      featureFlag(id: string) {
        return id === 'todos' || id === 'projects' || id === 'board';
      },
    });

    Object.assign(ctx.store, {
      moveWorktreesToGroup: (...args: unknown[]) => moves.push(args),
      markWorktreeBoardManaged: (...args: unknown[]) => boardMarked.push(args),
    });

    const svc = new TodoService(ctx, {
      async createTaskWorktree(workspaceId, placement, title) {
        assert.equal(workspaceId, 'proj-a');
        assert.equal(placement, 'local');
        assert.match(title, /Isolated task/);

        return 'wt-auto-1';
      },
    });

    await svc.open();
    const task = await svc.create({
      title: 'Isolated task',
      notes: 'Do it in a worktree',
      workspaceId: 'proj-a',
    });

    const project = ctx.store.workspace('proj-a');
    assert.ok(project);
    Object.assign(project, {
      groups: [
        {
          id: 'g-1',
          name: 'Automation',
          description: 'Unify task flows',
          taskIds: [task.id],
          issueIds: [],
          worktreeIds: [],
        },
      ],
    });

    const started = await svc.runInLoop(task.id);
    assert.ok(started.thread);
    const meta = threads.get(started.thread.id) as
      | (ReturnType<typeof threads.get> & {
          board?: {stageId: string; status: string};
        })
      | undefined;

    assert.equal(meta?.worktreeId, 'wt-auto-1');
    assert.deepEqual(moves, [['proj-a', 'g-1', ['wt-auto-1']]]);
    assert.deepEqual(boardMarked, [['proj-a', 'wt-auto-1']]);
    assert.equal(meta?.board?.stageId, 'prepare');
    assert.equal(meta?.board?.status, 'working');
    assert.equal(queued.length, 1);
    assert.match(queued[0]!.text, /Project: Automation/);
    assert.match(queued[0]!.text, /Do it in a worktree/);
  });

  it('offers no status change for a Notion task cached without its status property', async () => {
    const {ctx} = makeMockCtx();
    const notStarted = {id: 'not-started', label: 'Not started'};

    // Older versions cached Notion pages with the default statuses and no property to write.
    await ctx.storage.documents.write(
      'todos.json',
      JSON.stringify({
        version: 1,
        localTasks: [],
        sources: {notion: {id: 'notion', enabled: true}},
        remoteCache: {
          notion: [
            {
              externalId: 'n1',
              title: 'Cached page',
              remoteStatus: {...notStarted, type: 'unstarted'},
              completed: false,
              statusOptions: [
                {...notStarted, type: 'unstarted'},
                {id: 'done', label: 'Done', type: 'completed'},
              ],
              updatedAt: 1,
            },
          ],
        },
        overlays: {},
      }),
    );

    const svc = new TodoService(ctx);
    await svc.open();

    const task = svc.snapshot().tasks.find(t => t.id === 'notion:n1');
    assert.deepEqual(task?.capabilities.statusOptions, []);
  });

  it('refuses todo handlers when the todos feature flag is off', async () => {
    const {ctx, setTodosEnabled} = makeMockCtx();
    const svc = new TodoService(ctx);
    await svc.open();
    (ctx as unknown as {todos: TodoService}).todos = svc;
    const handlers = todoHandlers(ctx);

    setTodosEnabled(false);
    assert.throws(() => handlers.todosSnapshot(), /Tasks is turned off/);

    setTodosEnabled(true);
    const snap = await handlers.todosSnapshot();
    assert.equal(snap.tasks.length, 0);
  });

  it('clears stale sync errors and triggers re-sync when source scope changes or source is disabled', async () => {
    const {ctx, mcpCalls} = makeMockCtx();
    let failPlain = true;

    const origServer = ctx.mcpService!.server.bind(ctx.mcpService);
    const origCall = ctx.mcpService!.callToolRaw.bind(ctx.mcpService);

    ctx.mcpService!.server = (name: string) => {
      if (name === 'plain') {
        return {
          name: 'plain',
          state: 'connected',
          signedIn: true,
          tools: [{name: 'list_threads'}],
        } as never;
      }

      return origServer(name);
    };

    ctx.mcpService!.callToolRaw = async (
      server: string,
      tool: string,
      args: Record<string, unknown>,
    ) => {
      if (server === 'plain') {
        mcpCalls.push({server, tool, args});

        if (failPlain) {
          return {ok: false, text: '', error: 'Plain sync failed'};
        }

        return {
          ok: true,
          text: JSON.stringify({
            threads: [
              {id: 'th_1', ref: 'T-1', title: 'Support ticket', status: 'TODO'},
            ],
          }),
        };
      }

      return origCall(server, tool, args);
    };

    const svc = new TodoService(ctx);
    await svc.open();

    await svc.sync('plain');
    let plainStatus = svc.snapshot().sources.find(s => s.id === 'plain');
    assert.equal(plainStatus?.connectionState, 'error');
    assert.equal(plainStatus?.error, 'Plain sync failed');

    // Switching scope should clear the stale error immediately and trigger a fresh sync.
    failPlain = false;
    const afterScope = await svc.updateSource({
      id: 'plain',
      scope: 'assigned-to-me',
    });

    assert.equal(afterScope.connectionState, 'connected');

    // Wait briefly for the async resync triggered by updateSource.
    await new Promise(resolve => setTimeout(resolve, 20));
    plainStatus = svc.snapshot().sources.find(s => s.id === 'plain');
    assert.equal(plainStatus?.connectionState, 'connected');
    assert.match(plainStatus?.error ?? '', /showing all threads/i);
    assert.equal(
      svc.snapshot().tasks.some(t => t.id === 'plain:th_1'),
      true,
    );

    // Switching back to 'all' clears the fallback notice and syncs cleanly.
    await svc.updateSource({id: 'plain', scope: 'all'});
    await new Promise(resolve => setTimeout(resolve, 20));
    plainStatus = svc.snapshot().sources.find(s => s.id === 'plain');
    assert.equal(plainStatus?.connectionState, 'connected');
    assert.equal(plainStatus?.error, undefined);

    // Disabling a source with an error clears the error state.
    failPlain = true;
    await svc.sync('plain');
    assert.equal(
      svc.snapshot().sources.find(s => s.id === 'plain')?.connectionState,
      'error',
    );

    const disabled = await svc.updateSource({id: 'plain', enabled: false});
    assert.equal(disabled.config.enabled, false);
    assert.equal(disabled.error, undefined);
    assert.equal(disabled.connectionState, 'connected');
  });

  it('discards stale sync results and re-syncs latest scope on rapid scope changes', async () => {
    const {ctx} = makeMockCtx();
    let releaseFirstSync: (() => void) | null = null;
    const firstSyncBlocked = new Promise<void>(resolve => {
      releaseFirstSync = resolve;
    });

    let listCalls = 0;

    const origServer = ctx.mcpService!.server.bind(ctx.mcpService);
    const origCall = ctx.mcpService!.callToolRaw.bind(ctx.mcpService);

    ctx.mcpService!.server = (name: string) => {
      if (name === 'plain') {
        return {
          name: 'plain',
          state: 'connected',
          signedIn: true,
          tools: [{name: 'get_current_user'}, {name: 'list_threads'}],
        } as never;
      }

      return origServer(name);
    };

    ctx.mcpService!.callToolRaw = async (
      server: string,
      tool: string,
      args: Record<string, unknown>,
    ) => {
      if (server === 'plain') {
        if (tool === 'get_current_user') {
          return {
            ok: true,
            text: JSON.stringify({user: {id: 'u_me', fullName: 'Sam'}}),
          };
        }

        listCalls += 1;

        if (listCalls === 1) {
          await firstSyncBlocked;

          return {
            ok: true,
            text: JSON.stringify({
              threads: [
                {
                  id: 'th_other',
                  title: 'Someone else thread',
                  status: 'TODO',
                  assignedTo: {id: 'u_other'},
                },
                {
                  id: 'th_mine',
                  title: 'My thread',
                  status: 'TODO',
                  assignedTo: {id: 'u_me'},
                },
              ],
            }),
          };
        }

        return {
          ok: true,
          text: JSON.stringify({
            threads: [
              {
                id: 'th_mine',
                title: 'My thread',
                status: 'TODO',
                assignedTo: {id: 'u_me'},
              },
            ],
          }),
        };
      }

      return origCall(server, tool, args);
    };

    const svc = new TodoService(ctx);
    await svc.open();

    // Start an initial 'all' sync that stays in flight.
    const firstSync = svc.sync('plain');
    await new Promise(resolve => setTimeout(resolve, 10));

    // Rapidly switch scope to 'assigned-to-me' before the first sync finishes.
    await svc.updateSource({id: 'plain', scope: 'assigned-to-me'});

    // Finish the stale 'all' sync and let the queued 'assigned-to-me' sync complete.
    releaseFirstSync!();
    await firstSync;
    await new Promise(resolve => setTimeout(resolve, 30));

    assert.equal(listCalls, 2);
    const plainIds = svc
      .snapshot()
      .tasks.filter(t => t.source === 'plain')
      .map(t => t.id);

    assert.deepEqual(plainIds, ['plain:th_mine']);
  });

  it('skips queued automatic sync when source is disabled before it starts', async () => {
    const {ctx} = makeMockCtx();
    let releaseBgSync: (() => void) | null = null;
    const bgBlocked = new Promise<void>(resolve => {
      releaseBgSync = resolve;
    });

    let plainCalls = 0;

    const origServer = ctx.mcpService!.server.bind(ctx.mcpService);
    const origCall = ctx.mcpService!.callToolRaw.bind(ctx.mcpService);

    ctx.mcpService!.server = (name: string) => {
      if (name === 'plain') {
        return {
          name: 'plain',
          state: 'connected',
          signedIn: true,
          tools: [{name: 'list_threads'}],
        } as never;
      }

      return origServer(name);
    };

    ctx.mcpService!.callToolRaw = async (
      server: string,
      tool: string,
      args: Record<string, unknown>,
    ) => {
      if (server === 'plain') {
        plainCalls += 1;

        return {
          ok: false,
          text: '',
          error: 'Plain should not have been called',
        };
      }

      if (server === 'linear') {
        await bgBlocked;

        return {ok: true, text: JSON.stringify({issues: []})};
      }

      return origCall(server, tool, args);
    };

    const svc = new TodoService(ctx);
    await svc.open();

    // Start with Plain disabled so the background sync targets Linear only.
    await svc.updateSource({id: 'plain', enabled: false});
    const bgSync = svc.sync();
    await new Promise(resolve => setTimeout(resolve, 10));

    // Enable Plain during the background sync (queues an auto sync), then disable it before bg finishes.
    await svc.updateSource({id: 'plain', enabled: true});
    await svc.updateSource({id: 'plain', enabled: false});

    releaseBgSync!();
    await bgSync;
    await new Promise(resolve => setTimeout(resolve, 30));

    assert.equal(plainCalls, 0);
    const plainStatus = svc.snapshot().sources.find(s => s.id === 'plain');
    assert.equal(plainStatus?.config.enabled, false);
    assert.equal(plainStatus?.error, undefined);
  });
});
