import type {Placement} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useSyncExternalStore} from 'react';

import {viewState} from '@/lib/view-state';

/**
 * Which machine each project shows in the sidebar, this computer's places or Cloud's, and whether it has a Cloud to
 * switch to. Shared by the project's row, where the switch is, and its places below, which know whether Cloud exists.
 * The side is remembered per project.
 */
const sides = new Map<string, Placement>();
const switchable = new Map<string, boolean>();
// Listeners per project, so one project's change doesn't make every project's hooks check again.
const listeners = new Map<string, Set<() => void>>();

/** Each project's side, in the host's view state. */
const KEY = 'machineSides';

const stored = (): Record<string, Placement> => {
  const value = viewState.get(KEY);

  return typeof value === 'object' && value !== null
    ? {...(value as Record<string, Placement>)}
    : {};
};

const emit = (workspaceId: string) =>
  listeners.get(workspaceId)?.forEach(l => l());

const subscribers = new Map<string, (l: () => void) => () => void>();

/** A stable subscribe function per project, as useSyncExternalStore resubscribes when it changes. */
function subscribeTo(workspaceId: string) {
  let subscribe = subscribers.get(workspaceId);

  if (!subscribe) {
    subscribe = (l: () => void) => {
      let set = listeners.get(workspaceId);
      if (!set) listeners.set(workspaceId, (set = new Set()));
      set.add(l);

      return () => {
        set.delete(l);
      };
    };

    subscribers.set(workspaceId, subscribe);
  }

  return subscribe;
}

/** The side remembered for the project. Whether Cloud is shown at all is the `cloud` feature flag's call, not this. */
export function getMachineSide(workspaceId: string): Placement {
  let side = sides.get(workspaceId);

  if (!side) {
    side = stored()[workspaceId] === 'cloud' ? 'cloud' : 'local';
    sides.set(workspaceId, side);
  }

  return side;
}

function setSide(workspaceId: string, side: Placement) {
  if (getMachineSide(workspaceId) === side) return;
  sides.set(workspaceId, side);
  viewState.set(KEY, {...stored(), [workspaceId]: side});
  emit(workspaceId);
}

// Another window or device switched a side: projects read theirs again.
viewState.subscribe(KEY, () => {
  const ids = [...sides.keys()];
  sides.clear();
  for (const id of ids) emit(id);
});

/** Called by the project's places once they know whether it has a Cloud (it needs a git repository). */
export function setSwitchable(workspaceId: string, value: boolean): void {
  if ((switchable.get(workspaceId) ?? false) === value) return;
  switchable.set(workspaceId, value);
  emit(workspaceId);
}

export function useMachineSide(
  workspaceId: string,
): readonly [Placement, (side: Placement) => void] {
  const side = useSyncExternalStore(subscribeTo(workspaceId), () =>
    getMachineSide(workspaceId),
  );

  const set = useCallback(
    (next: Placement) => setSide(workspaceId, next),
    [workspaceId],
  );

  return [side, set] as const;
}

export function getSwitchable(workspaceId: string): boolean {
  return switchable.get(workspaceId) ?? false;
}

export function useSwitchable(workspaceId: string): boolean {
  return useSyncExternalStore(subscribeTo(workspaceId), () =>
    getSwitchable(workspaceId),
  );
}
