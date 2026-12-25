import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {
  ArchiveIcon,
  CopyIcon,
  FolderInputIcon,
  Link2OffIcon,
  LinkIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
} from 'lucide-react';
import {memo, type ReactNode, useContext, useRef, useState} from 'react';

import {ComposeIcon, MoreIcon} from '@/components/icons';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
} from '@/components/ui/context-menu';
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
import {IssueLinkDialog} from '@/features/issues/issue-link-dialog';
import {IssueChip} from '@/features/issues/linear';
import {ProjectIssuesContext} from '@/features/issues/use-project-issues';
import {ModMenuItems, ModThreadBadges, useModUiContext} from '@/features/mods';
import {archiveThreads} from '@/lib/archive';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {relativeTime, useRelativeTimeTick} from '@/lib/relative-time';
import {shortcutHint} from '@/lib/shortcuts';
import {useThreadGroupBy} from '@/lib/thread-group-by';
import {cn} from '@/lib/utils';

import {ProjectDrag, ThreadMoves} from './project-drag';
import {
  SidebarAction,
  SidebarLabel,
  SidebarMeta,
  SidebarRow,
  SidebarRowActions,
  SidebarRowMain,
} from './sidebar-parts';
import {hasMark, sideNeed} from './thread-needs';
import {
  cancelThreadPrefetch,
  prefetchThreadNow,
  scheduleThreadPrefetch,
} from './thread-prefetch';
import {ThreadStatusMark} from './thread-row';
import {ThreadTopicHoverCard} from './thread-topic-card';
import {useThreadTopicHover} from './use-thread-topic-hover';

/**
 * A thread in a list (the sidebar's Recent, the right panel's Threads): an optional `icon` before its title, then its
 * status mark, or its age when it has none, at the end, where it stays in view beside the actions menu button on hover.
 * `title` is the row's tooltip, the thread's title by default. `note` is a quiet word after the title, such as its
 * board stage. A right-click or the hover ⋯ button opens its menu: a new sub-thread drafted under it, pin, rename,
 * copy its ID, and archive.
 * Memoized, so a busy workspace re-renders only the rows that changed: each row mounts a context menu, and a list of
 * them is the most costly part of the sidebar to draw again.
 */
export const ThreadListRow = memo(function ThreadListRow({
  thread,
  active,
  prefix,
  icon,
  title = thread.title,
  note,
  trailing,
  dimmed = false,
  onOpen,
  children,
}: {
  thread: ThreadSummary;
  active: boolean;
  prefix?: ReactNode;
  icon?: ReactNode;
  title?: string;
  note?: string | null;
  trailing?: ReactNode;
  /** Quiet down a finished (merged or deleted) thread until hovered or focused. */
  dimmed?: boolean;
  onOpen?: () => void;
  children?: ReactNode;
}): React.JSX.Element {
  const open = () => {
    cancelThreadPrefetch(thread.id);
    onOpen?.();
    void host.openThread(thread.id);
  };

  // A thread in a worktree moves between projects with its worktree; one in a plain folder or the main checkout
  // carries its own project.
  const threadMoves = useContext(ThreadMoves);
  const moves = thread.worktreeId === null ? threadMoves : null;
  const beginDrag = useContext(ProjectDrag);
  const from = thread.workspaceGroupId ?? 'default';
  const item = {id: thread.id, name: thread.title, thread: true};
  const mark = hasMark(thread);
  // Every mark but the spinner is something for you to see to (an answer, a restart, a finished turn), so its title
  // stands out; a running thread needs nothing yet, and the open one is lit by its row already.
  const needsYou = mark && thread.status !== 'running' && !active;
  const mainRef = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState(false);
  const [linking, setLinking] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const topicHover = useThreadTopicHover(thread, renaming);
  // Its age moves on with nothing else to re-render the row.
  useRelativeTimeTick();

  // Sub-threads go one level deep, so a sub-thread can't take one of its own; nor can a bot's own threads or archived
  // ones. The host says so for any other it refuses.
  const canSubThread =
    !thread.startedBy && !thread.archivedAt && !thread.privateTo;

  const togglePin = () =>
    void host
      .pinThread(thread.id, !thread.pinned)
      .catch((err: unknown) => notify(ipcErrorMessage(err), 'error'));

  const draftSubThread = () => {
    onOpen?.();
    host
      .newThread(
        thread.projectId,
        thread.worktreeId,
        thread.placement ?? 'local',
        thread.id,
      )
      .catch((err: unknown) => notify(ipcErrorMessage(err), 'error'));
  };

  // Its own issue, when its worktree doesn't already show it: a thread in the main checkout, or one working on another
  // issue than its worktree's. Only in a project's tree, which knows the issues.
  const issues = useContext(ProjectIssuesContext);
  const {snapshot: modUi} = useModUiContext();
  const modMenus = modUi.threadMenus;
  const groupBy = useThreadGroupBy();
  const issueId = thread.issue?.id ?? null;
  const ownIssue =
    issues &&
    issueId &&
    (!thread.worktreeId || issues.worktrees[thread.worktreeId] !== issueId)
      ? issueId
      : null;

  const unlinkIssue = () =>
    void host
      .setThreadIssue(thread.id, null)
      .catch((err: unknown) => notify(ipcErrorMessage(err), 'error'));

  const rename = (next: string | null) => {
    setRenaming(false);
    if (next && next !== thread.title)
      host
        .renameThread(thread.id, next)
        .catch((err: unknown) => notify(ipcErrorMessage(err), 'error'));
  };

  const menuItems = (kind: 'context' | 'dropdown') => {
    const Item = kind === 'context' ? ContextMenuItem : DropdownMenuItem;
    const Separator =
      kind === 'context' ? ContextMenuSeparator : DropdownMenuSeparator;

    const Sub = kind === 'context' ? ContextMenuSub : DropdownMenuSub;
    const SubTrigger =
      kind === 'context' ? ContextMenuSubTrigger : DropdownMenuSubTrigger;

    const SubContent =
      kind === 'context' ? ContextMenuSubContent : DropdownMenuSubContent;

    return (
      <>
        {canSubThread && (
          <>
            <Item onClick={draftSubThread}>
              <ComposeIcon size={13} />
              New sub-thread
              <span className={cn(menuMetaClass, 'pl-4')}>
                {shortcutHint('new-sub-thread')}
              </span>
            </Item>
            <Separator />
          </>
        )}
        {moves && (
          <Sub>
            <SubTrigger>
              <FolderInputIcon size={13} />
              Move to project
            </SubTrigger>
            <SubContent>
              {moves.groups
                .filter(g => g.id !== from)
                .map(g => (
                  <Item key={g.id} onClick={() => moves.move(item, from, g.id)}>
                    {g.name}
                  </Item>
                ))}
            </SubContent>
          </Sub>
        )}
        <Item onClick={togglePin}>
          {thread.pinned ? <PinOffIcon size={13} /> : <PinIcon size={13} />}
          {thread.pinned ? 'Unpin thread' : 'Pin thread'}
        </Item>
        <Item onClick={() => setRenaming(true)}>
          <PencilIcon size={13} />
          Rename
        </Item>
        <Item onClick={() => void navigator.clipboard.writeText(thread.id)}>
          <CopyIcon size={13} />
          Copy thread ID
        </Item>
        {issueId ? (
          <Item onClick={unlinkIssue}>
            <Link2OffIcon size={13} />
            Unlink issue
          </Item>
        ) : issues?.[thread.placement]?.connected ? (
          <Item onClick={() => setLinking(true)}>
            <LinkIcon size={13} />
            Link issue…
          </Item>
        ) : null}
        {modMenus.length > 0 && (
          <>
            <Separator />
            <ModMenuItems
              items={modMenus}
              kind="thread-menu"
              context={{threadId: thread.id, projectId: thread.projectId}}
              Item={Item}
            />
          </>
        )}
        <Separator />
        <Item onClick={() => void archiveThreads([thread.id])}>
          <ArchiveIcon size={13} />
          Archive
          <span className={cn(menuMetaClass, 'pl-4')}>
            {shortcutHint('archive-thread')}
          </span>
        </Item>
      </>
    );
  };

  const row = (
    <SidebarRow
      active={active}
      className={cn(
        'h-[28px] has-[[data-thread-row]:focus-visible]:ring-1 has-[[data-thread-row]:focus-visible]:ring-inset has-[[data-thread-row]:focus-visible]:ring-focus-ring/50',
        dimmed &&
          !active &&
          !needsYou &&
          'opacity-[0.85] transition-[background-color,opacity] hover:opacity-[0.92] focus-within:opacity-[0.92] motion-reduce:transition-none',
      )}
    >
      {renaming ? (
        <RenameInput initial={thread.title} onDone={rename} />
      ) : (
        <SidebarRowMain
          ref={mainRef}
          data-thread-row=""
          aria-current={active ? 'page' : undefined}
          aria-description={mark ? sideNeed([thread])?.label : undefined}
          className="gap-2 pr-1 focus-visible:outline-none"
          title={topicHover.hasTopics ? undefined : title}
          onClick={open}
          onPointerDown={e => {
            if (moves) beginDrag?.(e, item, from);
            if (!active) prefetchThreadNow(thread.id);
          }}
          onFocus={() => {
            if (!active) scheduleThreadPrefetch(thread.id);
          }}
          onMouseEnter={e => {
            if (!active) scheduleThreadPrefetch(thread.id);
            topicHover.onMouseEnter(e.currentTarget.closest('li'));
          }}
          onMouseLeave={() => {
            cancelThreadPrefetch(thread.id);
            topicHover.onMouseLeave();
          }}
        >
          {prefix}
          {icon && (
            <span className="flex w-4 shrink-0 justify-center">{icon}</span>
          )}
          <SidebarLabel
            className={cn(
              'text-[12.5px] in-[[data-project-group]]:type-caption',
              needsYou && 'font-medium text-ink',
            )}
          >
            {thread.title}
          </SidebarLabel>
          {note && (
            <SidebarMeta className="max-w-[35%] truncate group-hover/row:hidden group-has-[[data-row-actions]_:focus-visible]/row:hidden group-has-data-popup-open/row:hidden">
              {note}
            </SidebarMeta>
          )}
        </SidebarRowMain>
      )}
      {ownIssue && (
        <IssueChip
          id={ownIssue}
          issue={issues?.[thread.placement]?.issues[ownIssue]}
          showStatus={groupBy !== 'status'}
          className="h-5 px-0.5"
        />
      )}
      <ModThreadBadges
        threadId={thread.id}
        max={1}
        className="max-w-[45%] shrink"
      />
      {trailing}
      {/* The pin unpins. In a project's tree it shows on every row under the pointer, to pin one (project-tree.css). */}
      <button
        type="button"
        data-row-pin=""
        title={thread.pinned ? 'Unpin thread' : 'Pin thread'}
        aria-label={thread.pinned ? 'Unpin thread' : 'Pin thread'}
        aria-pressed={Boolean(thread.pinned)}
        onClick={togglePin}
        className={cn(
          'shrink-0 cursor-pointer items-center rounded-(--radius-xs) text-muted-soft group-hover/row:hidden hover:text-ink group-has-[[data-row-actions]_:focus-visible]/row:hidden group-has-data-popup-open/row:hidden',
          thread.pinned ? 'flex' : 'hidden',
        )}
      >
        <PinIcon size={11} />
      </button>
      <SidebarRowActions inline>
        <DropdownMenu open={dropdownOpen} onOpenChange={setDropdownOpen}>
          <DropdownMenuTrigger
            render={
              <SidebarAction
                title="Thread actions"
                aria-label={`Actions for ${thread.title}`}
              />
            }
          >
            <MoreIcon size={14} />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            sideOffset={6}
            finalFocus={false}
            className="min-w-48"
          >
            {dropdownOpen ? menuItems('dropdown') : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarRowActions>
      {/* After the actions, so the status mark or age stays in view on hover; a click on it opens the thread. A mark
            sits centred in a 16px column, 4px from the actions, like the project rows' dots, so they line up down the
            sidebar; an age, which has no column around it, keeps 8px. */}
      <span
        role="presentation"
        data-row-end={mark ? 'mark' : 'age'}
        className={cn(
          'flex h-full shrink-0 cursor-pointer items-center pr-2',
          mark ? 'w-6 justify-center' : 'pl-1',
        )}
        onClick={() => {
          mainRef.current?.focus({preventScroll: true});
          open();
        }}
      >
        {mark ? (
          <ThreadStatusMark thread={thread} />
        ) : (
          <SidebarMeta>{relativeTime(thread.updatedAt)}</SidebarMeta>
        )}
      </span>
    </SidebarRow>
  );

  return (
    <li data-archive-row={thread.id}>
      <ContextMenu open={contextOpen} onOpenChange={setContextOpen}>
        <ContextMenuTrigger render={row} />
        <ContextMenuContent finalFocus={false} className="min-w-48">
          {contextOpen ? menuItems('context') : null}
        </ContextMenuContent>
      </ContextMenu>
      {topicHover.open && topicHover.pos && (
        <ThreadTopicHoverCard
          thread={thread}
          active={active}
          pos={topicHover.pos}
          onMouseEnter={topicHover.cancelClose}
          onMouseLeave={topicHover.onMouseLeave}
          onClose={topicHover.closeNow}
        />
      )}
      {linking && (
        <IssueLinkDialog threadId={thread.id} open onOpenChange={setLinking} />
      )}
      {children}
    </li>
  );
});

/** The title, editable in place: Enter or leaving it saves, Escape keeps the old one. */
function RenameInput({
  initial,
  onDone,
}: {
  initial: string;
  onDone: (title: string | null) => void;
}): React.JSX.Element {
  const [value, setValue] = useState(initial);

  return (
    <input
      // It appears because the user asked to rename the thread.
      autoFocus
      aria-label="Thread name"
      value={value}
      maxLength={200}
      className="mx-1 h-[22px] min-w-0 flex-1 rounded-(--radius-xs) bg-surface px-1.5 text-[12.5px] in-[[data-project-group]]:type-caption text-ink ring-1 ring-hairline-strong outline-none"
      onChange={e => setValue(e.target.value)}
      onFocus={e => e.target.select()}
      onBlur={() => onDone(value.trim() || null)}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') onDone(null);
      }}
    />
  );
}
