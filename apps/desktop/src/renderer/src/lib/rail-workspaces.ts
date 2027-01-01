import {useSyncExternalStore} from 'react';

import {viewState} from './view-state';

const VIEW_STATE_KEY = 'pinnedWorkspaces';
/** Default total workspace tiles shown in the rail before collapsing the rest under "+N". */
export const RAIL_VISIBLE_CAP = 5;
/** Total workspace tiles shown in labeled ("Show workspace names") mode so "+N" stays above the fold. */
export const RAIL_LABELED_VISIBLE_CAP = 4;
/** Minimum unpinned workspaces kept visible when collapsed, even when many are pinned. */
export const RAIL_MIN_UNPINNED = 2;

const EMPTY: readonly string[] = [];
const listeners = new Set<() => void>();
let cachedRaw: unknown;
let cachedIds: readonly string[] = EMPTY;

function parsePinned(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return EMPTY;
  const seen = new Set<string>();
  const out: string[] = [];

  for (const item of raw) {
    if (typeof item !== 'string' || !item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }

  return out.length === 0 ? EMPTY : out;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const offRemote = viewState.subscribe(VIEW_STATE_KEY, listener);

  return () => {
    listeners.delete(listener);
    offRemote();
  };
}

/** Ordered list of workspace IDs pinned to the top of the rail. */
export function getPinnedWorkspaces(): readonly string[] {
  const raw = viewState.get(VIEW_STATE_KEY);

  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedIds = parsePinned(raw);
  }

  return cachedIds;
}

/** Replaces the pinned workspace list and persists it to host view state. */
function setPinnedWorkspaces(ids: readonly string[]): void {
  const next = parsePinned(ids);
  const current = getPinnedWorkspaces();
  if (
    next.length === current.length &&
    next.every((id, i) => id === current[i])
  )
    return;

  cachedRaw = next.length === 0 ? undefined : next;
  cachedIds = next;
  viewState.set(VIEW_STATE_KEY, next.length === 0 ? undefined : [...next]);
  emit();
}

/** Pins a workspace to the end of the pinned group, or unpins it if already pinned. */
export function toggleWorkspacePin(id: string): void {
  const current = getPinnedWorkspaces();

  if (current.includes(id)) {
    setPinnedWorkspaces(current.filter(item => item !== id));
  } else {
    setPinnedWorkspaces([...current, id]);
  }
}

/**
 * Pure reorder helper for pinned workspace IDs.
 * When expectedSavedIds is provided, cancels the reorder and returns `current` unchanged
 * if the saved pin list changed since the drag started (e.g. from another window).
 */
export function movePinnedId(
  current: readonly string[],
  id: string,
  index: number,
  expectedSavedIds?: readonly string[],
  knownProjectIds?: ReadonlySet<string>,
): string[] {
  if (expectedSavedIds) {
    const unchanged =
      current.length === expectedSavedIds.length &&
      current.every((item, i) => item === expectedSavedIds[i]);

    if (!unchanged) return [...current];
  }

  const list = knownProjectIds
    ? current.filter(item => knownProjectIds.has(item))
    : [...current];

  const from = list.indexOf(id);
  if (from === -1) return [...current];
  const clamped = Math.max(0, Math.min(list.length - 1, index));
  if (from === clamped) return [...current];
  list.splice(from, 1);
  list.splice(clamped, 0, id);

  return list;
}

/** Moves a pinned workspace to index within the pinned group, cancelling if saved pins changed mid-drag. */
export function reorderPinnedWorkspace(
  id: string,
  index: number,
  expectedSavedIds?: readonly string[],
  knownProjectIds?: ReadonlySet<string>,
): void {
  setPinnedWorkspaces(
    movePinnedId(
      getPinnedWorkspaces(),
      id,
      index,
      expectedSavedIds,
      knownProjectIds,
    ),
  );
}

export function usePinnedWorkspaces(): readonly string[] {
  return useSyncExternalStore(subscribe, getPinnedWorkspaces);
}

/** Splits projects into pinned (in pin order) and unpinned (in host order), plus the combined rail order. */
export function orderProjectsWithPins<T extends {id: string}>(
  projects: readonly T[],
  pinnedIds: readonly string[],
): {
  pinned: T[];
  unpinned: T[];
  ordered: T[];
} {
  if (pinnedIds.length === 0) {
    const unpinned = [...projects];

    return {pinned: [], unpinned, ordered: unpinned};
  }

  const byId = new Map(projects.map(p => [p.id, p]));
  const pinned: T[] = [];
  const pinnedSet = new Set<string>();

  for (const id of pinnedIds) {
    const project = byId.get(id);
    if (!project || pinnedSet.has(id)) continue;
    pinnedSet.add(id);
    pinned.push(project);
  }

  const unpinned = projects.filter(p => !pinnedSet.has(p.id));

  return {
    pinned,
    unpinned,
    ordered: [...pinned, ...unpinned],
  };
}

/**
 * Partitions rail workspaces into pinned, visible unpinned, and collapsed hidden unpinned.
 * When collapsed, the active workspace is always kept visible even if it sits beyond the cap.
 */
export function partitionRailWorkspaces<T extends {id: string}>(
  projects: readonly T[],
  pinnedIds: readonly string[],
  options: {
    expanded: boolean;
    activeProjectId: string | null;
    visibleCap?: number;
    minUnpinned?: number;
  },
): {
  pinned: T[];
  unpinned: T[];
  ordered: T[];
  visibleUnpinned: T[];
  hiddenUnpinned: T[];
  promotedActiveId: string | null;
  hasOverflow: boolean;
} {
  const visibleCap = options.visibleCap ?? RAIL_VISIBLE_CAP;
  const minUnpinned = options.minUnpinned ?? RAIL_MIN_UNPINNED;
  const {pinned, unpinned, ordered} = orderProjectsWithPins(
    projects,
    pinnedIds,
  );

  const unpinnedCap = Math.max(minUnpinned, visibleCap - pinned.length);
  // Don't hide a single workspace behind a "+1" tile that occupies the same slot.
  const hasOverflow = unpinned.length > unpinnedCap + 1;

  if (options.expanded || !hasOverflow) {
    return {
      pinned,
      unpinned,
      ordered,
      visibleUnpinned: unpinned,
      hiddenUnpinned: [],
      promotedActiveId: null,
      hasOverflow,
    };
  }

  const head = unpinned.slice(0, unpinnedCap);
  const tail = unpinned.slice(unpinnedCap);
  const activeInTail = options.activeProjectId
    ? tail.find(p => p.id === options.activeProjectId)
    : undefined;

  if (activeInTail) {
    const displaced = head[unpinnedCap - 1]!;

    return {
      pinned,
      unpinned,
      ordered,
      visibleUnpinned: [...head.slice(0, unpinnedCap - 1), activeInTail],
      hiddenUnpinned: [
        displaced,
        ...tail.filter(p => p.id !== activeInTail.id),
      ],
      promotedActiveId: activeInTail.id,
      hasOverflow: true,
    };
  }

  return {
    pinned,
    unpinned,
    ordered,
    visibleUnpinned: head,
    hiddenUnpinned: tail,
    promotedActiveId: null,
    hasOverflow: true,
  };
}
