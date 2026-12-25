import type {
  LinearIssue,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {CircleDashedIcon} from 'lucide-react';
import type {PointerEvent as ReactPointerEvent, ReactNode} from 'react';

import {ChevronDownIcon} from '@/components/icons';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {IssueChip, StatusIcon} from '@/features/issues/linear';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import {SidebarMeta, SidebarRow} from './sidebar-parts';
import {neediest, sideNeed} from './thread-needs';

/** What a click on the row leaves alone: its own controls, like the issue's link. */
const CONTROL =
  'button:not([data-place-name]), input, a, [role=button], [role=combobox], [aria-haspopup]';

/**
 * The heading of worktrees that share one Linear issue: the issue's status, its ID (a link to Linear, with the issue in
 * its tooltip), its title and how many worktrees are under it. It sits back like a place's row heading its threads,
 * and folds its worktrees the same way: a click on the row. It has no PR mark or actions of its own; those are each
 * worktree's. Its dot shows the most urgent need of the threads folded out of sight, and a click on it opens that one.
 */
export function IssueHeading({
  issueId,
  issue,
  count,
  folded,
  onToggle,
  offscreen,
  active = false,
  onOpenThread,
  onDragPointerDown,
  dragging = false,
}: {
  issueId: string;
  /** The issue, once read; until then the heading is its ID. */
  issue?: LinearIssue;
  /** How many worktrees are under it, shown or folded. */
  count: number;
  folded: boolean;
  onToggle: () => void;
  /** The threads of its worktrees folded out of sight, for its dot. */
  offscreen: ThreadSummary[];
  /** The open thread or draft is in one of its worktrees. */
  active?: boolean;
  onOpenThread?: () => void;
  /** Starts dragging the heading, and its worktrees with it, to reorder the list. */
  onDragPointerDown?: (e: ReactPointerEvent) => void;
  dragging?: boolean;
}): ReactNode {
  const need = sideNeed(offscreen);
  const needy = neediest(offscreen);
  const worktrees = `${count} worktrees`;

  return (
    <SidebarRow
      active={active}
      header
      className={cn(
        'h-[26px]',
        dragging &&
          'bg-surface-card/90 shadow-xs ring-1 ring-hairline-soft select-none',
      )}
    >
      {/* A click on the row folds its worktrees; the issue's link keeps its own. The keyboard reaches the same through
      the title's button. */}
      <div
        role="presentation"
        className={cn(
          'flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 font-mono text-[11.5px] leading-4 font-medium tracking-[0.01em] hover:text-ink',
          active ? 'text-ink' : 'text-muted-soft',
          dragging ? 'cursor-grabbing' : 'cursor-pointer',
        )}
        onPointerDown={e => {
          if (!onDragPointerDown) return;
          const control = (e.target as Element).closest(CONTROL);
          if (control && e.currentTarget.contains(control)) return;
          onDragPointerDown(e);
        }}
        onClick={e => {
          const control = (e.target as Element).closest(CONTROL);
          if (control && e.currentTarget.contains(control)) return;
          onToggle();
        }}
      >
        <span className="flex h-5 w-4 shrink-0 items-center justify-center">
          {issue ? (
            <StatusIcon status={issue.status} size={12} />
          ) : (
            <CircleDashedIcon size={12} aria-hidden />
          )}
        </span>
        <span className="mr-auto flex min-w-0 items-center gap-1">
          <IssueChip id={issueId} issue={issue} showStatus={false} />
          <button
            type="button"
            data-place-name
            aria-expanded={!folded}
            aria-label={`${issue?.title ?? issueId}, ${worktrees}`}
            title={`${folded ? 'Show' : 'Fold'} the ${worktrees} on ${issueId}`}
            className="min-w-0 shrink cursor-pointer truncate text-left font-sans text-[12px] font-normal tracking-normal"
          >
            {issue?.title}
          </button>
          <SidebarMeta title={`${worktrees} on ${issueId}`}>
            {count}
          </SidebarMeta>
          {/* Like a place's row: down while open, right once folded. The title's button carries aria-expanded. */}
          <ChevronDownIcon
            size={12}
            aria-hidden
            className={cn(
              'shrink-0 text-muted-soft transition-transform duration-(--duration-fast) ease-(--ease-out) motion-reduce:transition-none',
              folded && '-rotate-90',
            )}
          />
        </span>
        {need && needy && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-need
                  className="relative z-10 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-hairline-soft"
                  aria-label={`Open ${needy.title}, ${need.text}`}
                  onClick={() => {
                    onOpenThread?.();
                    void host.openThread(needy.id);
                  }}
                />
              }
            >
              <span className={need.dot} />
            </TooltipTrigger>
            <TooltipContent
              side="right"
              className="flex-col items-start gap-0.5 py-1.5"
            >
              <span className="truncate font-medium text-ink">
                {needy.title}
              </span>
              <span className={cn('text-[11px] leading-3.5', need.tone)}>
                {need.label}
              </span>
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </SidebarRow>
  );
}
