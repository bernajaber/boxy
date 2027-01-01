import {telemetry} from '@/lib/telemetry';

export interface PendingWorkspaceRailClick {
  seq: number;
  workspaceId: string;
  alreadyActive: boolean;
  botsExpanded: boolean;
}

let pending: PendingWorkspaceRailClick | null = null;
let seq = 0;
const listeners = new Set<() => void>();

/** Flushes an unsettled workspace click without sidebar placement/group_by so rapid navigation never drops it. */
function flushPending(click: PendingWorkspaceRailClick): void {
  telemetry.track('rail_item_clicked', {
    item: 'workspace',
    already_active: click.alreadyActive,
    bots_expanded: click.botsExpanded,
  });
}

/** Records a workspace click from the left rail so the sidebar emits telemetry with its settled state. */
export function recordWorkspaceRailClick(
  click: Omit<PendingWorkspaceRailClick, 'seq'>,
): void {
  if (pending) flushPending(pending);
  pending = {...click, seq: ++seq};
  listeners.forEach(listener => listener());
}

export function consumeWorkspaceRailClick(
  workspaceId: string,
  expectedSeq: number,
): PendingWorkspaceRailClick | null {
  if (
    !pending ||
    pending.workspaceId !== workspaceId ||
    pending.seq !== expectedSeq
  ) {
    return null;
  }

  const current = pending;
  pending = null;

  return current;
}

export function clearWorkspaceRailClick(): void {
  if (!pending) return;
  const current = pending;
  pending = null;
  flushPending(current);
  listeners.forEach(listener => listener());
}

export function getPendingWorkspaceRailClick(): PendingWorkspaceRailClick | null {
  return pending;
}

export function subscribeWorkspaceRailClick(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}
