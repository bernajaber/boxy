import type {Placement, ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import {host} from './host';
import {viewState} from './view-state';

/**
 * One checkout of a project: a worktree, or the main checkout (null). The main checkout is one per placement, so its
 * `placement` says which (Local when left out); a worktree is on one machine already.
 */
export interface Place {
  workspaceId: string;
  worktreeId: string | null;
  placement?: Placement;
}

/** Whether the thread works in a checkout on the user's computer. */
export function usesLocalCheckout(thread: ThreadSummary | undefined): boolean {
  return !!thread && thread.placement !== 'cloud';
}

/** A checkout's key, e.g. for the conflicts page: its worktree, or the main checkout. */
export const placeKey = (workspaceId: string, worktreeId: string | null) =>
  `${workspaceId}:${worktreeId ?? ''}`;

/**
 * A new thread's page in a place: its unsent text, files and tabs belong to that place alone. A sub-thread being
 * drafted under `parentId` has a page of its own, so each thread can have one alongside its place's.
 */
export const newThreadKey = (
  workspaceId: string,
  worktreeId: string | null,
  placement: Placement,
  parentId: string | null = null,
  groupId?: string,
): string => {
  const key = `new:${workspaceId}:${worktreeId ?? placement}`;
  if (parentId) return `${key}/${parentId}`;

  // Plain projects share a checkout. Leave the parent slot empty for their separate drafts.
  return !worktreeId && groupId && groupId !== 'default'
    ? `${key}//${groupId}`
    : key;
};

/** A new thread page's key read back: its project, its place ('local', 'cloud' or a worktree's id) and its parent or group. */
export function parseNewThreadKey(key: string): {
  workspaceId: string;
  place: string;
  parentId: string | null;
  groupId?: string;
} | null {
  if (!key.startsWith('new:')) return null;
  const rest = key.slice('new:'.length);
  const at = rest.indexOf(':');
  if (at < 0) return null;
  const [place = '', parentId, groupId] = rest.slice(at + 1).split('/');

  return {
    workspaceId: rest.slice(0, at),
    place,
    parentId: parentId || null,
    groupId,
  };
}

/** Whether two places are the same checkout. */
export const samePlace = (a: Place, b: Place) =>
  a.workspaceId === b.workspaceId &&
  a.worktreeId === b.worktreeId &&
  (a.worktreeId !== null ||
    (a.placement ?? 'local') === (b.placement ?? 'local'));

/**
 * The place's latest thread among those the sidebar lists there: archived threads and runs of the old automations
 * (listed with the bot that took each over) are left out.
 */
export function latestThreadIn(
  threads: readonly ThreadSummary[],
  place: Place,
): ThreadSummary | null {
  let latest: ThreadSummary | null = null;

  for (const t of threads) {
    if (t.archivedAt || t.automationId || t.reviewOf || t.privateTo) continue;
    if (
      !samePlace(
        {
          workspaceId: t.workspaceId,
          worktreeId: t.worktreeId ?? null,
          placement: t.placement,
        },
        place,
      )
    )
      continue;
    if (!latest || t.updatedAt > latest.updatedAt) latest = t;
  }

  return latest;
}

/** Goes to a place: its latest thread, or a new one there when it has none. */
export async function openPlace(
  threads: readonly ThreadSummary[],
  place: Place,
): Promise<void> {
  const latest = latestThreadIn(threads, place);

  if (latest) await host.openThread(latest.id);
  else
    await host.newThread(
      place.workspaceId,
      place.worktreeId ?? undefined,
      place.placement,
    );
}

/** A place's key for what it last showed: Local and Cloud's main checkouts are two places. */
const viewKey = (place: Place) =>
  `${place.workspaceId}:${place.worktreeId ?? place.placement ?? 'local'}`;

const VIEWS_KEY = 'placeViews';
const PROJECT_PLACES_KEY = 'projectPlaces';

export const MAX_PLACE_VIEWS = 200;
export const MAX_PROJECT_PLACES = 200;

const kept = <T>(key: string): Record<string, T> => {
  const value = viewState.get(key);

  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? {...(value as Record<string, T>)}
    : {};
};

/**
 * Sets `key` as the most recently used entry in `record` and drops the oldest keys when over `max`.
 * Deleting before re-inserting moves `key` to the end of insertion order.
 */
function putLru<T>(
  record: Record<string, T>,
  key: string,
  value: T,
  max: number,
): void {
  delete record[key];
  record[key] = value;

  const keys = Object.keys(record);

  if (keys.length > max) {
    const excess = keys.length - max;
    for (let i = 0; i < excess; i++) delete record[keys[i]!];
  }
}

/** What each place last showed: a thread's id, or null for its new thread view. Kept by the host across restarts. */
const lastViews = (): Record<string, string | null> => kept(VIEWS_KEY);

/** The place each project was last in, so going back to a project lands in its checkout as it was left. */
const lastPlaces = (): Record<string, Place> => {
  const raw = kept<Place & {projectId?: string}>(PROJECT_PLACES_KEY);
  const out: Record<string, Place> = {};

  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue;
    const workspaceId = v.workspaceId ?? v.projectId;
    if (workspaceId)
      out[k] = {
        workspaceId,
        worktreeId: v.worktreeId ?? null,
        placement: v.placement,
      };
  }

  return out;
};

async function findThread(
  threads: readonly ThreadSummary[],
  workspaceId: string,
  last: string,
): Promise<ThreadSummary | undefined> {
  let thread = threads.find(t => t.id === last);

  if (!thread && typeof host.listWorkspaceThreads === 'function') {
    try {
      let offset = 0;

      for (;;) {
        const page = await host.listWorkspaceThreads(workspaceId, {
          limit: 1000,
          offset,
        });

        thread = page.threads.find(t => t.id === last);
        if (thread || !page.hasMore || page.threads.length === 0) break;
        offset += page.threads.length;
      }
    } catch {
      // Fall back to local threads if the host query fails.
    }
  }

  return thread;
}

/** Notes what a place shows now (a thread, or null for its new thread view), so going back to it returns there. */
export function rememberPlaceView(place: Place, threadId: string | null): void {
  const key = viewKey(place);
  const views = lastViews();
  const places = lastPlaces();
  const prev = places[place.workspaceId];
  const samePlaceAsBefore = prev !== undefined && samePlace(prev, place);

  if (
    key in views &&
    views[key] === threadId &&
    samePlaceAsBefore &&
    Object.keys(views).length <= MAX_PLACE_VIEWS &&
    Object.keys(places).length <= MAX_PROJECT_PLACES
  )
    return;

  putLru(views, key, threadId, MAX_PLACE_VIEWS);
  putLru(places, place.workspaceId, place, MAX_PROJECT_PLACES);
  viewState.set(VIEWS_KEY, views);
  viewState.set(PROJECT_PLACES_KEY, places);
}

/**
 * Goes back to a project as it was left: the place it was last in, as that place was left. A project never visited
 * opens its latest thread anywhere, or a new thread on Local when it has none.
 */
export async function returnToProject(
  threads: readonly ThreadSummary[],
  workspaceId: string,
): Promise<void> {
  const last = lastPlaces()[workspaceId];

  if (last) {
    try {
      await returnToPlace(threads, last);

      return;
    } catch {
      // Stale saved place (e.g. a removed worktree): fall back to the project's latest thread or main checkout.
    }
  }

  let latest: ThreadSummary | null = null;

  for (const t of threads) {
    if (t.workspaceId !== workspaceId) continue;
    if (t.archivedAt || t.automationId || t.reviewOf || t.privateTo) continue;
    if (!latest || t.updatedAt > latest.updatedAt) latest = t;
  }

  if (latest) await host.openThread(latest.id);
  else await host.newThread(workspaceId);
}

/**
 * Goes back to a place as it was left: the thread last open there, or its new thread view. A place never visited, or
 * whose thread is gone (archived, deleted, moved elsewhere), opens like `openPlace`.
 */
export async function returnToPlace(
  threads: readonly ThreadSummary[],
  place: Place,
): Promise<void> {
  const key = viewKey(place);
  const views = lastViews();
  const last = views[key];

  if (key in views && last === null) {
    try {
      await host.newThread(
        place.workspaceId,
        place.worktreeId ?? undefined,
        place.placement,
      );
    } catch (err) {
      if (!place.worktreeId || !/worktree not found/i.test(String(err)))
        throw err;
      await host.newThread(place.workspaceId, undefined, place.placement);
    }

    return;
  }

  const thread = last
    ? await findThread(threads, place.workspaceId, last)
    : undefined;

  if (
    thread &&
    !thread.archivedAt &&
    samePlace(
      {
        workspaceId: thread.workspaceId,
        worktreeId: thread.worktreeId ?? null,
        placement: thread.placement,
      },
      place,
    )
  )
    await host.openThread(thread.id);
  else {
    try {
      await openPlace(threads, place);
    } catch (err) {
      if (!place.worktreeId || !/worktree not found/i.test(String(err)))
        throw err;
      await openPlace(threads, {
        workspaceId: place.workspaceId,
        worktreeId: null,
        placement: place.placement,
      });
    }
  }
}

/** What the agent is asked when a merge or rebase hit conflicts, from the sidebar's notice or the conflicts page. */
const RESOLVE_CONFLICTS_PROMPT =
  "A merge or rebase here hit conflicts. Resolve them: look at `git status`, fix each conflicted file, stage them and finish the merge or rebase. Don't discard either side's changes without saying so.";

/**
 * The message asking the agent to resolve conflicts, paired with the intent that marks it as a conflict-resolution
 * card in the thread so a typed message is never mistaken for one.
 */
export function resolveConflictsRequest(
  paths: string[] = [],
  operation?: 'merge' | 'rebase',
): {text: string; intent: import('@n8n-werk/protocol').MessageIntent} {
  return {
    text: RESOLVE_CONFLICTS_PROMPT,
    intent: operation
      ? {kind: 'resolve', paths, operation}
      : {kind: 'resolve', paths},
  };
}
