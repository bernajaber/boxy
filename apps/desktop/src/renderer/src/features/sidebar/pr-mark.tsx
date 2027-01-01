import type {BranchPr} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  ClockIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  MessageSquareIcon,
  XIcon,
} from 'lucide-react';
import type {ReactNode} from 'react';

import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {cn} from '@/lib/utils';

import {
  PR_REVIEW_WORD,
  PR_STATE_WORD,
  prSignals,
  prTooltipLines,
  visiblePrReview,
} from './pr-signals';

const PR_ICON = {
  draft: {icon: GitPullRequestDraftIcon, tone: 'text-muted-soft'},
  open: {icon: GitPullRequestIcon, tone: 'text-success-ink'},
  merged: {icon: GitMergeIcon, tone: 'text-violet-500'},
  closed: {icon: GitPullRequestClosedIcon, tone: 'text-danger'},
} as const;

/** A pull request's state as its icon in its colour: draft grey, open green, merged purple, closed red. */
export function PrStateIcon({
  state,
  className,
}: {
  state: BranchPr['state'];
  className?: string;
}): ReactNode {
  const {icon: Icon, tone} = PR_ICON[state];

  return <Icon size={12} className={cn('shrink-0', tone, className)} />;
}

/**
 * A branch's pull request as one compact mark: its state's icon, a dot on it while CI fails or runs, a check once
 * approved, a speech bubble when changes are requested. The rest is in its tooltip; a click opens the PR (web links in
 * the app window open in the system browser).
 */
export function PrMark({
  pr,
  onOpen,
  className,
}: {
  pr: BranchPr;
  /** Opens the PR inside the app when provided; otherwise links directly to GitHub. */
  onOpen?: () => void;
  className?: string;
}): ReactNode {
  const {dot, approved, changes} = prSignals(pr);
  const lines = prTooltipLines(pr);
  const triggerClass = cn(
    'flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded-(--radius-xs) px-0.5 hover:bg-floor-hover',
    className,
  );

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            // The row folds or starts a drag on its own clicks; plain click opens the PR in Code Review while
            // Cmd/Ctrl/middle-click still opens it on GitHub.
            onClick={e => {
              e.stopPropagation();

              if (
                onOpen &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.shiftKey &&
                !e.altKey
              ) {
                e.preventDefault();
                onOpen();
              }
            }}
            onPointerDown={e => e.stopPropagation()}
            aria-label={`Open pull request: ${lines.join(', ')}`}
            className={triggerClass}
          />
        }
      >
        <span className="relative flex">
          <PrStateIcon state={pr.state} />
          {dot && (
            <span
              className={cn(
                'absolute -right-0.5 -bottom-0.5 size-[5px] rounded-full ring-[1.5px] ring-canvas',
                dot === 'failure' ? 'bg-danger' : 'bg-warning-ink',
              )}
            />
          )}
        </span>
        {approved && (
          <CheckIcon
            size={11}
            strokeWidth={2.5}
            className="shrink-0 text-success-ink"
          />
        )}
        {changes && (
          <MessageSquareIcon size={11} className="shrink-0 text-warning-ink" />
        )}
      </TooltipTrigger>
      <PrTooltipContent pr={pr} />
    </Tooltip>
  );
}

const REVIEW_STYLE: Record<
  NonNullable<BranchPr['review']>,
  {icon: typeof CheckIcon; tone: string}
> = {
  approved: {icon: CheckIcon, tone: 'text-success-ink'},
  changes: {icon: MessageSquareIcon, tone: 'text-warning-ink'},
  awaiting: {icon: ClockIcon, tone: 'text-muted-soft'},
};

const CHECKS_SUMMARY: Record<
  NonNullable<BranchPr['checks']>,
  {label: string; dot: string; tone: string}
> = {
  failure: {label: 'Checks failed', dot: 'bg-danger', tone: 'text-danger'},
  pending: {
    label: 'Checks running',
    dot: 'bg-warning-ink',
    tone: 'text-warning-ink',
  },
  success: {
    label: 'Checks passed',
    dot: 'bg-success-ink',
    tone: 'text-success-ink',
  },
};

interface CheckCountItem {
  key: string;
  label: string;
  dot: string;
  tone: string;
}

function buildCheckCountItems(
  counts: BranchPr['checkCounts'],
): CheckCountItem[] {
  if (!counts) return [];
  const items: CheckCountItem[] = [];
  if (counts.failed > 0)
    items.push({
      key: 'failed',
      label: `${counts.failed} failed`,
      dot: 'bg-danger',
      tone: 'text-danger',
    });
  if (counts.pending > 0)
    items.push({
      key: 'pending',
      label: `${counts.pending} running`,
      dot: 'bg-warning-ink',
      tone: 'text-warning-ink',
    });
  if (counts.passed > 0)
    items.push({
      key: 'passed',
      label: `${counts.passed} passed`,
      dot: 'bg-success-ink',
      tone: 'text-success-ink',
    });
  if (counts.skipped > 0)
    items.push({
      key: 'skipped',
      label: `${counts.skipped} skipped`,
      dot: 'bg-muted-soft',
      tone: 'text-muted-soft',
    });

  return items;
}

function PrTooltipContent({pr}: {pr: BranchPr}): ReactNode {
  const open = pr.state === 'open' || pr.state === 'draft';
  const review = visiblePrReview(pr);
  const counts = open ? pr.checkCounts : undefined;
  const countItems = buildCheckCountItems(counts);

  const fallbackChecks =
    open && countItems.length === 0 && pr.checks
      ? CHECKS_SUMMARY[pr.checks]
      : null;

  const failedChecks = open ? (pr.failedChecks ?? []) : [];
  const moreFailed = (counts?.failed ?? 0) - failedChecks.length;
  const hasFooter = Boolean(
    review ||
    countItems.length > 0 ||
    fallbackChecks ||
    failedChecks.length > 0,
  );

  const ReviewIcon = review ? REVIEW_STYLE[review].icon : null;

  return (
    <TooltipContent
      side="right"
      interactive
      onClick={e => e.stopPropagation()}
      onPointerDown={e => e.stopPropagation()}
      className="min-w-[200px] max-w-[272px] flex-col items-stretch gap-2 p-2.5"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <PrStateIcon state={pr.state} />
          <span
            className={cn(
              'text-[11px] font-medium leading-none',
              PR_ICON[pr.state].tone,
            )}
          >
            {PR_STATE_WORD[pr.state]}
          </span>
          <span className="font-mono text-[11px] leading-none font-normal text-muted-soft tabular-nums">
            #{pr.number}
          </span>
        </div>
        {pr.author && (
          <span className="truncate text-[11px] leading-none font-normal text-muted-soft">
            @{pr.author}
          </span>
        )}
      </div>

      <p className="line-clamp-3 text-[12px] leading-[1.35] font-medium text-ink">
        {pr.title}
      </p>

      {hasFooter && (
        <div className="flex flex-col gap-1.5 border-t border-hairline-soft pt-2">
          {review && ReviewIcon && (
            <div
              className={cn(
                'flex items-center gap-1.5 text-[11px] leading-none font-medium',
                REVIEW_STYLE[review].tone,
              )}
            >
              <ReviewIcon
                size={11}
                strokeWidth={review === 'approved' ? 2.5 : 2}
                className="shrink-0"
              />
              <span>{PR_REVIEW_WORD[review]}</span>
            </div>
          )}

          {countItems.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] leading-none font-normal tabular-nums">
              {countItems.map(item => (
                <span
                  key={item.key}
                  className={cn('inline-flex items-center gap-1.5', item.tone)}
                >
                  <span
                    className={cn('size-[6px] shrink-0 rounded-full', item.dot)}
                  />
                  {item.label}
                </span>
              ))}
            </div>
          )}

          {fallbackChecks && (
            <div
              className={cn(
                'flex items-center gap-1.5 text-[11px] leading-none font-normal',
                fallbackChecks.tone,
              )}
            >
              <span
                className={cn(
                  'size-[6px] shrink-0 rounded-full',
                  fallbackChecks.dot,
                )}
              />
              <span>{fallbackChecks.label}</span>
            </div>
          )}

          {failedChecks.length > 0 && (
            <div className="flex flex-col gap-0.5 pt-0.5">
              {failedChecks.map(name => (
                <div
                  key={name}
                  className="flex items-center gap-1.5 text-[11px] leading-tight font-normal text-muted-ink"
                >
                  <XIcon
                    size={10}
                    strokeWidth={2.5}
                    className="shrink-0 text-danger"
                  />
                  <span className="truncate font-mono text-[10.5px]">
                    {name}
                  </span>
                </div>
              ))}
              {moreFailed > 0 && (
                <span className="pl-[16px] text-[10.5px] leading-tight font-normal text-muted-soft">
                  +{moreFailed} more failed
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </TooltipContent>
  );
}
