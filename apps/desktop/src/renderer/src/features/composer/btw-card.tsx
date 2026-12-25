import {LoaderIcon, MessageCircleQuestionIcon, XIcon} from 'lucide-react';
import {useEffect} from 'react';

import {
  ComposerTab,
  TAB_ICON_ACTION_LAST,
  TabIconAction,
} from '@/components/composer-tab';
import {Markdown} from '@/components/markdown';

import type {BtwState} from './use-btw';

/**
 * Ephemeral `/btw` side-question panel tucked above the composer. Shows the question, streams the
 * one-shot answer as markdown, and disappears when dismissed (never added to the transcript).
 */
export function BtwCard({
  btw,
  onDismiss,
}: {
  btw: BtwState | null;
  onDismiss: () => void;
}) {
  useEffect(() => {
    if (!btw) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onDismiss();
    };

    window.addEventListener('keydown', onKeyDown);

    return () => window.removeEventListener('keydown', onKeyDown);
  }, [btw, onDismiss]);

  if (!btw) return null;

  const streaming = btw.status === 'streaming';

  return (
    <ComposerTab data-btw-card="">
      <div className="flex min-h-8 items-center gap-1.5 border-b border-hairline-soft py-1 pr-2 pl-4">
        {streaming ? (
          <LoaderIcon
            size={12}
            className="shrink-0 animate-spin text-muted-ink"
          />
        ) : (
          <MessageCircleQuestionIcon
            size={12}
            className="shrink-0 text-muted-ink"
          />
        )}
        <span className="shrink-0 font-mono text-[11px] font-medium text-muted-ink">
          /btw
        </span>
        <span
          className="min-w-0 flex-1 truncate font-medium text-ink"
          title={btw.question}
        >
          {btw.question}
        </span>
        <span className="shrink-0 px-1 text-[11px] text-muted-soft">
          not saved
        </span>
        <TabIconAction
          label={streaming ? 'Cancel (Esc)' : 'Dismiss (Esc)'}
          className={TAB_ICON_ACTION_LAST}
          onClick={onDismiss}
        >
          <XIcon size={13} />
        </TabIconAction>
      </div>
      <div className="max-h-60 overflow-y-auto px-4 py-2.5 text-[13.5px]/[1.55] text-ink">
        {btw.status === 'error' ? (
          <p className="text-danger">{btw.error ?? 'Could not answer.'}</p>
        ) : btw.answer ? (
          <Markdown text={btw.answer} streaming={streaming} />
        ) : (
          <span className="text-muted-ink">
            {streaming ? 'Thinking…' : 'No answer.'}
          </span>
        )}
      </div>
    </ComposerTab>
  );
}
