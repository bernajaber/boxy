import type {Workspace} from '@n8n-werk/protocol/host-api/types';
import {ArchiveIcon} from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {hasDraftContent} from '@/features/composer/join-drafts';
import {
  keptDrafts,
  resetNewThread,
  useDraftAttachmentCount,
  useKeptDraft,
  useKeptDraftAt,
} from '@/features/composer/kept-drafts';
import {segmentsToText} from '@/features/composer/segments';
import {ProjectGlyph} from '@/features/workspaces';
import {
  clearDraftSent,
  closeRows,
  isDraftSent,
  isFreshlyOpened,
  listedBelowDraft,
  openRow,
} from '@/lib/archive';
import {host} from '@/lib/host';
import {dismissNotice, showNotice} from '@/lib/notify';
import {newThreadKey} from '@/lib/places';
import {relativeTime} from '@/lib/relative-time';

import {
  SidebarAction,
  SidebarLabel,
  SidebarMeta,
  SidebarRow,
  SidebarRowActions,
  SidebarRowMain,
} from './sidebar-parts';
import {threadPlace} from './thread-place';

/**
 * A new thread being shaped in a place: its page's unsent text or attachments, listed above the place's threads so
 * it's one click back to. It shows while its page is open, and after that only while it has text or attachments, until
 * they're cleared, it's archived, or its message is sent. Each place keeps one such page, so a project shows one per worktree (and Local, Cloud) it has one in.
 * On Home it reads like a thread there: its project and where it works under it, and "Draft" where the age goes.
 */
/** A draft's page: its project, 'local', 'cloud' or the worktree's id, and the thread it's a sub-thread of, if any. */
export interface DraftPlace {
  project: Workspace;
  place: string;
  groupId?: string;
  parentId?: string | null;
}

/** Where a draft's page lives: its worktree (if any) and the machine it runs on. */
function pageOf({project, place}: Omit<DraftPlace, 'parentId'>): {
  worktreeId: string | undefined;
  placement: 'local' | 'cloud';
} {
  const worktree = project.worktrees.find(w => w.id === place);
  const main = place === 'cloud' ? 'cloud' : 'local';

  return {
    worktreeId: worktree?.id,
    placement: worktree ? (worktree.placement ?? 'local') : main,
  };
}

export function DraftItem({
  groupId,
  project,
  place,
  parentId = null,
  active,
  showProject = false,
  localBranch = null,
  below,
  onOpen,
  onGone,
}: {
  project: Workspace;
  groupId?: string;
  /** 'local', 'cloud' or the worktree's id. */
  place: string;
  /** The thread it's drafted as a sub-thread of; null for a thread of its own. */
  parentId?: string | null;
  /** Its page is the one open. */
  active: boolean;
  /** Across projects (Home): the project's icon (name on hover), then its place, on the second line. */
  showProject?: boolean;
  /** The branch Local has checked out, which names Local's draft on Home. */
  localBranch?: string | null;
  /** The draft listed right below it, which opens when it's archived while open (before any thread). */
  below?: DraftPlace;
  onOpen?: () => void;
  /** Its row has gone (folded shut, or given way to the thread it became), for a list that held it while it did. */
  onGone?: () => void;
}): ReactNode {
  const {worktreeId, placement} = pageOf({project, place});
  const key = newThreadKey(
    project.id,
    worktreeId ?? null,
    placement,
    parentId,
    groupId,
  );

  const segments = useKeptDraft(key);
  const attachmentCount = useDraftAttachmentCount(key);
  const draftedAt = useKeptDraftAt(key);
  // Its first line stands for it, as a thread's title does.
  const typed = segmentsToText(segments ?? [])
    .trim()
    .split('\n')[0]
    ?.trim();

  // Its message went out: the box empties at once, but the row keeps the text until the thread takes its place.
  const sent = isDraftSent(key);
  const [lastTyped, setLastTyped] = useState(typed);

  if (typed && typed !== lastTyped) setLastTyped(typed);

  const text = typed || (sent && active ? lastTyped : typed);

  const row = useRef<HTMLLIElement>(null);
  const mainRef = useRef<HTMLButtonElement>(null);

  // Listed only while it has text/chips or pending attachments.
  const listed =
    (segments !== undefined && hasDraftContent(segments)) ||
    attachmentCount > 0;

  // While its page is open it shows even empty, so the user sees where the new thread will land; leaving the page
  // with nothing typed folds it shut again, as archiving does. Sent, it goes at once: the thread takes its place.
  const shown = listed || active;
  const [prevShown, setPrevShown] = useState(shown);
  const [closing, setClosing] = useState(false);

  if (shown !== prevShown) {
    setPrevShown(shown);
    setClosing(!shown && !sent);
  }

  const visible = shown || closing;

  useLayoutEffect(() => {
    if (!closing) return;
    let live = true;
    void closeRows([key]).then(() => {
      if (live) setClosing(false);
    });

    return () => {
      live = false;
    };
  }, [closing, key]);

  // Back before it had folded shut: it opens up again where it was.
  useLayoutEffect(() => {
    if (!shown || !row.current) return;
    row.current.getAnimations().forEach(a => a.cancel());
    row.current.style.overflow = '';
  }, [shown]);

  // Gone: the thread it became has its place, and a list holding it can let it go.
  const goneRef = useRef(onGone);
  useLayoutEffect(() => {
    goneRef.current = onGone;
  });

  useLayoutEffect(() => {
    if (visible) return;
    clearDraftSent(key);
    goneRef.current?.();
  }, [visible, key]);

  // Opening its page brings the row into view, wherever the list was scrolled to.
  useEffect(() => {
    if (active && visible) row.current?.scrollIntoView({block: 'nearest'});
  }, [active, visible]);

  // The row folds open when it flips from hidden to visible (in PlaceGroup / plain ProjectColumn), or when it mounts
  // freshly on Home right as text/attachments are added or after Undo.
  const wasVisible = useRef(visible);
  // Mounted for the page just opened with nothing in it yet (Home lists it only then), it folds open too.
  const freshOnMount = useRef(isFreshlyOpened(key) || (active && !listed));
  useLayoutEffect(() => {
    const appeared = visible && !wasVisible.current;
    wasVisible.current = visible;
    const animate = appeared || freshOnMount.current;
    freshOnMount.current = false;
    if (!visible || !animate || !row.current) return;

    return openRow(row.current);
  }, [visible, key]);

  if (!visible) return null;

  const attachmentLabel =
    attachmentCount === 1 ? '1 attachment' : `${attachmentCount} attachments`;

  const title =
    text ||
    (attachmentCount > 0
      ? attachmentLabel
      : parentId
        ? 'New sub-thread'
        : 'New thread');

  const where = showProject
    ? threadPlace(
        {worktreeId: worktreeId ?? null, placement},
        project,
        localBranch,
      )
    : null;

  const open = () => {
    onOpen?.();
    if (groupId && groupId !== 'default')
      void host
        .newThread(project.id, null, placement, parentId, groupId)
        .catch(() => {});
    else
      void host
        .newThread(project.id, worktreeId, placement, parentId)
        .catch(() => {});
  };

  // As archiving a thread does: the open page gives way to the row below it, and Undo brings the text back.
  const archive = async () => {
    const kept = keptDrafts.get(key) ?? [];
    const keptAt = keptDrafts.at(key);
    const wt = worktreeId ?? null;
    const nextThread =
      active && !below
        ? listedBelowDraft(
            showProject
              ? undefined
              : t =>
                  t.workspaceId === project.id &&
                  (t.worktreeId ?? null) === wt &&
                  (!groupId || (t.workspaceGroupId ?? 'default') === groupId) &&
                  (t.placement ?? 'local') === placement,
          )
        : undefined;

    // Fold away before dropping the draft, unless its page stays open with nothing to go to: then it empties in place.
    if (!active || below || nextThread) await closeRows([key]);
    resetNewThread(key);

    if (active && below) {
      const next = pageOf(below);
      void host
        .newThread(
          below.project.id,
          next.worktreeId,
          next.placement,
          below.parentId ?? null,
          below.groupId,
        )
        .catch(() => {});
    } else if (nextThread) void host.openThread(nextThread);

    const id = showNotice({
      tone: 'done',
      title: 'Draft archived',
      lines: text ? [text] : undefined,
      duration: 6000,
      actions: hasDraftContent(kept)
        ? [
            {
              label: 'Undo',
              onClick: () => {
                dismissNotice(id);
                keptDrafts.set(key, kept, keptAt);
                if (active) open();
              },
            },
          ]
        : undefined,
    });
  };

  const projectLabel = groupId
    ? (project.groups?.find(g => g.id === groupId)?.name ?? project.name)
    : project.name;

  const rowTitle = [title, showProject ? projectLabel : null, where?.label]
    .filter(Boolean)
    .join(' · ');

  return (
    // Drafts share the one-line anatomy of `ThreadListRow`: optional project icon on Home, title, quiet "Draft"
    // note (hidden on hover/focus so the archive action doesn't squeeze the title), and the draft's age at the end.
    <li ref={row} data-archive-row={key} className="scroll-mt-10">
      <SidebarRow
        active={active}
        className="h-[28px] has-[[data-thread-row]:focus-visible]:ring-1 has-[[data-thread-row]:focus-visible]:ring-inset has-[[data-thread-row]:focus-visible]:ring-focus-ring/50"
      >
        <SidebarRowMain
          ref={mainRef}
          data-thread-row=""
          aria-current={active ? 'page' : undefined}
          className="gap-2 pr-1 focus-visible:outline-none"
          title={rowTitle}
          aria-label={`${title}, Draft`}
          onClick={open}
        >
          {showProject && (
            <span className="flex w-4 shrink-0 justify-center">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      className="flex items-center justify-center"
                      aria-label={projectLabel}
                    />
                  }
                >
                  <ProjectGlyph icon={project.icon} size={14} />
                </TooltipTrigger>
                <TooltipContent side="right" sideOffset={6}>
                  <span>{projectLabel}</span>
                  {where && (
                    <span className="ml-1.5 font-mono text-[11px] text-muted-soft">
                      {where.label}
                    </span>
                  )}
                </TooltipContent>
              </Tooltip>
            </span>
          )}
          <SidebarLabel className="text-[12.5px]">{title}</SidebarLabel>{' '}
          <span className="shrink-0 rounded bg-surface-soft px-1 py-px text-[10px] font-medium text-muted-ink ring-1 ring-hairline-soft ring-inset group-hover/row:hidden group-has-[[data-row-actions]_:focus-visible]/row:hidden">
            Draft
          </span>
        </SidebarRowMain>
        {listed && (
          <SidebarRowActions inline>
            <SidebarAction
              onClick={() => void archive()}
              title="Archive draft"
              aria-label="Archive draft"
            >
              <ArchiveIcon size={12} />
            </SidebarAction>
          </SidebarRowActions>
        )}
        {draftedAt !== undefined && (
          <span
            role="presentation"
            className="flex h-full shrink-0 cursor-pointer items-center pr-2 pl-1"
            onClick={() => {
              mainRef.current?.focus({preventScroll: true});
              open();
            }}
          >
            <SidebarMeta>{relativeTime(draftedAt)}</SidebarMeta>
          </span>
        )}
      </SidebarRow>
    </li>
  );
}
