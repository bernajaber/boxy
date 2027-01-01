import type {McpService} from '@n8n-werk/mcp';
import type {InvokeArgs, InvokeResult} from '@n8n-werk/protocol/host-api/ipc';
import type {TodoItem, TodoSourceId} from '@n8n-werk/protocol/host-api/todos';
import type {
  BranchPr,
  IssueLinkSource,
  LinearIssue,
  LinearStatus,
  LinkedTask,
  Placement,
  WorkspaceIssues,
  ProjectTicketPlan,
  ThreadTaskLink,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {ProjectNotFoundError} from '../dispatcher';
import {
  cachedBranchPr,
  cachedBranchPrFromGitHub,
  prMatchesCheckout,
} from '../git/branch-pr';
import {mapLimit} from '../map-limit';
import type {StoredWorktree} from '../sources';
import type {ThreadMeta} from '../stores/workspace/types';
import {
  asRecord,
  asString,
  extractArray,
  extractLabels,
  extractPlainRefs,
  mcpConnectionState,
  parseJsonLoose,
  parsePlainRef,
  TODO_ADAPTERS,
} from '../todos/adapters';
import {SOURCE_META} from '../todos/capabilities';
import {placementOf, projectGitHubSlug} from '../worktrees/worktree-service';
import {couldReplace, issueIdsIn, nextLink, parseIssueRef} from './issue-link';
import {
  orderTickets,
  revisionJson,
  ticketDetail,
  type TicketDetail,
} from './ticket-plan';

/** The user's teams change rarely. */
const TEAMS_MS = 10 * 60_000;
/** An issue's status moves while the user works on it; cached 2 min to keep background polling light. */
const ISSUE_MS = 120_000;
/** Confirmed non-existent IDs (like `loop-515720`) are cached longer so we don't re-query Linear every poll. */
const MISSING_ISSUE_MS = 30 * 60_000;
/** Only scan first-message event logs on cold start for threads active within the last 14 days. */
const MESSAGE_SCAN_WINDOW_MS = 14 * 24 * 60 * 60_000;
/** Recent/assigned issues list for the picker. */
const RECENT_MS = 60_000;
/** A team's workflow statuses change rarely. */
const STATUSES_MS = 10 * 60_000;
/** Linear calls at once: enough to overlap the waits, few enough not to be rate limited. */
const CONCURRENCY = 4;
/** Cap candidate lookups per source so a pasted log with many false matches can't flood Linear. */
const MAX_CANDIDATES = 5;
/** Auto-detected link sources (verified against Linear before persisting, and cleared if Linear confirms not found). */
const AUTO_SOURCES: ReadonlySet<IssueLinkSource> = new Set([
  'branch',
  'pr',
  'message',
]);

const NOT_FOUND = /\bnot found\b|\bdoes not exist\b/i;

function isNotFoundError(msg: string | undefined): boolean {
  return Boolean(msg && NOT_FOUND.test(msg) && !/\btool\b/i.test(msg));
}

type IssueContext = Pick<
  AppContext,
  'store' | 'threads' | 'mcpService' | 'todos' | 'broadcastWorkspace'
>;

type PlanContext = Pick<IssueContext, 'store' | 'mcpService' | 'todos'>;

function linearReader(ctx: PlanContext) {
  const server = () => ctx.todos?.linearServer() ?? 'linear';

  /**
   * The MCP service when the Linear server is connected, by the rule Todos uses. Asking one that's absent, signed out
   * or failing would restart it on every poll and still get nothing.
   */
  function linear(): McpService | undefined {
    const mcp = ctx.mcpService;
    if (!mcp || mcpConnectionState(mcp, server()) !== 'connected')
      return undefined;

    return mcp;
  }

  async function call(
    mcp: McpService,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const res = await mcp.callToolRaw(server(), tool, args);
    // Cached background reads catch failures in Expiring; interactive group reads surface them.
    if (res.needsAuth)
      throw new Error('Sign in to Linear to load issues and projects.');
    if (!res.ok)
      throw new Error(
        `Linear ${tool} failed: ${res.error || 'Check your connection.'}`,
      );
    const parsed = parseJsonLoose(res.text, res.structuredContent);
    if (parsed == null)
      throw new Error('Could not read the response from Linear.');

    return parsed;
  }

  async function* paginate(
    mcp: McpService,
    tool: string,
    baseArgs: Record<string, unknown>,
    keys: readonly string[],
    label: string,
  ) {
    const seen = new Set<string>();
    let cursor: string | undefined;

    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
      const page = await call(mcp, tool, {
        ...baseArgs,
        limit: 100,
        ...(cursor && {cursor}),
      });

      const data = asRecord(page);
      const rows = Array.isArray(page)
        ? page
        : keys.map(k => data?.[k]).find(Array.isArray);

      if (!Array.isArray(rows))
        throw new Error(`Invalid Linear ${label} list.`);
      yield rows;
      const pageInfo = asRecord(data?.pageInfo);
      const hasNext = Boolean(data?.hasNextPage ?? pageInfo?.hasNextPage);
      if (!hasNext) break;
      cursor =
        asString(data?.cursor) ??
        asString(data?.endCursor) ??
        asString(data?.nextCursor) ??
        asString(pageInfo?.endCursor) ??
        asString(pageInfo?.cursor);

      if (!cursor || seen.has(cursor))
        throw new Error('Linear returned an invalid page cursor.');
      seen.add(cursor);
    }
  }

  function projectPages(mcp: McpService, id: string) {
    return paginate(
      mcp,
      'list_issues',
      {project: id},
      ['issues', 'nodes', 'items'],
      'issue',
    );
  }

  function initiativeProjectPages(mcp: McpService, id: string) {
    return paginate(
      mcp,
      'list_projects',
      {initiative: id, fields: ['id', 'name', 'summary']},
      ['projects', 'nodes', 'items'],
      'project',
    );
  }

  function supportsTool(mcp: McpService, tool: string): boolean {
    const tools = mcp.server(server())?.tools;
    if (!tools) return true;
    if (!tools.length) return false;

    return tools.some(t => t.name === tool);
  }

  return {
    linear,
    call,
    projectPages,
    initiativeProjectPages,
    supportsTool,
    server,
  };
}

export interface IssueService {
  groupLinearIssues(
    ...args: InvokeArgs<'groupLinearIssues'>
  ): Promise<InvokeResult<'groupLinearIssues'>>;
  getWorkspaceIssues(
    workspaceId: string,
    placement?: Placement,
    include?: readonly string[],
  ): Promise<WorkspaceIssues>;
  setThreadIssue(threadId: string, issue: string | null): void;
  linkThreadTask(
    threadId: string,
    input: {source?: TodoSourceId; ref: string; key?: string},
  ): Promise<void>;
  unlinkThreadTask(
    threadId: string,
    source: TodoSourceId,
    id: string,
  ): Promise<void>;
  listRecentIssues(query?: string): Promise<LinearIssue[]>;
}

/** Values kept for a while; a load that fails (gives undefined) isn't kept, so the next ask tries again. */
class Expiring<T> {
  private readonly entries = new Map<
    string,
    {at: number; ms: number; value: Promise<T | undefined>}
  >();

  constructor(
    private readonly ms: number,
    private readonly now: () => number,
    private readonly ttl?: (value: T) => number,
  ) {}

  get(key: string, load: () => Promise<T | undefined>): Promise<T | undefined> {
    const hit = this.entries.get(key);
    if (hit && this.now() - hit.at < hit.ms) return hit.value;

    const entry = {
      at: this.now(),
      ms: this.ms,
      value: load().catch(() => undefined),
    };

    this.entries.set(key, entry);
    void entry.value.then(v => {
      if (this.entries.get(key) !== entry) return;
      if (v === undefined) this.entries.delete(key);
      else if (this.ttl) entry.ms = this.ttl(v);
    });

    return entry.value;
  }
}

/**
 * Links threads to Linear issues and reads those issues, through the Linear MCP connection the Todos feature uses. It
 * only reads Linear. Links found automatically are saved when a project's issues are asked for (see
 * `getWorkspaceIssues`); the renderer asks about once a minute while the window is focused.
 */
export function issueService(
  ctx: IssueContext,
  now: () => number = Date.now,
): IssueService {
  const teams = new Expiring<ReadonlySet<string>>(TEAMS_MS, now);
  const issues = new Expiring<LinearIssue | null>(ISSUE_MS, now, v =>
    v === null ? MISSING_ISSUE_MS : ISSUE_MS,
  );

  const statuses = new Expiring<LinearStatus[]>(STATUSES_MS, now);
  const recent = new Expiring<LinearIssue[]>(RECENT_MS, now);
  const plainTasks = new Expiring<LinkedTask | null>(ISSUE_MS, now, v =>
    v === null ? MISSING_ISSUE_MS : ISSUE_MS,
  );

  /** Candidate issue IDs in the first message of threads already read, so each is read once per run of the host. */
  const firstMessageIds = new Map<string, readonly string[]>();
  const firstMessagePlainRefs = new Map<
    string,
    readonly {id: string; key?: string}[]
  >();

  const {
    linear,
    call,
    projectPages,
    initiativeProjectPages,
    supportsTool,
    server,
  } = linearReader(ctx);

  /** The keys of the user's teams, like `CET`; undefined when Linear couldn't be asked. */
  const teamKeys = (mcp: McpService) =>
    teams.get('me', async () => {
      const user = asRecord(await call(mcp, 'get_user', {query: 'me'}));
      if (!user) return undefined;

      return new Set(
        extractArray(user, ['teams'])
          .map(t => asString(asRecord(t)?.key)?.toUpperCase())
          .filter((k): k is string => Boolean(k)),
      );
    });

  const issue = (mcp: McpService, id: string) =>
    issues.get(id, async () => {
      const res = await mcp.callToolRaw(server(), 'get_issue', {id});

      if (!res.ok) {
        const msg = res.error || res.text;

        return !res.needsAuth && isNotFoundError(msg) ? null : undefined;
      }

      const raw = parseJsonLoose(res.text, res.structuredContent);

      return raw === undefined ? null : parseIssue(raw, id);
    });

  const teamStatuses = (mcp: McpService, team: string) =>
    statuses.get(team, async () => {
      const raw = await call(mcp, 'list_issue_statuses', {team});

      return parseStatuses(raw);
    });

  /** Candidate issue IDs in the thread's first message, read from its events once per run of the host. */
  async function firstMessageCandidates(
    t: ThreadMeta,
    keys: ReadonlySet<string>,
  ): Promise<readonly string[]> {
    const cached = firstMessageIds.get(t.id);
    if (cached) return cached;

    if (t.updatedAt > 0 && now() - t.updatedAt > MESSAGE_SCAN_WINDOW_MS) {
      firstMessageIds.set(t.id, []);

      return [];
    }

    const events = await ctx.threads.peekEvents(t.id).catch(() => []);
    const first = events.find(e => e.type === 'turn.started');
    // A thread whose first turn hasn't started yet is read again next time.
    if (first?.type !== 'turn.started') return [];

    const ids = issueIdsIn(first.text, keys);
    firstMessageIds.set(t.id, ids);

    return ids;
  }

  /** First candidate ID that Linear confirms exists. */
  async function firstValidIssue(
    mcp: McpService,
    ids: readonly string[],
  ): Promise<string | undefined> {
    for (const id of ids.slice(0, MAX_CANDIDATES)) {
      if (await issue(mcp, id)) return id;
    }

    return undefined;
  }

  /** The cached pull request of a worktree's branch; GitHub isn't asked here, the sidebar's PR lookups fill the cache. */
  async function worktreePr(
    w: StoredWorktree,
    slug: string | null,
  ): Promise<BranchPr | null> {
    const repo = w.repos[0];
    if (!repo?.branch || repo.branch === repo.baseBranch) return null;

    const pr = await cachedPr(w, repo.repoRoot, repo.branch, slug)?.catch(
      () => null,
    );

    // A PR that ended before the worktree was made belongs to an older branch of the same name.
    return pr && prMatchesCheckout(pr, {worktreeCreatedAt: w.createdAt})
      ? pr
      : null;
  }

  /** The first verified issue ID each source finds for the thread now, looking only where a find could change its link. */
  async function candidates(
    mcp: McpService,
    t: ThreadMeta,
    current: ThreadMeta['issue'],
    w: StoredWorktree | undefined,
    slug: string | null,
    keys: ReadonlySet<string>,
  ): Promise<Partial<Record<IssueLinkSource, string>>> {
    const found: Partial<Record<IssueLinkSource, string>> = {};
    const repo = w?.repos[0];

    if (w && repo?.branch && couldReplace(current, 'branch')) {
      found.branch = await firstValidIssue(mcp, issueIdsIn(repo.branch, keys));
    }

    if (w && !found.branch && couldReplace(current, 'pr')) {
      const pr = await worktreePr(w, slug);

      if (pr) {
        found.pr = await firstValidIssue(
          mcp,
          issueIdsIn(`${pr.title}\n${pr.body ?? ''}`, keys),
        );
      }
    }

    if (!found.branch && !found.pr && couldReplace(current, 'message')) {
      found.message = await firstValidIssue(
        mcp,
        await firstMessageCandidates(t, keys),
      );
    }

    return found;
  }

  /** Saves the links the project's threads should have now; whether any changed. */
  async function reconcile(
    mcp: McpService,
    threads: readonly ThreadMeta[],
    worktrees: readonly StoredWorktree[],
    slug: string | null,
    keys: ReadonlySet<string>,
  ): Promise<boolean> {
    const changed = await mapLimit(threads, CONCURRENCY, async t => {
      const w = t.worktreeId
        ? worktrees.find(x => x.id === t.worktreeId)
        : undefined;

      const initial = ctx.store.thread(t.id)?.issue;
      const autoId =
        initial?.id && AUTO_SOURCES.has(initial.source)
          ? initial.id
          : undefined;

      // Clear stale auto-detected links when Linear confirms the issue doesn't exist (keep on transient errors).
      const staleAuto =
        autoId !== undefined && (await issue(mcp, autoId)) === null;

      const base = staleAuto ? undefined : initial;

      const found = await candidates(mcp, t, base, w, slug, keys);
      // The user may have set or removed the link while the sources were read; decide from the link as it is now.
      const latest = ctx.store.thread(t.id)?.issue;

      if (latest !== initial) {
        const next = nextLink(latest, found);
        if (next === latest || !next) return false;
        ctx.store.updateThread(t.id, {issue: next});

        return true;
      }

      const next = nextLink(base, found);
      if (next === initial) return false;
      ctx.store.updateThread(t.id, {issue: next});

      return true;
    });

    return changed.some(Boolean);
  }

  function todoToLinkedTask(item: TodoItem): LinkedTask {
    return {
      source: item.source,
      id: item.externalId ?? item.id,
      key:
        item.key ??
        (item.source === 'local'
          ? item.title.slice(0, 22)
          : (item.externalId ?? item.id).slice(0, 14)),
      title: item.title,
      ...(item.url ? {url: item.url} : {}),
      ...(item.remoteStatus
        ? {
            status: {
              name: item.remoteStatus.label,
              type: item.remoteStatus.type,
            },
          }
        : item.completed
          ? {status: {name: 'Done', type: 'completed'}}
          : {}),
      ...(item.assignee ? {assignee: item.assignee} : {}),
      ...(item.priority ? {priority: item.priority} : {}),
      ...(item.labels?.length ? {labels: item.labels} : {}),
      ...(item.notes ? {notes: item.notes} : {}),
      ...(item.sourceMeta?.plain ? {plain: item.sourceMeta.plain} : {}),
    };
  }

  function plainMcp(): McpService | undefined {
    const mcp = ctx.mcpService;
    const srv =
      typeof ctx.todos?.plainServer === 'function'
        ? ctx.todos.plainServer()
        : 'plain';

    if (!mcp || mcpConnectionState(mcp, srv) !== 'connected') return undefined;

    return mcp;
  }

  async function fetchPlainTask(id: string): Promise<LinkedTask | null> {
    const mcp = plainMcp();
    if (!mcp) return null;
    const config =
      ctx.todos?.configFor('plain') ?? SOURCE_META.plain.defaultConfig;

    const found = await plainTasks.get(id, async () => {
      let rec;

      try {
        rec = await TODO_ADAPTERS.plain.fetchById?.(mcp, config, id);
      } catch {
        // Transient/auth error: return undefined so Expiring doesn't cache null for 30 min.
        return undefined;
      }

      if (!rec) return null;

      return {
        source: 'plain',
        id: rec.externalId,
        key: rec.key ?? id,
        title: rec.title,
        ...(rec.url ? {url: rec.url} : {}),
        ...(rec.remoteStatus
          ? {
              status: {
                name: rec.remoteStatus.label,
                type: rec.remoteStatus.type,
              },
            }
          : {}),
        ...(rec.assignee ? {assignee: rec.assignee} : {}),
        ...(rec.priority ? {priority: rec.priority} : {}),
        ...(rec.labels?.length ? {labels: rec.labels} : {}),
        ...(rec.notes ? {notes: rec.notes} : {}),
        ...(rec.sourceMeta?.plain ? {plain: rec.sourceMeta.plain} : {}),
      };
    });

    return found ?? null;
  }

  async function reconcilePlainLinks(
    threads: readonly ThreadMeta[],
  ): Promise<boolean> {
    const mcp = plainMcp();
    if (!mcp) return false;
    let changed = false;

    for (const t of threads) {
      if (t.updatedAt <= 0) continue;
      let refs = firstMessagePlainRefs.get(t.id);

      if (!refs) {
        if (now() - t.updatedAt > MESSAGE_SCAN_WINDOW_MS) {
          refs = [];
          firstMessagePlainRefs.set(t.id, refs);
        } else {
          const events = await ctx.threads.peekEvents(t.id);
          const firstTurn = events.find(e => e.type === 'turn.started');
          if (!firstTurn) continue;
          refs = extractPlainRefs(firstTurn.text).slice(0, MAX_CANDIDATES);
          firstMessagePlainRefs.set(t.id, refs);
        }
      }

      const realPlainKey = (k?: string): string | undefined =>
        k && /^T-\d+$/i.test(k) ? k.toUpperCase() : undefined;

      const matchesRef = (
        l: ThreadTaskLink,
        id: string,
        key?: string,
      ): boolean => {
        if (l.source !== 'plain') return false;
        if (l.id === id) return true;
        const rk = realPlainKey(key);
        const lk = realPlainKey(l.key);

        return Boolean(
          (rk && lk && rk === lk) ||
          (rk && l.id.toUpperCase() === rk) ||
          (lk && id.toUpperCase() === lk),
        );
      };

      for (const ref of refs) {
        const current = ctx.store.thread(t.id)?.links ?? t.links ?? [];
        if (current.some(l => matchesRef(l, ref.id, ref.key))) continue;
        const resolved = await fetchPlainTask(ref.id);
        if (!resolved) continue;
        // Re-check latest links after await so concurrent unlinks/tombstones stick.
        const latest = ctx.store.thread(t.id)?.links ?? [];

        if (
          latest.some(
            l =>
              matchesRef(l, ref.id, ref.key) ||
              matchesRef(l, resolved.id, resolved.key),
          )
        ) {
          continue;
        }

        const nextLinks: ThreadTaskLink[] = [
          ...latest,
          {
            source: 'plain',
            id: resolved.id,
            key: resolved.key,
            origin: 'message',
          },
        ];

        ctx.store.updateThread(t.id, {links: nextLinks});
        changed = true;
      }
    }

    return changed;
  }

  async function resolveLinkedTasks(
    threads: readonly ThreadMeta[],
  ): Promise<Record<string, LinkedTask>> {
    const out: Record<string, LinkedTask> = {};
    const todos =
      typeof ctx.todos?.snapshot === 'function'
        ? ctx.todos.snapshot().tasks
        : [];

    const threadIds = new Set(threads.map(t => t.id));

    // 1. Any TodoItem linked to a thread in this project.
    for (const item of todos) {
      if (item.source === 'linear') continue;

      if (item.linkedThreadId && threadIds.has(item.linkedThreadId)) {
        const linked = todoToLinkedTask(item);
        out[`${linked.source}:${linked.id}`] = linked;
        out[`${item.source}:${item.id}`] = linked;
      }
    }

    // 2. Explicit/auto-detected ThreadMeta.links across all non-Linear sources.
    const plainToFetch = new Set<string>();

    for (const t of threads) {
      for (const link of t.links ?? []) {
        if (link.unlinked || link.source === 'linear') continue;
        const mapKey = `${link.source}:${link.id}`;
        if (out[mapKey]) continue;
        const todo =
          todos.find(
            item =>
              item.source === link.source &&
              (item.id === link.id ||
                item.externalId === link.id ||
                (item.key && item.key.toLowerCase() === link.id.toLowerCase())),
          ) ??
          (typeof ctx.todos?.getTask === 'function'
            ? ctx.todos.getTask(link.id, link.source)
            : null);

        if (todo) {
          out[mapKey] = todoToLinkedTask(todo);
        } else if (link.source === 'plain') {
          plainToFetch.add(link.id);
        }
      }
    }

    if (plainToFetch.size > 0) {
      await mapLimit([...plainToFetch], CONCURRENCY, async id => {
        const resolved = await fetchPlainTask(id);

        if (resolved) {
          out[`plain:${id}`] = resolved;
          out[`plain:${resolved.id}`] = resolved;
        }
      });
    }

    return out;
  }

  const getWorkspaceIssues: IssueService['getWorkspaceIssues'] = async (
    workspaceId,
    placement = 'local',
    include = [],
  ) => {
    const p = ctx.store.workspace(workspaceId);
    if (!p) throw new ProjectNotFoundError();

    const own = () =>
      ctx.store.threads.filter(
        t =>
          t.workspaceId === workspaceId &&
          t.placement === placement &&
          !t.reviewOf &&
          !t.archivedAt,
      );

    let broadcast = false;
    if (await reconcilePlainLinks(own())) broadcast = true;

    const mcp = linear();
    const keys = mcp ? await teamKeys(mcp) : undefined;

    let issuesMap: Record<string, LinearIssue> = {};
    let statusesMap: Record<string, LinearStatus[]> = {};
    let connected = false;

    if (mcp && keys) {
      connected = true;
      if (
        await reconcile(
          mcp,
          own(),
          p.worktrees ?? [],
          projectGitHubSlug(p),
          keys,
        )
      )
        broadcast = true;

      // Archived threads aren't read on every poll; the renderer names the one whose Tasks tab is open.
      const extraArchived = include
        .filter(ref => ref.startsWith('thread:'))
        .map(ref => ctx.store.thread(ref.slice('thread:'.length)))
        .filter(
          (t): t is ThreadMeta =>
            Boolean(t) &&
            t!.workspaceId === workspaceId &&
            t!.placement === placement &&
            Boolean(t!.archivedAt),
        );

      const ids = [
        ...new Set([
          ...own().flatMap(t => (t.issue?.id ? [t.issue.id] : [])),
          ...extraArchived.flatMap(t => (t.issue?.id ? [t.issue.id] : [])),
          ...include.flatMap(ref =>
            ref.startsWith('thread:') ? [] : (parseIssueRef(ref) ?? []),
          ),
        ]),
      ];

      // Keyed by the ID asked for: an issue moved to another team answers to its old ID with a new one.
      const fetched = (
        await mapLimit(
          ids,
          CONCURRENCY,
          async id => [id, await issue(mcp, id)] as const,
        )
      ).filter((e): e is readonly [string, LinearIssue] => Boolean(e[1]));

      const teamList = [...new Set(fetched.map(([, i]) => i.team.key))];
      const lists = await mapLimit(teamList, CONCURRENCY, team =>
        teamStatuses(mcp, team),
      );

      issuesMap = Object.fromEntries(fetched);
      statusesMap = Object.fromEntries(
        teamList.flatMap((team, i) => (lists[i] ? [[team, lists[i]]] : [])),
      );
    }

    if (broadcast) ctx.broadcastWorkspace();

    const extraArchivedForTasks = include
      .filter(ref => ref.startsWith('thread:'))
      .map(ref => ctx.store.thread(ref.slice('thread:'.length)))
      .filter(
        (t): t is ThreadMeta =>
          Boolean(t) &&
          t!.workspaceId === workspaceId &&
          t!.placement === placement &&
          Boolean(t!.archivedAt),
      );

    const linkedTasks = await resolveLinkedTasks([
      ...own(),
      ...extraArchivedForTasks,
    ]);

    return {
      issues: issuesMap,
      statuses: statusesMap,
      connected,
      ...(Object.keys(linkedTasks).length > 0 ? {linkedTasks} : {}),
    };
  };

  const setThreadIssue: IssueService['setThreadIssue'] = (threadId, input) => {
    const meta = ctx.store.thread(threadId);
    if (!meta) throw new Error('Thread not found.');
    const id = input === null ? null : parseIssueRef(input);

    if (input !== null && !id)
      throw new Error(
        'Give a Linear issue ID, like ENG-123, or a link to the issue.',
      );

    const prevLinearId = meta.issue?.id ?? null;
    const existing = (meta.links ?? []).filter(l => l.source !== 'linear');
    const nextLinks: ThreadTaskLink[] = id
      ? [...existing, {source: 'linear', id, key: id, origin: 'user'}]
      : existing;

    ctx.store.updateThread(threadId, {
      issue: {id, source: 'user', ...(id ? {provider: 'linear'} : {})},
      ...(meta.links || id ? {links: nextLinks} : {}),
    });

    if (typeof ctx.todos?.clearOverlayLink === 'function') {
      if (id === null) {
        void ctx.todos.clearOverlayLink(threadId, 'linear');
      } else if (prevLinearId && prevLinearId !== id) {
        // Clear any previous Linear overlay on this thread (even if absent from remoteCache) while keeping the newly set issue if it is already linked.
        void ctx.todos.clearOverlayLink(threadId, 'linear', undefined, id);
      }
    }

    ctx.broadcastWorkspace();
  };

  const linkThreadTask: IssueService['linkThreadTask'] = async (
    threadId,
    input,
  ) => {
    const meta = ctx.store.thread(threadId);
    if (!meta) throw new Error('Thread not found.');
    const raw = input.ref.trim();

    // 1. Existing TodoItem by ID (scoped to input.source when provided).
    const existingTodo =
      typeof ctx.todos?.getTask === 'function'
        ? ctx.todos.getTask(raw, input.source)
        : null;

    if (
      existingTodo &&
      (!input.source || input.source === existingTodo.source)
    ) {
      await ctx.todos!.linkThread(existingTodo.id, threadId);

      return;
    }

    // 2. Plain thread ref / URL (checked before Linear so Plain's T-NNN short refs don't get misclassified as Linear).
    const plainRef =
      !input.source || input.source === 'plain' ? parsePlainRef(raw) : null;

    if (plainRef) {
      const resolved = await fetchPlainTask(plainRef.id);
      const latestMeta = ctx.store.thread(threadId);
      if (!latestMeta) throw new Error('Thread not found.');
      const id = resolved?.id ?? plainRef.id;
      const key = resolved?.key ?? input.key ?? plainRef.key ?? id;
      const existing = (latestMeta.links ?? []).filter(
        l => !(l.source === 'plain' && (l.id === id || l.id === plainRef.id)),
      );

      ctx.store.updateThread(threadId, {
        links: [...existing, {source: 'plain', id, key, origin: 'user'}],
      });

      ctx.broadcastWorkspace();

      return;
    }

    // 3. Linear issue ref / URL.
    const linearId =
      !input.source || input.source === 'linear' ? parseIssueRef(raw) : null;

    if (linearId) {
      setThreadIssue(threadId, linearId);

      return;
    }

    // 4. Explicit source + ref fallback.
    if (input.source) {
      const existing = (meta.links ?? []).filter(
        l => !(l.source === input.source && l.id === raw),
      );

      ctx.store.updateThread(threadId, {
        links: [
          ...existing,
          {
            source: input.source,
            id: raw,
            ...(input.key ? {key: input.key} : {}),
            origin: 'user',
          },
        ],
      });

      ctx.broadcastWorkspace();

      return;
    }

    throw new Error(
      'Give a Linear issue ID/link, a Plain thread ID/link, or pick an existing task.',
    );
  };

  const unlinkThreadTask: IssueService['unlinkThreadTask'] = async (
    threadId,
    source,
    id,
  ) => {
    const meta = ctx.store.thread(threadId);
    if (!meta) throw new Error('Thread not found.');

    if (source === 'linear') {
      setThreadIssue(threadId, null);

      return;
    }

    const removed = (meta.links ?? []).find(
      l => l.source === source && l.id === id,
    );

    const existing = (meta.links ?? []).filter(
      l => !(l.source === source && l.id === id),
    );

    const nextLinks: ThreadTaskLink[] = [
      ...existing,
      {
        source,
        id,
        ...(removed?.key ? {key: removed.key} : {}),
        origin: 'user',
        unlinked: true,
      },
    ];

    ctx.store.updateThread(threadId, {links: nextLinks});

    // Also clear matching TodoItem overlay if it points to this thread.
    if (typeof ctx.todos?.clearOverlayLink === 'function') {
      await ctx.todos.clearOverlayLink(threadId, source, id);
    }

    ctx.broadcastWorkspace();
  };

  const listRecentIssues: IssueService['listRecentIssues'] = async (
    query?: string,
  ) => {
    const mcp = linear();
    if (!mcp) return [];

    const q = query?.trim() ?? '';
    const cacheKey = q ? `q:${q.toLowerCase()}` : 'me';

    return (
      (await recent.get(cacheKey, async () => {
        const args: Record<string, unknown> = q
          ? {query: q, limit: 20}
          : {assignee: 'me', limit: 20};

        const raw = await call(mcp, 'list_issues', args);

        return parseIssues(raw);
      })) ?? []
    );
  };

  const groupLinearIssues: IssueService['groupLinearIssues'] = async (
    workspaceId,
    input,
  ) => {
    if (!ctx.store.workspace(workspaceId)) throw new ProjectNotFoundError();
    const mcp = linear();
    if (!mcp)
      throw new Error(
        'Connect to Linear and sign in to load issues and projects.',
      );

    if (input.query !== undefined) {
      const args = input.query ? {query: input.query, limit: 20} : {limit: 20};
      const readInitiatives = supportsTool(mcp, 'list_initiatives')
        ? call(mcp, 'list_initiatives', args).catch(() => null)
        : Promise.resolve(null);

      const [tickets, projects, initiatives] = await Promise.all([
        call(mcp, 'list_issues', args),
        call(mcp, 'list_projects', {
          ...args,
          fields: ['id', 'name', 'summary'],
        }),
        readInitiatives,
      ]);

      const parsedInitiatives = initiatives
        ? extractArray(initiatives, ['initiatives', 'nodes', 'items'])
            .map(row => {
              try {
                return parseInitiative(row);
              } catch {
                return null;
              }
            })
            .filter(
              (item): item is {id: string; name: string; summary?: string} =>
                Boolean(item),
            )
        : [];

      return {
        issues: parseIssues(tickets),
        projects: extractArray(projects, ['projects', 'nodes', 'items']).map(
          parseProject,
        ),
        ...(parsedInitiatives.length > 0 && {initiatives: parsedInitiatives}),
      };
    }

    const selected = await mapLimit(
      [...new Set(input.issueIds ?? [])],
      CONCURRENCY,
      async id => {
        const ticket = parseIssue(await call(mcp, 'get_issue', {id}), id);
        if (!ticket) throw new Error(`Could not read Linear issue ${id}.`);

        return ticket;
      },
    );

    const linkedInitiatives = await mapLimit(
      [...new Set(input.linearInitiativeIds ?? [])],
      CONCURRENCY,
      async id => {
        const initiative = parseInitiative(
          await call(mcp, 'get_initiative', {query: id}),
        );

        const projects: ReturnType<typeof parseProject>[] = [];

        for await (const rows of initiativeProjectPages(mcp, id)) {
          for (const row of rows) projects.push(parseProject(row));
        }

        return {
          initiative: {
            ...initiative,
            id,
            projectIds: [...new Set(projects.map(p => p.id))],
          },
          projects,
        };
      },
    );

    const projectInitiative = new Map<string, string>();

    for (const {initiative, projects} of linkedInitiatives) {
      for (const p of projects) {
        if (!projectInitiative.has(p.id))
          projectInitiative.set(p.id, initiative.id);
      }
    }

    const projectIds = [
      ...new Set([
        ...(input.linearProjectIds ?? []),
        ...linkedInitiatives.flatMap(i => i.initiative.projectIds),
      ]),
    ];

    const linked = await mapLimit(projectIds, CONCURRENCY, async id => {
      const project = parseProject(await call(mcp, 'get_project', {query: id}));

      const tickets: LinearIssue[] = [];
      for await (const rows of projectPages(mcp, id))
        tickets.push(...parseIssues(rows));

      const initiativeId = projectInitiative.get(id);

      return {
        project: {...project, id, ...(initiativeId && {initiativeId})},
        tickets,
      };
    });
    // Keep the full get_issue result when a project also lists that issue.

    const all = new Map(selected.map(ticket => [ticket.id, ticket]));

    for (const {tickets} of linked) {
      for (const ticket of tickets) {
        if (!all.has(ticket.id)) all.set(ticket.id, ticket);
      }
    }

    return {
      issues: [...all.values()],
      projects: linked.map(({project, tickets}) => ({
        ...project,
        issueIds: [...new Set(tickets.map(t => t.id))],
      })),
      ...(linkedInitiatives.length > 0 && {
        initiatives: linkedInitiatives.map(({initiative}) => initiative),
      }),
    };
  };

  return {
    getWorkspaceIssues,
    setThreadIssue,
    linkThreadTask,
    unlinkThreadTask,
    listRecentIssues,
    groupLinearIssues,
  };
}

const MAX_INITIATIVES = 50;
const MAX_PROJECTS = 100;
const MAX_TICKETS = 500;
const MAX_EXTERNAL_BLOCKERS = 100;
const MAX_PAGES = 50;

export interface LinearSnapshot {
  initiatives?: {
    id: string;
    name: string;
    summary?: string;
    description?: string;
    projectIds: string[];
  }[];
  projects: (ProjectTicketPlan['projects'][number] & {
    summary?: string;
    issueIds: string[];
    initiativeId?: string;
  })[];
  details: TicketDetail[];
  extraIssues: LinearIssue[];
  aliases: [string, string][];
  statuses: [string, string][];
  /** Projects whose issue listing failed: their `issueIds` are not the full list. */
  unlisted: string[];
  /** Linked projects whose own row could not be read, with the tickets their listing gave. */
  unread: {id: string; issueIds: string[]}[];
  warnings: string[];
  complete: boolean;
}

export function snapshotComplete(snapshot: LinearSnapshot): boolean {
  return snapshot.complete;
}

function planGroup(
  ctx: Pick<PlanContext, 'store'>,
  workspaceId: string,
  groupId: string,
) {
  const workspace = ctx.store.workspace(workspaceId);
  if (!workspace) throw new ProjectNotFoundError();
  const group = workspace.groups?.find(g => g.id === groupId);
  if (!group && groupId !== 'default')
    throw new Error('Project not found in this workspace.');

  return group;
}

/** Deliberately bypass background caches and thread reconciliation on launch. */
export async function ticketPlan(
  ctx: PlanContext,
  workspaceId: string,
  groupId: string,
  selectedIds?: string[],
): Promise<ProjectTicketPlan> {
  const snapshot = await fetchLinearSnapshot(
    ctx,
    workspaceId,
    groupId,
    selectedIds,
  );

  return planFromSnapshot(ctx, workspaceId, groupId, snapshot);
}

export async function validateProjectTicket(
  ctx: PlanContext,
  workspaceId: string,
  groupId: string,
  id: string,
): Promise<LinearIssue> {
  const snapshot = await fetchLinearSnapshot(ctx, workspaceId, groupId, [id]);
  const ticket = planFromSnapshot(
    ctx,
    workspaceId,
    groupId,
    snapshot,
  ).tickets.find(t => t.issue.id === id);

  if (!ticket)
    throw new Error(
      'Could not verify this ticket in Linear. Refresh and try again.',
    );
  if (ticket.state !== 'ready')
    throw new Error('Ticket is not ready. ' + ticket.reason);

  return ticket.issue;
}

export async function fetchLinearSnapshot(
  ctx: PlanContext,
  workspaceId: string,
  groupId: string,
  selectedIds?: string[],
): Promise<LinearSnapshot> {
  const group = planGroup(ctx, workspaceId, groupId);
  const snapshot: LinearSnapshot = {
    projects: [],
    details: [],
    extraIssues: [],
    aliases: [],
    statuses: [],
    unlisted: [],
    unread: [],
    warnings: [],
    complete: true,
  };

  if (
    !group?.issueIds.length &&
    !group?.linearProjectIds.length &&
    !group?.linearInitiativeIds?.length
  )
    return snapshot;
  const {warnings} = snapshot;

  // Intentional planning limits aren't a failed refresh of the Linear tab.
  function failed(message: string) {
    snapshot.complete = false;
    warnings.push(message);
  }

  const {linear, call, projectPages, initiativeProjectPages} =
    linearReader(ctx);

  const mcp = linear();

  if (!mcp) {
    failed('Connect to Linear and sign in to load this plan.');

    return snapshot;
  }

  const initiativeIds = [...new Set(group.linearInitiativeIds ?? [])];
  if (initiativeIds.length > MAX_INITIATIVES)
    warnings.push(
      `Only the first ${MAX_INITIATIVES} Linear initiatives were checked.`,
    );

  const projectInitiative = new Map<string, string>();
  const initiativeProjectIds: string[] = [];

  if (initiativeIds.length > 0) {
    const linkedInitiatives = await mapLimit(
      initiativeIds.slice(0, MAX_INITIATIVES),
      CONCURRENCY,
      async id => {
        const initiative = await call(mcp, 'get_initiative', {query: id})
          .then(raw => {
            const row = asRecord(raw);
            const description = [
              asString(row?.summary),
              asString(row?.description),
            ]
              .filter(Boolean)
              .join('\n\n');

            return {
              ...parseInitiative(raw),
              id,
              ...(description && {description}),
            };
          })
          .catch(() => {
            failed(`Could not read Linear initiative ${id}.`);
          });

        const projects: string[] = [];

        try {
          for await (const rows of initiativeProjectPages(mcp, id)) {
            for (const row of rows) {
              try {
                const parsed = parseProject(row);
                projects.push(parsed.id);
              } catch {
                failed(`Some projects in initiative ${id} could not be read.`);
              }
            }
          }
        } catch {
          failed(`Could not list projects for initiative ${id}.`);
        }

        const uniqueProjects = [...new Set(projects)];

        return {id, initiative, projectIds: uniqueProjects};
      },
    );

    snapshot.initiatives = [];

    for (const {id, initiative, projectIds} of linkedInitiatives) {
      for (const projectId of projectIds) {
        if (!projectInitiative.has(projectId))
          projectInitiative.set(projectId, id);
        initiativeProjectIds.push(projectId);
      }

      if (initiative) snapshot.initiatives.push({...initiative, projectIds});
    }
  }

  const workspaceIds = [
    ...new Set([...group.linearProjectIds, ...initiativeProjectIds]),
  ];

  if (workspaceIds.length > MAX_PROJECTS)
    warnings.push(
      `Only the first ${MAX_PROJECTS} Linear projects were checked.`,
    );
  const linked = await mapLimit(
    workspaceIds.slice(0, MAX_PROJECTS),
    CONCURRENCY,
    async id => {
      const project = await call(mcp, 'get_project', {query: id})
        .then(raw => {
          const row = asRecord(raw);
          const description = [
            asString(row?.summary) ?? asString(row?.goal),
            asString(row?.description),
          ]
            .filter(Boolean)
            .join('\n\n');

          const initiativeId = projectInitiative.get(id);

          return {
            ...parseProject(raw),
            id,
            ...(description && {description}),
            ...(initiativeId && {initiativeId}),
          };
        })
        .catch(() => {
          failed(`Could not read Linear project ${id}.`);
        });

      const issues: LinearIssue[] = [];

      try {
        for await (const rows of projectPages(mcp, id)) {
          const parsed = parseIssues(rows);
          if (parsed.length !== rows.length)
            failed(`Some issues in ${id} could not be read.`);
          issues.push(...parsed);
        }
      } catch {
        snapshot.unlisted.push(id);
        failed(`Could not list issues for ${id}.`);
      }

      return {id, project, issues};
    },
  );

  const listed = new Map(linked.flatMap(p => p.issues).map(i => [i.id, i]));
  const direct = [...new Set(group.issueIds)];
  const ids = [
    ...new Set([
      ...direct,
      ...linked.slice(0, MAX_PROJECTS).flatMap(p => p.issues.map(i => i.id)),
    ]),
  ];

  // Verify membership against the live lists. Fetch details only for the approved tickets and their blockers.
  if (selectedIds) {
    const member = (id: string) => direct.includes(id) || listed.has(id);
    // A direct link Linear moved to another team is shown, and so selected, by its new ID.
    const moved = new Map<string, string>();

    if (!selectedIds.every(member))
      await mapLimit(
        direct.filter(id => !selectedIds.includes(id)),
        CONCURRENCY,
        async id => {
          const now = await call(mcp, 'get_issue', {id})
            .then(raw => parseIssue(raw, '')?.id)
            .catch(() => undefined);

          if (now && selectedIds.includes(now) && !member(now))
            moved.set(now, id);
        },
      );

    const members = selectedIds.flatMap(id =>
      member(id) ? id : (moved.get(id) ?? []),
    );

    ids.splice(0, ids.length, ...members);
  }

  if (ids.length > MAX_TICKETS)
    warnings.push(`Only the first ${MAX_TICKETS} tickets were checked.`);
  const details = new Map<string, TicketDetail>();
  const aliases = new Map<string, string>();
  const statuses = new Map<string, string>();

  const readIssue = async (id: string) => {
    const raw = asRecord(
      await call(mcp, 'get_issue', {id, includeRelations: true}),
    );

    const issue = parseIssue(raw, '');
    if (!raw || !issue || parseIssueRef(issue.id) !== issue.id)
      throw new Error('Invalid issue');
    // parseIssue defaults a missing type to unstarted for display. Never infer readiness from that.
    issue.status = issueStatus(raw, 'unknown');
    statuses.set(id, issue.status.type);
    statuses.set(issue.id, issue.status.type);

    if (issue.status.type === 'unknown') snapshot.complete = false;

    return ticketDetail(issue, raw);
  };

  // Direct links beyond the planning budget still need their own display rows.
  const records = await mapLimit(
    ids.slice(0, Math.max(MAX_TICKETS, direct.length)),
    CONCURRENCY,
    async id => {
      try {
        return await readIssue(id);
      } catch {
        failed(`Could not read details for ${id}.`);
        const issue = listed.get(id);
        if (!issue || parseIssueRef(issue.id) !== issue.id) return undefined;

        return ticketDetail(
          {...issue, status: {name: 'Unknown', type: 'unknown'}},
          {},
        );
      }
    },
  );

  const extra = new Map<string, LinearIssue>();
  records.forEach((record, index) => {
    const id = ids[index];
    if (!record || !id) return;
    const canonical = record.issue.id;
    if (canonical !== id) aliases.set(id, canonical);
    if (index < MAX_TICKETS) {
      if (!record.blockers) snapshot.complete = false;
      if (!details.has(canonical)) details.set(canonical, record);
    } else if (!details.has(canonical)) extra.set(canonical, record.issue);
  });

  for (const [id, issue] of listed) {
    if (!details.has(id) && !aliases.has(id) && !extra.has(id))
      extra.set(id, issue);
  }

  for (const {id, project, issues} of linked) {
    const issueIds = [...new Set(issues.map(i => aliases.get(i.id) ?? i.id))];

    if (project) snapshot.projects.push({...project, issueIds});
    else snapshot.unread.push({id, issueIds});
  }

  const external = [
    ...new Set([...details.values()].flatMap(d => d.blockers ?? [])),
  ].filter(id => !statuses.has(id));

  if (external.length > MAX_EXTERNAL_BLOCKERS)
    warnings.push('Too many external blockers to verify them all.');
  await mapLimit(
    external.slice(0, MAX_EXTERNAL_BLOCKERS),
    CONCURRENCY,
    async id => {
      try {
        await readIssue(id);
      } catch {
        failed(`Could not verify blocker ${id}.`);
      }
    },
  );

  snapshot.aliases = [...aliases];
  snapshot.details = [...details.values()];
  snapshot.extraIssues = [...extra.values()];
  snapshot.statuses = [...statuses];

  return snapshot;
}

export function linksFromSnapshot(
  snapshot: LinearSnapshot,
): InvokeResult<'groupLinearIssues'> {
  return {
    projects: snapshot.projects.map(
      ({description: _description, ...project}) => project,
    ),
    issues: [...snapshot.details.map(d => d.issue), ...snapshot.extraIssues],
    ...(snapshot.initiatives?.length && {
      initiatives: snapshot.initiatives.map(
        ({description: _description, ...initiative}) => initiative,
      ),
    }),
    ...(snapshot.aliases.length > 0 && {aliases: snapshot.aliases}),
  };
}

export function planFromSnapshot(
  ctx: Pick<PlanContext, 'store'>,
  workspaceId: string,
  groupId: string,
  snapshot: LinearSnapshot,
): ProjectTicketPlan {
  const group = planGroup(ctx, workspaceId, groupId);
  if (!group) return {projects: [], tickets: [], warnings: []};
  const {details} = snapshot;
  const warnings = [...snapshot.warnings];
  const projects = snapshot.projects
    .slice(0, MAX_PROJECTS)
    .map(({issueIds: _issueIds, ...project}) => project);

  // Revalidate the exact project context the launcher will include alongside the ticket.
  const scope = revisionJson({
    workspaceId,
    groupId,
    name: group.name,
    goal: group.description,
    projects,
  });

  const tickets = orderTickets(details, new Map(snapshot.statuses), scope);

  if (tickets.some(t => t.state === 'unknown'))
    warnings.push('Some tickets have unverified status or dependencies.');

  return {projects, tickets, warnings: warnings.sort()};
}

function parseProject(raw: unknown) {
  const row = asRecord(raw);
  const id = asString(row?.id);
  const name = asString(row?.name);
  if (!id || !name) throw new Error('Could not read a Linear project.');

  const summary = asString(row?.summary);

  return {id, name, ...(summary && {summary})};
}

function parseInitiative(raw: unknown) {
  const row = asRecord(raw);
  const id = asString(row?.id);
  const name = asString(row?.name);
  if (!id || !name) throw new Error('Could not read a Linear initiative.');

  const summary = asString(row?.summary);

  return {id, name, ...(summary && {summary})};
}

function parseIssues(raw: unknown): LinearIssue[] {
  return extractArray(raw, ['issues', 'nodes', 'items'])
    .map(item => parseIssue(item, ''))
    .filter((i): i is LinearIssue => Boolean(i));
}

/** The PR lookup the sidebar last made for the worktree's branch: through `gh` here, or GitHub's API for Cloud. */
function cachedPr(
  w: StoredWorktree,
  root: string,
  branch: string,
  slug: string | null,
): Promise<BranchPr | null> | undefined {
  if (placementOf(w) !== 'cloud') return cachedBranchPr(root, branch);

  return slug ? cachedBranchPrFromGitHub(slug, branch) : undefined;
}

/**
 * An issue as `get_issue` gives it: `{id: 'CET-1296', title, url, status: 'In Progress', statusType: 'started',
 * team: 'Core Execution', assignee: 'Name', priority: {value, name}, labels: ['backend'], description, attachments}`.
 * Object-shaped fields (`state: {name, type}`, `team: {key, name}`) are read too. Null when it isn't an issue.
 */
export function parseIssue(raw: unknown, asked: string): LinearIssue | null {
  const r = asRecord(raw);
  if (!r) return null;
  const id = (asString(r.identifier) ?? asString(r.id) ?? asked).toUpperCase();
  const title = asString(r.title);
  const url = asString(r.url);
  if (!title || !url || !parseIssueRef(id)) return null;

  const assignee = asString(r.assignee) ?? asString(asRecord(r.assignee)?.name);
  const priority =
    asString(asRecord(r.priority)?.name) ??
    asString(r.priorityLabel) ??
    asString(r.priority);

  const description = asString(r.description);
  const attachments = issueAttachments(r);

  return {
    id,
    provider: 'linear',
    title,
    url,
    status: issueStatus(r),
    team: issueTeam(r, id),
    ...(assignee && {assignee}),
    ...(priority && {priority}),
    labels: extractLabels(r.labels) ?? [],
    ...(description && {description}),
    ...(attachments.length && {attachments}),
  };
}

function issueStatus(
  r: Record<string, unknown>,
  fallback = 'unstarted',
): LinearStatus {
  const state = asRecord(r.state) ?? asRecord(r.status);

  return {
    name: asString(state?.name) ?? asString(r.status) ?? 'Unknown',
    type: asString(state?.type) ?? asString(r.statusType) ?? fallback,
  };
}

function issueTeam(
  r: Record<string, unknown>,
  id: string,
): LinearIssue['team'] {
  const team = asRecord(r.team);

  return {
    // The ID's prefix is the team's key; `get_issue` names the team but doesn't give its key.
    key: asString(team?.key) ?? id.slice(0, id.lastIndexOf('-')),
    name: asString(team?.name) ?? asString(r.team) ?? '',
  };
}

function issueAttachments(
  r: Record<string, unknown>,
): NonNullable<LinearIssue['attachments']> {
  return extractArray(r, ['attachments']).flatMap(a => {
    const title = asString(asRecord(a)?.title);
    const url = asString(asRecord(a)?.url);

    return title && url ? [{title, url}] : [];
  });
}

/**
 * A team's statuses as `list_issue_statuses` gives them (`[{id, type, name}]`), in the team's display order.
 * Within each type the call lists them in reverse (Linear shows In Progress, Review, Blocked; the call gives Blocked,
 * Review, In Progress), so each type's run is turned around; the types keep the order they first appear in.
 */
export function parseStatuses(raw: unknown): LinearStatus[] {
  const byType = new Map<string, LinearStatus[]>();

  for (const row of extractArray(raw, ['statuses', 'states', 'nodes'])) {
    const name = asString(asRecord(row)?.name);
    const type = asString(asRecord(row)?.type);
    if (!name || !type) continue;
    byType.set(type, [...(byType.get(type) ?? []), {name, type}]);
  }

  return [...byType.values()].flatMap(list => list.reverse());
}
