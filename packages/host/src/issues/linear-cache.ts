import {createHash} from 'node:crypto';

import type {ProjectLinearView} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {
  fetchLinearSnapshot,
  linksFromSnapshot,
  planFromSnapshot,
  snapshotComplete,
  type LinearSnapshot,
} from './issue-service';

// Tickets Linear could not fully read are shown with a warning and reread sooner.
const ttl = (snapshot: LinearSnapshot) =>
  snapshotComplete(snapshot) ? 5 * 60_000 : 60_000;

function partialWarning(snapshot: LinearSnapshot): string | undefined {
  if (snapshotComplete(snapshot)) return undefined;

  return snapshot.warnings[0] ?? 'Some ticket details could not be verified.';
}

// Nothing could be read: an outage, not one ticket that is gone or hidden.
const nothingRead = (snapshot: LinearSnapshot) =>
  !snapshotComplete(snapshot) &&
  !snapshot.projects.length &&
  !snapshot.details.length &&
  !snapshot.extraIssues.length;

// A linked project that could not be read keeps the row and tickets it had: a failed read is not an empty project.
function keepUnlisted(snapshot: LinearSnapshot, previous: LinearSnapshot) {
  if (!snapshot.unread.length && !snapshot.unlisted.length) return;

  // The listing may still have worked: its tickets are the live ones.
  for (const {id, issueIds} of snapshot.unread) {
    const before = previous.projects.find(p => p.id === id);
    if (before) snapshot.projects.push({...before, issueIds});
  }

  const have = new Set([
    ...snapshot.details.map(d => d.issue.id),
    ...snapshot.extraIssues.map(i => i.id),
  ]);

  const statuses = new Map(snapshot.statuses);
  const old = new Map(previous.statuses);

  for (const listId of snapshot.unlisted) {
    const project = snapshot.projects.find(p => p.id === listId);
    const before = previous.projects.find(p => p.id === listId);
    if (!project || !before) continue;

    for (const id of before.issueIds) {
      if (!project.issueIds.includes(id)) project.issueIds.push(id);
      if (have.has(id)) continue;
      const detail = previous.details.find(d => d.issue.id === id);
      const extra = previous.extraIssues.find(i => i.id === id);

      if (detail) snapshot.details.push(detail);
      else if (extra) snapshot.extraIssues.push(extra);
      else continue;
      have.add(id);

      // Only the statuses the kept tickets need: nothing else may look verified.
      for (const key of [id, ...(detail?.blockers ?? [])]) {
        const status = old.get(key);
        if (status && !statuses.has(key)) statuses.set(key, status);
      }
    }
  }

  snapshot.statuses = [...statuses];

  // Kept rows go back where they were: the order of projects is part of every ticket's revision.
  const order = <T>(rows: T[], was: T[], id: (row: T) => string) => {
    const at = new Map(was.map((row, index) => [id(row), index]));
    const place = (row: T) => at.get(id(row)) ?? was.length;

    rows.sort((a, b) => place(a) - place(b));
  };

  order(snapshot.projects, previous.projects, p => p.id);
  order(snapshot.details, previous.details, d => d.issue.id);
  order(snapshot.extraIssues, previous.extraIssues, i => i.id);
}

const cacheFile = (workspaceId: string, groupId: string) =>
  'linear-cache/' + hash([workspaceId, groupId]) + '.json';

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface Entry {
  key: string;
  at: number;
  snapshot: LinearSnapshot;
  unavailable?: boolean;
}
type Context = Pick<
  AppContext,
  'storage' | 'events' | 'store' | 'mcpService' | 'todos'
>;
type Mode = 'refresh' | 'cached';

/** One host/account-local entry per group. Cache remote facts only: worktrees and threads change independently. */
export function createLinearCache(
  ctx: Context,
  load = fetchLinearSnapshot,
  now = Date.now,
): LinearCache {
  const running = new Map<string, Promise<ProjectLinearView>>();
  const recent = new Map<string, Entry>();

  const documents = ctx.storage.documents;

  function identity(workspaceId: string, groupId: string) {
    const project = ctx.store.workspace(workspaceId);
    const group = project?.groups?.find(g => g.id === groupId);
    if (!project || (!group && groupId !== 'default'))
      throw new Error('Project not found.');
    const server = ctx.todos?.linearServer() ?? 'linear';
    const account = ctx.mcpService?.cacheAccount(server);

    return {
      key: hash([
        1,
        workspaceId,
        groupId,
        server,
        account,
        group?.issueIds,
        group?.linearProjectIds,
        group?.linearInitiativeIds,
      ]),
      account,
      server,
      linked: Boolean(
        group?.issueIds.length ||
        group?.linearProjectIds.length ||
        group?.linearInitiativeIds?.length,
      ),
    };
  }

  async function read(
    workspaceId: string,
    groupId: string,
    mode?: Mode,
  ): Promise<ProjectLinearView> {
    const {key, account, server, linked} = identity(workspaceId, groupId);
    const file = cacheFile(workspaceId, groupId);

    const project = (
      entry: Entry,
      warning?: string,
      refreshing = false,
    ): ProjectLinearView => {
      if (identity(workspaceId, groupId).key !== key)
        throw new Error(
          'Linear links or account changed. Refresh the project.',
        );
      const plan = planFromSnapshot(ctx, workspaceId, groupId, entry.snapshot);

      return {
        plan,
        links: linksFromSnapshot(entry.snapshot),
        fetchedAt: entry.at,
        warning,
        refreshing,
      };
    };

    if (!account || !linked) {
      const snapshot = await load(ctx, workspaceId, groupId);

      return project({key, at: now(), snapshot}, snapshot.warnings[0]);
    }

    let saved = recent.get(file);

    if (!saved) {
      try {
        const raw = await documents.read(file);

        if (raw) {
          const parsed: Entry = JSON.parse(raw);

          if (parsed.key === key && Number.isFinite(parsed.at)) {
            project(parsed);
            saved = parsed;
            recent.set(file, parsed);
          }
        }
      } catch {
        /* Invalid or inaccessible cache: use live data. */
      }
    }

    if (saved?.key !== key) saved = undefined;
    const offline = ctx.mcpService?.server(server)?.state !== 'connected';

    const unavailable = 'Linear is unavailable. Showing saved tickets.';

    if (saved && mode !== 'refresh') {
      const age = now() - saved.at;
      if (mode === 'cached' || (age >= 0 && age < ttl(saved.snapshot)))
        return project(
          saved,
          saved.unavailable || offline
            ? unavailable
            : partialWarning(saved.snapshot),
          running.has(key),
        );
    }

    async function refresh(): Promise<ProjectLinearView> {
      // A queued refresh starts after an earlier one may have saved newer tickets.
      const last = recent.get(file);
      const previous = last?.key === key ? last : undefined;

      try {
        const snapshot = await load(ctx, workspaceId, groupId);
        const next = {key, at: now(), snapshot};
        const empty = nothingRead(snapshot);

        if (empty && previous) throw new Error('Linear returned no data.');
        if (previous) keepUnlisted(snapshot, previous.snapshot);

        const view = project(next, partialWarning(snapshot));

        if (empty) return view;
        recent.set(file, next);

        try {
          await documents.write(file, JSON.stringify(next));
        } catch {
          view.warning = 'Could not save tickets for the next session.';
        }

        return view;
      } catch (err) {
        if (!previous) throw err;
        const fallback = project(previous, unavailable);

        if (!previous.unavailable) {
          previous.unavailable = true;
          await documents.write(file, JSON.stringify(previous)).catch(() => {});
        }

        return fallback;
      }
    }

    let request = running.get(key);

    // A running fetch may predate what an explicit refresh wants to see: start another one after it.
    if (!request || mode === 'refresh') {
      const started = (
        request ? request.then(refresh, refresh) : refresh()
      ).finally(() => {
        if (running.get(key) === started) running.delete(key);
      });

      request = started;
      running.set(key, started);

      if (saved) {
        void request
          .then(() =>
            ctx.events.push('projectLinearChanged', {workspaceId, groupId}),
          )
          .catch(() => {});
      }
    }

    if (saved && !mode)
      return project(saved, 'Refreshing saved tickets…', true);

    return request;
  }

  return Object.assign(read, {forget: (file: string) => recent.delete(file)});
}

interface LinearCache {
  (
    workspaceId: string,
    groupId: string,
    mode?: Mode,
  ): Promise<ProjectLinearView>;
  forget(file: string): boolean;
}

export async function forgetLinearGroup(
  ctx: AppContext,
  workspaceId: string,
  groupId: string,
): Promise<void> {
  const file = cacheFile(workspaceId, groupId);
  caches.get(ctx)?.forget(file);
  if (await ctx.storage.documents.version(file))
    await ctx.storage.documents.write(file, 'null');
}

const caches = new WeakMap<AppContext, ReturnType<typeof createLinearCache>>();

export function projectLinear(
  ctx: AppContext,
  workspaceId: string,
  groupId: string,
  mode?: Mode,
): Promise<ProjectLinearView> {
  let cache = caches.get(ctx);

  if (!cache) {
    cache = createLinearCache(ctx);
    caches.set(ctx, cache);
  }

  return cache(workspaceId, groupId, mode);
}

/** Loop just moved a ticket: reread every linked group of the project so no page shows the old status. */
export async function refreshLinearAfterProgress(
  ctx: AppContext,
  workspaceId: string,
): Promise<void> {
  for (const group of ctx.store.workspace(workspaceId)?.groups ?? []) {
    if (
      !group.issueIds.length &&
      !group.linearProjectIds.length &&
      !group.linearInitiativeIds?.length
    )
      continue;
    await projectLinear(ctx, workspaceId, group.id, 'refresh').catch(() => {});
    ctx.events.push('projectLinearChanged', {workspaceId, groupId: group.id});
  }
}
