import {BotIcon} from 'lucide-react';
import {
  type ReactElement,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {Markdown} from '@/components/markdown';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import {BotPeersContext} from './bot-peers-context';

/** Height a bot message body is cut to before it fades behind "Show more". */
const COLLAPSED_PX = 168;

const linkClass =
  'cursor-pointer rounded-sm type-caption text-muted-ink underline-offset-4 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';

/**
 * A message a bot sent into a regular thread (e.g. a task brief or follow-up from a listening bot),
 * in the same outer-card + inset-panel frame as `CommitRequestCard`. Long bodies collapse behind a
 * fade and a "Show more" / "Show less" toggle so they don't dominate the transcript.
 */
export function BotThreadMessage({
  fromId,
  fromName,
  text,
  itemId,
}: {
  fromId: string;
  fromName: string;
  text: string;
  itemId: string;
}): ReactElement {
  const id = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const peers = useContext(BotPeersContext);
  const peer =
    (fromId ? peers.find(p => p.id === fromId) : undefined) ??
    (!fromId
      ? peers.find(
          p => p.name.trim().toLowerCase() === fromName.trim().toLowerCase(),
        )
      : undefined);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;

    const measure = () => setOverflows(el.scrollHeight > COLLAPSED_PX + 24);
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(el);

    return () => observer.disconnect();
  }, [text]);

  const collapsed = overflows && !expanded;

  return (
    <div
      // On the sender's side, like the user's own messages, and only as wide as its text needs.
      className="my-2 w-fit max-w-[80%] self-end overflow-hidden rounded-[16px] border border-hairline bg-surface-card max-md:max-w-[92%]"
      data-quote="bot"
      data-quote-from={fromName}
      data-quote-item={itemId}
    >
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-2">
        <span className="flex size-[18px] shrink-0 items-center justify-center text-muted-ink">
          {peer ? peer.face(16) : <BotIcon size={14} />}
        </span>
        {peer ? (
          <button
            type="button"
            onClick={() => void host.openThread(peer.threadId)}
            className="min-w-0 cursor-pointer truncate type-small font-medium text-ink underline-offset-4 hover:underline"
          >
            {peer.name}
          </button>
        ) : (
          <span className="min-w-0 truncate type-small font-medium text-ink">
            {fromName}
          </span>
        )}
        <span className="ml-auto inline-flex h-5 shrink-0 items-center rounded-full border border-hairline-soft bg-surface px-2 type-caption text-muted-ink">
          Bot
        </span>
      </div>

      <div className="mx-2 mb-2 flex flex-col gap-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3.5 py-2.5">
        <div
          id={`${id}-body`}
          ref={bodyRef}
          className={cn(
            'type-small wrap-break-word text-ink',
            collapsed && 'relative overflow-hidden',
          )}
          style={collapsed ? {maxHeight: COLLAPSED_PX} : undefined}
        >
          <Markdown text={text} />
          {collapsed && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-linear-to-t from-surface to-transparent" />
          )}
        </div>

        {overflows && (
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={`${id}-body`}
              onClick={() => setExpanded(e => !e)}
              className={linkClass}
            >
              {expanded ? 'Show less' : 'Show more'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
