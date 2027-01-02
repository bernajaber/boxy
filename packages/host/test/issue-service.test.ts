import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ThreadIssueLink} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../src/app-context';
import {memoryStorage} from '../src/data/memory-storage';
import {
  fetchLinearSnapshot,
  validateProjectTicket,
  issueService,
  linksFromSnapshot,
  planFromSnapshot,
  snapshotComplete,
  parseIssue,
  parseStatuses,
  ticketPlan,
} from '../src/issues/issue-service';
import {createLinearCache} from '../src/issues/linear-cache';

interface FakeThread {
  id: string;
  workspaceId: string;
  worktreeId: string | null;
  placement: 'local' | 'cloud';
  issue?: ThreadIssueLink;
}

// Shapes as the live Linear MCP server gives them.
const ISSUE = {
  id: 'CET-1296',
  title: 'Tool node step',
  url: 'https://linear.app/n8n/issue/CET-1296/tool-node-step',
  status: 'In Progress',
  statusType: 'started',
  team: 'Core Execution',
  teamId: 't1',
  assignee: 'Florian Gößler',
  priority: {value: 2, name: 'High'},
  labels: ['backend'],
  description: 'Steps for the tool node.',
  attachments: [{title: 'PR #1', url: 'https://github.com/o/r/pull/1'}],
};

const STATUSES = [
  {id: 's1', type: 'started', name: 'Blocked'},
  {id: 's2', type: 'started', name: 'Review'},
  {id: 's3', type: 'started', name: 'In Progress'},
  {id: 's4', type: 'unstarted', name: 'Todo'},
];

function setup(
  opts: {
    connected?: boolean;
    linked?: string[];
    firstPage?: (typeof ISSUE)[];
    details?: Record<string, Record<string, unknown>>;
    state?: string;
    onPeek?: (id: string) => void;
    getIssue?: (
      id: string,
    ) => {ok: boolean; text: string; error?: string} | undefined;
    now?: () => number;
  } = {},
) {
  const connected = opts.connected ?? true;
  const calls: {tool: string; args: Record<string, unknown>}[] = [];
  let broadcasts = 0;
  const threads: FakeThread[] = [];
  const firstMessages = new Map<string, string>();
  let reads = 0;

  const project = {
    id: 'p1',
    groups: opts.linked && [
      {
        id: 'release',
        description: 'Goal',
        issueIds: opts.linked,
        linearProjectIds: ['P-ENG-1'],
        linearInitiativeIds: [] as string[],
      },
    ],
    sources: [],
    worktrees: [
      {
        id: 'w1',
        repos: [
          {
            name: 'r',
            path: '/tmp/w1',
            repoRoot: '/tmp/r',
            branch: 'flo/cet-1296-tool-node-step',
            baseBranch: 'main',
          },
        ],
        createdAt: 0,
      },
    ],
  };

  const ctx = {
    store: {
      workspace: (id: string) => (id === project.id ? project : undefined),
      get threads() {
        return threads;
      },
      thread: (id: string) => threads.find(t => t.id === id),
      updateThread(id: string, patch: Partial<FakeThread>) {
        Object.assign(threads.find(t => t.id === id) ?? {}, patch);
      },
    },
    threads: {
      async peekEvents(id: string) {
        reads++;
        opts.onPeek?.(id);
        const text = firstMessages.get(id);

        return text === undefined ? [] : [{type: 'turn.started', text}];
      },
    },
    mcpService: {
      server: (name: string) =>
        connected && name === 'linear'
          ? {
              name,
              state: opts.state ?? 'connected',
              signedIn: true,
              tools: [],
            }
          : undefined,
      async callToolRaw(
        _server: string,
        tool: string,
        args: Record<string, unknown>,
      ) {
        calls.push({tool, args});
        const linked = {id: 'P-ENG-1', name: 'Release'};
        if (tool === 'list_projects')
          return {ok: true, text: JSON.stringify({projects: [linked]})};
        if (tool === 'get_project' && args.query === linked.id)
          return {
            ok: true,
            text: JSON.stringify({
              ...linked,
              description: 'Ship the tool node.',
            }),
          };

        if (tool === 'get_issue' && args.includeRelations && opts.details) {
          const id = String(args.id);
          const detail = opts.details[id];
          if (!detail) return {ok: false, text: '', error: 'Missing'};

          return {
            ok: true,
            text: JSON.stringify({
              ...ISSUE,
              id,
              status: 'Todo',
              statusType: 'unstarted',
              relations: {blockedBy: []},
              ...detail,
            }),
          };
        }

        if (tool === 'list_issues')
          return {
            ok: true,
            text: JSON.stringify(
              args.cursor === 'next'
                ? {issues: [{...ISSUE, id: 'CET-2'}]}
                : {
                    issues: opts.firstPage ?? [ISSUE],
                    hasNextPage: true,
                    cursor: 'next',
                  },
            ),
          };
        if (tool === 'get_user')
          return {
            ok: true,
            text: JSON.stringify({
              teams: [{id: 't1', name: 'Core', key: 'CET'}],
            }),
          };

        if (tool === 'get_issue') {
          const custom = opts.getIssue?.(String(args.id ?? ''));
          if (custom) return custom;
        }

        if (tool === 'get_issue' && args.id === 'CET-1296')
          return {ok: true, text: JSON.stringify(ISSUE)};
        // An issue moved to another team: its old ID still finds it.
        if (tool === 'get_issue' && args.id === 'CET-12')
          return {
            ok: true,
            text: JSON.stringify({...ISSUE, id: 'ENG-40', team: 'Engine'}),
          };
        if (tool === 'list_issue_statuses')
          return {ok: true, text: JSON.stringify(STATUSES)};

        return {ok: false, text: '', error: 'Not found'};
      },
    },
    todos: {linearServer: () => 'linear'},
    broadcastWorkspace() {
      broadcasts++;
    },
  } as unknown as AppContext;

  const thread = (t: Partial<FakeThread> & {id: string}) => {
    const made: FakeThread = {
      workspaceId: 'p1',
      worktreeId: null,
      placement: 'local',
      ...t,
    };

    threads.push(made);

    return made;
  };

  return {
    service: issueService(ctx, opts.now),
    project,
    ctx,
    calls,
    thread,
    firstMessages,
    broadcasts: () => broadcasts,
    reads: () => reads,
  };
}

describe('issue service', () => {
  it('searches issues and projects even with an empty group query', async () => {
    for (const query of ['', 'Release']) {
      const {service, calls} = setup();
      const result = await service.groupLinearIssues('p1', {query});
      assert.deepEqual(result.projects, [{id: 'P-ENG-1', name: 'Release'}]);
      assert.deepEqual(
        result.issues.map(i => i.id),
        ['CET-1296'],
      );

      assert.deepEqual(
        calls.map(c => c.tool),
        ['list_issues', 'list_projects'],
      );

      assert.ok(calls.every(c => c.args.query === (query || undefined)));
    }
  });

  it('reads all project pages and deduplicates directly linked issues without writing', async () => {
    const {service, calls, broadcasts} = setup();
    const result = await service.groupLinearIssues('p1', {
      issueIds: ['CET-1296', 'CET-1296'],
      linearProjectIds: ['P-ENG-1'],
    });

    assert.deepEqual(result.projects, [
      {id: 'P-ENG-1', name: 'Release', issueIds: ['CET-1296', 'CET-2']},
    ]);

    assert.deepEqual(
      result.issues.map(i => i.id),
      ['CET-1296', 'CET-2'],
    );

    assert.deepEqual(
      calls.map(c => c.tool),
      ['get_issue', 'get_project', 'list_issues', 'list_issues'],
    );

    assert.equal(calls[2]?.args.project, 'P-ENG-1');
    assert.equal(broadcasts(), 0);
  });

  it('searches and resolves Linear initiatives into their projects and issues', async () => {
    const {ctx, service} = setup();
    const baseServer = ctx.mcpService!.server('linear');
    ctx.mcpService!.server = (name: string) =>
      name === 'linear'
        ? {
            ...baseServer!,
            tools: [
              {name: 'list_issues'},
              {name: 'list_projects'},
              {name: 'list_initiatives'},
              {name: 'get_initiative'},
              {name: 'get_project'},
            ] as unknown as NonNullable<typeof baseServer>['tools'],
          }
        : undefined;

    ctx.mcpService!.callToolRaw = async (_server, tool, args) => {
      if (tool === 'list_initiatives') {
        return {
          ok: true,
          text: JSON.stringify({
            initiatives: [
              {id: 'INIT-1', name: 'Core Platform', summary: 'Q1 work'},
            ],
          }),
        };
      }

      if (tool === 'get_initiative' && args.query === 'INIT-1') {
        return {
          ok: true,
          text: JSON.stringify({
            id: 'INIT-1',
            name: 'Core Platform',
            summary: 'Q1 work',
          }),
        };
      }

      if (tool === 'list_projects') {
        return {
          ok: true,
          text: JSON.stringify({projects: [{id: 'P-ENG-1', name: 'Release'}]}),
        };
      }

      if (tool === 'get_project' && args.query === 'P-ENG-1') {
        return {
          ok: true,
          text: JSON.stringify({id: 'P-ENG-1', name: 'Release'}),
        };
      }

      if (tool === 'list_issues') {
        return {ok: true, text: JSON.stringify({issues: [ISSUE]})};
      }

      return {ok: false, text: '', error: `Unexpected ${tool}`};
    };

    const searched = await service.groupLinearIssues('p1', {query: 'Core'});
    assert.deepEqual(searched.initiatives, [
      {id: 'INIT-1', name: 'Core Platform', summary: 'Q1 work'},
    ]);

    const resolved = await service.groupLinearIssues('p1', {
      linearInitiativeIds: ['INIT-1'],
    });

    assert.deepEqual(resolved.initiatives, [
      {
        id: 'INIT-1',
        name: 'Core Platform',
        summary: 'Q1 work',
        projectIds: ['P-ENG-1'],
      },
    ]);

    assert.deepEqual(resolved.projects, [
      {
        id: 'P-ENG-1',
        name: 'Release',
        initiativeId: 'INIT-1',
        issueIds: ['CET-1296'],
      },
    ]);

    assert.deepEqual(
      resolved.issues.map(i => i.id),
      ['CET-1296'],
    );
  });

  it('reports missing connections and failed group reads', async () => {
    await assert.rejects(
      setup({connected: false}).service.groupLinearIssues('p1', {query: ''}),
      /Connect to Linear/,
    );

    await assert.rejects(
      setup().service.groupLinearIssues('p1', {issueIds: ['CET-1']}),
      /Linear.*Not found/,
    );
  });

  it("links a worktree's thread from its branch and reads the issue and its team's statuses", async () => {
    const {service, thread, broadcasts} = setup();
    const t = thread({id: 't1', worktreeId: 'w1'});

    const result = await service.getWorkspaceIssues('p1');

    assert.deepEqual(t.issue, {id: 'CET-1296', source: 'branch'});
    assert.equal(broadcasts(), 1);
    assert.equal(result.connected, true);
    assert.deepEqual(result.issues['CET-1296']?.status, {
      name: 'In Progress',
      type: 'started',
    });

    assert.deepEqual(
      result.statuses.CET?.map(s => s.name),
      ['In Progress', 'Review', 'Blocked', 'Todo'],
    );

    // Nothing changes the second time, so nothing is broadcast.
    await service.getWorkspaceIssues('p1');
    assert.equal(broadcasts(), 1);
  });

  it('links from the first message, reading each thread only once', async () => {
    const {service, thread, firstMessages, reads} = setup();
    const t = thread({id: 't1'});
    thread({id: 't2'});
    firstMessages.set('t1', 'Fix UTF-8 handling, see cet-1296');
    firstMessages.set('t2', 'Nothing to link here');

    await service.getWorkspaceIssues('p1');
    assert.deepEqual(t.issue, {id: 'CET-1296', source: 'message'});
    assert.equal(reads(), 2);

    await service.getWorkspaceIssues('p1');
    assert.equal(reads(), 2);
  });

  it("doesn't overwrite a link the user set, or link one they unlinked", async () => {
    const {service, thread, broadcasts} = setup();
    const set = thread({
      id: 't1',
      worktreeId: 'w1',
      issue: {id: 'CET-7', source: 'user'},
    });

    const unlinked = thread({
      id: 't2',
      worktreeId: 'w1',
      issue: {id: null, source: 'user'},
    });

    const result = await service.getWorkspaceIssues('p1');

    assert.deepEqual(set.issue, {id: 'CET-7', source: 'user'});
    assert.deepEqual(unlinked.issue, {id: null, source: 'user'});
    assert.equal(broadcasts(), 0);
    // CET-7 isn't found, so it's left out rather than failing the call.
    assert.deepEqual(result.issues, {});
  });

  it('keeps an unlink the user makes while the sources are being read', async () => {
    const late: {unlink?: () => void} = {};
    const s = setup({onPeek: () => late.unlink?.()});
    late.unlink = () => s.service.setThreadIssue('t1', null);
    const t = s.thread({id: 't1'});
    s.firstMessages.set('t1', 'see CET-1296');

    await s.service.getWorkspaceIssues('p1');

    assert.deepEqual(t.issue, {id: null, source: 'user'});
  });

  it('keys an issue moved to another team by the ID it was linked as', async () => {
    const {service, thread} = setup();
    thread({id: 't1', issue: {id: 'CET-12', source: 'user'}});

    const result = await service.getWorkspaceIssues('p1');

    assert.equal(result.issues['CET-12']?.id, 'ENG-40');
    assert.equal(result.issues['ENG-40'], undefined);
  });

  it("reads an included issue no live thread links to, like an archived thread's", async () => {
    const {service} = setup();

    const result = await service.getWorkspaceIssues('p1', 'local', [
      'cet-1296',
    ]);

    assert.equal(result.issues['CET-1296']?.title, 'Tool node step');
  });

  it("doesn't call a Linear server that is in error", async () => {
    const {service, calls} = setup({state: 'error'});

    assert.equal((await service.getWorkspaceIssues('p1')).connected, false);
    assert.equal(calls.length, 0);
  });

  it('gives connected: false and changes nothing when Linear is not connected', async () => {
    const {service, thread, calls} = setup({connected: false});
    const t = thread({id: 't1', worktreeId: 'w1'});

    assert.deepEqual(await service.getWorkspaceIssues('p1'), {
      issues: {},
      statuses: {},
      connected: false,
    });

    assert.equal(t.issue, undefined);
    assert.equal(calls.length, 0);
  });

  it('skips non-existent candidates and caches not-found results', async () => {
    const {service, thread, firstMessages, calls, broadcasts} = setup();
    const dead = thread({id: 't1'});
    const mixed = thread({id: 't2'});
    firstMessages.set('t1', 'Deploy to cet-515720');
    firstMessages.set('t2', 'Deploy to cet-515720 then fix cet-1296');

    await service.getWorkspaceIssues('p1');

    assert.equal(dead.issue, undefined);
    assert.deepEqual(mixed.issue, {id: 'CET-1296', source: 'message'});
    assert.equal(broadcasts(), 1);

    const missingCalls = () =>
      calls.filter(c => c.tool === 'get_issue' && c.args.id === 'CET-515720')
        .length;

    assert.equal(missingCalls(), 1);

    // Second poll reuses the cached miss instead of querying Linear again.
    await service.getWorkspaceIssues('p1');
    assert.equal(missingCalls(), 1);
  });

  it('clears stale auto-detected links when Linear confirms not found, but keeps user and start links', async () => {
    const {service, thread, broadcasts} = setup();
    const stale = thread({
      id: 't1',
      issue: {id: 'CET-515720', source: 'message'},
    });

    const started = thread({
      id: 't2',
      issue: {id: 'CET-515720', source: 'start'},
    });

    const manual = thread({
      id: 't3',
      issue: {id: 'CET-515720', source: 'user'},
    });

    await service.getWorkspaceIssues('p1');

    assert.equal(stale.issue, undefined);
    assert.deepEqual(started.issue, {id: 'CET-515720', source: 'start'});
    assert.deepEqual(manual.issue, {id: 'CET-515720', source: 'user'});
    assert.equal(broadcasts(), 1);
  });

  it('keeps an existing auto-detected link on transient Linear errors and retries later', async () => {
    let fail = true;
    const {service, thread, broadcasts, calls} = setup({
      getIssue: id =>
        fail && id === 'CET-1296'
          ? {ok: false, text: '', error: 'Request timed out'}
          : undefined,
    });

    const t = thread({
      id: 't1',
      issue: {id: 'CET-1296', source: 'message'},
    });

    const first = await service.getWorkspaceIssues('p1');
    assert.deepEqual(t.issue, {id: 'CET-1296', source: 'message'});
    assert.equal(broadcasts(), 0);
    assert.equal(first.issues['CET-1296'], undefined);
    const callsAfterFirst = calls.filter(
      c => c.tool === 'get_issue' && c.args.id === 'CET-1296',
    ).length;

    fail = false;
    const second = await service.getWorkspaceIssues('p1');
    assert.deepEqual(t.issue, {id: 'CET-1296', source: 'message'});
    assert.equal(second.issues['CET-1296']?.title, 'Tool node step');
    assert.equal(
      calls.filter(c => c.tool === 'get_issue' && c.args.id === 'CET-1296')
        .length,
      callsAfterFirst + 1,
    );
  });

  it('sets and unlinks by hand, refusing what is not an issue', () => {
    const {service, thread, broadcasts} = setup();
    const t = thread({id: 't1'});

    service.setThreadIssue('t1', 'https://linear.app/n8n/issue/CET-5/x');
    assert.deepEqual(t.issue, {
      id: 'CET-5',
      source: 'user',
      provider: 'linear',
    });

    service.setThreadIssue('t1', null);
    assert.deepEqual(t.issue, {id: null, source: 'user'});
    assert.throws(() => service.setThreadIssue('t1', 'not an issue'));
    assert.equal(broadcasts(), 2);
  });
});

describe('project Linear cache', () => {
  function fixture() {
    let account = 'one';
    let time = 1000;
    let online = true;
    const details: Record<string, Record<string, unknown>> = {
      'CET-1296': {},
      'CET-2': {},
      'CET-3': {},
    };

    const {ctx, calls, project, thread} = setup({linked: ['CET-3'], details});
    const events: string[] = [];
    Object.assign(ctx, {
      storage: memoryStorage(),
      events: {push: (name: string) => events.push(name)},
    });

    Object.assign(ctx.mcpService!, {
      cacheAccount: () => account,
      server: () => ({state: online ? 'connected' : 'error'}),
    });

    const open = (load = fetchLinearSnapshot) =>
      createLinearCache(ctx, load, () => time);

    return {
      open,
      calls,
      details,
      ctx,
      events,
      project,
      thread,
      expire: () => {
        time += 300000;
      },
      offline: () => {
        online = false;
      },
      switchAccount: () => {
        account = 'two';
      },
    };
  }

  it('shares concurrent reads and persists snapshots, but recalculates local work and validates start live', async () => {
    const {open, calls, details, ctx, thread} = fixture();
    const read = open();
    const [first, second] = await Promise.all([
      read('p1', 'release'),
      read('p1', 'release'),
    ]);

    assert.deepEqual(first, second);
    assert.equal(calls.filter(c => c.tool === 'get_project').length, 1);
    const n = calls.length;
    const restarted = open();
    thread({id: 't2', issue: {id: 'CET-2', source: 'user'}});
    const restored = await restarted('p1', 'release');
    assert.equal(restored.links.issues.length, 3);
    assert.equal(
      restored.plan.tickets.find(t => t.issue.id === 'CET-2')?.state,
      'ready',
    );

    assert.equal(calls.length, n);
    const approved = await ticketPlan(ctx, 'p1', 'release', ['CET-3']);
    assert.deepEqual(
      approved.tickets,
      restored.plan.tickets.filter(t => t.issue.id === 'CET-3'),
    );

    assert.deepEqual(
      calls
        .slice(n)
        .filter(c => c.tool === 'get_issue')
        .map(c => c.args.id),
      ['CET-3'],
    );

    details['CET-3'] = {statusType: 'completed'};
    await assert.rejects(
      validateProjectTicket(ctx, 'p1', 'release', 'CET-3'),
      /not ready/,
    );

    assert.ok(calls.length > n);
    const latest = await restarted('p1', 'release', 'refresh');
    assert.equal(
      latest.plan.tickets.find(t => t.issue.id === 'CET-3')?.state,
      'done',
    );
  });

  it('serves stale results immediately, publishes one refresh and retains the last good snapshot on failure', async () => {
    const {open, expire, details, events, offline, calls} = fixture();
    const read = open();
    await read('p1', 'release');
    expire();
    details['CET-3'] = {title: 'Latest'};
    const stale = await read('p1', 'release');
    assert.equal(stale.refreshing, true);
    assert.notEqual(
      stale.links.issues.find(t => t.id === 'CET-3')?.title,
      'Latest',
    );

    await new Promise(r => setImmediate(r));
    assert.deepEqual(events, ['projectLinearChanged']);
    const n = calls.length;
    const next = await read('p1', 'release', 'cached');
    assert.equal(
      next.links.issues.find(t => t.id === 'CET-3')?.title,
      'Latest',
    );

    assert.equal(calls.length, n);
    offline();
    const saved = await read('p1', 'release', 'refresh');
    assert.match(saved.warning ?? '', /saved tickets/);
    assert.deepEqual(saved.links, next.links);
    const restored = await open()('p1', 'release');
    assert.deepEqual(restored.links, next.links);
    assert.match(restored.warning ?? '', /saved tickets/);
  });

  it('saves a partly read snapshot with its warning instead of freezing the last good one', async () => {
    const {open, expire, details, calls} = fixture();
    const read = open();
    await read('p1', 'release');
    delete details['CET-3'];
    details['CET-2'] = {title: 'Latest'};
    const title = (view: Awaited<ReturnType<typeof read>>) =>
      view.links.issues.find(t => t.id === 'CET-2')?.title;

    const partial = await read('p1', 'release', 'refresh');
    assert.equal(title(partial), 'Latest');
    assert.equal(partial.warning, 'Could not read details for CET-3.');
    const n = calls.length;
    const restored = await open()('p1', 'release');
    assert.equal(title(restored), 'Latest');
    assert.equal(restored.warning, 'Could not read details for CET-3.');
    assert.equal(calls.length, n);

    details['CET-3'] = {};
    expire();
    assert.equal((await read('p1', 'release')).refreshing, true);
    await new Promise(r => setImmediate(r));
    const healed = await read('p1', 'release', 'cached');
    assert.equal(healed.warning, undefined);
    assert.equal(healed.links.issues.length, 3);
  });

  it('keeps the tickets of a project whose listing failed, but not of one that is now empty', async () => {
    const {open, ctx} = fixture();
    const group = ctx.store.workspace('p1')?.groups?.[0];
    const mcp = ctx.mcpService;
    assert.ok(group && mcp);
    group.issueIds = [];
    const call = mcp.callToolRaw.bind(mcp);
    let listing: 'live' | 'failed' | 'empty' = 'live';

    mcp.callToolRaw = async (server, tool, args) => {
      if (tool !== 'list_issues' || listing === 'live')
        return call(server, tool, args);

      return listing === 'failed'
        ? {ok: false, text: '', error: 'Rate limited'}
        : {ok: true, text: JSON.stringify({issues: []})};
    };

    const read = open();
    const good = await read('p1', 'release');
    assert.equal(good.plan.tickets.length, 2);

    listing = 'failed';
    const kept = await read('p1', 'release', 'refresh');
    assert.deepEqual(kept.links, good.links);
    assert.deepEqual(kept.plan.tickets, good.plan.tickets);
    assert.equal(kept.warning, 'Could not list issues for P-ENG-1.');
    const restored = await open()('p1', 'release');
    assert.deepEqual(restored.links, good.links);
    assert.equal(restored.warning, kept.warning);

    listing = 'empty';
    const emptied = await read('p1', 'release', 'refresh');
    assert.deepEqual(emptied.links.projects[0]?.issueIds, []);
    assert.deepEqual(emptied.links.issues, []);
    assert.equal(emptied.warning, undefined);
  });

  it('keeps the row and tickets of a linked project that could not be read while another one loads', async () => {
    const {open, ctx} = fixture();
    const group = ctx.store.workspace('p1')?.groups?.[0];
    const mcp = ctx.mcpService;
    assert.ok(group && mcp);
    group.issueIds = [];
    group.linearProjectIds = ['P-A', 'P-B'];
    const call = mcp.callToolRaw.bind(mcp);
    const broken = new Set<string>();
    let listedA = ['CET-1296', 'CET-2'];

    mcp.callToolRaw = async (server, tool, args) => {
      const id = String(args.query ?? args.project);
      if (id === 'P-A' && broken.has(tool))
        return {ok: false, text: '', error: 'Rate limited'};
      if (tool === 'get_project')
        return {
          ok: true,
          text: JSON.stringify({id, name: id, description: 'Goal of ' + id}),
        };
      if (tool !== 'list_issues') return call(server, tool, args);
      const issues = (id === 'P-A' ? listedA : ['CET-3']).map(i => ({
        ...ISSUE,
        id: i,
      }));

      return {ok: true, text: JSON.stringify({issues})};
    };

    const read = open();
    const good = await read('p1', 'release');
    assert.deepEqual(
      good.links.projects.map(p => [p.id, p.issueIds]),
      [
        ['P-A', ['CET-1296', 'CET-2']],
        ['P-B', ['CET-3']],
      ],
    );

    // Neither the project nor its tickets can be read.
    broken.add('get_project').add('list_issues');
    const kept = await read('p1', 'release', 'refresh');
    assert.deepEqual(kept.links, good.links);
    assert.deepEqual(kept.plan.projects, good.plan.projects);
    assert.deepEqual(kept.plan.tickets, good.plan.tickets);
    assert.equal(kept.warning, 'Could not read Linear project P-A.');
    const restored = await open()('p1', 'release');
    assert.deepEqual(restored.links, good.links);
    assert.equal(restored.warning, kept.warning);

    // Only the project fails: its row is the saved one, its tickets the live ones.
    broken.delete('list_issues');
    listedA = ['CET-1296'];
    const relisted = await read('p1', 'release', 'refresh');
    assert.deepEqual(relisted.links.projects, [
      {id: 'P-A', name: 'P-A', issueIds: ['CET-1296']},
      {id: 'P-B', name: 'P-B', issueIds: ['CET-3']},
    ]);

    assert.deepEqual(relisted.plan.projects, good.plan.projects);
    assert.deepEqual(
      relisted.links.issues.map(i => i.id),
      ['CET-1296', 'CET-3'],
    );

    assert.equal(relisted.warning, 'Could not read Linear project P-A.');

    // Only the listing fails.
    broken.clear();
    broken.add('list_issues');
    const unlisted = await read('p1', 'release', 'refresh');
    assert.deepEqual(unlisted.links, relisted.links);
    assert.equal(unlisted.warning, 'Could not list issues for P-A.');

    // A project the user unlinked is gone, whatever was saved for it.
    broken.add('get_project');
    group.linearProjectIds = ['P-B'];
    const unlinked = await read('p1', 'release', 'refresh');
    assert.deepEqual(
      unlinked.links.projects.map(p => p.id),
      ['P-B'],
    );

    assert.deepEqual(
      unlinked.links.issues.map(i => i.id),
      ['CET-3'],
    );

    assert.equal(unlinked.warning, undefined);
  });

  it('starts a new fetch for an explicit refresh instead of joining one already running', async () => {
    const {open, expire, details} = fixture();
    let hold: Promise<void> | undefined;

    let fetched = () => {};

    const read = open(async (...args) => {
      const snapshot = await fetchLinearSnapshot(...args);
      fetched();
      await hold;

      return snapshot;
    });

    await read('p1', 'release');
    expire();

    let release = () => {};

    hold = new Promise(r => (release = r));
    const reading = new Promise<void>(r => (fetched = r));
    await read('p1', 'release');
    await reading;
    hold = undefined;
    details['CET-3'] = {statusType: 'completed'};
    const refreshed = read('p1', 'release', 'refresh');
    release();
    const state = (view: Awaited<typeof refreshed>) =>
      view.plan.tickets.find(t => t.issue.id === 'CET-3')?.state;

    assert.equal(state(await refreshed), 'done');
    assert.equal(state(await read('p1', 'release', 'cached')), 'done');
  });

  it('never serves previous links or a different Linear account from the saved copy', async () => {
    const {open, project, offline, switchAccount} = fixture();
    const read = open();
    await read('p1', 'release');
    offline();
    const group = project.groups?.[0];
    assert.ok(group);
    group.issueIds = [];
    assert.equal((await read('p1', 'release')).links.issues.length, 0);
    group.issueIds = ['CET-3'];
    switchAccount();
    assert.equal((await open()('p1', 'release')).links.issues.length, 0);
  });
});

describe('ticket plan', () => {
  it('limits scope to linked tickets, orders prerequisites and takes In progress from Linear only', async () => {
    const details = {
      'CET-1296': {}, // Existing branch in another group.
      'CET-2': {priority: 4},
      'CET-3': {priority: 1, relations: {blockedBy: [{id: 'CET-4'}]}},
      'CET-4': {relations: {blockedBy: [{id: 'CET-2'}]}},
      'CET-5': {relations: {blockedBy: [{id: 'EXT-1'}]}, description: 'First'},
      'EXT-1': {statusType: 'completed'},
      'CET-6': {},
      'CET-7': {statusType: 'started'},
    };

    const {ctx, thread} = setup({
      linked: ['CET-3', 'CET-4', 'CET-5', 'CET-6', 'CET-7', 'CET-2'],
      details,
    });

    thread({id: 't1', issue: {id: 'CET-6', source: 'user'}});
    assert.deepEqual((await ticketPlan(ctx, 'p1', 'default')).tickets, []);
    await assert.rejects(ticketPlan(ctx, 'p1', 'missing'));
    const plan = () => ticketPlan(ctx, 'p1', 'release');
    const {projects, tickets} = await plan();
    assert.equal(projects[0]?.description, 'Ship the tool node.');
    assert.deepEqual(
      tickets.map(t => [t.issue.id, t.state]),
      [
        ['CET-1296', 'ready'],
        ['CET-5', 'ready'],
        ['CET-6', 'ready'],
        ['CET-2', 'ready'],
        ['CET-7', 'active'],
        ['CET-4', 'blocked'],
        ['CET-3', 'blocked'],
      ],
    );

    assert.equal(new Set(tickets.map(t => t.branch)).size, tickets.length);
    const five = (list: typeof tickets) =>
      list.find(t => t.issue.id === 'CET-5')?.revision;

    const revision = async () => five((await plan()).tickets);
    assert.equal(await revision(), five(tickets));
    details['CET-5'].description = 'Updated';
    const changed = await revision();
    assert.notEqual(changed, five(tickets));
    details['CET-5'].relations.blockedBy = [];
    assert.notEqual(await revision(), changed);
  });

  it('rechecks local work and goals on a JSON cache hit, but always revalidates launch dependencies', async () => {
    const details = {
      'CET-12': {
        id: 'ENG-40',
        metadata: 'secret',
        relations: {blockedBy: [{id: 'EXT-1', notes: 'secret'}]},
      },
      'EXT-1': {statusType: 'completed'},
      'CET-1296': {},
      'CET-2': {},
    };

    const {ctx, calls, project, thread} = setup({linked: ['CET-12'], details});
    const json = JSON.stringify(
      await fetchLinearSnapshot(ctx, 'p1', 'release'),
    );

    assert.ok(!json.includes('secret'));
    const snapshot = JSON.parse(json);
    const projectPlan = () => planFromSnapshot(ctx, 'p1', 'release', snapshot);
    const fresh = () => ticketPlan(ctx, 'p1', 'release');
    const before = await fresh();
    assert.deepEqual(projectPlan(), before);
    assert.ok(
      before.tickets.every(
        t => t.branch === 'boxy/' + t.issue.id.toLowerCase(),
      ),
    );

    const count = calls.length;
    const group = project.groups?.[0];
    const repo = project.worktrees[0]?.repos[0];
    assert.ok(group && repo);
    group.description = 'Revised';
    assert.notEqual(
      projectPlan().tickets[0]?.revision,
      before.tickets[0]?.revision,
    );

    const linked = thread({id: 't1', issue: {id: 'CET-12', source: 'user'}});
    repo.branch = 'loop/cet-2';
    assert.deepEqual(
      projectPlan().tickets.map(t => [t.issue.id, t.state]),
      [
        ['CET-1296', 'ready'],
        ['CET-2', 'ready'],
        ['ENG-40', 'ready'],
      ],
    );

    assert.equal(calls.length, count);
    details['EXT-1'].statusType = 'unstarted';
    delete linked.issue;
    const changed = await fresh();
    assert.ok(calls.length > count);
    assert.equal(
      changed.tickets.find(t => t.issue.id === 'ENG-40')?.state,
      'blocked',
    );
  });

  it('verifies a direct link Linear moved to another team by the ID the plan shows', async () => {
    const {ctx} = setup({
      linked: ['CET-3', 'CET-12'],
      details: {
        'CET-12': {id: 'ENG-40'},
        'CET-3': {},
        'CET-1296': {},
        'CET-2': {},
      },
    });

    const shown = (await ticketPlan(ctx, 'p1', 'release')).tickets.find(
      t => t.issue.id === 'ENG-40',
    );

    assert.ok(shown);
    // The Linear tab finds the stored direct link through the alias.
    assert.deepEqual(
      linksFromSnapshot(await fetchLinearSnapshot(ctx, 'p1', 'release'))
        .aliases,
      [['CET-12', 'ENG-40']],
    );

    const start = (id: string) =>
      validateProjectTicket(ctx, 'p1', 'release', id);

    assert.equal((await start('ENG-40')).id, 'ENG-40');
    assert.deepEqual(
      (await ticketPlan(ctx, 'p1', 'release', ['ENG-40'])).tickets,
      [shown],
    );

    await assert.rejects(start('ENG-41'), /Could not verify/);
  });

  it('keeps all pages and direct issue details in links beyond the plan budget', async () => {
    const firstPage = Array.from({length: 50}, (_, i) => ({
      ...ISSUE,
      id: 'CET-' + (100 + i),
    }));

    const details = {
      ...Object.fromEntries(firstPage.map(i => [i.id, {title: 'Full detail'}])),
      'CET-2': {},
    };

    const {ctx} = setup({linked: ['CET-100', 'CET-100'], details, firstPage});
    const snapshot = await fetchLinearSnapshot(ctx, 'p1', 'release');
    assert.ok(snapshotComplete(snapshot));
    const links = linksFromSnapshot(snapshot);
    assert.equal(links.issues[0]?.title, 'Full detail');
    const ids = [...firstPage.map(i => i.id), 'CET-2'];
    assert.deepEqual(links.projects[0]?.issueIds, ids);
    assert.deepEqual(
      links.issues.map(i => i.id),
      ids,
    );

    assert.equal(
      planFromSnapshot(ctx, 'p1', 'release', snapshot).tickets.length,
      51,
    );
  });

  it('paginates initiatives, more than 8 projects, and more than 50 issues without truncating', async () => {
    const projectIds = Array.from({length: 10}, (_, i) => `P-INIT-${i + 1}`);
    const issueRows = Array.from({length: 55}, (_, i) => ({
      ...ISSUE,
      id: `CET-${200 + i}`,
    }));

    const {ctx, project} = setup({linked: []});
    const group = project.groups?.[0];
    assert.ok(group);
    group.linearProjectIds = [];
    group.linearInitiativeIds = ['INIT-1'];

    ctx.mcpService!.callToolRaw = async (_server, tool, args) => {
      if (tool === 'get_initiative' && args.query === 'INIT-1') {
        return {
          ok: true,
          text: JSON.stringify({
            id: 'INIT-1',
            name: 'Q1 Platform',
            summary: 'Platform roadmap',
          }),
        };
      }

      if (tool === 'list_projects' && args.initiative === 'INIT-1') {
        const page1 = projectIds.slice(0, 6).map(id => ({id, name: id}));
        const page2 = projectIds.slice(6).map(id => ({id, name: id}));

        return {
          ok: true,
          text: JSON.stringify(
            args.cursor === 'p2'
              ? {projects: page2, hasNextPage: false}
              : {projects: page1, hasNextPage: true, cursor: 'p2'},
          ),
        };
      }

      if (tool === 'get_project') {
        const id = String(args.query);

        return {ok: true, text: JSON.stringify({id, name: id})};
      }

      if (tool === 'list_issues') {
        const projIndex = projectIds.indexOf(String(args.project));
        const slice =
          projIndex === 0
            ? issueRows.slice(0, 46)
            : [issueRows[45 + projIndex]!];

        return {ok: true, text: JSON.stringify({issues: slice})};
      }

      if (tool === 'get_issue') {
        const id = String(args.id);

        return {
          ok: true,
          text: JSON.stringify({
            ...ISSUE,
            id,
            status: 'Todo',
            statusType: 'unstarted',
            relations: {blockedBy: []},
          }),
        };
      }

      return {ok: false, text: '', error: `Unexpected tool ${tool}`};
    };

    const snapshot = await fetchLinearSnapshot(ctx, 'p1', 'release');
    assert.equal(snapshotComplete(snapshot), true);
    assert.equal(snapshot.projects.length, 10);
    assert.equal(snapshot.initiatives?.length, 1);
    assert.equal(snapshot.initiatives?.[0]?.projectIds.length, 10);

    const plan = planFromSnapshot(ctx, 'p1', 'release', snapshot);
    assert.equal(plan.projects.length, 10);
    assert.equal(plan.tickets.length, 55);
    assert.deepEqual(plan.warnings, []);
  });

  it('marks tickets blocked by a canceled issue as blocked dead-blocker instead of ready (E1)', async () => {
    const {ctx} = setup({
      linked: ['CET-10'],
      details: {
        'CET-1296': {},
        'CET-2': {},
        'CET-10': {relations: {blockedBy: [{id: 'EXT-99'}]}},
        'EXT-99': {status: 'Canceled', statusType: 'canceled'},
      },
    });

    const plan = await ticketPlan(ctx, 'p1', 'release');
    const ticket = plan.tickets.find(t => t.issue.id === 'CET-10');
    assert.equal(ticket?.state, 'blocked');
    assert.match(ticket?.reason ?? '', /canceled.*EXT-99/i);
  });

  it('marks a transient blocker read failure incomplete until the next successful fetch', async () => {
    const details: Record<string, Record<string, unknown>> = {
      'CET-1296': {},
      'CET-2': {relations: {blockedBy: ['EXT-9']}},
    };

    const {ctx} = setup({linked: [], details});
    const fetch = () => fetchLinearSnapshot(ctx, 'p1', 'release');
    const partial = await fetch();
    assert.equal(snapshotComplete(partial), false);
    assert.ok(partial.warnings.includes('Could not verify blocker EXT-9.'));
    details['EXT-9'] = {statusType: 'completed'};
    assert.ok(snapshotComplete(await fetch()));
  });

  it('does not treat missing details, status or relations as proof of readiness', async () => {
    const {ctx} = setup({
      linked: ['CET-3', 'CET-4', 'CET-5'],
      details: {
        'CET-1296': {statusType: 'canceled'},
        'CET-3': {statusType: undefined},
        'CET-4': {relations: undefined},
        'CET-5': {relations: {blockedBy: [{id: 'EXT-9'}]}},
      },
    });

    const snapshot = await fetchLinearSnapshot(ctx, 'p1', 'release');
    assert.equal(snapshotComplete(snapshot), false);
    const {tickets, warnings} = planFromSnapshot(
      ctx,
      'p1',
      'release',
      snapshot,
    );

    assert.ok(warnings.length);
    assert.deepEqual(
      Object.fromEntries(tickets.map(t => [t.issue.id, t.state])),
      {
        'CET-1296': 'canceled',
        'CET-2': 'unknown',
        'CET-3': 'unknown',
        'CET-4': 'unknown',
        'CET-5': 'unknown',
      },
    );
  });
});

describe('parsing Linear', () => {
  it('reads get_issue as the live server gives it', () => {
    assert.deepEqual(parseIssue(ISSUE, 'CET-1296'), {
      id: 'CET-1296',
      provider: 'linear',
      title: 'Tool node step',
      url: 'https://linear.app/n8n/issue/CET-1296/tool-node-step',
      status: {name: 'In Progress', type: 'started'},
      team: {key: 'CET', name: 'Core Execution'},
      assignee: 'Florian Gößler',
      priority: 'High',
      labels: ['backend'],
      description: 'Steps for the tool node.',
      attachments: [{title: 'PR #1', url: 'https://github.com/o/r/pull/1'}],
    });
  });

  it("puts each type's statuses back in the team's order", () => {
    assert.deepEqual(parseStatuses(STATUSES), [
      {name: 'In Progress', type: 'started'},
      {name: 'Review', type: 'started'},
      {name: 'Blocked', type: 'started'},
      {name: 'Todo', type: 'unstarted'},
    ]);
  });
});
