import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {issueService} from '../src/issues/issue-service.js';
import {mapPlainThread, plainResolver} from '../src/link-previews/plain.js';
import type {ThreadMeta} from '../src/stores/workspace/types.js';
import type {StoredThreadMeta} from '../src/stores/workspace/types.js';
import {
  extractPlainRefs,
  parsePlainRef,
  parsePlainThreadRecord,
  TODO_ADAPTERS,
} from '../src/todos/adapters.js';
import {SOURCE_META} from '../src/todos/capabilities.js';

describe('Plain ref parsing & extraction', () => {
  it('parses Plain URLs, th_ IDs, and T-NNN short refs without inventing colliding T- keys', () => {
    assert.deepEqual(
      parsePlainRef(
        'https://app.plain.com/workspace/w_abc/thread/th_01JXYZ999',
      ),
      {id: 'th_01JXYZ999', key: 'th_01JXYZ999'},
    );

    assert.deepEqual(parsePlainRef('th_01JABC1234567890'), {
      id: 'th_01JABC1234567890',
      key: 'th_…7890',
    });

    assert.deepEqual(parsePlainRef('T-482'), {id: 'T-482', key: 'T-482'});
    assert.equal(parsePlainRef('ENG-412'), null);
  });

  it('extracts deduped Plain refs from mixed branch/message text', () => {
    const refs = extractPlainRefs(
      'Investigating ENG-412 from https://app.plain.com/workspace/w_1/thread/th_01JABC999 and T-482 (also th_01JABC999)',
    );

    assert.deepEqual(refs, [
      {id: 'th_01JABC999', key: 'th_01JABC999'},
      {id: 'T-482', key: 'T-482'},
    ]);
  });
});

describe('Plain adapter safety & parsing', () => {
  it('rejects error/empty payloads instead of fabricating fake threads', () => {
    assert.equal(
      parsePlainThreadRecord({error: 'Thread not found'}, 'th_1'),
      null,
    );

    assert.equal(parsePlainThreadRecord({thread: null}, 'th_1'), null);
    assert.equal(parsePlainThreadRecord({data: {thread: null}}, 'th_1'), null);
    assert.equal(parsePlainThreadRecord({}, 'th_1'), null);
  });

  it('unwraps data.thread, extracts labelType.name labels, and parses updatedAt', () => {
    const rec = parsePlainThreadRecord({
      data: {
        thread: {
          id: 'th_01JABC999',
          ref: 'T-482',
          title: 'Webhook retries stall after 429',
          status: 'TODO',
          labels: [{labelType: {name: 'webhooks'}}, {labelType: {name: 'bug'}}],
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
      },
    });

    assert.ok(rec);
    assert.deepEqual(rec.labels, ['webhooks', 'bug']);
    assert.equal(rec.updatedAt, Date.parse('2026-12-20T10:00:00.000Z'));
  });

  it('never falls back to customer-facing reply tools in postComment', async () => {
    const calls: string[] = [];
    const fakeMcp = {
      server: () => ({
        tools: [{name: 'replyToThread'}, {name: 'getThread'}],
      }),
      callToolRaw: async (_srv: string, tool: string) => {
        calls.push(tool);

        return {ok: true, text: '{}'};
      },
    } as never;

    const res = await TODO_ADAPTERS.plain.postComment!(
      fakeMcp,
      SOURCE_META.plain.defaultConfig,
      {
        externalId: 'th_01JABC999',
        title: 'Test',
        completed: false,
        updatedAt: 1,
      },
      'Internal agent note',
    );

    assert.equal(res.ok, false);
    assert.deepEqual(calls, []);
  });

  it('throws on transient fetchById errors and returns null on search miss', async () => {
    const transientMcp = {
      server: () => ({tools: [{name: 'get_thread'}]}),
      callToolRaw: async () => ({ok: false, error: '503 Service Unavailable'}),
    } as never;

    await assert.rejects(() =>
      TODO_ADAPTERS.plain.fetchById!(
        transientMcp,
        SOURCE_META.plain.defaultConfig,
        'th_01JABC999',
      ),
    );

    const searchMissMcp = {
      server: () => ({tools: [{name: 'search_threads'}]}),
      callToolRaw: async () => ({
        ok: true,
        text: JSON.stringify({
          threads: [{id: 'th_UNRELATED', title: 'Other thread'}],
        }),
      }),
    } as never;

    const miss = await TODO_ADAPTERS.plain.fetchById!(
      searchMissMcp,
      SOURCE_META.plain.defaultConfig,
      'th_01JABC999',
    );

    assert.equal(miss, null);
  });

  it('filters Plain sync to current user when scope is assigned-to-me', async () => {
    const calls: Array<{tool: string; args: Record<string, unknown>}> = [];
    const fakeMcp = {
      server: () => ({
        tools: [{name: 'get_current_user'}, {name: 'list_threads'}],
      }),
      callToolRaw: async (
        _srv: string,
        tool: string,
        args: Record<string, unknown>,
      ) => {
        calls.push({tool, args});

        if (tool === 'get_current_user') {
          return {
            ok: true,
            text: JSON.stringify({user: {id: 'u_me', fullName: 'Sam Patel'}}),
          };
        }

        return {
          ok: true,
          text: JSON.stringify({
            threads: [
              {
                id: 'th_mine',
                ref: 'T-101',
                title: 'Mine',
                status: 'TODO',
                assignedTo: {id: 'u_me', fullName: 'Sam Patel'},
              },
              {
                id: 'th_other',
                ref: 'T-102',
                title: 'Someone else',
                status: 'TODO',
                assignedTo: {id: 'u_other', fullName: 'Alex Lee'},
              },
            ],
          }),
        };
      },
    } as never;

    const synced = await TODO_ADAPTERS.plain.sync(fakeMcp, {
      ...SOURCE_META.plain.defaultConfig,
      scope: 'assigned-to-me',
    });

    assert.equal(synced.items.length, 1);
    assert.equal(synced.items[0]?.externalId, 'th_mine');
    assert.deepEqual(
      calls.find(c => c.tool === 'list_threads')?.args.assignedToUser,
      ['u_me'],
    );
  });

  it('matches assignedToUser.id when get_current_user returns only an ID and errors if user lookup fails', async () => {
    const idOnlyMcp = {
      server: () => ({
        tools: [{name: 'get_current_user'}, {name: 'list_threads'}],
      }),
      callToolRaw: async (_srv: string, tool: string) => {
        if (tool === 'get_current_user') {
          return {ok: true, text: JSON.stringify({user: {id: 'u_me'}})};
        }

        return {
          ok: true,
          text: JSON.stringify({
            threads: [
              {
                id: 'th_mine',
                ref: 'T-201',
                title: 'Mine via assignedToUser',
                status: 'TODO',
                assignedToUser: {id: 'u_me'},
              },
              {
                id: 'th_other',
                ref: 'T-202',
                title: 'Other via assignee',
                status: 'TODO',
                assignee: {id: 'u_other'},
              },
            ],
          }),
        };
      },
    } as never;

    const okRes = await TODO_ADAPTERS.plain.sync(idOnlyMcp, {
      ...SOURCE_META.plain.defaultConfig,
      scope: 'assigned-to-me',
    });

    assert.deepEqual(
      okRes.items.map(i => i.externalId),
      ['th_mine'],
    );

    const noUserMcp = {
      server: () => ({tools: [{name: 'list_threads'}]}),
      callToolRaw: async () => ({
        ok: true,
        text: JSON.stringify({threads: [{id: 'th_other', title: 'Other'}]}),
      }),
    } as never;

    const fallbackRes = await TODO_ADAPTERS.plain.sync(noUserMcp, {
      ...SOURCE_META.plain.defaultConfig,
      scope: 'assigned-to-me',
    });

    assert.equal(fallbackRes.connectionState, 'connected');
    assert.deepEqual(
      fallbackRes.items.map(i => i.externalId),
      ['th_other'],
    );

    assert.match(fallbackRes.error ?? '', /showing all threads/i);
  });

  it('defaults Plain scope to all so servers without a current-user tool sync cleanly without errors', async () => {
    assert.equal(SOURCE_META.plain.defaultConfig.scope, 'all');

    const calls: Array<{tool: string; args: Record<string, unknown>}> = [];
    const fakeMcp = {
      server: () => ({tools: [{name: 'list_threads'}]}),
      callToolRaw: async (
        _srv: string,
        tool: string,
        args: Record<string, unknown>,
      ) => {
        calls.push({tool, args});

        return {
          ok: true,
          text: JSON.stringify({
            threads: [
              {id: 'th_1', ref: 'T-1', title: 'First thread', status: 'TODO'},
              {id: 'th_2', ref: 'T-2', title: 'Second thread', status: 'TODO'},
            ],
          }),
        };
      },
    } as never;

    const synced = await TODO_ADAPTERS.plain.sync(
      fakeMcp,
      SOURCE_META.plain.defaultConfig,
    );

    assert.equal(synced.connectionState, 'connected');
    assert.equal(synced.error, undefined);
    assert.deepEqual(
      synced.items.map(i => i.externalId),
      ['th_1', 'th_2'],
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.tool, 'list_threads');
  });

  it('retries with empty args when a strict Plain MCP server rejects parameter aliases', async () => {
    const calls: Array<{tool: string; args: Record<string, unknown>}> = [];
    const strictMcp = {
      server: () => ({
        tools: [{name: 'my_user'}, {name: 'list_threads'}],
      }),
      callToolRaw: async (
        _srv: string,
        tool: string,
        args: Record<string, unknown>,
      ) => {
        calls.push({tool, args});

        if (tool === 'my_user') {
          return {
            ok: true,
            text: JSON.stringify({data: {me: {id: 'u_me', name: 'Sam'}}}),
          };
        }

        if (Object.keys(args).length > 0) {
          return {
            ok: false,
            error: 'Invalid arguments: unrecognized keys in object',
          };
        }

        return {
          ok: true,
          text: JSON.stringify({
            threads: [
              {
                id: 'th_mine',
                title: 'Assigned to Sam',
                status: 'TODO',
                assignedTo: {id: 'u_me'},
              },
              {
                id: 'th_other',
                title: 'Assigned to Alex',
                status: 'TODO',
                assignedTo: {id: 'u_other'},
              },
            ],
          }),
        };
      },
    } as never;

    const synced = await TODO_ADAPTERS.plain.sync(strictMcp, {
      ...SOURCE_META.plain.defaultConfig,
      scope: 'assigned-to-me',
    });

    assert.equal(synced.connectionState, 'connected');
    assert.equal(synced.error, undefined);
    assert.deepEqual(
      synced.items.map(i => i.externalId),
      ['th_mine'],
    );

    assert.equal(calls.filter(c => c.tool === 'list_threads').length, 2);
  });

  it('preserves custom scope query when retrying after unsupported paging args', async () => {
    const calls: Array<{tool: string; args: Record<string, unknown>}> = [];
    const strictQueryMcp = {
      server: () => ({
        tools: [{name: 'list_threads'}],
      }),
      callToolRaw: async (
        _srv: string,
        tool: string,
        args: Record<string, unknown>,
      ) => {
        calls.push({tool, args});

        if ('first' in args || 'limit' in args) {
          return {
            ok: false,
            error: 'Invalid arguments: unrecognized keys first, limit',
          };
        }

        return {
          ok: true,
          text: JSON.stringify({
            threads: [
              {
                id: 'th_urgent',
                title: 'Urgent escalation',
                status: 'TODO',
              },
            ],
          }),
        };
      },
    } as never;

    const synced = await TODO_ADAPTERS.plain.sync(strictQueryMcp, {
      ...SOURCE_META.plain.defaultConfig,
      scope: 'priority:urgent',
    });

    assert.equal(synced.connectionState, 'connected');
    assert.deepEqual(
      synced.items.map(i => i.externalId),
      ['th_urgent'],
    );

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]?.args, {query: 'priority:urgent'});
  });

  it('returns error or needs-auth when list_threads fails', async () => {
    const failingMcp = {
      server: () => ({tools: [{name: 'list_threads'}]}),
      callToolRaw: async () => ({
        ok: false,
        error: 'Upstream 500 error',
      }),
    } as never;

    const errRes = await TODO_ADAPTERS.plain.sync(
      failingMcp,
      SOURCE_META.plain.defaultConfig,
    );

    assert.equal(errRes.connectionState, 'error');
    assert.equal(errRes.error, 'Upstream 500 error');
    assert.deepEqual(errRes.items, []);

    const authMcp = {
      server: () => ({tools: [{name: 'list_threads'}]}),
      callToolRaw: async () => ({
        ok: false,
        needsAuth: true,
        error: 'Token expired',
      }),
    } as never;

    const authRes = await TODO_ADAPTERS.plain.sync(
      authMcp,
      SOURCE_META.plain.defaultConfig,
    );

    assert.equal(authRes.connectionState, 'needs-auth');
  });
});

describe('Plain link preview resolver', () => {
  it('maps Plain MCP thread payloads cleanly', () => {
    const preview = mapPlainThread(
      {
        id: 'th_01JABC999',
        ref: 'T-482',
        title: 'Webhook retries stall after 429',
        status: 'TODO',
        priority: 1,
        customer: {
          fullName: 'Maya Chen',
          company: {name: 'Acme Cloud'},
          tier: {name: 'Enterprise'},
        },
        labels: [{labelType: {name: 'webhooks'}}],
      },
      {
        key: 'th_01JABC999',
        url: 'https://app.plain.com/workspace/w_acme/thread/th_01JABC999',
      },
    );

    assert.ok(preview);
    assert.equal(preview.source, 'plain');
    assert.equal(preview.kind, 'thread');
    assert.equal(preview.key, 'T-482');
    assert.equal(preview.customer, 'Maya Chen');
    assert.equal(preview.company, 'Acme Cloud');
    assert.equal(preview.priority, 'High');
  });

  it('returns unsupported when Plain MCP is not connected', async () => {
    const res = await plainResolver.fetch(
      undefined,
      {
        source: 'plain',
        kind: 'thread',
        key: 'th_01JABC999',
        url: 'https://app.plain.com/workspace/w_acme/thread/th_01JABC999',
      },
      new AbortController().signal,
    );

    assert.deepEqual(res, {state: 'unsupported'});
  });
});

describe('Multi-task linking & backward compatibility', () => {
  function makeHarness(initial: StoredThreadMeta) {
    let thread: StoredThreadMeta = {...initial};
    let broadcasts = 0;
    const svc = issueService({
      store: {
        project: () => undefined,
        threads: () => [thread],
        thread: (id: string) => (id === thread.id ? thread : undefined),
        updateThread: (_id: string, patch: Partial<StoredThreadMeta>) => {
          thread = {...thread, ...patch};
        },
        worktree: () => undefined,
      } as never,
      mcp: () => undefined,
      todos: {
        linearServer: () => null,
        plainServer: () => null,
        getTask: () => null,
        snapshot: () => ({tasks: [], sources: [], updatedAt: 0}),
      } as never,
      threadFirstMessage: async () => '',
      broadcastWorkspace: () => {
        broadcasts += 1;
      },
      projectKey: () => 'proj',
      loadCache: async () => null,
      saveCache: async () => {},
    } as never);

    return {
      svc,
      getThread: () => thread,
      getBroadcasts: () => broadcasts,
    };
  }

  it('preserves legacy thread.issue while adding Plain URL and T-NNN links', async () => {
    // Legacy thread created before thread.links existed
    const {svc, getThread} = makeHarness({
      id: 't1',
      workspaceId: 'p1',
      title: 'Legacy thread',
      createdAt: 1,
      updatedAt: 1,
      issue: {id: 'ENG-412', source: 'user'},
    } as StoredThreadMeta);

    await svc.linkThreadTask('t1', {
      ref: 'https://app.plain.com/workspace/w_acme/thread/th_01JABC9999',
    });

    await svc.linkThreadTask('t1', {ref: 'T-467'});

    const t = getThread();
    assert.equal(t.issue?.id, 'ENG-412');
    const activePlain = (t.links ?? []).filter(
      l => l.source === 'plain' && !l.unlinked,
    );

    assert.deepEqual(
      activePlain.map(l => ({id: l.id, key: l.key})),
      [
        {id: 'th_01JABC9999', key: 'th_01JABC9999'},
        {id: 'T-467', key: 'T-467'},
      ],
    );
  });

  it('unlinks Plain tasks with tombstones without touching Linear, and unlinks Linear without touching Plain', async () => {
    const {svc, getThread} = makeHarness({
      id: 't2',
      workspaceId: 'p1',
      title: 'Multi-linked thread',
      createdAt: 1,
      updatedAt: 1,
      issue: {id: 'ENG-412', source: 'user', provider: 'linear'},
      links: [
        {source: 'linear', id: 'ENG-412', key: 'ENG-412', origin: 'user'},
        {source: 'plain', id: 'th_01JABC9999', key: 'T-9999', origin: 'user'},
        {source: 'plain', id: 'T-467', key: 'T-467', origin: 'user'},
      ],
    } as StoredThreadMeta);

    await svc.unlinkThreadTask('t2', 'plain', 'T-467');
    let t = getThread();
    assert.equal(t.issue?.id, 'ENG-412');
    const tombstone = t.links?.find(
      l => l.source === 'plain' && l.id === 'T-467',
    );

    assert.equal(tombstone?.unlinked, true);
    assert.equal(tombstone?.key, 'T-467');
    assert.equal(
      t.links?.find(l => l.source === 'plain' && l.id === 'th_01JABC9999')
        ?.unlinked,
      undefined,
    );

    await svc.unlinkThreadTask('t2', 'linear', 'ENG-412');
    t = getThread();
    assert.equal(t.issue?.id, null);
    assert.equal(
      t.links?.filter(l => l.source === 'plain' && !l.unlinked).length,
      1,
    );
  });

  it('clears previous Linear overlay when replacing a Linear issue', () => {
    const cleared: Array<{
      threadId: string;
      source: string;
      id?: string | null;
    }> = [];

    const threads: ThreadMeta[] = [
      {
        id: 't1',
        workspaceId: 'p1',
        worktreeId: null,
        placement: 'local',
        title: 'Linear swap',
        createdAt: 1,
        updatedAt: 1,
        issue: {id: 'ENG-1', source: 'user', provider: 'linear'},
        links: [{source: 'linear', id: 'ENG-1', key: 'ENG-1', origin: 'user'}],
      },
    ];

    const svc = issueService({
      store: {
        workspaces: [
          {id: 'p1', name: 'Demo', path: '/tmp/demo', worktrees: []},
        ],
        workspace: () => ({
          id: 'p1',
          name: 'Demo',
          path: '/tmp/demo',
          worktrees: [],
        }),
        threads,
        thread: (id: string) => threads.find(t => t.id === id),
        updateThread: (id: string, patch: Partial<ThreadMeta>) => {
          const t = threads.find(x => x.id === id);
          if (t) Object.assign(t, patch);
        },
        updateWorktree: () => {},
      } as never,
      threads: {
        cachedEvents: () => [],
        peekEvents: async () => [],
      } as never,
      todos: {
        clearOverlayLink: async (
          threadId: string,
          source: string,
          id?: string | null,
          keepId?: string | null,
        ) => {
          cleared.push({threadId, source, id: keepId ?? id});
        },
      } as never,
      broadcastWorkspace: () => {},
    });

    svc.setThreadIssue('t1', 'ENG-2');
    assert.deepEqual(cleared, [
      {threadId: 't1', source: 'linear', id: 'ENG-2'},
    ]);

    assert.equal(threads[0]!.issue?.id, 'ENG-2');
  });

  it('resolves non-Linear linked tasks for selected archived threads via include', async () => {
    const threads: ThreadMeta[] = [
      {
        id: 't_arch',
        workspaceId: 'p1',
        worktreeId: null,
        placement: 'local',
        title: 'Archived thread',
        createdAt: 1,
        updatedAt: 1,
        archivedAt: 10,
        links: [{source: 'local', id: 'local_1', origin: 'user'}],
      },
    ];

    const svc = issueService({
      store: {
        workspaces: [
          {id: 'p1', name: 'Demo', path: '/tmp/demo', worktrees: []},
        ],
        workspace: () => ({
          id: 'p1',
          name: 'Demo',
          path: '/tmp/demo',
          worktrees: [],
        }),
        threads,
        thread: (id: string) => threads.find(t => t.id === id),
        updateThread: () => {},
        updateWorktree: () => {},
      } as never,
      threads: {
        cachedEvents: () => [],
        peekEvents: async () => [],
      } as never,
      todos: {
        getTask: (id: string) =>
          id === 'local_1'
            ? {
                id: 'local_1',
                source: 'local',
                title: 'Archived local task',
                completed: false,
                plannedFor: null,
                updatedAt: 1,
                capabilities: {
                  canComplete: true,
                  canUpdateTitle: true,
                  canUpdateNotes: true,
                  canChangeStatus: false,
                  canDelete: true,
                  canCreate: true,
                  canComment: false,
                  canChangeDue: false,
                },
              }
            : null,
        snapshot: () => ({
          tasks: [],
          sources: [],
          lastSyncedAt: 0,
        }),
      } as never,
      broadcastWorkspace: () => {},
    });

    const res = await svc.getWorkspaceIssues('p1', 'local', ['thread:t_arch']);
    assert.equal(
      res.linkedTasks?.['local:local_1']?.title,
      'Archived local task',
    );
  });
});
