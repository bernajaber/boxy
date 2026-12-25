import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {type ReactNode, useLayoutEffect, useRef, useState} from 'react';

import {useHasDraft} from '@/features/composer/kept-drafts';
import {reducedMotion} from '@/lib/accessibility';
import {host} from '@/lib/host';
import {newThreadKey} from '@/lib/places';
import {cn} from '@/lib/utils';

import {DraftItem} from './draft-item';
import {MoreFewer} from './more-fewer';
import {
  PAGE,
  projectThreadsKey,
  usePlaceFolds,
  usePlaceLimit,
} from './place-folds';
import type {PlaceFold} from './place-header';
import {ProjectThreadRow} from './project-thread-row';
import {ThreadGroupItems} from './thread-group-items';
import {
  groupContains,
  groupPlaceThreads,
  pinnedThenRecent,
} from './thread-groups';

/** Motion for opening and closing, shared by the fold and More / Fewer; none for people who ask for less. */
const EASE =
  // The sidebar's soft curve at a brisk 180ms: quick, yet still easy to follow, where a sharp ease-out reads as a snap.
  'duration-180 ease-(--ease-sidebar) motion-reduce:transition-none';

/** Under a place's row, its threads hang on a quiet guide line, so the groups read apart without rules between them. */
const GUIDE = 'place-threads ml-[15px] border-l border-hairline-soft pl-1';

/**
 * A place and its threads, newest first, under its row. Every place starts open; folding one is remembered (see
 * `place-folds`). An open place shows five threads, and "More" adds five at a time; the open thread is always
 * listed, wherever it falls, including peeking under its header while the place is folded.
 */
export function PlaceGroup({
  project,
  place,
  threads,
  activeThreadId,
  groupId,
  drafting = false,
  draftParentId = null,
  defaultFolded = false,
  forceFolded = false,
  onOpenThread,
  header,
}: {
  project: Project;
  /** 'local', 'cloud' or the worktree's id. */
  place: string;
  /** The place's threads. */
  threads: ThreadSummary[];
  activeThreadId: string | null;
  /** A named project's own threads in the main checkout: they fold, page and draft apart from the checkout's. */
  groupId?: string;
  /** The place's new thread page is the one open. */
  drafting?: boolean;
  /** While `drafting`, the thread the open page drafts a sub-thread of, if it does. */
  draftParentId?: string | null;
  /** Folded by default unless the user explicitly opened it (used for finished worktrees). */
  defaultFolded?: boolean;
  /** Temporarily folds the group to its header without animation (used while dragging to reorder). */
  forceFolded?: boolean;
  onOpenThread?: () => void;
  /** The place's row, given how it folds; omit for a flat list without a collapsible header. */
  header?: (fold: PlaceFold) => ReactNode;
}): ReactNode {
  const [folds, setFolded] = usePlaceFolds(project.id);
  const [openedHere, setOpenedHere] = useState(false);
  const key = groupId ? projectThreadsKey(place, groupId) : place;
  const [limit, setLimit] = usePlaceLimit(project.id, key);

  let folded = false;

  if (header) {
    if (forceFolded) folded = true;
    else folded = defaultFolded ? !openedHere : folds.has(key);
  }

  const own = [...threads].sort(pinnedThenRecent);
  // Folded, a checkout keeps the open thread in view under its row; a project's Threads group folds it away too, as
  // its own row is the only sign of the fold when the project has few threads.
  const staysOpen = (t: ThreadSummary) => !groupId && t.id === activeThreadId;
  // Pinned threads stay in view as well, unless they're all the fold would hide: folding must hide something.
  const pinnedStay = own.some(t => !t.pinned && !staysOpen(t));
  const peeking =
    folded && !forceFolded
      ? own.filter(t => (pinnedStay && t.pinned) || staysOpen(t))
      : [];

  const peekIds = new Set(peeking.map(t => t.id));

  const worktree = project.worktrees.find(w => w.id === place);
  const mainPlacement = place === 'cloud' ? 'cloud' : 'local';
  const placement = worktree ? (worktree.placement ?? 'local') : mainPlacement;
  const draftKey = newThreadKey(
    project.id,
    worktree?.id ?? null,
    placement,
    null,
    groupId,
  );

  const hasDraft = useHasDraft(draftKey);
  const subDrafting = drafting && draftParentId !== null;
  const ownDrafting = drafting && !subDrafting;
  const peekingDraft = !forceFolded && folded && ownDrafting && hasDraft;

  const startNewThread = () => {
    onOpenThread?.();
    void host
      .newThread(project.id, worktree?.id, placement, null, groupId)
      .catch(() => {});
  };

  const groups = groupPlaceThreads(own);
  const within = (n: number) =>
    groups.filter(
      (g, i) =>
        i < n ||
        // More never hides a pinned thread.
        g.root.pinned ||
        groupContains(g, activeThreadId) ||
        (subDrafting && groupContains(g, draftParentId)),
    );

  // Rows stay rendered while folded, so folding can slide them shut rather than drop them. The threads that peek
  // above the fold stay visible without rendering twice during the transition.
  const shownGroups = within(limit);
  const bodyShownGroups = peekIds.size
    ? shownGroups.flatMap(g =>
        peekIds.has(g.root.id)
          ? []
          : [{...g, children: g.children.filter(c => !peekIds.has(c.id))}],
      )
    : shownGroups;

  const listed = new Set(
    shownGroups.flatMap(g => [g.root.id, ...g.children.map(c => c.id)]),
  );

  const offscreen = folded
    ? own.filter(t => !peekIds.has(t.id))
    : own.filter(t => !listed.has(t.id));

  const rest = groups.length - shownGroups.length;

  // The list's height follows its rows, so More grows it smoothly instead of pushing everything down at once.
  const hasRows = bodyShownGroups.length > 0;
  const listRef = useRef<HTMLUListElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [animate, setAnimate] = useState(false);
  // While Fewer closes, the rows going away stay until the list has slid up over them.
  const [clip, setClip] = useState<number | null>(null);

  useLayoutEffect(() => {
    const ul = listRef.current;

    if (!ul) return;
    const observer = new ResizeObserver(() => setHeight(ul.offsetHeight));
    observer.observe(ul);
    setHeight(ul.offsetHeight);

    // Only changes animate, not the first layout.
    const frame = requestAnimationFrame(() => setAnimate(true));

    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [hasRows]);

  const showFewer = () => {
    const ul = listRef.current;
    const keep = new Set(within(PAGE).map(g => g.root.id));
    const cut = shownGroups.findIndex(g => !keep.has(g.root.id));
    const tailOnly =
      cut >= 0 && shownGroups.slice(cut).every(g => !keep.has(g.root.id));

    // The last row that stays: the list closes onto its bottom edge, exactly the height it settles at.
    const last = ul?.children[cut - 1] as HTMLElement | undefined;

    if (!ul || !last || !tailOnly || reducedMotion()) {
      setLimit(null);

      return;
    }

    setClip(
      last.getBoundingClientRect().bottom - ul.getBoundingClientRect().top,
    );
  };

  const showMore = () => {
    if (clip === null) setLimit(limit + PAGE);
  };

  const finishFewer = () => {
    if (clip === null) return;

    // Hand over at the height it closed to, not the one it had before, or it would swing back for a frame.
    setHeight(clip);
    setClip(null);
    setLimit(null);
  };

  return (
    <div data-tree-place={header ? true : undefined} className="mb-1.5">
      {header?.({
        folded,
        onToggle: () => {
          if (defaultFolded) setOpenedHere(v => !v);
          else setFolded(key, !folded);
        },
        offscreen,
      })}
      <FoldedActivePeek
        project={project}
        place={place}
        groupId={groupId}
        draft={peekingDraft}
        threads={peeking}
        activeThreadId={activeThreadId}
        className={header && GUIDE}
        onOpenThread={onOpenThread}
      />
      {/* Folding slides the place's contents shut; folded, they are out of reach of the keyboard and screen readers. */}
      <div
        className={cn(
          'grid',
          !forceFolded && `transition-[grid-template-rows] ${EASE}`,
          folded ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]',
        )}
      >
        <div
          className={cn('min-h-0 overflow-hidden', header && GUIDE)}
          inert={folded}
        >
          {/* A new thread being shaped here, above the threads already started. */}
          {!peekingDraft && (
            <ul className="mt-0.5 flex flex-col gap-px empty:hidden">
              <DraftItem
                project={project}
                place={place}
                groupId={groupId}
                active={ownDrafting}
                onOpen={onOpenThread}
              />
            </ul>
          )}
          {/* Open with nothing under it, it says so and offers a quiet inline trigger to start the first thread here. */}
          {own.length === 0 && !hasDraft && (
            // In a project's tree it only says so: the place's row starts the thread (its + or its menu).
            <p
              data-place-empty=""
              className="mb-1 flex items-center gap-1 px-2 py-1 type-caption text-muted-soft"
            >
              <span>
                No threads
                <span className="in-[.project-tree]:hidden"> yet ·</span>
              </span>
              <button
                type="button"
                onClick={startNewThread}
                className="cursor-pointer rounded-(--radius-xs) text-muted-ink underline-offset-2 transition-colors duration-(--duration-fast) hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus-ring in-[.project-tree]:hidden"
              >
                New thread
              </button>
            </p>
          )}
          {bodyShownGroups.length > 0 && (
            <div
              className={`mt-0.5 mb-1 overflow-hidden ${animate ? `transition-[height] ${EASE}` : ''}`}
              style={{height: clip ?? height ?? undefined}}
              onTransitionCancel={e => {
                if (e.target === e.currentTarget && reducedMotion())
                  finishFewer();
              }}
              onTransitionEnd={e => {
                if (e.target === e.currentTarget) finishFewer();
              }}
            >
              <ul ref={listRef} className="flex flex-col gap-px">
                <ThreadGroupItems
                  project={project}
                  groups={bodyShownGroups}
                  activeThreadId={activeThreadId}
                  draftParentId={subDrafting ? draftParentId : null}
                  onOpenThread={onOpenThread}
                />
              </ul>
            </div>
          )}
          {/* More stays put while Fewer closes, so Fewer doesn't slide out from under the pointer. */}
          <MoreFewer
            more={Math.min(PAGE, rest)}
            fewer={limit > PAGE}
            onMore={showMore}
            onFewer={showFewer}
            className="px-2"
          />
        </div>
      </div>
    </div>
  );
}

/**
 * While a place is folded, keep its active draft, its pinned threads and the open thread visible right under the header.
 */
function FoldedActivePeek({
  project,
  place,
  groupId,
  draft,
  threads,
  activeThreadId,
  className,
  onOpenThread,
}: {
  project: Project;
  place: string;
  groupId?: string;
  draft: boolean;
  threads: ThreadSummary[];
  activeThreadId: string | null;
  className?: string | false;
  onOpenThread?: () => void;
}): ReactNode {
  if (!draft && threads.length === 0) return null;

  return (
    <div className={cn(className)}>
      {draft && (
        <ul className="mt-0.5 flex flex-col gap-px empty:hidden">
          <DraftItem
            project={project}
            place={place}
            groupId={groupId}
            active
            onOpen={onOpenThread}
          />
        </ul>
      )}
      {threads.length > 0 && (
        <ul className="mt-0.5 mb-1 flex flex-col gap-px">
          {threads.map(t => (
            <ProjectThreadRow
              key={t.id}
              project={project}
              thread={t}
              active={t.id === activeThreadId}
              onOpen={onOpenThread}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
