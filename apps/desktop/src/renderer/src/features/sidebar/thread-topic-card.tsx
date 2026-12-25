import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {PencilIcon} from 'lucide-react';
import {useState} from 'react';
import {createPortal} from 'react-dom';

import {jumpToThreadTopic} from '@/features/transcript/topic-jump';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {cn} from '@/lib/utils';

export function ThreadTopicHoverCard({
  thread,
  active,
  pos,
  onMouseEnter,
  onMouseLeave,
  onClose,
}: {
  thread: ThreadSummary;
  active: boolean;
  pos: {top: number; left: number};
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onClose: () => void;
}): React.JSX.Element | null {
  const topics = thread.topics;
  const [expanded, setExpanded] = useState(false);
  const [tooltip, setTooltip] = useState<{
    x: number;
    y: number;
    text: string;
  } | null>(null);

  if (!topics || topics.length < 2) return null;

  const newestFirst = [...topics].reverse();
  const COLLAPSED_COUNT = 3;
  const hiddenCount = Math.max(0, newestFirst.length - COLLAPSED_COUNT);
  const visible =
    expanded || hiddenCount <= 1
      ? newestFirst
      : newestFirst.slice(0, COLLAPSED_COUNT);

  const showRenameTooltip = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setTooltip({
      x: r.left + r.width / 2,
      y: r.top - 6,
      text: 'Use as thread title',
    });
  };

  const renameTo = (label: string) => {
    setTooltip(null);
    host
      .renameThread(thread.id, label)
      .catch((err: unknown) => notify(ipcErrorMessage(err), 'error'));
  };

  return createPortal(
    <div
      data-topic-card
      onMouseEnter={onMouseEnter}
      onMouseLeave={() => {
        setTooltip(null);
        onMouseLeave();
      }}
      style={{top: pos.top, left: pos.left}}
      className="fixed z-50 w-[248px] rounded-[10px] border border-hairline/70 bg-surface/96 p-1.5 text-ink shadow-(--shadow-lg) backdrop-blur-md"
    >
      <div
        className={cn(
          'space-y-[1px]',
          expanded && 'max-h-[220px] overflow-y-auto pr-0.5',
        )}
      >
        {visible.map((cp, idx) => {
          const isLatest = idx === 0;
          const isCurrentTitle = cp.label === thread.title;

          return (
            <div
              key={cp.id}
              className="group/topic flex w-full items-center gap-1 rounded-[6px] pr-1 transition-colors hover:bg-floor-hover/75"
            >
              <button
                type="button"
                onClick={e => {
                  e.stopPropagation();
                  setTooltip(null);
                  onClose();
                  jumpToThreadTopic(thread.id, cp.turnIndex, active);
                }}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-[5px] pr-1 pl-2 text-left"
              >
                <span
                  className={cn(
                    'h-2.5 w-[2px] shrink-0 rounded-full transition-colors',
                    isLatest
                      ? 'bg-ink/85'
                      : 'bg-muted-ink/25 group-hover/topic:bg-muted-ink/60',
                  )}
                />
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-[12px] leading-[16px]',
                    isLatest
                      ? 'font-medium text-ink'
                      : 'text-muted-ink group-hover/topic:text-ink',
                  )}
                >
                  {cp.label}
                </span>
              </button>
              {!isCurrentTitle && (
                <button
                  type="button"
                  aria-label="Use as thread title"
                  onMouseEnter={e => showRenameTooltip(e.currentTarget)}
                  onMouseLeave={() => setTooltip(null)}
                  onFocus={e => showRenameTooltip(e.currentTarget)}
                  onBlur={() => setTooltip(null)}
                  onClick={e => {
                    e.stopPropagation();
                    renameTo(cp.label);
                  }}
                  className={cn(
                    'flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-muted-soft transition-all hover:bg-floor-hover hover:text-ink',
                    isLatest
                      ? 'opacity-45 group-hover/topic:opacity-100'
                      : 'opacity-0 group-hover/topic:opacity-100 focus-visible:opacity-100',
                  )}
                >
                  <PencilIcon size={11} />
                </button>
              )}
            </div>
          );
        })}
      </div>

      {hiddenCount > 1 && (
        <div className="mt-1 flex items-center border-t border-hairline-soft/70 px-1.5 pt-1">
          <button
            type="button"
            onClick={e => {
              e.stopPropagation();
              setExpanded(v => !v);
            }}
            className="cursor-pointer rounded-[4px] px-1 py-0.5 text-[11px] text-muted-soft transition-colors hover:text-ink"
          >
            {expanded ? 'Show less' : `+ ${hiddenCount} earlier`}
          </button>
        </div>
      )}

      {tooltip &&
        createPortal(
          <div
            role="tooltip"
            style={{left: tooltip.x, top: tooltip.y}}
            className="pointer-events-none fixed z-[60] -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-[5px] border border-hairline bg-surface px-2 py-1 text-[11px] font-medium text-ink shadow-(--shadow-md)"
          >
            {tooltip.text}
          </div>,
          document.body,
        )}
    </div>,
    document.body,
  );
}
