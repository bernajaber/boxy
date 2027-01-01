import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import {SpinnerIcon} from '@/components/icons';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {BotFace} from '@/features/bots/bot-face';
import {type BotOwner, ownerStatus} from '@/features/bots/bot-owner';
import {useThreadOwner} from '@/features/bots/bot-owner-context';
import {moodOf} from '@/features/bots/bot-palette';
import {cn} from '@/lib/utils';

import {NEED_DOT} from './thread-needs';

/**
 * What a thread is doing or needs from you, as a spinner or haloed dot with a title saying so; nothing once settled.
 * One a bot runs shows the bot's face with that mark on it, so it's plain whose work it is. `titled` false leaves the
 * title out, for a mark inside a tooltip that says it instead.
 */
export function ThreadStatusMark({
  thread,
  titled = true,
}: {
  thread: ThreadSummary;
  titled?: boolean;
}): React.JSX.Element | null {
  const owner = useThreadOwner(thread);
  const said = owner && ownerStatus(owner, thread);
  if (owner && said)
    return (
      <OwnerMark owner={owner} thread={thread} label={said} titled={titled} />
    );

  const title = (text: string) => (titled ? text : undefined);
  if (thread.status === 'running')
    return <SpinnerIcon size={12} className="shrink-0 text-muted-ink" />;
  if (thread.status === 'waiting')
    return (
      <span
        className={cn('shrink-0', NEED_DOT.waiting)}
        title={title('Needs approval')}
      />
    );
  if (thread.failed)
    return (
      <span
        className={cn('shrink-0', NEED_DOT.failed)}
        title={title('Failed with an error. Open it to see why')}
      />
    );
  if (thread.interrupted)
    return (
      <span
        className={cn('shrink-0', NEED_DOT.interrupted)}
        title={title('Interrupted when Boxy closed. Open it to continue')}
      />
    );
  if (thread.unread)
    return (
      <span
        className={cn('shrink-0', NEED_DOT.unread)}
        title={title('Done, not read yet')}
      />
    );

  return null;
}

/** The dot on a bot's face when its thread isn't running: the same one, in the same order, as the user's own shows. */
function ownerDot(thread: ThreadSummary): string {
  if (thread.status === 'waiting') return NEED_DOT.waiting;
  if (thread.failed) return NEED_DOT.failed;

  return thread.interrupted ? NEED_DOT.interrupted : NEED_DOT.unread;
}

/** The face of the bot running a thread, with a small spinner or dot at its top right for what it's doing or needs. */
function OwnerMark({
  owner,
  thread,
  label,
  titled,
}: {
  owner: BotOwner;
  thread: ThreadSummary;
  label: string;
  titled: boolean;
}): React.JSX.Element {
  const className = 'relative flex size-3.5 shrink-0 items-center';

  const running = thread.status === 'running';

  const mark = (
    <>
      {/* A notch cut from the face keeps the two apart this small, on a plain, hovered or selected row alike. */}
      <span
        className={
          running
            ? 'mask-[radial-gradient(circle_at_13px_1px,transparent_5px,black_5.5px)]'
            : 'mask-[radial-gradient(circle_at_12.5px_1.5px,transparent_3.5px,black_4px)]'
        }
      >
        <BotFace
          face={owner.face}
          shape={owner.shape}
          size={14}
          mood={moodOf(thread)}
          seed={owner.id}
        />
      </span>
      {running ? (
        <SpinnerIcon
          size={8}
          className="absolute -top-[3px] -right-[3px] text-muted-ink"
        />
      ) : (
        <span
          aria-hidden
          className={cn(
            ownerDot(thread),
            'absolute -top-px -right-px size-[5px] shadow-none',
          )}
        />
      )}
    </>
  );

  if (!titled) return <span className={className}>{mark}</span>;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={label}
            data-bot-owner={owner.id}
            className={className}
          />
        }
      >
        {mark}
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}
