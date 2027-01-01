import type {
  BranchPr,
  Workspace,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  FileInputIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  SearchIcon,
  SettingsIcon,
  XIcon,
} from 'lucide-react';
import {useEffect, useMemo, useRef, useState} from 'react';

import {PlusIcon, TrashIcon} from '@/components/icons';
import {Pager} from '@/components/pager';
import {Button} from '@/components/ui/button';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {usePage} from '@/components/use-page';
import {ownerStatus} from '@/features/bots/bot-owner';
import {useThreadOwner} from '@/features/bots/bot-owner-context';
import {PixelDither} from '@/features/home/home';
import {isPlainProject} from '@/features/sidebar/project-places';
import {hasMark} from '@/features/sidebar/thread-needs';
import {threadPlace} from '@/features/sidebar/thread-place';
import {ThreadPr} from '@/features/sidebar/thread-pr';
import {ThreadStatusMark} from '@/features/sidebar/thread-row';
import {
  cachedWorktreeStatus,
  useThreadPrs,
} from '@/features/sidebar/use-worktree-status';
import {importedSourceLabel} from '@/features/thread-bundle/compare';
import {ProjectGlyph} from '@/features/workspaces/project-icon';
import {archiveThreads} from '@/lib/archive';
import {host} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

type Filter = 'active' | 'archived' | 'all';

const THREADS_PAGE_SIZE = 25;

type ThreadState =
  | 'waiting'
  | 'failed'
  | 'interrupted'
  | 'running'
  | 'unread'
  | 'idle';

function stateOf(t: ThreadSummary): ThreadState {
  if (t.status === 'waiting') return 'waiting';
  if (t.failed) return 'failed';
  if (t.interrupted) return 'interrupted';
  if (t.status === 'running') return 'running';
  if (t.unread) return 'unread';

  return 'idle';
}

const STATE_RANK: Record<ThreadState, number> = {
  waiting: 0,
  failed: 1,
  interrupted: 2,
  running: 3,
  unread: 4,
  idle: 5,
};

/** Compact state label and colour matching the sidebar's ThreadItem. */
function threadStatus(
  thread: ThreadSummary,
  archived: boolean,
): {label: string; tone: string} {
  if (archived) return {label: 'Archived', tone: 'text-muted-soft'};
  if (thread.status === 'running')
    return {label: 'Running', tone: 'text-muted-soft'};
  if (thread.status === 'waiting')
    return {label: 'Needs input', tone: 'font-medium text-attention-ink'};
  if (thread.failed) return {label: 'Failed', tone: 'font-medium text-danger'};
  if (thread.interrupted)
    return {label: 'Interrupted', tone: 'font-medium text-danger'};
  if (thread.unread) return {label: 'Finished', tone: 'text-muted-soft'};

  return {
    label: 'Idle',
    tone: 'text-muted-soft dark:text-[color-mix(in_oklch,var(--color-muted-soft)_86%,var(--color-floor))]',
  };
}

function ThreadListRow({
  thread,
  pr,
  project,
  showProject = false,
  onOpen,
  onDeleted,
}: {
  thread: ThreadSummary;
  pr?: BranchPr | null;
  project: Workspace;
  /** The list spans workspaces: the row names the thread's. */
  showProject?: boolean;
  onOpen: (threadId: string) => void;
  onDeleted?: (threadId: string) => void;
}) {
  const localStatus = cachedWorktreeStatus(project.id, 'local');
  const localBranch = isPlainProject(localStatus, project)
    ? null
    : (localStatus?.branch ?? 'Local');

  const cloudBranch = cachedWorktreeStatus(project.id, 'cloud')?.branch ?? null;
  const archived = Boolean(thread.archivedAt);
  const mark = !archived && hasMark(thread);
  const needsYou = mark && thread.status !== 'running';
  const status = threadStatus(thread, archived);
  const owner = useThreadOwner(thread);
  const markLabel = (owner && ownerStatus(owner, thread)) ?? status.label;

  const place = threadPlace(thread, project, localBranch, cloudBranch);
  const importedFrom = importedSourceLabel(thread.imported);

  return (
    <li>
      <div className="group/row relative flex items-center rounded-(--radius-sm) transition-colors duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover">
        <button
          type="button"
          onClick={() => onOpen(thread.id)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 pr-2 pl-2.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-focus-ring"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className={cn(
                'truncate type-small',
                archived
                  ? 'font-normal text-muted-ink'
                  : needsYou
                    ? 'font-semibold text-ink'
                    : 'font-normal text-prose',
              )}
            >
              {thread.title}
            </span>
            <span className="flex min-w-0 items-center gap-1.5 type-caption">
              {showProject && (
                <>
                  <span className="flex min-w-0 shrink items-center gap-1 text-muted-ink">
                    <ProjectGlyph icon={project.icon} size={11} />
                    <span className="truncate">{project.name}</span>
                  </span>
                  <span aria-hidden className="shrink-0 text-muted-soft">
                    ·
                  </span>
                </>
              )}
              <span className={cn('shrink-0', status.tone)}>
                {status.label}
              </span>
              {place && (
                <>
                  <span aria-hidden className="shrink-0 text-muted-soft">
                    ·
                  </span>
                  <span className="flex min-w-0 items-center gap-1 text-muted-soft">
                    <span className="flex shrink-0">{place.icon}</span>
                    <span className="truncate font-mono text-[11px] tracking-[0.01em]">
                      {place.label}
                    </span>
                  </span>
                </>
              )}
              {!archived &&
                pr &&
                (pr.state === 'open' || pr.state === 'draft') && (
                  <>
                    <span aria-hidden className="shrink-0 text-muted-soft">
                      ·
                    </span>
                    <ThreadPr pr={pr} />
                  </>
                )}
              {importedFrom && (
                <>
                  <span aria-hidden className="shrink-0 text-muted-soft">
                    ·
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-muted-soft">
                    <FileInputIcon size={10.5} className="shrink-0" />
                    <span>{importedFrom}</span>
                  </span>
                </>
              )}
            </span>
          </span>
        </button>

        <span className="grid shrink-0 pr-2 *:col-start-1 *:row-start-1">
          <span className="flex items-center justify-end gap-2 transition-opacity duration-(--duration-fast) group-focus-within/row:pointer-events-none group-focus-within/row:opacity-0 group-hover/row:pointer-events-none group-hover/row:opacity-0 [@media(hover:none)]:pointer-events-none [@media(hover:none)]:opacity-0">
            {mark && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      role="img"
                      className="flex size-4 items-center justify-center"
                      aria-label={markLabel}
                    />
                  }
                >
                  <ThreadStatusMark thread={thread} titled={false} />
                </TooltipTrigger>
                <TooltipContent side="left">
                  <span className={status.tone}>{markLabel}</span>
                </TooltipContent>
              </Tooltip>
            )}
            <span className="pointer-events-none text-right type-caption text-muted-soft tabular-nums dark:text-[color-mix(in_oklch,var(--color-muted-soft)_90%,var(--color-floor))]">
              {relativeTime(thread.updatedAt)}
            </span>
          </span>
          <span className="pointer-events-none flex items-center justify-end gap-0.5 opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-6"
              title={archived ? 'Unarchive' : 'Archive'}
              aria-label={archived ? 'Unarchive thread' : 'Archive thread'}
              onClick={() => void archiveThreads([thread.id], !archived)}
            >
              {archived ? (
                <ArchiveRestoreIcon size={12.5} />
              ) : (
                <ArchiveIcon size={12.5} />
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-6"
              title="Delete"
              aria-label="Delete thread"
              onClick={() => {
                if (confirm(`Delete "${thread.title}"? This can't be undone.`))
                  void host
                    .deleteThread(thread.id)
                    .then(() => onDeleted?.(thread.id))
                    .catch(() => {});
              }}
            >
              <TrashIcon size={12.5} />
            </Button>
          </span>
        </span>
      </div>
    </li>
  );
}

/**
 * An Overview: its own page, with no thread open behind it. Shows a header and a filterable list of every thread,
 * styled after the sidebar's thread rows. Given a project, it's that workspace's; given none, it spans every
 * workspace and each row names its own.
 */
export function OverviewPage({
  project,
  projects,
  newThreadIn = project,
  threads: everyThread,
  onEditProject,
  onOpenThread,
  onThreadDeleted,
}: {
  /** The workspace the page is for; absent, the page spans every workspace. */
  project?: Workspace;
  /** The workspaces the threads belong to, when the page spans them. */
  projects?: readonly Workspace[];
  /** Where New thread starts one; none hides it. */
  newThreadIn?: Workspace;
  /** The threads, most recently updated first. */
  threads: ThreadSummary[];
  onEditProject?: () => void;
  /** Opens a thread, leaving the overview even when it's the thread already open. */
  onOpenThread: (threadId: string) => void;
  /** A thread was deleted from the page. */
  onThreadDeleted?: (threadId: string) => void;
}) {
  const [filter, setFilter] = useState<Filter>('active');
  const [query, setQuery] = useState('');
  const topRef = useRef<HTMLDivElement>(null);

  const projectById = useMemo(
    () => new Map((projects ?? (project ? [project] : [])).map(p => [p.id, p])),
    [projects, project],
  );

  // A thread whose workspace is gone has nowhere to show its place.
  const all = useMemo(
    () => everyThread.filter(t => projectById.has(t.workspaceId)),
    [everyThread, projectById],
  );

  const counts = useMemo(() => {
    let active = 0;
    let archived = 0;

    for (const t of all) {
      if (t.archivedAt) archived++;
      else active++;
    }

    return {active, archived, all: all.length};
  }, [all]);

  const needle = query.trim().toLowerCase();

  const sorted = useMemo(() => {
    const filtered = all.filter(t => {
      if (filter === 'archived' && !t.archivedAt) return false;
      if (filter === 'active' && t.archivedAt) return false;
      if (
        needle &&
        !t.title.toLowerCase().includes(needle) &&
        // Across workspaces, a workspace's name finds its threads too.
        (project ||
          !projectById.get(t.workspaceId)?.name.toLowerCase().includes(needle))
      )
        return false;

      return true;
    });

    return filtered.sort((a, b) => {
      if (Boolean(a.archivedAt) !== Boolean(b.archivedAt))
        return a.archivedAt ? 1 : -1;

      return (
        STATE_RANK[stateOf(a)] - STATE_RANK[stateOf(b)] ||
        b.updatedAt - a.updatedAt
      );
    });
  }, [all, filter, needle, project, projectById]);

  const tabs: {id: Filter; label: string; count: number}[] = [
    {id: 'active', label: 'Active', count: counts.active},
    {id: 'archived', label: 'Archived', count: counts.archived},
    {id: 'all', label: 'All', count: counts.all},
  ];

  const {visible, pager, reset} = usePage(sorted, THREADS_PAGE_SIZE);

  const selectFilter = (next: Filter) => {
    setFilter(next);
    reset();
  };

  const updateQuery = (next: string) => {
    setQuery(next);
    reset();
  };

  const handlePage: typeof pager.onPage = next => {
    pager.onPage(next);
    topRef.current?.scrollIntoView({block: 'start'});
  };

  const activeShown = useMemo(
    () => visible.filter(t => !t.archivedAt),
    [visible],
  );

  const prs = useThreadPrs(activeShown);
  const hasThreads = all.length > 0;

  return (
    <div
      ref={topRef}
      className="relative isolate flex min-h-full w-full flex-col"
    >
      <PixelDither />
      <div className="mx-auto flex min-h-full w-full max-w-[800px] flex-1 flex-col px-6 pt-8 pb-10">
        <header
          className={cn(
            'flex items-center gap-2.5',
            hasThreads ? 'pb-8' : 'border-b border-hairline-soft pb-5',
          )}
        >
          {project ? (
            <ProjectGlyph icon={project.icon} size={22} />
          ) : (
            <MessagesSquareIcon
              size={20}
              strokeWidth={1.9}
              className="shrink-0 text-ink"
            />
          )}
          <h1 className="min-w-0 flex-1 truncate text-[18px] leading-tight font-semibold tracking-[-0.02em] text-ink">
            {project?.name ?? 'Threads'}
          </h1>
          <div className="flex shrink-0 items-center gap-1">
            {onEditProject && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="size-7 text-muted-ink hover:text-ink"
                      aria-label="Workspace settings"
                      onClick={onEditProject}
                    />
                  }
                >
                  <SettingsIcon size={14} />
                </TooltipTrigger>
                <TooltipContent>Workspace settings</TooltipContent>
              </Tooltip>
            )}
            {hasThreads && newThreadIn && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 border-hairline bg-surface-soft/60 px-2.5 type-caption text-ink hover:bg-floor-hover"
                onClick={() => void host.newThread(newThreadIn.id)}
              >
                <PlusIcon size={12} /> New thread
              </Button>
            )}
          </div>
        </header>

        {hasThreads && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-hairline-soft">
            <div className="flex shrink-0 items-center gap-4">
              {tabs.map(tab => {
                const on = filter === tab.id;

                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => selectFilter(tab.id)}
                    className={cn(
                      'relative inline-flex cursor-pointer items-center gap-1.5 pb-2.5 type-caption font-medium transition-colors duration-(--duration-fast)',
                      on ? 'text-ink' : 'text-muted-ink hover:text-ink',
                    )}
                  >
                    {tab.label}
                    <span
                      className={cn(
                        'text-[11px] tabular-nums',
                        on ? 'text-muted-ink' : 'text-muted-soft',
                      )}
                    >
                      {tab.count}
                    </span>
                    {on && (
                      <span className="absolute right-0 -bottom-px left-0 h-[1.5px] rounded-full bg-ink" />
                    )}
                  </button>
                );
              })}
            </div>

            <span className="flex-1" />

            <div className="mb-1.5 flex flex-wrap items-center justify-end gap-2">
              <div className="relative w-44 min-w-0">
                <SearchIcon
                  size={12}
                  className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-soft"
                />
                <input
                  dir="auto"
                  value={query}
                  onChange={e => updateQuery(e.target.value)}
                  placeholder="Filter…"
                  aria-label="Filter threads"
                  spellCheck={false}
                  className="h-6.5 w-full rounded-(--radius-sm) border border-transparent bg-transparent pr-6 pl-6.5 type-caption text-ink outline-none placeholder:text-muted-soft hover:bg-floor-hover/60 focus:border-hairline focus:bg-floor-hover"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear filter"
                    onClick={() => updateQuery('')}
                    className="absolute top-1/2 right-1.5 flex size-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft hover:text-ink"
                  >
                    <XIcon size={11} />
                  </button>
                )}
              </div>
              <Pager {...pager} />
            </div>
          </div>
        )}

        {!hasThreads ? (
          <div className="flex flex-1 flex-col items-center justify-center pb-16 text-center">
            <div className="flex max-w-[340px] flex-col items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-(--radius-lg) border border-hairline-soft bg-surface-soft text-muted-soft">
                <MessageSquareIcon size={17} strokeWidth={1.6} />
              </div>
              <div className="flex flex-col gap-1">
                <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                  No threads yet
                </h2>
                <p className="type-caption leading-relaxed text-muted-ink">
                  Threads you start in {project?.name ?? 'any workspace'} appear
                  here, sorted by what needs your attention.
                </p>
              </div>
              {newThreadIn && (
                <Button
                  type="button"
                  size="sm"
                  className="mt-1 h-8 px-3.5 type-caption"
                  onClick={() => void host.newThread(newThreadIn.id)}
                >
                  <PlusIcon size={12.5} /> New thread
                </Button>
              )}
            </div>
          </div>
        ) : sorted.length > 0 ? (
          <>
            <ul className="-mx-2.5 mt-2 flex flex-col gap-px">
              {visible.map(t => {
                const owner = projectById.get(t.workspaceId);

                return (
                  owner && (
                    <ThreadListRow
                      key={t.id}
                      thread={t}
                      pr={t.worktreeId ? prs[t.worktreeId] : null}
                      project={owner}
                      showProject={!project}
                      onOpen={onOpenThread}
                      onDeleted={onThreadDeleted}
                    />
                  )
                );
              })}
            </ul>
            {pager.count > 1 && (
              <div className="mt-4 border-t border-hairline-soft pt-3">
                <Pager {...pager} onPage={handlePage} />
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center pb-16 text-center">
            <div className="flex max-w-[340px] flex-col items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-(--radius-lg) border border-hairline-soft bg-surface-soft text-muted-soft">
                {needle ? (
                  <SearchIcon size={17} strokeWidth={1.6} />
                ) : filter === 'archived' ? (
                  <ArchiveIcon size={17} strokeWidth={1.6} />
                ) : (
                  <MessageSquareIcon size={17} strokeWidth={1.6} />
                )}
              </div>
              {needle ? (
                <>
                  <div className="flex flex-col gap-1">
                    <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                      No matching threads
                    </h2>
                    <p className="type-caption leading-relaxed text-muted-ink">
                      Nothing here matches &ldquo;{query.trim()}&rdquo;.
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => updateQuery('')}
                  >
                    Clear search
                  </Button>
                </>
              ) : (
                <>
                  <div className="flex flex-col gap-1">
                    <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                      {filter === 'archived'
                        ? 'No archived threads'
                        : 'No active threads'}
                    </h2>
                    <p className="type-caption leading-relaxed text-muted-ink">
                      Switch filters to see other threads
                      {project ? ' in this workspace' : ''}.
                    </p>
                  </div>
                  {filter !== 'all' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => selectFilter('all')}
                    >
                      Show all threads
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The overview of every workspace's threads. The workspace snapshot can leave out older threads (it keeps the open
 * workspace's first), so when it's cut short every workspace's threads are paged in, with the snapshot's fresher
 * copies kept over them.
 */
export function AllThreadsOverview({
  threads,
  truncated,
  projects,
  ...rest
}: Parameters<typeof OverviewPage>[0] & {
  projects: readonly Workspace[];
  /** The snapshot left threads out. */
  truncated: boolean;
}) {
  const projectIds = projects.map(p => p.id).join(',');
  const [paged, setPaged] = useState<ThreadSummary[] | null>(null);
  // A thread leaving the snapshot (deleted, here or anywhere) may still sit in the paged copy: page again.
  const [reloads, setReloads] = useState(0);
  // Until it lands, the rows that left stay hidden.
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [seen, setSeen] = useState(threads);

  if (seen !== threads) {
    setSeen(threads);
    const now = new Set(threads.map(t => t.id));
    const left = seen.filter(t => !now.has(t.id)).map(t => t.id);

    if (truncated && left.length > 0) {
      setGone(g => new Set([...g, ...left]));
      setReloads(n => n + 1);
    }
  }

  useEffect(() => {
    if (!truncated || typeof host.listWorkspaceThreads !== 'function') return;
    let live = true;

    void (async () => {
      const all: ThreadSummary[] = [];

      for (const id of projectIds.split(',').filter(Boolean)) {
        for (let offset = 0; ;) {
          const page = await host.listWorkspaceThreads(id, {
            limit: 1000,
            offset,
          });

          all.push(...page.threads);
          if (!page.hasMore || page.threads.length === 0) break;
          offset += page.threads.length;
        }
      }

      if (!live) return;
      setPaged(all);
      setGone(new Set());
    })().catch(() => {});

    return () => {
      live = false;
    };
  }, [truncated, projectIds, reloads]);

  const merged = useMemo(() => {
    if (!truncated || !paged) return threads;
    const byId = new Map(paged.map(t => [t.id, t]));
    for (const t of threads) byId.set(t.id, t);
    for (const id of gone) if (!threads.some(t => t.id === id)) byId.delete(id);

    return [...byId.values()]
      .filter(t => !t.automationId && !t.reviewOf && !t.privateTo)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [truncated, paged, threads, gone]);

  return (
    <OverviewPage
      {...rest}
      projects={projects}
      threads={merged}
      // An older thread may live only in the paged copy, where the snapshot can't show it gone.
      onThreadDeleted={id => {
        if (!truncated) return;
        setGone(g => new Set([...g, id]));
        setReloads(n => n + 1);
      }}
    />
  );
}
