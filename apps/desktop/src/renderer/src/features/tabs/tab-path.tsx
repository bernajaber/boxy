import type {BoardStage} from '@n8n-werk/protocol/host-api/board';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronDownIcon,
  Columns3Icon,
  CopyIcon,
  GitForkIcon,
  GitMergeIcon,
  LifeBuoyIcon,
  Trash2Icon,
} from 'lucide-react';
import {useState} from 'react';

import {ComposeIcon} from '@/components/icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {menuMetaClass} from '@/components/ui/menu-styles';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {canExport, openExport} from '@/features/thread-bundle';
import {ThreadSchedules} from '@/features/threads/thread-schedules';
import {archiveThreads} from '@/lib/archive';
import {formatArchiveAge} from '@/lib/archive-time';
import {host} from '@/lib/host';
import {notify} from '@/lib/notify';
import {shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

/** Matches the title bar's breadcrumb items, so the path reads as one line. */
const ITEM =
  'inline-flex h-7 min-w-0 items-center gap-1.5 rounded-(--radius-sm) px-2 type-small font-medium text-muted-ink [&_svg]:shrink-0';

const LINK =
  // Focus shows as the hover fill, not the app's focus ring.
  'cursor-pointer outline-none transition-[background-color,color] duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover hover:text-ink focus-visible:bg-floor-hover focus-visible:text-ink focus-visible:outline-none [-webkit-app-region:no-drag]';

/**
 * The end of the title bar's path: the thread's title, which shows the conversation. The other threads where it works
 * are in the right panel's Threads tab. What the thread has open isn't part of the path: it's in the tab strip over the
 * page.
 */
export function TabPath({
  threadId,
  threadTitle,
  covered,
  onConversation,
  onNewThread,
  boardStages,
  archivable = true,
  archivedAt = null,
  onViewArchived,
  onRestore,
  onFork,
  onDelete,
  conflicts,
  schedules,
}: {
  /** The thread's id, for renaming it. Absent for a new thread. */
  threadId?: string;
  threadTitle: string;
  /** Something covers the conversation: an artifact, a terminal, or one of its pages (Context, Code Review, …). */
  covered: boolean;
  /** Brings the conversation back to the front. */
  onConversation: () => void;
  /** Starts a new thread in the same place, from the thread's menu. */
  onNewThread?: () => void;
  /** Project board stages; omitted for bot threads so "Send to board" is hidden. */
  boardStages?: readonly BoardStage[];
  /** Whether the thread's menu offers to archive it; a bot's conversation can't be. */
  archivable?: boolean;
  /** When the thread was archived, or null for an active thread. */
  archivedAt?: number | null;
  /** Opens the project's threads list so the user can browse archived threads. */
  onViewArchived?: () => void;
  /** Restores an archived thread to active. */
  onRestore?: () => void;
  /** Forks the full thread into a new active thread. */
  onFork?: () => void;
  /** Permanently deletes an archived thread (after confirmation). */
  onDelete?: () => void;
  /** The checkout is mid-merge or has conflicts, and the page to resolve them isn't open: a step that opens it. */
  conflicts?: {count: number; open: () => void} | null;
  /** The thread can have schedules of its own (not a bot's conversation): a clock shows while it has upcoming ones. */
  schedules?: {status?: ThreadSummary['status']} | null;
}) {
  return (
    <>
      <ThreadStep
        title={threadTitle}
        threadId={threadId}
        covered={covered}
        onConversation={onConversation}
        onNewThread={onNewThread}
        boardStages={boardStages}
        archivable={archivable}
        archivedAt={archivedAt}
        onViewArchived={onViewArchived}
        onRestore={onRestore}
        onFork={onFork}
        onDelete={onDelete}
      />
      {threadId && schedules && (
        <ThreadSchedules
          threadId={threadId}
          status={schedules.status}
          archived={archivedAt !== null}
          onUnarchive={onRestore}
        />
      )}
      {conflicts && <Separator />}
      {conflicts && (
        <button
          type="button"
          title={
            conflicts.count
              ? `${conflicts.count} ${conflicts.count === 1 ? 'file has' : 'files have'} conflicts. Resolve them`
              : 'A merge is waiting to be finished'
          }
          className={cn(
            ITEM,
            LINK,
            'text-attention-ink hover:text-attention-ink',
          )}
          onClick={conflicts.open}
        >
          <GitMergeIcon size={14} />
          <span className="truncate">
            {conflicts.count
              ? `Conflicts (${conflicts.count})`
              : 'Finish merge'}
          </span>
        </button>
      )}
    </>
  );
}

/**
 * The thread's step: its title, which brings the conversation to the front. Double-click renames it. A saved thread
 * gets a menu next to it, to start a new thread in the same place, copy its id, report a problem with it, or archive it.
 */
function ThreadStep({
  title,
  threadId,
  covered,
  onConversation,
  onNewThread,
  boardStages,
  archivable,
  archivedAt,
  onViewArchived,
  onRestore,
  onFork,
  onDelete,
}: {
  title: string;
  threadId?: string;
  covered: boolean;
  onConversation: () => void;
  onNewThread?: () => void;
  boardStages?: readonly BoardStage[];
  archivable: boolean;
  archivedAt: number | null;
  onViewArchived?: () => void;
  onRestore?: () => void;
  onFork?: () => void;
  onDelete?: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const isArchived = archivedAt !== null;

  if (renaming && threadId)
    return (
      <RenameField
        initial={title}
        onDone={next => {
          setRenaming(false);
          if (next && next !== title) void host.renameThread(threadId, next);
        }}
      />
    );

  // A new thread's step does nothing while the conversation is in front: it can't be renamed yet, so it's plain text.
  if (!threadId && !covered)
    return (
      <span className={cn(ITEM, 'max-w-[220px] text-ink')} title={title}>
        <span className="truncate">{title}</span>
      </span>
    );

  const step = (
    <button
      type="button"
      className={cn(
        ITEM,
        LINK,
        'max-w-[220px]',
        covered ? 'text-muted-ink' : 'text-ink',
      )}
      title={
        covered
          ? 'Show the conversation'
          : threadId
            ? `${title}\nDouble-click to rename.`
            : title
      }
      onClick={onConversation}
      onDoubleClick={() => threadId && setRenaming(true)}
    >
      <span className="truncate">{title}</span>
    </button>
  );

  if (!threadId) return step;

  const badgeClass =
    'inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-hairline bg-surface px-2 text-[11px] font-medium text-muted-ink [-webkit-app-region:no-drag]';

  return (
    <>
      {step}
      {isArchived && (
        <Tooltip>
          <TooltipTrigger
            render={
              onViewArchived ? (
                <button
                  type="button"
                  aria-label="Archived thread: view all threads"
                  onClick={onViewArchived}
                  className={cn(
                    badgeClass,
                    'cursor-pointer transition-colors hover:bg-floor-hover hover:text-ink',
                  )}
                />
              ) : (
                <span className={badgeClass} />
              )
            }
          >
            <ArchiveIcon size={11} />
            Archived
          </TooltipTrigger>
          <TooltipContent>
            Archived {formatArchiveAge(archivedAt)}
            {onViewArchived ? ' · View all threads' : ''}
          </TooltipContent>
        </Tooltip>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          className={cn(ITEM, LINK, isArchived ? 'px-1' : '-ml-1.5 px-1')}
          title="Thread actions"
          aria-label="Thread actions"
        >
          <ChevronDownIcon size={14} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={6} className="min-w-48">
          {isArchived ? (
            <>
              {onFork && (
                <>
                  <DropdownMenuItem onClick={onFork}>
                    <GitForkIcon size={13} />
                    Fork to new thread
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem
                onClick={() => void navigator.clipboard.writeText(threadId)}
              >
                <CopyIcon size={13} />
                Copy thread ID
              </DropdownMenuItem>
              {canExport() && (
                <DropdownMenuItem onClick={() => openExport(threadId)}>
                  <LifeBuoyIcon size={13} />
                  Report a problem…
                </DropdownMenuItem>
              )}
              {(onRestore || onDelete) && <DropdownMenuSeparator />}
              {onRestore && (
                <DropdownMenuItem onClick={onRestore}>
                  <ArchiveRestoreIcon size={13} />
                  Restore thread
                </DropdownMenuItem>
              )}
              {onDelete && (
                <DropdownMenuItem
                  className="text-danger focus:text-danger"
                  onClick={() => {
                    if (confirm(`Delete "${title}"? This can't be undone.`))
                      onDelete();
                  }}
                >
                  <Trash2Icon size={13} />
                  Delete permanently
                </DropdownMenuItem>
              )}
            </>
          ) : (
            <>
              {onNewThread && (
                <>
                  <DropdownMenuItem onClick={onNewThread}>
                    <ComposeIcon size={13} />
                    New thread
                    <span className={menuMetaClass}>
                      {shortcutHint('new-thread')}
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              {archivable && boardStages && boardStages.length > 0 && (
                <>
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <Columns3Icon size={13} />
                      Send to board
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent sideOffset={4} className="min-w-36">
                      {boardStages.map(stage => (
                        <DropdownMenuItem
                          key={stage.id}
                          onClick={() =>
                            void host
                              .sendToBoard({threadId, stageId: stage.id})
                              .catch(err =>
                                notify(
                                  err instanceof Error
                                    ? err.message
                                    : String(err),
                                  'error',
                                ),
                              )
                          }
                        >
                          {stage.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem
                onClick={() => void navigator.clipboard.writeText(threadId)}
              >
                <CopyIcon size={13} />
                Copy thread ID
              </DropdownMenuItem>
              {canExport() && (
                <DropdownMenuItem onClick={() => openExport(threadId)}>
                  <LifeBuoyIcon size={13} />
                  Report a problem…
                </DropdownMenuItem>
              )}
              {archivable && (
                <DropdownMenuItem
                  onClick={() => void archiveThreads([threadId])}
                >
                  <ArchiveIcon size={13} />
                  Archive
                  <span className={cn(menuMetaClass, 'pl-4')}>
                    {shortcutHint('archive-thread')}
                  </span>
                </DropdownMenuItem>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

function Separator() {
  return (
    <span aria-hidden className="mx-0.5 shrink-0 text-muted-soft select-none">
      /
    </span>
  );
}

export function RenameField({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (title: string | null) => void;
}) {
  const [value, setValue] = useState(initial);

  return (
    <input
      // It appears because the user asked to rename the tab.
      autoFocus
      aria-label="Tab name"
      value={value}
      maxLength={100}
      className="h-7 w-44 shrink-0 rounded-(--radius-sm) bg-surface px-2 type-small font-medium text-ink ring-1 ring-hairline-strong outline-none [-webkit-app-region:no-drag]"
      onChange={e => setValue(e.target.value)}
      onFocus={e => e.target.select()}
      onBlur={() => onDone(value.trim() || null)}
      onKeyDown={e => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') onDone(null);
      }}
    />
  );
}
