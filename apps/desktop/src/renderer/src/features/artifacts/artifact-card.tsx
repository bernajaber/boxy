import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  pageFrameUrl,
  previewThumbUrl,
  previewUrl,
} from '@n8n-werk/protocol/host-api/preview';
import {cn} from 'cn';
import {Maximize2Icon} from 'lucide-react';
import {useContext, useRef, useState} from 'react';

import {type Edge, WithSplitMenu} from '@/features/panes';
import {previewSrc} from '@/lib/host';

import {CodeGuideCard} from './code-guide-card';
import {useThreadComments} from './comment-store';
import {CommentCount} from './comments-summary';
import {CommentsRevisionContext, useArtifacts} from './context';
import {
  type ArtifactVersion,
  choiceText,
  latest,
  supersededInTurn,
} from './model';
import {useColorMode, usePageMessages} from './page-frame';
import {ArtifactIcon, IconButton, KindTag, pillClass, Thumb} from './parts';

/** How tall a page's thumbnail is in the transcript, when it has siblings and when it's the only one. */
const THUMB_HEIGHT = 130;
const THUMB_HEIGHT_ALONE = 200;

/** A page in the chat before it has said how tall it is, and the tallest it gets before it scrolls inside. */
const INLINE_HEIGHT = 120;
const INLINE_MAX_HEIGHT = 2400;

/**
 * A page the assistant wrote as HTML, live in the chat as part of the reply: no card or title around it, as wide as
 * the text and as tall as what it holds, with no background of its own. It follows the app's light or dark mode.
 */
function InlinePage({
  threadId,
  v,
  onOpen,
  onSplit,
  comments,
}: {
  threadId: string;
  v: ArtifactVersion;
  onOpen: () => void;
  onSplit?: (edge: Edge) => void;
  /** Open comments on it, shown over its corner. */
  comments: number;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const mode = useColorMode();
  const [height, setHeight] = useState(INLINE_HEIGHT);
  usePageMessages(frame, h =>
    setHeight(Math.min(INLINE_MAX_HEIGHT, Math.max(24, h))),
  );

  const page = v.pages[0];
  if (!page) return null;

  return (
    <div className="group/page relative w-full">
      <iframe
        // Remount on a mode switch: a src that differs only in its #mode hash doesn't reload the page, and its
        // diagrams bake their colours in when drawn.
        key={mode}
        ref={frame}
        title={v.title}
        src={previewSrc(
          pageFrameUrl(previewUrl(threadId, v.callId, page.file), {
            mode,
            inline: true,
          }),
        )}
        // No allow-same-origin: the page gets an opaque origin, so it can't touch the app or other artifacts.
        sandbox="allow-scripts allow-forms"
        loading="lazy"
        className="block w-full rounded-[10px] border-0 bg-transparent"
        // The frame is see-through only while its colour scheme matches the page's.
        style={{height, colorScheme: mode}}
      />
      {comments > 0 && (
        <button
          type="button"
          onClick={onOpen}
          className="absolute top-0 right-9 cursor-pointer"
        >
          <CommentCount count={comments} />
        </button>
      )}
      <WithSplitMenu openLabel="Open in tab" onOpen={onOpen} onSplit={onSplit}>
        <IconButton
          label="Open in a tab"
          onClick={onOpen}
          className="absolute top-0 right-0 bg-surface opacity-0 shadow-(--shadow-sm) transition-opacity group-hover/page:opacity-100 focus-visible:opacity-100 max-md:opacity-100"
        >
          <Maximize2Icon size={12} />
        </IconButton>
      </WithSplitMenu>
    </div>
  );
}

/**
 * An artifact in the transcript. A page written as HTML is the page itself, live. A built one is a card with each of
 * its pages as a thumbnail that opens it in its tab; once a newer version is shown in a later turn, it shrinks to a
 * line that still opens it. Tries the assistant replaced within the same turn aren't shown at all.
 */
export function ArtifactCard({callId}: {callId: string}) {
  const {threadId, artifacts, canSplit, onDraft, open} = useArtifacts();
  const commentsRevision = useContext(CommentsRevisionContext);
  const comments = useThreadComments(threadId, commentsRevision);

  if (!threadId) return null;
  const group = artifacts.groupOf.get(callId);
  const artifact = group ? artifacts.byGroup.get(group) : undefined;
  const v = artifact?.versions.find(x => x.callId === callId);
  if (!group || !artifact || !v) return null;
  const newest = latest(artifact);
  const openComments = comments.filter(
    t => t.group === group && t.status === 'open',
  ).length;

  const count = artifact.versions.length;
  const several = v.pages.length > 1;
  // The newest version's card opens the tab following new versions; an older one's pins it.
  const show = (page: number, split?: Edge) =>
    open({group, n: v === newest ? null : v.n, page}, split);

  const splitOf = (page: number) =>
    canSplit ? (edge: Edge) => show(page, edge) : undefined;

  if (v.kind === 'code-guide')
    return (
      <CodeGuideCard
        version={v}
        replacedBy={v !== newest ? newest.n : undefined}
        onOpen={() => show(0)}
        onSplit={splitOf(0)}
      />
    );

  if (supersededInTurn(artifact, v)) return null;
  if (v.inline)
    return (
      <InlinePage
        threadId={threadId}
        v={v}
        comments={openComments}
        onOpen={() => show(0)}
        onSplit={splitOf(0)}
      />
    );

  if (v !== newest)
    return (
      <WithSplitMenu
        openLabel="Open in tab"
        onOpen={() => show(0)}
        onSplit={splitOf(0)}
      >
        <button
          type="button"
          onClick={() => show(0)}
          className="flex w-full cursor-pointer items-center gap-2.5 rounded-[12px] border border-hairline-soft px-3 py-2 text-left transition-colors hover:bg-floor-hover"
        >
          <ArtifactIcon kind={v.kind} className="text-muted-ink" />
          <span className="min-w-0 truncate type-small text-ink">
            {v.title}
          </span>
          <span className="shrink-0 type-caption text-muted-ink">
            v{v.n}
            {several ? ` · ${v.pages.length} versions` : ''} · replaced by v
            {newest.n}
          </span>
          <span className="flex-1" />
          <span className="flex shrink-0 gap-1">
            {v.pages.map(page => (
              <Thumb
                key={page.file}
                src={previewSrc(previewThumbUrl(threadId, v.callId, page))}
                pageSrc={previewSrc(previewUrl(threadId, v.callId, page.file))}
                label={page.label}
                width={page.width}
                className="h-5 rounded-[3px]"
              />
            ))}
          </span>
        </button>
      </WithSplitMenu>
    );

  return (
    // As wide as its thumbnails, not the whole transcript; the header doesn't widen it.
    <div className="w-full max-w-full overflow-hidden rounded-[16px] border border-hairline bg-surface-card sm:w-fit sm:min-w-72">
      <div className="flex w-0 min-w-full items-center gap-2 px-3.5 pt-2.5 pb-2">
        <ArtifactIcon kind={v.kind} className="text-muted-ink" />
        <span className="min-w-0 truncate type-small font-medium text-ink">
          {v.title}
        </span>
        <KindTag kind={v.kind} />
        {count > 1 && (
          <span className="shrink-0 rounded-full bg-surface px-1.5 type-caption leading-5 text-muted-ink">
            v{v.n}
          </span>
        )}
        <span className="flex-1" />
        <CommentCount count={openComments} />
        <IconButton label="Open in a tab" onClick={() => show(0)}>
          <Maximize2Icon size={12} />
        </IconButton>
      </div>
      <div className="flex gap-2 overflow-x-auto px-2.5 pb-2.5 [scrollbar-width:none]">
        {v.pages.map((page, i) => (
          <div
            key={page.file}
            className="group/page flex max-w-full shrink-0 flex-col gap-1.5"
            // Sized by height, so a narrow page stays a narrow card instead of a tall one.
            style={{
              width:
                (several ? THUMB_HEIGHT : THUMB_HEIGHT_ALONE) *
                ((page.width ?? DESKTOP_WIDTH) / DESKTOP_HEIGHT),
            }}
          >
            <WithSplitMenu
              openLabel="Open in tab"
              onOpen={() => show(i)}
              onSplit={splitOf(i)}
            >
              <button
                type="button"
                aria-label={`Open ${page.label}`}
                onClick={() => show(i)}
                className="block cursor-zoom-in rounded-[8px] transition-shadow hover:shadow-(--shadow-md)"
              >
                <Thumb
                  src={previewSrc(previewThumbUrl(threadId, v.callId, page))}
                  pageSrc={previewSrc(
                    previewUrl(threadId, v.callId, page.file),
                  )}
                  label={page.label}
                  width={page.width}
                />
              </button>
            </WithSplitMenu>
            {several && (
              <div className="flex h-5 items-center gap-1 px-0.5">
                <span className="min-w-0 flex-1 truncate type-caption text-muted-ink">
                  {page.label}
                </span>
                {onDraft && (
                  <button
                    type="button"
                    onClick={() => onDraft(choiceText(page, v, count))}
                    className={cn(
                      pillClass,
                      'opacity-0 transition-opacity group-hover/page:opacity-100 focus-visible:opacity-100 max-md:opacity-100',
                    )}
                  >
                    Choose
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
