import type {BranchPr} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import type {ThreadMeta} from '../stores/workspace/types';
import {advanceLinearIssue, type LinearProgressTarget} from './linear-progress';
import {projectsEnabled} from './projects-flag';

function linkedIssue(t: ThreadMeta) {
  const link = t.issue;
  if (
    !t.archivedAt &&
    !t.reviewOf &&
    (link?.provider ?? 'linear') === 'linear' &&
    (link?.source === 'start' || link?.source === 'user')
  )
    return link.id;
}

function explicitLinearIssue(t: ThreadMeta) {
  const link = t.issue;
  if (
    !t.reviewOf &&
    (link?.provider ?? 'linear') === 'linear' &&
    (link?.source === 'start' || link?.source === 'user')
  )
    return link.id;
}

/**
 * Inherit the Linear issue link and confirmed progress when a replacement thread continues
 * work in the same checkout (e.g. after `context-full`, interruption, or a linked continuation).
 */
export function inheritedLinearLineage(
  threads: readonly ThreadMeta[],
  opts: {
    workspaceId: string;
    worktreeId: string | null;
    startedBy?: string;
    isContextFull?: (threadId: string) => boolean;
  },
): Pick<ThreadMeta, 'issue' | 'linearProgress'> | undefined {
  const candidates: ThreadMeta[] = [];

  if (opts.startedBy) {
    const parent = threads.find(t => t.id === opts.startedBy);

    if (
      parent &&
      parent.workspaceId === opts.workspaceId &&
      (parent.worktreeId ?? null) === (opts.worktreeId ?? null) &&
      explicitLinearIssue(parent)
    ) {
      candidates.push(parent);
    }
  } else if (opts.worktreeId) {
    for (const t of threads) {
      if (
        t.workspaceId !== opts.workspaceId ||
        (t.worktreeId ?? null) !== opts.worktreeId ||
        !explicitLinearIssue(t)
      )
        continue;

      if (
        opts.isContextFull?.(t.id) ||
        t.interrupted ||
        Boolean(t.archivedAt)
      ) {
        candidates.push(t);
      }
    }
  }

  if (!candidates.length) return undefined;
  const issueIds = new Set(
    candidates
      .map(explicitLinearIssue)
      .filter((id): id is string => Boolean(id)),
  );

  if (issueIds.size !== 1) return undefined;

  const latest = [...candidates].sort((a, b) => b.updatedAt - a.updatedAt)[0]!;
  const mergedProgress: NonNullable<ThreadMeta['linearProgress']> = {};

  for (const t of candidates) {
    if (t.linearProgress?.started) mergedProgress.started = true;
    if (t.linearProgress?.review) mergedProgress.review = true;
    if (t.linearProgress?.completed) mergedProgress.completed = true;
  }

  return {
    issue: latest.issue ? {...latest.issue} : undefined,
    ...(Object.keys(mergedProgress).length > 0 && {
      linearProgress: mergedProgress,
    }),
  };
}

export function createLinearTriggers(
  ctx: AppContext,
  refresh: (ctx: AppContext, workspaceId: string) => void | Promise<void>,
  advance = advanceLinearIssue,
  boot = Date.now(),
): {
  turnStarted(threadId: string): Promise<void> | undefined;
  threadPr(threadId: string, pr: BranchPr): Promise<void> | undefined;
  worktreePr(
    workspaceId: string,
    worktreeId: string,
    pr: BranchPr,
  ): Promise<void> | undefined;
} {
  const pending = new Map<string, Promise<void>>();
  const inFlight = new Set<string>();
  const drafts = new Set<string>();
  const activePrs = new Set<string>();

  function enabled(t: ThreadMeta) {
    if (!projectsEnabled(ctx)) return false;
    const project = ctx.store.workspace(t.workspaceId);
    if (!project) return false;
    const group =
      project.groups?.find(g =>
        t.worktreeId
          ? g.worktreeIds.includes(t.worktreeId)
          : g.id === t.workspaceGroupId,
      ) ?? project.groups?.find(g => g.id === 'default');

    return group?.autoLinearStatus !== false;
  }

  function trigger(t: ThreadMeta, target: LinearProgressTarget) {
    if (!projectsEnabled(ctx) || !enabled(t)) return;
    const id = linkedIssue(t);
    const flightKey = `${t.id}:${target}`;
    if (
      !id ||
      t.linearProgress?.[target] ||
      inFlight.has(flightKey) ||
      (t.owner && t.owner.hostId !== ctx.store.hostId)
    )
      return;

    inFlight.add(flightKey);

    // A PR can appear while the first turn's status update is still in flight.
    const task = (pending.get(t.id) ?? Promise.resolve())
      .then(async () => {
        const current = ctx.store.thread(t.id);
        if (
          !current ||
          current.linearProgress?.[target] ||
          linkedIssue(current) !== id ||
          !enabled(current)
        )
          return;
        if (!(await advance(ctx, id, target))) return;

        // Record progress only after MCP confirms the transition.
        const latest = ctx.store.thread(t.id);

        if (latest) {
          try {
            ctx.store.updateThread(t.id, {
              linearProgress: {...latest.linearProgress, [target]: true},
            });
          } catch (error) {
            console.warn('Could not record Linear progress', error);
          }
        }

        await refresh(ctx, t.workspaceId);
      })
      .catch(error => {
        console.warn('Could not sync Linear status', error);
        ctx.env.desktop?.notify?.({
          title: 'Linear sync failed',
          body: 'Check the issue status in Linear.',
          threadId: t.id,
        });
      })
      .finally(() => {
        inFlight.delete(flightKey);
        if (pending.get(t.id) === task) pending.delete(t.id);
      });

    pending.set(t.id, task);

    return task;
  }

  // Threads without a worktree share the main checkout, so `worktreeId` may be absent.
  function worktreePr(
    workspaceId: string,
    worktreeId: string | null | undefined,
    pr: BranchPr,
  ) {
    const linked = ctx.store.threads.filter(
      t =>
        t.workspaceId === workspaceId &&
        (t.worktreeId || null) === (worktreeId || null) &&
        linkedIssue(t),
    );

    // The PR belongs to the checkout. Don't guess which ticket it concerns when threads share it.
    if (!linked.length || new Set(linked.map(linkedIssue)).size !== 1) return;
    // Keep the same owner for a draft and its review/merge transitions when a follow-up thread joins.
    const first = linked.sort((a, b) => a.createdAt - b.createdAt)[0];
    if (first) return observe(first, pr);
  }

  function observe(t: ThreadMeta, pr: BranchPr) {
    if (!linkedIssue(t)) return;
    const key = t.id + ':' + pr.url;
    const since = Math.max(boot, t.createdAt);

    if (pr.state === 'draft') {
      drafts.add(key);
      activePrs.add(key);

      return;
    }

    if (pr.state === 'open') {
      activePrs.add(key);
      if (t.linearProgress?.review) return;
      // Polls also return PRs already open at startup. Only act on new ones or a witnessed draft becoming ready.
      if (!drafts.delete(key) && (!pr.createdAt || pr.createdAt < since))
        return;

      return trigger(t, 'review');
    }

    if (pr.state === 'merged') {
      if (t.linearProgress?.completed) return;
      const witnessed = activePrs.delete(key) || drafts.delete(key);
      const mergedFresh = pr.closedAt
        ? pr.closedAt >= since
        : Boolean(pr.createdAt && pr.createdAt >= since);

      if (!witnessed && !mergedFresh) return;

      return trigger(t, 'completed');
    }
  }

  return {
    turnStarted(threadId: string) {
      const t = ctx.store.thread(threadId);
      if (!t || !linkedIssue(t) || t.linearProgress?.started) return;
      // The registry has appended the live event. Older threads have no marker; their history still counts.
      const events = ctx.threads.cachedEvents(threadId);
      if (
        !events.length ||
        events.findIndex(e => e.type === 'turn.started') !== events.length - 1
      )
        return;

      return trigger(t, 'started');
    },
    threadPr(threadId: string, pr: BranchPr) {
      const t = ctx.store.thread(threadId);
      if (!t || !linkedIssue(t)) return;

      return worktreePr(t.workspaceId, t.worktreeId, pr);
    },
    worktreePr,
  };
}
