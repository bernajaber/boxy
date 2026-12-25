import type {CheckRun} from '@n8n-werk/protocol/host-api/checks';
import {
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleXIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  SparklesIcon,
} from 'lucide-react';

import {isBoolean, useStoredState} from '@/app/use-stored-state';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {cn} from '@/lib/utils';

import {checksSummary} from './checks-pure';

const ICON: Record<
  CheckRun['bucket'],
  {Icon: typeof CircleCheckIcon; cls: string}
> = {
  pass: {Icon: CircleCheckIcon, cls: 'text-success-ink'},
  fail: {Icon: CircleXIcon, cls: 'text-error-ink'},
  pending: {Icon: LoaderCircleIcon, cls: 'animate-spin text-warning-ink'},
  skipping: {Icon: CircleDashedIcon, cls: 'text-muted-ink'},
  cancel: {Icon: CircleDashedIcon, cls: 'text-muted-ink'},
};

/** How long a check ran, or how long it's been running. */
function checkTime(check: CheckRun): string | null {
  if (!check.startedAt) return null;
  const started = new Date(check.startedAt).getTime();
  const end = check.completedAt
    ? new Date(check.completedAt).getTime()
    : Date.now();

  const seconds = Math.max(0, Math.round((end - started) / 1000));
  if (seconds < 60) return `${seconds}s`;

  return `${Math.round(seconds / 60)}m`;
}

/** The pull request's CI checks: status icon, name, how long it ran, a fix action on failures, and a link out. */
export function ChecksList({
  checks,
  onFixCheck,
}: {
  /** Null when they couldn't be read. */
  checks: CheckRun[] | null;
  onFixCheck?: (check: CheckRun) => void;
}) {
  const [collapsed, setCollapsed] = useStoredState(
    'rokura.checks.collapsed',
    false,
    isBoolean,
  );

  if (!checks?.length)
    return (
      <p className="px-4 py-2 type-small text-muted-ink">
        {checks ? 'No checks reported.' : "Couldn't load the checks."}
      </p>
    );

  const summary = checksSummary(checks);

  return (
    <div className="flex flex-col">
      {summary && (
        <button
          type="button"
          onClick={() => setCollapsed(c => !c)}
          className="flex items-center gap-1.5 px-4 py-2 type-small text-ink hover:bg-floor-hover"
        >
          <ChevronRightIcon
            size={12}
            className={cn(
              'shrink-0 transition-transform',
              !collapsed && 'rotate-90',
            )}
          />
          {summary}
        </button>
      )}
      {!collapsed && (
        <ul className="flex flex-col gap-0.5 px-2 py-1">
          {checks.map((check, i) => {
            const {Icon, cls} = ICON[check.bucket];
            const time = checkTime(check);
            const link = check.link;
            const canFix = check.bucket === 'fail' && Boolean(onFixCheck);

            return (
              <li
                key={`${check.name}-${i}`}
                className="flex items-center gap-2 rounded-xs px-2 py-1.5 hover:bg-floor-hover"
              >
                <Icon size={14} className={cn('shrink-0', cls)} />
                <span className="min-w-0 flex-1 truncate type-small text-ink">
                  {check.workflow
                    ? `${check.workflow} / ${check.name}`
                    : check.name}
                </span>
                {time && (
                  <span className="shrink-0 type-caption text-muted-ink">
                    {time}
                  </span>
                )}
                {(canFix || link) && (
                  <div className="flex shrink-0 items-center gap-0.5">
                    {canFix && onFixCheck && (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              onClick={() => onFixCheck(check)}
                              aria-label="Ask agent to fix"
                              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                            />
                          }
                        >
                          <SparklesIcon size={13} />
                        </TooltipTrigger>
                        <TooltipContent>Ask agent to fix</TooltipContent>
                      </Tooltip>
                    )}
                    {link && (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              onClick={() => window.open(link, '_blank')}
                              aria-label="Open on GitHub"
                              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                            />
                          }
                        >
                          <ExternalLinkIcon size={13} />
                        </TooltipTrigger>
                        <TooltipContent>Open on GitHub</TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
