import type {WorktreeStatus} from '@n8n-werk/protocol/host-api/types';

export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;
export const SNOOZE_MS = 48 * HOUR_MS;

export type StaleBranchStatus = Pick<
  WorktreeStatus,
  'branch' | 'defaultBranch' | 'current'
>;

export interface StaleBranchView {
  branch: string | null;
  onDefault: boolean;
  behind: number;
  age: string | null;
  dirty: boolean;
  diverged: boolean;
  conflicted: boolean;
  blocked: boolean;
  blockedNote: string | null;
  autoPullNote: string | null;
}

export function formatStaleAge(
  commitAt: number | undefined,
  now = Date.now(),
): string | null {
  if (!commitAt) return null;
  const ageMs = now - commitAt;
  if (ageMs < HOUR_MS) return null;
  if (ageMs >= 2 * WEEK_MS) return `${Math.floor(ageMs / WEEK_MS)}w old`;
  if (ageMs >= DAY_MS) return `${Math.floor(ageMs / DAY_MS)}d old`;

  return `${Math.floor(ageMs / HOUR_MS)}h old`;
}

function blockedNoteFor(
  blocked: boolean,
  integration: 'merge' | 'rebase' | null,
  conflicted: boolean,
): string | null {
  if (!blocked) return null;
  if (integration) return `${integration} in progress`;
  if (conflicted) return 'unresolved conflicts';

  return 'merge or rebase in progress';
}

function autoPullNoteFor(
  autoPull: boolean,
  dirty: boolean,
  diverged: boolean,
): string | null {
  if (!autoPull) return null;
  if (dirty) return 'uncommitted changes';
  if (diverged) return 'unpushed commits';

  return null;
}

export function deriveStaleBranchView(
  status: StaleBranchStatus | null,
  autoPull: boolean,
  integration: 'merge' | 'rebase' | null,
  now = Date.now(),
): StaleBranchView {
  const branch = status?.branch ?? null;
  const defaultBranch = status?.defaultBranch ?? null;
  const onDefault = Boolean(
    branch && defaultBranch && branch === defaultBranch,
  );

  const behind = onDefault ? (status?.current.upstreamBehind ?? 0) : 0;
  const age = onDefault
    ? formatStaleAge(status?.current.headCommitAt, now)
    : null;

  const dirty = Boolean(
    status &&
    (status.current.dirty > 0 ||
      status.current.conflicts > 0 ||
      status.current.unfinished),
  );

  const diverged = Boolean(status && (status.current.unpushed ?? 0) > 0);
  const conflicted = (status?.current.conflicts ?? 0) > 0;
  const blocked = conflicted || Boolean(status?.current.unfinished);

  return {
    branch,
    onDefault,
    behind,
    age,
    dirty,
    diverged,
    conflicted,
    blocked,
    blockedNote: blockedNoteFor(blocked, integration, conflicted),
    autoPullNote: autoPullNoteFor(autoPull, dirty, diverged),
  };
}

export function shouldShowStaleBranchTab({
  workspaceId,
  key,
  branch,
  onDefault,
  behind,
  snoozed,
  pullQueued,
  autoPull,
  busy,
  dirty,
  diverged,
  hasActiveFeedback,
  hasError,
}: {
  workspaceId: string | null;
  key: string | null;
  branch: string | null;
  onDefault: boolean;
  behind: number;
  snoozed: boolean;
  pullQueued: boolean;
  autoPull: boolean;
  busy: boolean;
  dirty: boolean;
  diverged: boolean;
  hasActiveFeedback: boolean;
  hasError: boolean;
}): boolean {
  if (!workspaceId || !key || !branch) return false;
  if (snoozed) return false;
  if (hasActiveFeedback) return true;
  // Once off the default branch or caught up, stale pull errors no longer apply.
  if (!onDefault || behind <= 0) return false;
  // GitQueueBar already shows a queued or running pull for this checkout.
  if (pullQueued && !hasError) return false;
  // When auto-pull is on and the checkout is clean and not diverged, it will fast-forward once idle: no need to nag.
  if (autoPull && busy && !dirty && !diverged && !hasError) return false;

  return true;
}

export function pullActionLabel({
  branch,
  behind,
  pulling,
  hasError,
}: {
  branch: string;
  behind: number;
  pulling: boolean;
  hasError: boolean;
}): string {
  if (pulling) return `Pulling ${branch}…`;

  const target =
    behind > 0 ? `${behind} ${behind === 1 ? 'commit' : 'commits'}` : branch;

  return hasError ? `Retry pulling ${target}` : `Pull ${target}`;
}

export function blockedPullTooltip(
  integration: 'merge' | 'rebase' | null,
): string {
  return integration
    ? `Finish or abort the ${integration} first`
    : 'Resolve the conflicts first';
}

export interface PullErrorRecord {
  key: string;
  branch: string;
  behind: number;
  message: string;
}

/** Drop a pull error once the branch switches or behind count changes (e.g. pulled externally). */
export function activePullError(
  errorState: PullErrorRecord | null,
  {
    key,
    branch,
    onDefault,
    behind,
  }: {
    key: string | null;
    branch: string | null;
    onDefault: boolean;
    behind: number;
  },
): string | null {
  if (!errorState || !key || !onDefault || behind <= 0) return null;
  if (errorState.key !== key) return null;
  if (errorState.branch !== branch || errorState.behind !== behind) return null;

  return errorState.message;
}

export function autoPullNoticeMessage(
  branch: string,
  busy: boolean,
  dirty: boolean,
  diverged: boolean,
): string {
  if (dirty) {
    return `Auto-pull enabled. ${branch} will update once changes are committed.`;
  }

  if (diverged) {
    return `Auto-pull enabled. ${branch} will update once commits are pushed.`;
  }

  if (busy) {
    return `Auto-pull enabled. ${branch} will update once this thread finishes.`;
  }

  return `Auto-pull enabled for ${branch}.`;
}
