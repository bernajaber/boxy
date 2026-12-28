import type {
  TodoCapabilities,
  TodoItem,
  TodoSourceId,
  TodoSourceStatus,
  TodoStatusType,
} from '@n8n-werk/protocol/host-api/todos';
import type {Workspace} from '@n8n-werk/protocol/host-api/types';
import {
  CheckCircle2Icon,
  CheckIcon,
  CircleCheckIcon,
  InboxIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
} from 'lucide-react';
import {useEffect, useMemo, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {Page, PageBody} from '@/components/page';
import {Pager} from '@/components/pager';
import {
  SettingsCard,
  SettingsCount,
  SettingsGroup,
  SettingsGroupHead,
  SettingsGroupTitle,
  SettingsHeader,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {usePage} from '@/components/use-page';
import {NEED_DOT} from '@/features/sidebar/thread-needs';
import {showNotice} from '@/lib/notify';
import {isShortcut} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {
  matchesDateView,
  taskNeedsAttention,
  type TodoDateView,
} from './date-filters';
import {SourcesDialog} from './sources-dialog';
import type {TodosState, TodosView} from './use-todos';

type StatusFilter = 'active' | 'with-loop' | 'completed';

const TASKS_PAGE_SIZE = 10;
const EMPTY_TASKS: TodoItem[] = [];
const EMPTY_SOURCES: TodoSourceStatus[] = [];

const DATE_VIEW_COPY: Record<TodoDateView, {title: string; detail: string}> = {
  today: {
    title: 'Today',
    detail: 'Tasks planned for today and items needing your attention',
  },
  tomorrow: {
    title: 'Tomorrow',
    detail: 'Tasks planned or due tomorrow',
  },
  week: {
    title: 'This week',
    detail: 'Tasks due or planned over the next 7 days',
  },
  'last-week': {
    title: 'Last week',
    detail: 'Tasks created or due in the previous week',
  },
  nodate: {
    title: 'No date',
    detail: 'Unscheduled tasks without a planned or due date',
  },
};

function statusRing(type: TodoStatusType | undefined) {
  switch (type) {
    case 'completed':
      return (
        <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-muted-soft bg-muted-soft/15 text-muted-ink">
          <CheckIcon size={9} strokeWidth={3} />
        </span>
      );
    case 'started':
      return (
        <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-ink/70">
          <span className="h-1.5 w-1.5 rounded-full bg-ink/80" />
        </span>
      );
    case 'canceled':
      return (
        <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-muted-soft/70 text-muted-soft">
          <XIcon size={8} strokeWidth={2.5} />
        </span>
      );
    default:
      return (
        <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full border border-dashed border-muted-soft/80" />
      );
  }
}

type ThreadNeedKey = keyof typeof NEED_DOT;

function threadRowNeed(
  state: NonNullable<TodoItem['thread']>['state'] | undefined,
): ThreadNeedKey | null {
  switch (state) {
    case 'needs-input':
      return 'waiting';
    case 'running':
      return 'running';
    case 'failed':
      return 'failed';
    case 'review':
      return 'unread';
    default:
      return null;
  }
}

function threadMarkLabel(
  state: NonNullable<TodoItem['thread']>['state'] | undefined,
): string | undefined {
  switch (state) {
    case 'needs-input':
      return 'Needs your input';
    case 'running':
      return 'Running in Boxy';
    case 'failed':
      return 'Needs attention';
    case 'review':
      return 'Ready for review';
    default:
      return undefined;
  }
}

function TaskRow({
  task,
  capabilities,
  selected,
  running,
  onSelect,
  onToggleCheckbox,
  onRunInLoop,
  onOpenThread,
}: {
  task: TodoItem;
  capabilities?: TodoCapabilities;
  selected: boolean;
  running: boolean;
  onSelect: () => void;
  onToggleCheckbox: () => void;
  onRunInLoop: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  const isCheckbox =
    capabilities?.completionMode === 'checkbox' ||
    (!capabilities?.statusOptions?.length && task.source === 'local');

  const need = threadRowNeed(task.thread?.state);
  const needsYou = need === 'waiting' || need === 'failed' || need === 'unread';
  const markTitle = threadMarkLabel(task.thread?.state);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        'group flex w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left transition-colors',
        selected ? 'bg-selected/70' : 'hover:bg-floor-hover/60',
      )}
    >
      {/* Leading indicator: checkbox is clickable; workflow status ring is read-only */}
      {isCheckbox ? (
        <button
          type="button"
          onClick={e => {
            e.stopPropagation();
            onToggleCheckbox();
          }}
          aria-label={task.completed ? 'Reopen task' : 'Complete task'}
          className={cn(
            'flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors',
            task.completed
              ? 'border-ink bg-ink text-surface'
              : 'border-muted-soft/80 hover:border-ink',
          )}
        >
          {task.completed && <CheckIcon size={10} strokeWidth={3} />}
        </button>
      ) : (
        <span
          aria-hidden
          title={task.remoteStatus?.label}
          className="flex h-4 w-4 shrink-0 items-center justify-center"
        >
          {statusRing(
            task.remoteStatus?.type ??
              (task.completed ? 'completed' : undefined),
          )}
        </span>
      )}

      {/* Title */}
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-[13px]',
          task.completed
            ? 'text-muted-soft line-through'
            : needsYou
              ? 'font-medium text-ink'
              : 'text-ink',
        )}
      >
        {task.title}
      </span>

      {/* Right side: thread status mark BEFORE key/labels, then due date, then hover action */}
      <div className="flex shrink-0 items-center gap-2.5">
        {need && (
          <span
            title={markTitle}
            aria-label={markTitle}
            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center"
          >
            {need === 'running' ? (
              <SpinnerIcon size={11} className="text-muted-ink" />
            ) : (
              <span className={NEED_DOT[need]} />
            )}
          </span>
        )}

        {task.key && (
          <span className="font-mono text-[11px] text-muted-soft">
            {task.key}
          </span>
        )}

        {task.remoteDue && (
          <span className="text-[11px] tabular-nums text-muted-soft">
            {task.remoteDue}
          </span>
        )}

        {task.thread ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={e => {
              e.stopPropagation();
              onOpenThread(task.thread!.id);
            }}
            className="h-6 px-2 text-[11px] text-muted-ink opacity-0 transition-opacity hover:text-ink group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          >
            Open
          </Button>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={running || !task.workspaceId}
            title={
              task.workspaceId
                ? 'Start a draft thread'
                : 'Choose a workspace first'
            }
            onClick={e => {
              e.stopPropagation();
              onRunInLoop();
            }}
            className={cn(
              'h-6 gap-1 px-2 text-[11px] text-muted-ink transition-opacity hover:text-ink',
              running
                ? 'opacity-100'
                : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100',
            )}
          >
            {running ? <SpinnerIcon size={10} /> : <PlayIcon size={10} />}
            {running ? 'Opening…' : 'New thread'}
          </Button>
        )}
      </div>
    </div>
  );
}

function TasksEmptyState({
  view,
  filter,
  search,
  isFreshSetup,
  sourceLabel,
  onClearSearch,
  onShowActive,
  onNewTask,
  onConnectSources,
}: {
  view: TodosView;
  filter: StatusFilter;
  search: string;
  isFreshSetup: boolean;
  sourceLabel?: string;
  onClearSearch: () => void;
  onShowActive: () => void;
  onNewTask: () => void;
  onConnectSources: () => void;
}) {
  if (isFreshSetup && !search && filter === 'active') {
    return (
      <div className="flex flex-col items-center justify-center rounded-[10px] border border-dashed border-hairline px-6 py-12 text-center">
        <InboxIcon size={22} className="mb-3 text-muted-soft" />
        <p className="text-[13.5px] font-medium text-ink">No tasks yet</p>
        <p className="mt-1 max-w-[340px] text-[12px] leading-relaxed text-muted-ink">
          Create a task in Boxy, or connect Linear, Notion, Todoist, or GitHub
          to bring your work here.
        </p>
        <div className="mt-4 flex items-center gap-2">
          <Button size="sm" onClick={onNewTask} className="h-7 gap-1.5 px-3">
            <PlusIcon size={12} />
            New task
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={onConnectSources}
            className="h-7 gap-1.5 px-3"
          >
            <SlidersHorizontalIcon size={12} />
            Connect sources
          </Button>
        </div>
      </div>
    );
  }

  let icon = <CheckCircle2Icon size={20} className="mb-2.5 text-muted-soft" />;
  let title = 'Nothing here';
  let detail = 'Tasks matching this view will appear here.';
  let action: {label: string; onClick: () => void} | null = {
    label: 'New task',
    onClick: onNewTask,
  };

  if (search.trim()) {
    icon = <SearchIcon size={20} className="mb-2.5 text-muted-soft" />;
    title = `No tasks matching "${search.trim()}"`;
    detail = 'Try a different keyword or clear the search filter.';
    action = {label: 'Clear search', onClick: onClearSearch};
  } else if (filter === 'completed') {
    icon = <CircleCheckIcon size={20} className="mb-2.5 text-muted-soft" />;
    title = 'No completed tasks';
    detail = 'Tasks you finish will show up here.';
    action = {label: 'Show active tasks', onClick: onShowActive};
  } else if (filter === 'with-loop') {
    icon = <PlayIcon size={20} className="mb-2.5 text-muted-soft" />;
    title = 'No tasks running in Boxy';
    detail = 'Pick any task and click Run to hand it to an agent thread.';
    action = {label: 'Show active tasks', onClick: onShowActive};
  } else if (view === 'today') {
    title = 'All clear for today';
    detail = 'No tasks planned for today or waiting on your input.';
  } else if (view === 'tomorrow') {
    title = 'Nothing scheduled for tomorrow';
    detail = 'Plan a task for tomorrow from its details sidebar.';
  } else if (view === 'week') {
    title = 'Nothing due this week';
    detail = 'Tasks due or planned in the next 7 days appear here.';
  } else if (view === 'last-week') {
    title = 'No tasks from last week';
    detail = 'Tasks created or due in the previous week appear here.';
    action = null;
  } else if (view === 'nodate') {
    title = 'Everything has a date';
    detail = 'Unscheduled tasks without a due or planned date appear here.';
  } else if (view.startsWith('source:')) {
    title = `No tasks from ${sourceLabel ?? 'this source'}`;
    detail = 'Sync your sources or create a new task to get started.';
  }

  return (
    <div className="flex flex-col items-center justify-center rounded-[10px] border border-dashed border-hairline px-6 py-10 text-center">
      {icon}
      <p className="text-[13px] font-medium text-ink">{title}</p>
      <p className="mt-1 max-w-[320px] text-[12px] text-muted-ink">{detail}</p>
      {action && (
        <Button
          size="sm"
          variant="outline"
          onClick={action.onClick}
          className="mt-3.5 h-7 px-3 text-[12px]"
        >
          {action.label}
        </Button>
      )}
    </div>
  );
}

function NewTaskDialog({
  open,
  onOpenChange,
  defaultPlannedFor,
  creatableSources,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultPlannedFor: string | null;
  creatableSources: Array<{id: TodoSourceId; label: string}>;
  onCreate: (input: {
    source: TodoSourceId;
    title: string;
    notes?: string;
    plannedFor?: string | null;
    runInLoop: boolean;
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [source, setSource] = useState<TodoSourceId>('local');
  const [submitting, setSubmitting] = useState<'add' | 'run' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const effectiveSource = creatableSources.some(s => s.id === source)
    ? source
    : (creatableSources[0]?.id ?? 'local');

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setError(null);
      setSubmitting(null);
    }

    onOpenChange(next);
  };

  const submit = async (runInLoop: boolean) => {
    const trimmed = title.trim();
    if (!trimmed || submitting) return;
    setSubmitting(runInLoop ? 'run' : 'add');
    setError(null);

    try {
      await onCreate({
        source: effectiveSource,
        title: trimmed,
        notes: notes.trim() || undefined,
        plannedFor: defaultPlannedFor,
        runInLoop,
      });

      setTitle('');
      setNotes('');
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>New task</DialogTitle>
          <DialogDescription>
            Add a task to your list or hand it straight to Boxy.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3 py-1">
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="new-task-title"
              className="text-[11.5px] font-medium text-muted-ink"
            >
              Title
            </label>
            <Input
              id="new-task-title"
              autoFocus
              value={title}
              onChange={e => setTitle(e.target.value)}
              onKeyDown={e => {
                if (isShortcut('submit-field', e)) {
                  e.preventDefault();
                  void submit(false);
                }
              }}
              placeholder="What needs to be done?"
              disabled={submitting !== null}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="new-task-notes"
              className="text-[11.5px] font-medium text-muted-ink"
            >
              Notes
            </label>
            <Textarea
              id="new-task-notes"
              rows={3}
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Optional context or links…"
              disabled={submitting !== null}
            />
          </div>

          {creatableSources.length > 1 && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-[11.5px] font-medium text-muted-ink">
                Destination
              </span>
              <SettingsSelect
                small
                label={
                  creatableSources.find(s => s.id === effectiveSource)?.label ??
                  'Boxy (local)'
                }
                value={effectiveSource}
                onValueChange={v => setSource(v as TodoSourceId)}
                options={creatableSources.map(s => ({
                  value: s.id,
                  label: s.label,
                }))}
                disabled={submitting !== null}
                aria-label="Destination"
              />
            </div>
          )}

          {error && (
            <p className="rounded-[6px] border border-danger/30 bg-danger/10 px-2.5 py-1.5 text-[11.5px] text-danger">
              {error}
            </p>
          )}
        </div>

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={submitting !== null}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!title.trim() || submitting !== null}
            onClick={() => void submit(true)}
            className="gap-1.5"
          >
            {submitting === 'run' ? (
              <SpinnerIcon size={12} />
            ) : (
              <PlayIcon size={12} />
            )}
            {submitting === 'run' ? 'Starting…' : 'Run in Boxy'}
          </Button>
          <Button
            type="button"
            disabled={!title.trim() || submitting !== null}
            onClick={() => void submit(false)}
          >
            {submitting === 'add' ? 'Adding…' : 'Add task'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TodosPage({
  todos,
  projects,
  defaultProjectId,
  onStartDraftThread,
  onOpenThread,
  onOpenMcpSettings,
}: {
  todos: TodosState;
  projects: Workspace[];
  defaultProjectId?: string | null;
  onStartDraftThread?: (
    task: TodoItem,
    projectId: string,
  ) => Promise<void> | void;
  onOpenThread: (threadId: string) => void;
  onOpenMcpSettings: () => void;
}) {
  const {
    snapshot,
    loading,
    view,
    selectedId,
    selectTask,
    sourcesOpen,
    setSourcesOpen,
  } = todos;

  const [filter, setFilter] = useState<StatusFilter>('active');
  const [search, setSearch] = useState('');
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);

  const tasks = snapshot?.tasks ?? EMPTY_TASKS;
  const sources = snapshot?.sources ?? EMPTY_SOURCES;

  const sourceById = useMemo(
    () => new Map(sources.map(s => [s.id, s])),
    [sources],
  );

  const hasConnectedRemote = useMemo(
    () =>
      sources.some(s => s.id !== 'local' && s.connected && s.config.enabled),
    [sources],
  );

  const isFreshSetup = tasks.length === 0 && !hasConnectedRemote;

  const creatableSources = useMemo(() => {
    const out: Array<{id: TodoSourceId; label: string}> = [
      {id: 'local', label: 'Boxy (local)'},
    ];

    for (const s of sources) {
      if (
        s.id !== 'local' &&
        s.connected &&
        s.config.enabled &&
        s.capabilities.canCreate
      ) {
        out.push({id: s.id, label: s.label});
      }
    }

    return out;
  }, [sources]);

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();

    return tasks.filter(t => {
      if (t.dismissed) return false;

      if (filter === 'completed') {
        if (!t.completed) return false;
      } else {
        if (t.completed) return false;
        if (filter === 'with-loop' && !t.thread) return false;
      }

      if (
        view === 'today' ||
        view === 'tomorrow' ||
        view === 'week' ||
        view === 'last-week' ||
        view === 'nodate'
      ) {
        if (!matchesDateView(t, view)) return false;
      } else if (view.startsWith('source:')) {
        const srcId = view.slice('source:'.length);
        if (t.source !== srcId) return false;
      }

      if (q) {
        const hay =
          `${t.title} ${t.key ?? ''} ${t.notes ?? ''} ${t.assignee ?? ''}`.toLowerCase();

        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [tasks, view, filter, search]);

  // Sort: needs attention first, then running, then newest updatedAt
  const sortedTasks = useMemo(() => {
    const rank = (t: TodoItem) => {
      if (taskNeedsAttention(t)) return 0;
      if (t.thread?.state === 'running') return 1;

      return 2;
    };

    return [...filteredTasks].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;

      return b.updatedAt - a.updatedAt;
    });
  }, [filteredTasks]);

  const {visible, pager} = usePage(sortedTasks, TASKS_PAGE_SIZE);
  const resetPage = pager.onPage;

  // Reset to page 1 whenever view, filter, or search changes
  useEffect(() => {
    resetPage(0);
  }, [view, filter, search, resetPage]);

  // Group current page's items into Needs your attention + source groups
  const groups = useMemo(() => {
    const attention: TodoItem[] = [];
    const bySource = new Map<TodoSourceId, TodoItem[]>();

    for (const t of visible) {
      if (filter !== 'completed' && taskNeedsAttention(t)) {
        attention.push(t);
        continue;
      }

      const list = bySource.get(t.source) ?? [];
      list.push(t);
      bySource.set(t.source, list);
    }

    const result: Array<{
      id: string;
      label: string;
      sourceId?: TodoSourceId;
      items: TodoItem[];
    }> = [];

    if (attention.length > 0) {
      result.push({
        id: 'attention',
        label: 'Needs your attention',
        items: attention,
      });
    }

    for (const [srcId, items] of bySource.entries()) {
      result.push({
        id: srcId,
        label: sourceById.get(srcId)?.label ?? srcId,
        sourceId: srcId,
        items,
      });
    }

    return result;
  }, [visible, filter, sourceById]);

  // Page header copy
  const headerCopy = useMemo(() => {
    if (view === 'all') {
      return {
        title: 'All tasks',
        detail: 'Tasks across Boxy and your connected sources',
      };
    }

    if (view.startsWith('source:')) {
      const srcId = view.slice('source:'.length) as TodoSourceId;
      const src = sourceById.get(srcId);

      return {
        title: src?.label ?? srcId,
        detail: `Tasks synced from ${src?.label ?? srcId}`,
      };
    }

    return DATE_VIEW_COPY[view as TodoDateView];
  }, [view, sourceById]);

  const handleSync = async () => {
    if (syncing || snapshot?.syncing) return;
    setSyncing(true);

    try {
      await todos.sync();
      showNotice({
        id: 'todos-sync',
        tone: 'done',
        title: 'Tasks synced',
        duration: 2000,
      });
    } catch (err) {
      showNotice({
        id: 'todos-sync',
        tone: 'error',
        title: 'Sync failed',
        lines: [err instanceof Error ? err.message : String(err)],
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleToggleCheckbox = async (task: TodoItem) => {
    const next = !task.completed;

    try {
      await todos.update({id: task.id, completed: next});
      showNotice({
        id: 'todo-toggle',
        tone: 'done',
        title: next ? 'Task completed' : 'Task reopened',
        duration: 2000,
      });
    } catch (err) {
      showNotice({
        id: 'todo-toggle-err',
        tone: 'error',
        title: 'Could not update task',
        lines: [err instanceof Error ? err.message : String(err)],
      });
    }
  };

  const handleRunInLoop = async (task: TodoItem) => {
    if (runningId || !task.workspaceId) return;
    setRunningId(task.id);

    try {
      if (onStartDraftThread) {
        await onStartDraftThread(task, task.workspaceId);
      } else {
        const updated = await todos.runInLoop(task.id, task.workspaceId);

        selectTask(updated.id, true);

        if (updated.thread) {
          onOpenThread(updated.thread.id);
        }
      }
    } catch (err) {
      showNotice({
        id: 'todo-run-err',
        tone: 'error',
        title: 'Could not open draft thread',
        lines: [err instanceof Error ? err.message : String(err)],
      });
    } finally {
      setRunningId(null);
    }
  };

  const handleCreateTask = async (input: {
    source: TodoSourceId;
    title: string;
    notes?: string;
    plannedFor?: string | null;
    runInLoop: boolean;
  }) => {
    const created = await todos.create({
      source: input.source,
      title: input.title,
      notes: input.notes,
      plannedFor: input.plannedFor,
    });

    if (input.runInLoop) {
      const started = await todos.runInLoop(
        created.id,
        defaultProjectId ?? projects[0]?.id,
      );

      selectTask(started.id, true);

      if (started.thread) {
        onOpenThread(started.thread.id);
      }

      showNotice({
        id: 'todo-create',
        tone: 'done',
        title: 'Task created and started in Boxy',
        duration: 2500,
      });
    } else {
      selectTask(created.id, true);
      showNotice({
        id: 'todo-create',
        tone: 'done',
        title: 'Task created',
        duration: 2000,
      });
    }
  };

  const isSyncBusy = syncing || Boolean(snapshot?.syncing);
  const defaultPlannedFor =
    view === 'today' ? 'today' : view === 'tomorrow' ? 'tomorrow' : null;

  const activeSource = view.startsWith('source:')
    ? sourceById.get(view.slice('source:'.length) as TodoSourceId)
    : undefined;

  const activeSourceLabel = activeSource?.label;

  return (
    <Page wide>
      <PageBody>
        <SettingsHeader
          title={headerCopy.title}
          description={headerCopy.detail}
        >
          <div className="flex items-center gap-2">
            {hasConnectedRemote && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isSyncBusy}
                onClick={() => void handleSync()}
                className="h-7 gap-1.5 px-2.5 text-[12px]"
                title="Sync connected sources"
              >
                <RefreshCwIcon
                  size={12}
                  className={cn(isSyncBusy && 'animate-spin')}
                />
                {isSyncBusy ? 'Syncing…' : 'Sync'}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={() => setNewTaskOpen(true)}
              className="h-7 gap-1.5 px-3 text-[12px]"
            >
              <PlusIcon size={12} />
              New task
            </Button>
          </div>
        </SettingsHeader>

        {/* Search & status filter bar */}
        {!isFreshSetup && (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <SearchIcon
                size={13}
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-soft"
              />
              <Input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Filter tasks…"
                className="h-8 pl-8 pr-7 text-[12.5px]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="Clear search"
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-soft hover:text-ink"
                >
                  <XIcon size={12} />
                </button>
              )}
            </div>

            <SettingsSelect
              small
              label={
                filter === 'active'
                  ? 'Active'
                  : filter === 'with-loop'
                    ? 'With Boxy'
                    : 'Completed'
              }
              value={filter}
              onValueChange={v => setFilter(v as StatusFilter)}
              options={[
                {value: 'active', label: 'Active'},
                {value: 'with-loop', label: 'With Boxy'},
                {value: 'completed', label: 'Completed'},
              ]}
              aria-label="Status filter"
            />
          </div>
        )}

        {/* Active source warning / sync error banner */}
        {activeSource?.error && (
          <div
            role="status"
            className={cn(
              'mb-3 flex items-start justify-between gap-3 rounded-lg px-3 py-2 text-[12px] leading-relaxed',
              activeSource.connectionState === 'connected'
                ? 'bg-warning-soft text-warning-ink'
                : 'bg-error-soft text-error-ink',
            )}
          >
            <span className="min-w-0">{activeSource.error}</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setSourcesOpen(true)}
              className="shrink-0"
            >
              Sources
            </Button>
          </div>
        )}

        {/* Loading / Empty / Grouped task cards */}
        {loading && !snapshot ? (
          <div className="flex items-center justify-center py-16 text-[12.5px] text-muted-soft">
            <SpinnerIcon size={14} className="mr-2" />
            Loading tasks…
          </div>
        ) : sortedTasks.length === 0 ? (
          <TasksEmptyState
            view={view}
            filter={filter}
            search={search}
            isFreshSetup={isFreshSetup}
            sourceLabel={activeSourceLabel}
            onClearSearch={() => setSearch('')}
            onShowActive={() => setFilter('active')}
            onNewTask={() => setNewTaskOpen(true)}
            onConnectSources={() => setSourcesOpen(true)}
          />
        ) : (
          <>
            {groups.map(group => (
              <SettingsGroup key={group.id} className="mt-0 [&+&]:mt-3">
                <SettingsGroupHead>
                  <SettingsGroupTitle>{group.label}</SettingsGroupTitle>
                  <SettingsCount>{group.items.length}</SettingsCount>
                </SettingsGroupHead>
                <SettingsCard className="overflow-hidden p-0">
                  <div className="divide-y divide-hairline">
                    {group.items.map(task => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        capabilities={task.capabilities}
                        selected={selectedId === task.id}
                        running={runningId === task.id}
                        onSelect={() => selectTask(task.id, true)}
                        onToggleCheckbox={() => void handleToggleCheckbox(task)}
                        onRunInLoop={() => void handleRunInLoop(task)}
                        onOpenThread={onOpenThread}
                      />
                    ))}
                  </div>
                </SettingsCard>
              </SettingsGroup>
            ))}

            {pager.count > 1 && (
              <div className="mt-3">
                <Pager {...pager} />
              </div>
            )}
          </>
        )}
      </PageBody>

      <NewTaskDialog
        open={newTaskOpen}
        onOpenChange={setNewTaskOpen}
        defaultPlannedFor={defaultPlannedFor}
        creatableSources={creatableSources}
        onCreate={handleCreateTask}
      />

      <SourcesDialog
        open={sourcesOpen}
        onOpenChange={setSourcesOpen}
        sources={sources}
        onUpdateSource={async input => {
          try {
            const updated = await todos.updateSource(input);
            showNotice({
              id: 'todo-source',
              tone: 'done',
              title:
                input.enabled === undefined
                  ? 'Source settings saved'
                  : input.enabled
                    ? 'Source enabled'
                    : 'Source disabled',
              duration: 2000,
            });

            return updated;
          } catch (err) {
            showNotice({
              id: 'todo-source-err',
              tone: 'error',
              title: 'Could not update source',
              lines: [err instanceof Error ? err.message : String(err)],
            });

            throw err;
          }
        }}
        onSync={async sourceId => {
          try {
            await todos.sync(sourceId);
            showNotice({
              id: 'todos-sync',
              tone: 'done',
              title: 'Source synced',
              duration: 2000,
            });
          } catch (err) {
            showNotice({
              id: 'todos-sync',
              tone: 'error',
              title: 'Sync failed',
              lines: [err instanceof Error ? err.message : String(err)],
            });
          }
        }}
        onOpenMcpSettings={onOpenMcpSettings}
      />
    </Page>
  );
}
