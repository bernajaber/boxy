import type {
  BranchStatus,
  GitJob,
  Placement,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  CloudIcon,
  CloudUploadIcon,
  Columns3Icon,
  FileDiffIcon,
  FolderXIcon,
  GitBranchIcon,
  GitForkIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  LaptopIcon,
  MessageSquareIcon,
  PlusIcon,
  Trash2Icon,
} from 'lucide-react';
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  MoreIcon,
} from '@/components/icons';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {useFeatureFlag} from '@/features/feature-flags';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

import {type Activity, ActivityLine} from './activity-line';
import {NeedMark} from './need-mark';
import {type WorktreeFinished, hasConflicts} from './place-format';
import {
  SidebarAction,
  SidebarMeta,
  SidebarRow,
  SidebarRowActions,
} from './sidebar-parts';

/** Why a worktree is in Closed, in words. */
const FINISHED_WORD: Record<WorktreeFinished, string> = {
  merged: 'Merged',
  closed: 'PR closed',
  deleted: 'Folder deleted',
};

/** A place heading its own threads in the list: a click on its row folds them or opens them again. */
export interface PlaceFold {
  folded: boolean;
  onToggle: () => void;
  /** Its threads out of sight (all of them while folded), whose most urgent need the row's dot shows. */
  offscreen: ThreadSummary[];
}

/**
 * A place's row: Local or a worktree, its name, the branch it has checked out and how it stands, with its actions on
 * hover. Local and worktrees look alike on purpose: both are places threads work in. With `fold`, its threads are
 * listed under it: a click on the row folds them, and starting a thread there is a hover action. Without, a click on
 * the row starts a new thread there. Either way its dot shows the most urgent thing its threads out of sight need, and
 * a click on the dot opens that thread.
 */
export function PlaceHeader({
  kind,
  placement,
  board = false,
  name,
  title,
  tooltip,
  branchTooltip,
  alwaysShowBranchTooltip = false,
  branch,
  pending: removing,
  renaming,
  onRename,
  status,
  base,
  merged,
  finished,
  onCleanup,
  problem,
  menu,
  onNewThread,
  onConflicts,
  active = false,
  onOpenThread,
  threads = [],
  activity = null,
  jobs = [],
  iconPicker,
  fold,
  onDragPointerDown,
  dragging = false,
  beforeName,
  shortName,
  alias,
  trailing,
  hideFinishedIcon = false,
}: {
  kind: 'local' | 'worktree' | 'cloud' | 'folder';
  /** Where this place runs ('local' or 'cloud'). Defaults from `kind`. */
  placement?: Placement;
  /** Managed by the project's board: shows the board icon instead of a fork icon, with a hover tooltip. */
  board?: boolean;
  name: string;
  /** Shown in place of the name, with a branch icon: Local's branch when all its repositories share one. */
  title?: ReactNode;
  tooltip: string;
  /** Rich hover tooltip shown on the place name after a short delay (e.g. branch name, and display name when different). */
  branchTooltip?: ReactNode;
  /** Show branchTooltip even when the name isn't truncated (e.g. when the display name differs from the branch name). */
  alwaysShowBranchTooltip?: boolean;
  /** The branch, on a line under the name: Local's picker, or a worktree's label. */
  branch: ReactNode;
  /** It's being made or removed: shown in place of the branch, and its badges, actions and clicks step aside. */
  pending?: ReactNode;
  /** The name is being edited in place. */
  renaming?: boolean;
  /** The new name, or null when editing was cancelled. */
  onRename?: (name: string | null) => void;
  status?: BranchStatus;
  /** What it is measured against for ahead and behind, if anything. */
  base: string | null;
  merged: boolean;
  /** Show a status icon for a merged branch, a closed PR or a folder deleted on disk. */
  finished?: WorktreeFinished | null;
  /** Quick clean-up action shown on hover for a finished worktree. */
  onCleanup?: () => void;
  problem?: string | null;
  menu: ReactNode;
  /** What a click on the row does: starts a new thread in the place. */
  onNewThread: () => void;
  onConflicts?: () => void;
  /** The new thread view is open in this place. */
  active?: boolean;
  /** Called when the dot opens one of the place's threads, after it's asked to open. */
  onOpenThread?: () => void;
  /** The place's threads, for its count and dot. */
  threads?: ThreadSummary[];
  /** The git change running in the place, started from the sidebar. */
  activity?: Activity | null;
  /** Git changes queued in the place, waiting for its threads or running. */
  jobs?: GitJob[];
  /**
   * Turns the row's icon into a button: Local's branch picker, or a place's git actions. Given the icon, it returns the
   * picker drawn with it as its trigger.
   */
  iconPicker?: (icon: ReactNode) => ReactNode;
  /** Its threads are listed under it, and fold into it. */
  fold?: PlaceFold;
  /** Starts pointer-based drag reordering when pressing on the row outside its interactive controls. */
  onDragPointerDown?: (e: ReactPointerEvent) => void;
  /** This row is currently lifted in a drag reorder. */
  dragging?: boolean;
  /** Leads the name, outside its button: a worktree's Linear issue ID, a link of its own. */
  beforeName?: ReactNode;
  /** Read in place of the name, in the sidebar's normal font: a worktree's issue title. The branch stays in the tooltip. */
  shortName?: string;
  /**
   * Read in place of the name, in the row's own font: a worktree's branch, shortened, under the heading of the issue it
   * shares with others. The full branch stays in the tooltip.
   */
  alias?: string;
  /** At the row's right end, always in view (hover actions keep their own slot before it): a worktree's PR mark. */
  trailing?: ReactNode;
  /** Keep the normal place icon instead of a merged/closed PR icon when the trailing PR badge already shows it. */
  hideFinishedIcon?: boolean;
}): ReactNode {
  const projectsOn = useFeatureFlag('projects');
  const [draft, setDraft] = useState(name);
  const nameRef = useRef<HTMLButtonElement>(null);
  const [truncated, setTruncated] = useState(false);

  // Measure overflow so we know whether the branch tooltip has clipped text to reveal.
  useLayoutEffect(() => {
    const el = nameRef.current;

    if (!el || !branchTooltip) {
      setTruncated(false);

      return;
    }

    const measure = () => setTruncated(el.scrollWidth > el.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);

    return () => ro.disconnect();
  }, [branchTooltip, name, title, shortName, alias, renaming]);

  // A shortened name keeps the full branch in its tooltip, truncated or not.
  const showBranchTooltip =
    Boolean(branchTooltip) &&
    (truncated ||
      alwaysShowBranchTooltip ||
      Boolean(shortName) ||
      Boolean(alias));

  const label =
    title ??
    (shortName ? (
      <span className="font-sans text-[12px] font-normal tracking-normal">
        {shortName}
      </span>
    ) : (
      (alias ?? name)
    ));

  // Threads listed under the row show their own dots; the row's is for those out of sight.
  const unseen = fold ? fold.offscreen : threads;
  const rowTitle = fold
    ? fold.folded
      ? `Show threads in ${name}`
      : `Fold ${name}`
    : `New thread in ${name}`;

  const effectivePlacement: Placement =
    placement ?? (kind === 'cloud' ? 'cloud' : 'local');

  // A closed worktree says why with its icon, unless a trailing PR badge already shows the merged/closed PR icon.
  const finishedIcon =
    finished && !(hideFinishedIcon && finished !== 'deleted') ? finished : null;

  const Icon = finishedIcon
    ? finishedIcon === 'merged'
      ? GitMergeIcon
      : finishedIcon === 'closed'
        ? GitPullRequestClosedIcon
        : FolderXIcon
    : title
      ? GitBranchIcon
      : board && kind === 'worktree'
        ? Columns3Icon
        : kind === 'local'
          ? LaptopIcon
          : kind === 'cloud'
            ? CloudIcon
            : kind === 'folder'
              ? MessageSquareIcon
              : GitForkIcon;

  const lastActive = Math.max(0, ...threads.map(t => t.updatedAt));

  const trouble =
    finished === 'deleted'
      ? null
      : (problem ?? (status?.missing ? 'Folder missing' : null));

  const doing = !removing && !renaming && (
    <Doing activity={activity} jobs={jobs} />
  );

  // The branch and what's happening get their own lines, so neither they nor the name squeeze each other. Renaming
  // keeps the row one line.
  const twoLines =
    !!removing || (!renaming && (!!branch || !!activity || jobs.length > 0));

  const iconTone =
    finishedIcon === 'merged'
      ? projectsOn
        ? 'text-violet-500'
        : 'text-unread'
      : finishedIcon === 'deleted'
        ? 'text-attention-ink'
        : active
          ? 'text-ink'
          : fold
            ? 'text-muted-soft'
            : 'text-muted-ink';

  const iconEl =
    iconPicker && !renaming && !removing ? (
      iconPicker(<Icon size={fold ? 12 : 14} />)
    ) : (
      <Icon size={fold ? 12 : 14} />
    );

  const isBoard = board && kind === 'worktree';
  // A closed worktree's icon says why in words too: the row's age hides on hover, so it can't carry them.
  const closedReason = finished
    ? `${FINISHED_WORD[finished]}${lastActive > 0 ? ` · last active ${relativeTime(lastActive)}` : ''}`
    : null;

  // A project's Threads row is a heading, not a place: it has no icon.
  const placeIcon =
    kind === 'folder' ? null : isBoard || closedReason ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className={cn(
                'flex h-5 w-4 shrink-0 items-center justify-center transition-colors duration-(--duration-fast) hover:text-ink',
                iconTone,
              )}
            />
          }
        >
          {iconEl}
        </TooltipTrigger>
        <TooltipContent
          side="right"
          className="flex-col items-start gap-0.5 py-1.5"
        >
          {closedReason && (
            <span className="font-medium text-ink">{closedReason}</span>
          )}
          {isBoard && (
            <span
              className={
                closedReason
                  ? 'text-[11px] leading-3.5 text-muted-soft'
                  : 'font-medium text-ink'
              }
            >
              Board worktree
            </span>
          )}
          {iconPicker && !renaming && !removing && (
            <span className="text-[11px] leading-3.5 text-muted-soft">
              Click for git actions
            </span>
          )}
        </TooltipContent>
      </Tooltip>
    ) : (
      <span
        className={cn(
          'flex h-5 w-4 shrink-0 items-center justify-center',
          iconTone,
        )}
        title={tooltip}
      >
        {iconEl}
      </span>
    );

  // A main checkout's icon opens its branch picker, so in a project's tree it never gives way to the fold chevron:
  // that one shows after the name, under the pointer or the keyboard (project-tree.css).
  const keepsIcon =
    (kind === 'local' || kind === 'cloud') &&
    !!iconPicker &&
    !renaming &&
    !removing;

  const row = (
    <SidebarRow
      active={active}
      header={Boolean(fold)}
      className={cn(
        fold ? 'h-[26px] in-[.project-tree]:h-7' : 'mb-px h-[30px]',
        twoLines && 'h-auto min-h-[42px] in-[.project-tree]:h-auto',
        dragging &&
          'bg-surface-raised/90 shadow-xs ring-1 ring-hairline-soft select-none',
      )}
    >
      {/* A click on the row folds its group or starts a new thread in the place; its own controls keep theirs.
      The keyboard reaches the same through the name's button. */}
      <div
        role="presentation"
        className={cn(
          'flex h-full min-w-0 flex-1 gap-1.5 px-2',
          // Heading its threads, the place sits back as a quiet monospace section divider so the thread titles lead.
          fold
            ? cn(
                'font-mono text-[11.5px] leading-4 font-medium tracking-[0.01em] hover:text-ink group-data-popup-open/row:text-ink in-[[data-project-group]]:type-caption in-[[data-project-group]]:font-normal in-[[data-project-group]]:tracking-normal',
                active ? 'text-ink' : 'text-muted-soft',
              )
            : 'type-small text-body-strong in-[[data-project-group]]:type-caption',
          twoLines ? 'items-start py-[3px]' : 'items-center',
          !renaming &&
            !removing &&
            (dragging ? 'cursor-grabbing' : 'cursor-pointer'),
        )}
        title={renaming || removing || branchTooltip ? undefined : rowTitle}
        onPointerDown={e => {
          if (renaming || removing || !onDragPointerDown) return;
          const control = (e.target as Element).closest(
            'button:not([data-place-name]), input, a, [role=button], [role=combobox], [aria-haspopup]',
          );

          if (control && e.currentTarget.contains(control)) return;

          onDragPointerDown(e);
        }}
        onClick={e => {
          if (renaming || removing) return;
          const control = (e.target as Element).closest(
            'button:not([data-place-name]), input, a, [role=button], [role=combobox], [aria-haspopup]',
          );

          if (control && e.currentTarget.contains(control)) return;

          if (fold) fold.onToggle();
          else onNewThread();
        }}
      >
        {placeIcon && (
          <span
            data-place-icon={keepsIcon ? 'picker' : ''}
            className="contents"
          >
            {placeIcon}
          </span>
        )}
        {/* In a project's tree the slot is the fold: a checkout shows its state there and, under the pointer or with
        the keyboard on its name, this chevron; Threads, which has no state, always this (project-tree.css). */}
        {fold && !keepsIcon && (
          <span
            data-place-chevron=""
            className="hidden h-5 w-4 shrink-0 items-center justify-center text-muted-soft"
          >
            <ChevronDownIcon
              size={12}
              aria-hidden
              className={cn(
                'transition-transform duration-(--duration-fast) ease-(--ease-out) motion-reduce:transition-none',
                fold.folded && '-rotate-90',
              )}
            />
          </span>
        )}
        {renaming ? (
          <input
            className="mr-1 h-6 min-w-0 flex-1 rounded-(--radius-xs) border border-hairline-strong bg-surface px-1 type-small in-[[data-project-group]]:type-caption text-ink outline-3 outline-focus-ring outline-solid"
            aria-label="Worktree name"
            value={draft}
            // Renaming starts from an explicit action, so the field should take focus.
            autoFocus
            onFocus={e => {
              setDraft(name);
              e.currentTarget.select();
            }}
            onChange={e => setDraft(e.target.value)}
            onBlur={() => onRename?.(draft.trim() || null)}
            onKeyDown={e => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') onRename?.(null);
            }}
          />
        ) : (
          <div className="flex min-w-0 flex-1 flex-col">
            <div
              className={cn(
                'flex h-5 min-w-0 items-center gap-1',
                removing && 'text-muted-ink',
              )}
            >
              <span className="mr-auto flex min-w-0 items-center gap-1">
                {!removing && beforeName}
                {/* A button so the keyboard reaches the row's click too; the row does what the click does. */}
                {showBranchTooltip ? (
                  <Tooltip>
                    <TooltipTrigger
                      delay={400}
                      render={
                        <button
                          ref={nameRef}
                          type="button"
                          data-place-name
                          aria-label={shortName ?? name}
                          aria-expanded={fold ? !fold.folded : undefined}
                          className="min-w-0 shrink cursor-pointer truncate text-left"
                        />
                      }
                    >
                      {label}
                    </TooltipTrigger>
                    <TooltipContent
                      side="right"
                      className="flex-col items-start gap-1 py-1.5"
                    >
                      {branchTooltip}
                    </TooltipContent>
                  </Tooltip>
                ) : (
                  <button
                    ref={nameRef}
                    type="button"
                    data-place-name
                    aria-expanded={fold ? !fold.folded : undefined}
                    className="min-w-0 shrink cursor-pointer truncate text-left"
                    title={branchTooltip ? undefined : tooltip}
                  >
                    {label}
                  </button>
                )}
                {/* Heading a list, a chevron after the name says it folds: down while open, right once folded. The
                name's button carries aria-expanded, so the chevron is only for the eye. */}
                {!removing && fold && (
                  <ChevronDownIcon
                    size={12}
                    aria-hidden
                    data-place-chevron-after={keepsIcon ? '' : undefined}
                    className={cn(
                      'shrink-0 text-muted-soft transition-transform duration-(--duration-fast) ease-(--ease-out) motion-reduce:transition-none in-[.project-tree]:hidden',
                      fold.folded && '-rotate-90',
                    )}
                  />
                )}
              </span>
              {/* Heading a list, the actions reveal inline on hover or focus (like ThreadListRow) so at rest no
              empty slot is reserved before the trailing badges, while keeping them visible and clickable on hover. */}
              {fold && !removing && (
                <span className="flex shrink-0 items-center">
                  {finished && lastActive > 0 && (
                    <span className="flex items-center group-hover/row:hidden group-has-[:focus-visible]/row:hidden group-has-data-popup-open/row:hidden">
                      <SidebarMeta>{relativeTime(lastActive)}</SidebarMeta>
                    </span>
                  )}
                  <span className="sr-only flex shrink-0 items-center group-hover/row:not-sr-only group-has-[:focus-visible]/row:not-sr-only has-data-popup-open:not-sr-only">
                    {finished && onCleanup && (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <SidebarAction
                              aria-label={`Delete ${name} and archive threads`}
                              onClick={onCleanup}
                            />
                          }
                        >
                          <Trash2Icon size={12} />
                        </TooltipTrigger>
                        <TooltipContent side="right">
                          Delete worktree &amp; archive threads
                        </TooltipContent>
                      </Tooltip>
                    )}
                    {kind === 'folder' ? (
                      // A project's own threads have no checkout to act on: the one action starts a thread there.
                      <SidebarAction
                        title="New thread"
                        aria-label={`New thread in ${name}`}
                        onClick={onNewThread}
                      >
                        <PlusIcon size={14} />
                      </SidebarAction>
                    ) : (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <SidebarAction
                              title={`${name} actions`}
                              aria-label={`Actions for ${name}`}
                            />
                          }
                        >
                          <MoreIcon size={14} />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="end"
                          sideOffset={6}
                          finalFocus={false}
                          className="min-w-56"
                        >
                          {menu}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </span>
                </span>
              )}
              {!removing && trailing}
              {/* On the right, like a project's: a click opens the thread that needs you. */}
              {!removing && (
                <NeedMark threads={unseen} onOpenThread={onOpenThread} />
              )}
              {removing || finished ? null : trouble ? (
                <ProblemMark text={trouble} />
              ) : (
                SHOW_COUNTS &&
                status && <Badges status={status} base={base} merged={merged} />
              )}
              {SHOW_COUNTS && !removing && threads.length > 0 && (
                <SidebarMeta
                  title={`${threads.length} ${threads.length === 1 ? 'thread' : 'threads'}`}
                >
                  {threads.length}
                </SidebarMeta>
              )}
              {!removing && !finished && effectivePlacement === 'cloud' && (
                <CloudUnpushedMark status={status} />
              )}
              {!removing && (
                <ConflictBadge
                  status={status}
                  label={name}
                  onConflicts={onConflicts}
                />
              )}
            </div>
            {removing || (
              <>
                {doing}
                {branch}
              </>
            )}
          </div>
        )}
      </div>
      {/* Beside the name only, so a place with a line per repository keeps those lines readable on hover. */}
      {!fold && !renaming && !removing && (
        // The buttons are 24px: centred in a one-line row, and on the name's line (3px pad + 20px line) in a two-line one.
        <SidebarRowActions
          className={cn(twoLines && 'inset-y-auto top-px h-6')}
        >
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <SidebarAction
                  title={`${name} actions`}
                  aria-label={`Actions for ${name}`}
                />
              }
            >
              <MoreIcon size={14} />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={6}
              finalFocus={false}
              className="min-w-56"
            >
              {menu}
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarRowActions>
      )}
    </SidebarRow>
  );

  if (renaming || removing || !menu) return row;

  return (
    <ContextMenu>
      <ContextMenuTrigger render={row} />
      <ContextMenuContent finalFocus={false} className="min-w-56">
        {menu}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** A problem with a place's folder, as a mark on its row; the words are in its tooltip. */
function ProblemMark({text}: {text: string}) {
  return (
    <span
      className="flex size-4 shrink-0 items-center justify-center text-attention-ink"
      title={text}
      role="img"
      aria-label={text}
    >
      <AlertIcon size={12} />
    </span>
  );
}

/** A place's conflicts, as a badge that opens the page to resolve them. The row's actions cover it on hover. */
function ConflictBadge({
  status,
  label,
  onConflicts,
}: {
  status?: BranchStatus;
  label: string;
  onConflicts?: () => void;
}) {
  if (!status || !hasConflicts(status)) return null;

  return (
    <button
      type="button"
      title={
        status.conflicts
          ? `${status.conflicts} ${status.conflicts === 1 ? 'file has' : 'files have'} conflicts. Resolve them`
          : 'A merge is waiting to be finished'
      }
      aria-label={`Resolve conflicts in ${label}`}
      disabled={!onConflicts}
      onClick={onConflicts}
      className="flex shrink-0 cursor-pointer items-center gap-0.5 rounded-(--radius-xs) px-0.5 type-caption text-attention-ink tabular-nums hover:bg-hairline-soft"
    >
      <GitMergeIcon size={11} />
      {status.conflicts || '!'}
    </button>
  );
}

/** Temporarily off: the uncommitted-files badge and thread count on the right of each place's header. */
const SHOW_COUNTS = false;

/**
 * Under a place's name: the git change running there, or the queued ones, a spinner while one runs and a clock while
 * they wait for the place's threads to finish their turns.
 */
function Doing({
  activity,
  jobs,
}: {
  activity: Activity | null;
  jobs: GitJob[];
}): ReactNode {
  if (activity)
    return <ActivityLine text={activity.text} title={activity.title} />;

  const first = jobs[0];
  if (!first) return null;
  const running = jobs.find(j => j.running);
  const more = jobs.length > 1 ? ` +${jobs.length - 1}` : '';
  const waiting = jobs.filter(j => !j.running).map(j => j.label);

  return (
    <ActivityLine
      text={
        running ? `${running.label}…${more}` : `${first.label} · waiting${more}`
      }
      title={running ? `Running: ${running.label}` : 'Waiting to run'}
      waiting={!running}
      lines={running ? waiting.map(l => `Then: ${l}`) : waiting}
      note="Git changes wait for the threads here to finish their turns, so no files change under an agent."
    />
  );
}

/** Uncommitted files, or a check once all its work is in its base. */
function Badges({
  status,
  base,
  merged,
}: {
  status: BranchStatus;
  base: string | null;
  merged: boolean;
}) {
  if (status.missing) return null;
  if (merged)
    return (
      <SidebarMeta
        title={`Merged into ${base ?? 'its base branch'}`}
        className="flex items-center"
      >
        <CheckIcon size={11} />
      </SidebarMeta>
    );

  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {status.dirty > 0 && (
        <SidebarMeta
          title={`${status.dirty} ${status.dirty === 1 ? 'file has' : 'files have'} uncommitted changes`}
          className="flex items-center gap-0.5"
        >
          <FileDiffIcon size={11} className="text-attention-ink" />
          {status.dirty}
        </SidebarMeta>
      )}
    </span>
  );
}

/** Warns when a cloud checkout has unpushed commits or uncommitted files that could be lost if the cloud machine expires. */
function CloudUnpushedMark({status}: {status?: BranchStatus}): ReactNode {
  if (!status || status.missing) return null;
  const unpushed = status.unpushed ?? 0;
  const dirty = status.dirty ?? 0;
  if (unpushed === 0 && dirty === 0) return null;

  const parts: string[] = [];
  if (unpushed > 0)
    parts.push(`${unpushed} unpushed ${unpushed === 1 ? 'commit' : 'commits'}`);
  if (dirty > 0)
    parts.push(`${dirty} uncommitted ${dirty === 1 ? 'change' : 'changes'}`);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            aria-label={`Unpushed cloud work: ${parts.join(', ')}`}
            className="flex size-4 shrink-0 items-center justify-center text-attention-ink"
          />
        }
      >
        <CloudUploadIcon size={12} />
      </TooltipTrigger>
      <TooltipContent
        side="right"
        className="max-w-56 flex-col items-start gap-0.5 py-1.5"
      >
        <span className="font-medium text-ink">Unpushed cloud work</span>
        <span className="text-[11px] leading-3.5 text-muted-ink">
          {parts.join(' and ')} on this cloud machine. Push to origin so work
          isn&apos;t lost if the machine is deleted after inactivity.
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
