import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import {SpinnerIcon} from '@/components/icons';
import {cn} from '@/lib/utils';

import {NEED_DOT} from './thread-needs';

/**
 * What a thread is doing or needs from you, as a spinner or haloed dot with a title saying so; nothing once settled.
 * `titled` false leaves the title out, for a mark inside a tooltip that says it instead.
 */
export function ThreadStatusMark({
  thread,
  titled = true,
}: {
  thread: ThreadSummary;
  titled?: boolean;
}): React.JSX.Element | null {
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
