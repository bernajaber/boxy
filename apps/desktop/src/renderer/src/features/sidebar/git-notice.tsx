import type {
  MergeBlocked,
  Placement,
  WorktreeResult,
} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useRef} from 'react';

import {host} from '@/lib/host';
import {
  dismissNotice,
  type NoticeAction,
  type NoticeOptions,
  showNotice,
} from '@/lib/notify';

/** What is said when `fetchBranches` answers that it failed. */
export const FETCH_FAILED =
  "Couldn't fetch: offline, or the remote wants a sign-in.";

/** A git action's outcome, as its notice shows it. */
export interface Notice {
  result?: WorktreeResult;
  error?: string;
  /** The place the action was on (null for Local); where the agent is sent to resolve conflicts. */
  worktreeId?: string | null;
  /** The conflicts are in the main checkout (Local's, or Cloud's), as after a merge into the default branch. */
  inLocal?: boolean;
  /** The machine the action was on, so the agent is sent to the right one. */
  placement?: Placement;
  /** How to run the action again once the user agrees to what blocked it. */
  again?: Again;
}

/** A merge or update that can be run again with the go-ahead a blocked result asked for. */
export interface Again {
  verb: 'merge' | 'update' | 'rebase';
  run: (blocked: MergeBlocked) => Promise<WorktreeResult>;
}

/**
 * A git action's result as a notice, top right. Renders nothing itself: it shows the notice while mounted, a new result
 * replaces the last one (restarting its time), and unmounting takes it away.
 */
const GERUND: Record<Again['verb'], string> = {
  merge: 'merging',
  update: 'updating',
  rebase: 'rebasing',
};

/** What a blocked-action notice says right after its fix button is clicked, while git runs. */
function fixBusyTitle(blocked: MergeBlocked, verb: Again['verb']): string {
  const gerund = GERUND[verb];

  return (
    [
      blocked.commit && 'committing',
      blocked.switchTo && `switching Local to ${blocked.switchTo}`,
      gerund,
    ]
      .filter(Boolean)
      .join(', ')
      .replace(new RegExp(`, ${gerund}$`), ` and ${gerund}`)
      .replace(/^./, c => c.toUpperCase()) + '…'
  );
}

export function GitNotice({
  notice,
  onDismiss,
  onResolve,
  onResolveManually,
  onFix,
}: {
  notice: Notice;
  /** Called with the notice that went, once it's dismissed or times out. */
  onDismiss: (notice: Notice) => void;
  onResolve?: () => void;
  /** Opens the page to resolve the conflicts by hand. */
  onResolveManually?: () => void;
  /** Agrees to what a blocked merge needs, e.g. committing first, and runs it again. */
  onFix?: () => void;
}): null {
  // The handlers are new each render; the notice reads the latest without being shown again.
  const handlers = useRef({onDismiss, onResolve, onResolveManually, onFix});
  handlers.current = {onDismiss, onResolve, onResolveManually, onFix};
  const currentNotice = useRef(notice);
  currentNotice.current = notice;
  const idRef = useRef<string | number | undefined>(undefined);
  const unmounted = useRef(false);
  const has = {
    resolve: Boolean(onResolve),
    manual: Boolean(onResolveManually),
    fix: Boolean(onFix),
  };

  useEffect(() => {
    unmounted.current = false;

    return () => {
      unmounted.current = true;
      const id = idRef.current;
      idRef.current = undefined;
      if (id !== undefined) dismissNotice(id);
    };
  }, []);

  useEffect(() => {
    const handleDismiss = () => {
      if (unmounted.current) return;
      idRef.current = undefined;
      handlers.current.onDismiss(currentNotice.current);
    };

    const showBusy = (title: string) => {
      idRef.current = showNotice({
        id: idRef.current,
        tone: 'busy',
        title,
        lines: ['This might take a few seconds'],
        sticky: true,
        onDismiss: handleDismiss,
      });
    };

    idRef.current = showNotice({
      id: idRef.current,
      ...gitNoticeContent(notice, has, handlers, showBusy),
      onDismiss: handleDismiss,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- shown again only for a new result
  }, [notice]);

  return null;
}

/** What a git result's notice says and offers. */
function gitNoticeContent(
  notice: Notice,
  has: {resolve: boolean; manual: boolean; fix: boolean},
  handlers: {
    current: {
      onResolve?: () => void;
      onResolveManually?: () => void;
      onFix?: () => void;
    };
  },
  showBusy: (title: string) => void,
): NoticeOptions {
  const {result, error} = notice;
  const blocked = result?.blocked ?? null;
  const conflicts = result?.conflicts ?? [];
  const warnings = result?.warnings ?? [];
  const warn =
    Boolean(error) ||
    blocked !== null ||
    conflicts.length > 0 ||
    warnings.length > 0;

  const verb = notice.again?.verb ?? 'merge';
  const fixLabel = blocked
    ? [
        blocked.commit && 'commit',
        blocked.switchTo && `switch Local to ${blocked.switchTo}`,
        verb,
      ]
        .filter(Boolean)
        .join(', ')
        .replace(new RegExp(`, ${verb}$`), ` and ${verb}`)
        .replace(/^./, c => c.toUpperCase())
    : '';

  // Conflicts, a blocked action and warnings need a look, so those stay; anything else lingers a while, and holds still
  // while the pointer is on it.
  const sticky =
    conflicts.length > 0 || blocked !== null || warnings.length > 0;

  // The first sentence is the headline; whatever follows it is detail.
  const text = error ?? result?.message ?? '';
  // A blocked merge reads "Can't merge yet: <reason>."; the part before the colon is the headline.
  const colon = blocked ? text.indexOf(': ') : -1;
  const cut = error ? -1 : colon > 0 ? colon : text.indexOf('. ');
  const headline =
    colon > 0
      ? `${text.slice(0, colon)}.`
      : cut > 0
        ? text.slice(0, cut + 1)
        : text;

  const detail =
    cut > 0 ? text.slice(cut + 2).replace(/^./, c => c.toUpperCase()) : '';

  const actions: NoticeAction[] = [];
  const queued = result?.queued;

  // Queued behind working threads: run it now by stopping them, or take it back.
  if (queued) {
    if (queued.busy > 0)
      actions.push({
        label:
          queued.busy === 1
            ? 'Stop the thread and run now'
            : `Stop ${queued.busy} threads and run now`,
        onClick: () => void host.gitJob(queued.jobId, 'run'),
      });
    actions.push({
      label: 'Remove',
      onClick: () => void host.gitJob(queued.jobId, 'remove'),
    });
  }

  if (blocked && has.fix)
    actions.push({
      label: fixLabel,
      primary: true,
      onClick: () => {
        showBusy(fixBusyTitle(blocked, verb));
        handlers.current.onFix?.();
      },
    });

  if (conflicts.length > 0 && has.manual)
    actions.push({
      label: 'Resolve manually',
      onClick: () => handlers.current.onResolveManually?.(),
    });

  if (conflicts.length > 0 && has.resolve)
    actions.push({
      label: 'Ask the agent to resolve',
      primary: true,
      onClick: () => handlers.current.onResolve?.(),
    });

  return {
    tone: error ? 'error' : warn ? 'warning' : queued ? 'info' : 'done',
    title: headline,
    lines: [...(detail ? [detail] : []), ...warnings],
    conflicts: conflicts.length > 0 ? conflicts : undefined,
    actions,
    sticky,
    duration: error ? 14000 : 9000,
  };
}
