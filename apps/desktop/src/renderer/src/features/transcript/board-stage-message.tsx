import {
  ArrowRightIcon,
  ChevronDownIcon,
  Columns3Icon,
  CornerUpLeftIcon,
} from 'lucide-react';
import {type ReactElement, useId, useState} from 'react';

import {cn} from '@/lib/utils';

import type {BoardStageMessageInfo} from './parse-board-stage-message';

/**
 * A board stage transition in the transcript: a structured stage card showing the stage change
 * (and send-back reason when present), with the boilerplate stage prompt collapsed behind a
 * quiet toggle instead of rendering as a right-aligned user bubble.
 */
export function BoardStageMessage({
  info,
}: {
  info: BoardStageMessageInfo;
}): ReactElement {
  const id = useId();
  const [open, setOpen] = useState(false);
  const hasDetails = Boolean(info.boardState || info.prompt);

  const isAlert = info.sentBack || Boolean(info.checkInFailed);

  return (
    <div
      className={cn(
        'my-2.5 overflow-hidden rounded-[10px] border',
        isAlert
          ? 'border-danger/25 bg-danger/[0.04]'
          : 'border-hairline bg-surface-card/70',
      )}
      data-board-stage-message
      data-board-sent-back={info.sentBack ? 'true' : undefined}
      data-board-check-in-failed={info.checkInFailed ? 'true' : undefined}
    >
      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={cn(
              'flex size-6 shrink-0 items-center justify-center rounded-md border',
              isAlert
                ? 'border-danger/25 bg-danger/10 text-danger'
                : 'border-hairline bg-surface text-muted-ink',
            )}
          >
            {info.sentBack ? (
              <CornerUpLeftIcon size={13} />
            ) : (
              <Columns3Icon size={13} />
            )}
          </span>

          <div className="flex min-w-0 flex-wrap items-center gap-1.5 type-small">
            <span
              className={cn(
                'font-medium',
                isAlert ? 'text-danger' : 'text-muted-ink',
              )}
            >
              {info.sentBack
                ? 'Sent back'
                : info.checkInFailed
                  ? 'Bot review failed'
                  : info.checkIn
                    ? 'Bots checked in'
                    : 'Board'}
            </span>
            <span className="text-muted-soft">·</span>
            {info.fromStageName && (
              <>
                <span className="text-muted-ink">{info.fromStageName}</span>
                <ArrowRightIcon
                  size={12}
                  className="shrink-0 text-muted-soft"
                />
              </>
            )}
            <span className="font-medium text-ink">{info.stageName}</span>
          </div>
        </div>

        {hasDetails && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-prompt`}
            onClick={() => setOpen(o => !o)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 type-caption text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
          >
            <span>{info.boardState ? 'Stage state' : 'Stage prompt'}</span>
            <ChevronDownIcon
              size={12}
              className={cn(
                'transition-transform duration-150',
                open && 'rotate-180',
              )}
            />
          </button>
        )}
      </div>

      {info.sentBack && info.reason && (
        <div className="border-t border-danger/15 bg-danger/[0.06] px-3.5 py-2.5 type-small whitespace-pre-wrap text-ink">
          <span className="mr-1.5 font-medium text-danger">Reason:</span>
          {info.reason}
        </div>
      )}

      {open && hasDetails && (
        <div
          id={`${id}-prompt`}
          className={cn(
            'border-t px-3.5 py-2.5 type-small text-muted-ink',
            info.sentBack ? 'border-danger/15' : 'border-hairline-soft',
          )}
        >
          {info.boardState && (
            <div
              className={cn(
                'space-y-1.5',
                info.prompt && 'mb-3 border-b border-hairline-soft pb-2.5',
              )}
              data-board-stage-state
            >
              <div className="flex items-center justify-between gap-2 type-caption text-muted-soft">
                <span className="font-medium text-muted-ink">Board state</span>
                <span>{info.boardState.status}</span>
              </div>
              <div className="space-y-1">
                {info.boardState.stages.map(stage => {
                  const isCurrent =
                    stage.id === info.boardState?.currentStageId;

                  return (
                    <div
                      key={stage.id}
                      className="flex items-center justify-between gap-3 rounded-md px-2 py-1 type-caption"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            'size-1.5 shrink-0 rounded-full',
                            isCurrent ? 'bg-accent' : 'bg-muted-soft/40',
                          )}
                        />
                        <span
                          className={cn(
                            'truncate',
                            isCurrent
                              ? 'font-medium text-ink'
                              : 'text-muted-ink',
                          )}
                        >
                          {stage.name}
                        </span>
                        {isCurrent && (
                          <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-medium text-muted-ink">
                            Current
                          </span>
                        )}
                      </div>
                      <span className="truncate text-muted-soft">
                        {stage.bots.length > 0
                          ? stage.bots.join(', ')
                          : 'No bots'}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {info.prompt && (
            <div className="whitespace-pre-wrap">{info.prompt}</div>
          )}
        </div>
      )}
    </div>
  );
}
