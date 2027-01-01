/**
 * The thread's comments waiting to go out, inside the composer above its text box: quotes from the thread and comments
 * on diff lines, oldest first. What's typed in the box goes with them as the overall note; Send sends the lot as one
 * message.
 */
import {ChevronRightIcon, PencilIcon, XIcon} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';

import {Button} from '@/components/ui/button';
import {Inline} from '@/features/changes/ask-card';
import {focusChatComposer} from '@/lib/focus';
import {cn} from '@/lib/utils';

import {CommentPin, QUOTE_TAG} from './comment-pin';
import {reveal} from './highlights';
import {
  diffLabel,
  type TrayItem,
  trayItems,
  trayUi,
  useThreadComments,
  useTrayUi,
} from './thread-comments';

export function CommentsTray() {
  const review = useThreadComments();
  // Folded stays folded as comments are added; the count still moves.
  const {open, flash, hover} = useTrayUi();
  if (!review) return null;
  const items = trayItems(review);
  if (items.length === 0) return null;
  const n = items.length;

  return (
    <div
      data-quote-ui
      className={cn(
        'mb-1 flex flex-col gap-1.5 border-b border-hairline',
        open ? 'pb-2.5' : 'pb-1.5',
      )}
    >
      {/* Leave room on the right for the composer's absolute focus-editor button. */}
      <div className="-mt-1 flex h-6 items-center gap-2 pr-7">
        <button
          type="button"
          aria-expanded={open}
          title={open ? 'Fold' : 'Show comments'}
          className="-ml-1 flex h-6 shrink-0 items-center gap-1 rounded-full pr-2 pl-1 type-caption font-medium whitespace-nowrap text-muted-ink outline-none hover:bg-floor-hover hover:text-ink focus-visible:bg-floor-hover"
          onClick={() => trayUi.setOpen(!open)}
        >
          <ChevronRightIcon
            className={cn(
              'size-3.5 shrink-0 text-muted-soft transition-transform duration-150',
              open && 'rotate-90',
            )}
          />
          {n} {n === 1 ? 'comment' : 'comments'}
        </button>
        <Button
          variant="ghost"
          size="xs"
          className="ml-auto rounded-full text-muted-soft hover:text-ink"
          onClick={review.clearAll}
        >
          Clear
        </Button>
      </div>
      {open && (
        <ul className="max-h-[216px] divide-y divide-hairline-soft overflow-y-auto rounded-[10px] border border-hairline-soft bg-surface-card/45">
          {items.map((item, i) => (
            <TrayRow
              key={item.id}
              index={i + 1}
              item={item}
              flashing={flash === item.id}
              hovered={hover === item.id}
              onEdit={text =>
                item.type === 'quote'
                  ? review.updateQuote(item.id, text)
                  : review.updateComment(item.id, text)
              }
              onRemove={() =>
                item.type === 'quote'
                  ? review.removeQuote(item.id)
                  : review.removeComment(item.id)
              }
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function TrayRow({
  index,
  item,
  flashing,
  hovered,
  onEdit,
  onRemove,
}: {
  index: number;
  item: TrayItem;
  flashing: boolean;
  hovered: boolean;
  onEdit: (text: string) => void;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const comment =
    item.type === 'quote' ? item.quote.comment : item.comment.text;

  const [text, setText] = useState(comment);
  const cancelled = useRef(false);
  const el = useRef<HTMLLIElement>(null);
  // A diff comment has nothing in the transcript to go to.
  const canReveal = item.type === 'quote' && item.quote.anchor !== undefined;
  const linked = flashing || hovered;

  useEffect(() => {
    if (flashing) el.current?.scrollIntoView({block: 'nearest'});
  }, [flashing]);

  const save = () => {
    // A diff comment is nothing without its text.
    const next = text.trim();
    if (
      !cancelled.current &&
      next !== comment &&
      (next || item.type === 'quote')
    )
      onEdit(next);
    cancelled.current = false;
    setEditing(false);
  };

  // Show the source label only when it adds information (diffs, tools, cards, files — not repeated "Agent's reply").
  const sourceLabel =
    item.type === 'diff'
      ? diffLabel(item.comment)
      : item.quote.label !== "Agent's reply" &&
          item.quote.label !== 'Agent’s reply'
        ? item.quote.label
        : null;

  const excerpt =
    item.type === 'quote'
      ? item.quote.code
        ? {text: item.quote.code.text, mono: true}
        : {text: item.quote.quote, mono: false}
      : item.comment.code
        ? {text: item.comment.code, mono: true}
        : null;

  return (
    <li
      ref={el}
      className={cn(
        'group/quote flex items-start gap-2.5 px-2.5 py-2 transition-colors duration-150',
        linked ? 'bg-floor-hover' : 'hover:bg-floor-hover/50',
        canReveal && !editing && 'cursor-pointer',
      )}
      role={canReveal ? 'button' : undefined}
      tabIndex={canReveal ? 0 : undefined}
      onMouseEnter={() => {
        if (canReveal) trayUi.setHover(item.id);
      }}
      onMouseLeave={() => {
        if (canReveal) trayUi.setHover(null);
      }}
      onClick={() => {
        if (!editing && item.type === 'quote') reveal(item.quote);
      }}
      onKeyDown={e => {
        if (
          e.key === 'Enter' &&
          e.target === e.currentTarget &&
          item.type === 'quote'
        )
          reveal(item.quote);
      }}
    >
      <div className="mt-[1px]">
        <CommentPin n={index} active={linked} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        {editing ? (
          <textarea
            autoFocus
            dir="auto"
            value={text}
            rows={1}
            placeholder="Add a comment…"
            className="block min-h-[20px] w-full resize-none bg-transparent type-small text-ink outline-none placeholder:text-muted-soft [field-sizing:content]"
            onClick={e => e.stopPropagation()}
            onChange={e => setText(e.target.value)}
            onBlur={save}
            onKeyDown={e => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                save();
                focusChatComposer();
              }

              if (e.key === 'Escape') {
                e.stopPropagation();
                cancelled.current = true;
                setEditing(false);
              }
            }}
          />
        ) : (
          comment && (
            <p
              dir="auto"
              className="w-full type-small leading-snug whitespace-pre-wrap wrap-break-word text-ink [unicode-bidi:plaintext]"
            >
              {comment}
            </p>
          )
        )}
        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
          {sourceLabel && (
            <span className="max-w-full truncate type-caption text-muted-soft">
              <Inline text={sourceLabel} />
            </span>
          )}
          {excerpt && (
            <span
              className={cn(
                QUOTE_TAG,
                excerpt.mono ? 'font-mono text-[11.5px]' : 'type-caption',
              )}
            >
              {excerpt.mono ? excerpt.text : `“${excerpt.text}”`}
            </span>
          )}
        </div>
      </div>
      <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/quote:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        <Button
          variant="ghost"
          size="icon-xs"
          className="rounded-full text-muted-soft hover:text-ink"
          title="Edit comment"
          onClick={e => {
            e.stopPropagation();
            setText(comment);
            cancelled.current = false;
            setEditing(true);
          }}
        >
          <PencilIcon className="size-[11px]" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="rounded-full text-muted-soft hover:text-ink"
          title="Remove"
          onClick={e => {
            e.stopPropagation();
            onRemove();
          }}
        >
          <XIcon className="size-3.5" />
        </Button>
      </span>
    </li>
  );
}
