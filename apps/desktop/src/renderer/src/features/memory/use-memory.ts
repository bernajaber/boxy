import {
  type MemoryEntry,
  type MemoryProposal,
  type MemoryScope,
  memoryScopeKey,
} from '@n8n-werk/protocol';
import type {
  Workspace,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useMemo, useState} from 'react';

import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

/**
 * A place memory is kept: yours, one workspace's (a `Project`, by its id), one named project's inside a workspace
 * (a `WorkspaceGroup`), or an outside system's.
 */
export interface MemoryPlace {
  key: string;
  scope: MemoryScope;
  /** "You", the workspace's name, or "<project> · <workspace>" for a named project. */
  name: string;
  /** The workspace it's named after or sits in; absent for yours. */
  project?: Workspace;
  /** The named project it belongs to, for a `group` scope. */
  group?: Pick<WorkspaceGroup, 'id' | 'name'>;
}

/** The memory of one named project: read only by the threads that belong to it. */
export function groupPlace(
  project: Workspace,
  group: Pick<WorkspaceGroup, 'id' | 'name'>,
): MemoryPlace {
  const scope: MemoryScope = {
    kind: 'group',
    workspaceId: project.id,
    groupId: group.id,
  };

  return {
    key: memoryScopeKey(scope),
    scope,
    name: `${group.name} · ${project.name}`,
    project,
    group: {id: group.id, name: group.name},
  };
}

/** What the Memory page shows: what waits for approval, or one place's entries. */
export type MemoryView = 'pending' | `scope:${string}`;

export const placeView = (key: string): MemoryView => `scope:${key}`;

/**
 * Yours, then each workspace's in sidebar order, each followed by its named projects', then each outside system's
 * shared memory. Workspaces with memory off have none, and neither does "No project" (the group `default`).
 */
function placesOf(
  projects: Workspace[],
  systems: readonly string[] = [],
): MemoryPlace[] {
  const out = new Map<string, MemoryPlace>([
    ['user', {key: 'user', scope: {kind: 'user'}, name: 'You'}],
  ]);

  for (const p of projects) {
    if (p.memoryOff) continue;
    const scope: MemoryScope = {kind: 'workspace', workspaceId: p.id};
    const key = memoryScopeKey(scope);
    out.set(key, {key, scope, name: p.name, project: p});

    for (const g of p.groups ?? []) {
      if (g.id === 'default') continue;
      const place = groupPlace(p, g);
      out.set(place.key, place);
    }
  }

  for (const name of [...systems].sort()) {
    const scope: MemoryScope = {kind: 'system', name};
    const key = memoryScopeKey(scope);
    out.set(key, {key, scope, name: `${name} (shared)`});
  }

  return [...out.values()];
}

/**
 * Everything the Memory page and its sidebar share: the places, how many active entries each holds, what waits for
 * approval, and the open thread. Reuses the workspace and session already loaded by `App`, and defers fetching the
 * full entry counts until the Memory page is actually opened so it doesn't compete with initial thread boot.
 */
export function useMemory(options: {
  projects: Workspace[];
  workspaceId: string | null;
  active: boolean;
}) {
  const {projects, workspaceId, active} = options;
  const [counts, setCounts] = useState<Map<string, number>>(new Map());
  const [pending, setPending] = useState<MemoryProposal[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [systems, setSystems] = useState<string[]>([]);
  const places = useMemo(
    () => placesOf(projects, systems),
    [projects, systems],
  );

  // Every workspace push brings new project objects, e.g. when a turn starts or ends; entries are fetched again only
  // when the places they're kept in change, not on each push.
  const scopesKey = places.map(p => p.key).join('\n');
  const scopes = useMemo(
    () => places.map(p => p.scope),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the scopes, not the places' identity
    [scopesKey],
  );

  const refreshPending = useCallback(async () => {
    try {
      setPending(await host.memoryProposals());
    } catch {
      // Badge count is non-critical; the Memory page surfaces errors when opened.
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [entries, proposals, storedScopes] = await Promise.all([
        findAll(scopes),
        host.memoryProposals(),
        host.memoryScopes(),
      ]);

      const next = new Map<string, number>();

      for (const e of entries) {
        const key = memoryScopeKey(e.scope);
        next.set(key, (next.get(key) ?? 0) + 1);
      }

      setCounts(next);
      setPending(proposals);
      // Systems that have entries, or a change waiting to start one.
      const names = [
        ...storedScopes.map(s => s.scope),
        ...proposals.map(p => p.scope),
      ].flatMap(s => (s.kind === 'system' ? [s.name] : []));

      const unique = [...new Set(names)].sort();
      setSystems(prev => (prev.join() === unique.join() ? prev : unique));
      setError(null);
    } catch (err) {
      setError(ipcErrorMessage(err));
    }
  }, [scopes]);

  useEffect(() => {
    if (active) {
      void refreshAll();

      return host.onMemoryChanged(() => void refreshAll());
    }

    // While Memory is closed, only keep the pending-proposals badge updated, deferred slightly so it doesn't
    // compete with the initial thread boot burst.
    const timer = setTimeout(() => void refreshPending(), 1_500);
    const off = host.onMemoryChanged(() => void refreshPending());

    return () => {
      clearTimeout(timer);
      off();
    };
  }, [active, refreshAll, refreshPending]);

  const threadProject = projects.find(p => p.id === workspaceId);

  return {
    projects,
    places,
    counts,
    pending,
    error,
    threadProject,
  };
}

export type MemoryData = ReturnType<typeof useMemory>;

/** The host takes 10 scopes per query, so ask in batches. */
export async function findAll(
  scopes: MemoryScope[],
  options: {text?: string; all?: boolean} = {},
): Promise<MemoryEntry[]> {
  const batches: MemoryScope[][] = [];
  for (let i = 0; i < scopes.length; i += 10)
    batches.push(scopes.slice(i, i + 10));

  const found = await Promise.all(
    batches.map(b =>
      host.memoryFind({
        scopes: b,
        ...(options.text?.trim() && {text: options.text.trim()}),
        all: options.all ?? false,
        limit: 500,
      }),
    ),
  );

  return found.flat();
}
