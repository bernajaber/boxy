import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {AppContext} from '../src/app-context';
import {advanceLinearIssue} from '../src/issues/linear-progress';

const todo = {
  id: 'ENG-42',
  title: 'Fix',
  url: 'https://linear.app/org/issue/ENG-42',
  status: 'Todo',
  statusType: 'unstarted',
  relations: {blockedBy: []},
};

const progress = {...todo, status: 'In Progress', statusType: 'started'};
const workflow = [
  {name: 'Backlog', type: 'backlog'},
  {name: 'Todo', type: 'unstarted'},
  {name: 'In Progress', type: 'started'},
  {name: 'In Review', type: 'started'},
  {name: 'Blocked', type: 'unstarted'},
];

function fake(
  issue: unknown,
  options: {
    latest?: unknown;
    statuses?: unknown;
    blocker?: unknown;
    failSave?: boolean;
    offline?: boolean;
    server?: string;
  } = {},
) {
  const writes: unknown[] = [];
  const teams: unknown[] = [];
  let reads = 0;
  const expected = options.server ?? 'linear';
  const ctx = {
    ...(options.server && {todos: {linearServer: () => options.server}}),
    mcpService: {
      // Any other server name is not configured at all.
      server: (name: string) =>
        name === expected
          ? {state: options.offline ? 'needs-auth' : 'connected'}
          : undefined,
      async callToolRaw(
        server: string,
        tool: string,
        args: Record<string, unknown>,
      ) {
        assert.equal(server, expected);

        if (tool === 'list_issue_statuses') {
          teams.push(args.team);

          return {ok: true, text: JSON.stringify(options.statuses ?? workflow)};
        }

        if (tool === 'get_issue') {
          if (args.id !== todo.id)
            return {ok: true, structuredContent: options.blocker};
          assert.equal(args.includeRelations, true);

          return {
            ok: true,
            structuredContent: reads++ ? (options.latest ?? issue) : issue,
          };
        }

        writes.push({tool, args});

        return {ok: !options.failSave};
      },
    },
  } as unknown as Pick<AppContext, 'mcpService' | 'todos'>;

  return {
    writes,
    teams,
    run: (target: 'started' | 'review' | 'completed') =>
      advanceLinearIssue(ctx, todo.id, target),
  };
}

describe('advanceLinearIssue', () => {
  it('uses only the linked team workflow and writes only the approved state', async () => {
    for (const [issue, target, state] of [
      [todo, 'started', 'In Progress'],
      [
        {...todo, status: 'Backlog', statusType: 'backlog'},
        'started',
        'In Progress',
      ],
      [progress, 'review', 'In Review'],
      [progress, 'completed', 'Done'],
      [
        {...todo, status: 'In Review', statusType: 'started'},
        'completed',
        'Done',
      ],
    ] as const) {
      const mcp = fake(issue, {
        statuses: [...workflow, {name: 'Done', type: 'completed'}],
      });

      assert.equal(await mcp.run(target), true);
      assert.deepEqual(mcp.teams, ['ENG']);
      assert.deepEqual(mcp.writes, [
        {tool: 'save_issue', args: {id: todo.id, state}},
      ]);
    }
  });

  it('resolves Portuguese and custom workflows by status.type without English literals', async () => {
    const ptWorkflow = [
      {name: 'Backlog', type: 'backlog'},
      {name: 'A fazer', type: 'unstarted'},
      {name: 'Bloqueado', type: 'started'},
      {name: 'Em revisão', type: 'started'},
      {name: 'Em andamento', type: 'started'},
      {name: 'Concluído', type: 'completed'},
    ];

    for (const [issue, target, state] of [
      [
        {...todo, status: 'A fazer', statusType: 'unstarted'},
        'started',
        'Em andamento',
      ],
      [
        {...todo, status: 'Em andamento', statusType: 'started'},
        'review',
        'Em revisão',
      ],
      [
        {...todo, status: 'Em revisão', statusType: 'started'},
        'completed',
        'Concluído',
      ],
    ] as const) {
      const mcp = fake(issue, {statuses: ptWorkflow});
      assert.equal(await mcp.run(target), true);
      assert.deepEqual(mcp.writes, [
        {tool: 'save_issue', args: {id: todo.id, state}},
      ]);
    }

    // Localized blocked state must never be advanced.
    const blockedPt = fake(
      {...todo, status: 'Bloqueado', statusType: 'started'},
      {statuses: ptWorkflow},
    );

    assert.equal(await blockedPt.run('review'), false);
    assert.equal(await blockedPt.run('completed'), false);
    assert.deepEqual(blockedPt.writes, []);

    // Custom non-English/non-standard workflow names resolved via status.type.
    const customWorkflow = [
      {name: 'Queued', type: 'unstarted'},
      {name: 'Code Review', type: 'started'},
      {name: 'Building', type: 'started'},
      {name: 'Shipped', type: 'completed'},
    ];

    const startCustom = fake(
      {...todo, status: 'Queued', statusType: 'unstarted'},
      {statuses: customWorkflow},
    );

    assert.equal(await startCustom.run('started'), true);
    assert.deepEqual(startCustom.writes, [
      {tool: 'save_issue', args: {id: todo.id, state: 'Building'}},
    ]);

    const reviewCustom = fake(
      {...todo, status: 'Building', statusType: 'started'},
      {statuses: customWorkflow},
    );

    assert.equal(await reviewCustom.run('review'), true);
    assert.deepEqual(reviewCustom.writes, [
      {tool: 'save_issue', args: {id: todo.id, state: 'Code Review'}},
    ]);

    const doneCustom = fake(
      {...todo, status: 'Code Review', statusType: 'started'},
      {statuses: customWorkflow},
    );

    assert.equal(await doneCustom.run('completed'), true);
    assert.deepEqual(doneCustom.writes, [
      {tool: 'save_issue', args: {id: todo.id, state: 'Shipped'}},
    ]);
  });

  it('rejects a canceled blocker as a dead-blocker (E1)', async () => {
    const mcp = fake(
      {...todo, relations: {blockedBy: ['ENG-2']}},
      {
        blocker: {
          ...todo,
          id: 'ENG-2',
          status: 'Canceled',
          statusType: 'canceled',
        },
      },
    );

    assert.equal(await mcp.run('started'), false);
    assert.deepEqual(mcp.writes, []);
  });

  it('rejects moved, ambiguous, closed, archived, blocked and manually changed issues', async () => {
    for (const patch of [
      {id: 'ENG-1'},
      {identifier: 'OPS-1'},
      {team: {key: 'OPS'}},
      {statusType: undefined},
      {statusType: 'completed'},
      {state: {name: 'Todo', type: 'unstarted'}, statusType: 'completed'},
      {completedAt: 'today'},
      {canceledAt: 'today'},
      {archivedAt: 'today'},
      {startedAt: 'yesterday'},
      {status: 'Blocked'},
      {relations: {}},
      {relations: {blockedBy: ['ENG-2']}},
    ]) {
      const mcp = fake({...todo, ...patch});
      assert.equal(await mcp.run('started'), false);
      assert.deepEqual(mcp.writes, []);
    }

    for (const latest of [
      progress,
      {...todo, status: 'Backlog', statusType: 'backlog'},
      {...todo, updatedAt: 'now'},
    ]) {
      const mcp = fake(todo, {latest});
      assert.equal(await mcp.run('started'), false);
      assert.deepEqual(mcp.writes, []);
    }
  });

  it('allows a verified closed blocker', async () => {
    const mcp = fake(
      {...todo, relations: {blockedBy: ['ENG-2']}},
      {blocker: {...todo, id: 'ENG-2', statusType: 'completed'}},
    );

    assert.equal(await mcp.run('started'), true);
  });

  it('never guesses review from another started state or an ambiguous team workflow', async () => {
    for (const mcp of [
      fake(todo),
      fake({...progress, status: 'Testing'}),
      fake(progress, {statuses: workflow.slice(0, 3)}),
      fake(progress, {
        statuses: [...workflow, {name: 'IN REVIEW', type: 'started'}],
      }),
      fake(progress, {
        statuses: [
          ...workflow.slice(0, 3),
          {name: 'In Review', type: 'completed'},
        ],
      }),
    ]) {
      assert.equal(await mcp.run('review'), false);
      assert.deepEqual(mcp.writes, []);
    }
  });

  it('checks and writes through the configured Linear server', async () => {
    const mcp = fake(todo, {server: 'linear-work'});
    assert.equal(await mcp.run('started'), true);
    assert.equal(mcp.writes.length, 1);
  });

  it('reports false when disconnected or the save fails', async () => {
    const offline = fake(todo, {offline: true});
    assert.equal(await offline.run('started'), false);
    assert.deepEqual(offline.teams, []);
    assert.equal(await fake(todo, {failSave: true}).run('started'), false);
  });
});
