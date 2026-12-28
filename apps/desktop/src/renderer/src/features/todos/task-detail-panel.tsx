import type {
  TodoCapabilities,
  TodoItem,
  TodoSourceId,
  TodoUpdateInput,
} from '@n8n-werk/protocol/host-api/todos';
import type {Workspace} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import {useEffect, useMemo, useRef, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {SettingsSelect} from '@/components/settings-select';
import {SourceIcon} from '@/components/source-icons';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {NEED_DOT} from '@/features/sidebar/thread-needs';
import {ProjectGlyph} from '@/features/workspaces';
import {showNotice} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {formatRelativeUpdated} from './date-filters';

const SOURCE_LABELS: Record<TodoSourceId, string> = {
  local: 'Boxy',
  linear: 'Linear',
  plain: 'Plain',
  notion: 'Notion',
  todoist: 'Todoist',
  github: 'GitHub',
  reminders: 'Reminders',
  gmail: 'Gmail',
};

const THREAD_STATE_LABEL: Record<
  NonNullable<TodoItem['thread']>['state'],
  string
> = {
  none: 'Idle',
  'needs-input': 'Needs your input',
  review: 'Ready for review',
  failed: 'Needs attention',
  running: 'Running in Boxy',
  done: 'Finished',
};

type ThreadNeedKey = keyof typeof NEED_DOT;

function threadStateNeed(
  state: NonNullable<TodoItem['thread']>['state'],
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

function SidebarSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="border-b border-hairline px-4 py-3.5">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-[0.06em] text-muted-soft">
          {title}
        </span>
        {hint && <span className="text-[10px] text-muted-soft">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function DetailRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[76px_1fr] items-center gap-2 py-1 text-[12px]">
      <span className="text-muted-soft">{label}</span>
      <div className="min-w-0 text-ink">{children}</div>
    </div>
  );
}

type TodoPatch = Omit<TodoUpdateInput, 'id'>;

export interface TodoRightSidebarProps {
  task: TodoItem;
  capabilities?: TodoCapabilities;
  projects: Workspace[];
  onUpdate: (patch: TodoPatch) => Promise<void>;
  onDelete: () => Promise<void>;
  onRunInLoop: (workspaceId: string) => Promise<void>;
  onMoveThread: (workspaceId: string) => Promise<void>;
  onOpenThread: (threadId: string) => void;
}

export function TodoRightSidebar(props: TodoRightSidebarProps) {
  return <TodoRightSidebarBody key={props.task.id} {...props} />;
}

function TodoRightSidebarBody({
  task,
  capabilities,
  projects,
  onUpdate,
  onDelete,
  onRunInLoop,
  onMoveThread,
  onOpenThread,
}: TodoRightSidebarProps) {
  const [newStep, setNewStep] = useState('');
  const [running, setRunning] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [checklistOpen, setChecklistOpen] = useState(
    () => task.checklist.length > 0,
  );

  const [descExpanded, setDescExpanded] = useState(false);
  const [descOverflowing, setDescOverflowing] = useState(false);
  const descRef = useRef<HTMLParagraphElement | null>(null);

  useEffect(() => {
    const el = descRef.current;
    if (!el || descExpanded) return;
    setDescOverflowing(el.scrollHeight > el.clientHeight + 2);
  }, [task.id, task.notes, descExpanded]);

  const statusOptions = useMemo(() => {
    const opts = capabilities?.statusOptions ?? [];

    if (task.remoteStatus && !opts.some(o => o.id === task.remoteStatus?.id)) {
      return [task.remoteStatus, ...opts];
    }

    return opts;
  }, [capabilities?.statusOptions, task.remoteStatus]);

  const projectOptions = useMemo(
    () => [
      {value: '__none__', label: 'No workspace'},
      ...projects.map(p => ({
        value: p.id,
        label: p.name,
        icon: <ProjectGlyph icon={p.icon} size={12} />,
      })),
    ],
    [projects],
  );

  const canDelete = task.source === 'local' || Boolean(capabilities?.canDelete);
  const sourceLabel = SOURCE_LABELS[task.source] ?? task.source;
  const currentProjectId = task.thread?.workspaceId ?? task.workspaceId ?? '';
  const selectedProject = useMemo(
    () => projects.find(p => p.id === currentProjectId) ?? null,
    [projects, currentProjectId],
  );

  const hasWorkflowStatus =
    statusOptions.length > 0 && capabilities?.completionMode !== 'checkbox';

  // A tracker task whose source offers it no statuses shows its status but can't change it.
  const statusReadOnly =
    capabilities?.completionMode === 'workflow' &&
    capabilities.statusOptions?.length === 0;

  const runUpdate = async (
    key: string,
    patch: TodoPatch,
    successTitle: string,
  ) => {
    setBusyAction(key);

    try {
      await onUpdate(patch);
      showNotice({
        id: `todo-${key}`,
        tone: 'done',
        title: successTitle,
        duration: 2000,
      });
    } catch (err) {
      showNotice({
        id: `todo-${key}-err`,
        tone: 'error',
        title: 'Could not update task',
        lines: [err instanceof Error ? err.message : String(err)],
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleStatusChange = async (statusId: string) => {
    const opt = statusOptions.find(o => o.id === statusId);
    await runUpdate(
      'status',
      {statusId},
      opt ? `Status updated to ${opt.label}` : 'Status updated',
    );
  };

  const handleToggleCompleted = async () => {
    const next = !task.completed;
    await runUpdate(
      'complete',
      {completed: next},
      next ? 'Task completed' : 'Task reopened',
    );
  };

  const handlePlanChange = async (plannedFor: string | null) => {
    const label =
      plannedFor === 'today'
        ? 'Planned for Today'
        : plannedFor === 'tomorrow'
          ? 'Planned for Tomorrow'
          : 'Removed planned date';

    await runUpdate('plan', {plannedFor}, label);
  };

  const handleWorkspaceChange = async (value: string) => {
    const nextProjectId = value === '__none__' ? null : value;
    const workspaceName =
      projects.find(p => p.id === nextProjectId)?.name ?? 'No workspace';

    if (task.thread && nextProjectId) {
      setBusyAction('workspace');

      try {
        await onMoveThread(nextProjectId);
        showNotice({
          id: 'todo-workspace',
          tone: 'done',
          title: `Moved thread to ${workspaceName}`,
          duration: 2000,
        });
      } catch (err) {
        showNotice({
          id: 'todo-workspace-err',
          tone: 'error',
          title: 'Could not move workspace',
          lines: [err instanceof Error ? err.message : String(err)],
        });
      } finally {
        setBusyAction(null);
      }

      return;
    }

    await runUpdate(
      'workspace',
      {workspaceId: nextProjectId},
      nextProjectId ? `Workspace set to ${workspaceName}` : 'Workspace cleared',
    );
  };

  const handleAddStep = async () => {
    const text = newStep.trim();
    if (!text) return;
    setNewStep('');
    const next = [
      ...task.checklist,
      {id: `s-${Date.now()}`, text, done: false},
    ];

    await runUpdate('checklist', {checklist: next}, 'Checklist step added');
  };

  const handleToggleStep = async (stepId: string) => {
    const next = task.checklist.map(s =>
      s.id === stepId ? {...s, done: !s.done} : s,
    );

    try {
      await onUpdate({checklist: next});
    } catch (err) {
      showNotice({
        tone: 'error',
        title: 'Could not update checklist',
        lines: [err instanceof Error ? err.message : String(err)],
      });
    }
  };

  const handleRemoveStep = async (stepId: string) => {
    const next = task.checklist.filter(s => s.id !== stepId);
    await runUpdate(
      'checklist-rm',
      {checklist: next},
      'Checklist step removed',
    );
  };

  const handleRunInLoop = async (projectId: string) => {
    if (running) return;
    setRunning(true);

    try {
      await onRunInLoop(projectId);
    } catch (err) {
      showNotice({
        id: 'todo-run-err',
        tone: 'error',
        title: 'Could not open draft thread',
        lines: [err instanceof Error ? err.message : String(err)],
      });
    } finally {
      setRunning(false);
    }
  };

  const handleDelete = async () => {
    setBusyAction('delete');

    try {
      await onDelete();
      showNotice({
        id: 'todo-delete',
        tone: 'done',
        title: 'Task deleted',
        duration: 2500,
      });
    } catch (err) {
      showNotice({
        id: 'todo-delete-err',
        tone: 'error',
        title: 'Could not delete task',
        lines: [err instanceof Error ? err.message : String(err)],
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDismissToggle = async () => {
    const nextDismissed = !task.dismissed;
    setBusyAction('dismiss');

    try {
      await onUpdate({dismissed: nextDismissed});
      showNotice({
        id: 'todo-dismiss',
        tone: 'done',
        title: nextDismissed ? 'Dismissed from Boxy' : 'Restored to Boxy',
        duration: 4000,
        actions: [
          {
            label: 'Undo',
            onClick: () => {
              void onUpdate({dismissed: !nextDismissed});
            },
          },
        ],
      });
    } catch (err) {
      showNotice({
        id: 'todo-dismiss-err',
        tone: 'error',
        title: 'Could not update task',
        lines: [err instanceof Error ? err.message : String(err)],
      });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {/* Header: source + ticket key + primary Open in <Source> action */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <SourceIcon source={task.source} size={14} className="shrink-0" />
          <span className="truncate text-[12px] font-medium text-ink">
            {task.key ?? sourceLabel}
          </span>
        </div>
        {task.url && (
          <a
            href={task.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-[5px] border border-hairline bg-surface-card px-2 text-[11px] font-medium text-ink no-underline transition-colors hover:bg-floor-hover"
          >
            Open in {sourceLabel}
            <ExternalLinkIcon size={11} className="text-muted-soft" />
          </a>
        )}
      </div>

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* 1. Overview */}
        <section className="border-b border-hairline px-4 py-3.5">
          <h2 className="text-[14px] font-semibold leading-snug text-ink">
            {task.title}
          </h2>
          {task.notes && (
            <div className="mt-2">
              <p
                ref={descRef}
                className={cn(
                  'whitespace-pre-wrap text-[12px] leading-relaxed text-muted-ink',
                  !descExpanded && 'line-clamp-4',
                )}
              >
                {task.notes}
              </p>
              {(descOverflowing || descExpanded) && (
                <button
                  type="button"
                  onClick={() => setDescExpanded(v => !v)}
                  className="mt-1.5 text-[11px] font-medium text-muted-ink transition-colors hover:text-ink"
                >
                  {descExpanded ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>
          )}
        </section>

        {/* 2. Ticket Details */}
        <SidebarSection title="Details">
          <div className="flex flex-col">
            <DetailRow label="Status">
              {statusReadOnly ? (
                <span
                  className="inline-flex min-w-0 items-center gap-1.5 text-ink"
                  title="Status can't be edited from Boxy for this item"
                >
                  <span className="truncate">
                    {task.remoteStatus?.label ??
                      (task.completed ? 'Completed' : 'Open')}
                  </span>
                  <span className="shrink-0 text-[11px] text-muted-soft">
                    (read-only)
                  </span>
                </span>
              ) : hasWorkflowStatus ? (
                <SettingsSelect
                  small
                  label={
                    task.remoteStatus?.label ??
                    statusOptions[0]?.label ??
                    'Status'
                  }
                  value={task.remoteStatus?.id ?? statusOptions[0]?.id ?? ''}
                  onValueChange={v => void handleStatusChange(v)}
                  options={statusOptions.map(s => ({
                    value: s.id,
                    label: s.label,
                  }))}
                  disabled={busyAction === 'status'}
                  aria-label="Status"
                />
              ) : (
                <button
                  type="button"
                  disabled={busyAction === 'complete'}
                  onClick={() => void handleToggleCompleted()}
                  className="inline-flex h-6 items-center gap-1.5 rounded-[5px] border border-hairline bg-surface-card px-2 text-[11.5px] font-medium text-ink transition-colors hover:bg-floor-hover disabled:opacity-50"
                >
                  {task.completed ? (
                    <>
                      <CheckIcon size={11} className="text-muted-soft" />
                      Completed
                    </>
                  ) : (
                    'Open'
                  )}
                </button>
              )}
            </DetailRow>

            {task.assignee && (
              <DetailRow label="Assignee">
                <span className="truncate font-medium text-ink">
                  {task.assignee}
                </span>
              </DetailRow>
            )}

            {task.priority && (
              <DetailRow label="Priority">
                <span className="text-ink">{task.priority}</span>
              </DetailRow>
            )}

            {task.team && (
              <DetailRow label="Team">
                <span className="truncate text-muted-ink">{task.team}</span>
              </DetailRow>
            )}

            {task.labels && task.labels.length > 0 && (
              <DetailRow label="Labels">
                <div className="flex flex-wrap gap-1">
                  {task.labels.map(label => (
                    <span
                      key={label}
                      className="rounded border border-hairline bg-surface-card px-1.5 py-0.5 text-[10.5px] text-muted-ink"
                    >
                      {label}
                    </span>
                  ))}
                </div>
              </DetailRow>
            )}

            {task.remoteDue && (
              <DetailRow label="Due">
                <span className="tabular-nums text-ink">{task.remoteDue}</span>
              </DetailRow>
            )}

            <DetailRow label="Updated">
              <span className="tabular-nums text-muted-soft">
                {formatRelativeUpdated(task.updatedAt)}
              </span>
            </DetailRow>
          </div>
        </SidebarSection>

        {/* 3. Planning (Loop only) */}
        <SidebarSection title="Planning" hint="Boxy only">
          <div className="flex flex-col gap-1.5">
            <DetailRow label="When">
              <div className="inline-flex rounded-[6px] border border-hairline bg-surface-card p-0.5">
                {(
                  [
                    {id: 'today', label: 'Today'},
                    {id: 'tomorrow', label: 'Tomorrow'},
                    {id: null, label: 'None'},
                  ] as const
                ).map(opt => {
                  const active =
                    opt.id === null
                      ? !task.plannedFor
                      : task.plannedFor === opt.id;

                  return (
                    <button
                      key={String(opt.id)}
                      type="button"
                      disabled={busyAction === 'plan'}
                      onClick={() => void handlePlanChange(opt.id)}
                      className={cn(
                        'rounded-[4px] px-2 py-0.5 text-[11px] font-medium transition-colors',
                        active
                          ? 'bg-selected text-ink'
                          : 'text-muted-soft hover:text-ink',
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </DetailRow>

            {projects.length > 0 && (
              <DetailRow label="Workspace">
                <SettingsSelect
                  small
                  label={
                    projectOptions.find(
                      o => o.value === (currentProjectId || '__none__'),
                    )?.label ?? 'No workspace'
                  }
                  value={currentProjectId || '__none__'}
                  onValueChange={v => void handleWorkspaceChange(v)}
                  options={projectOptions}
                  disabled={busyAction === 'workspace'}
                  aria-label="Workspace"
                />
              </DetailRow>
            )}
          </div>

          {/* Collapsible private checklist */}
          <div className="mt-3 pt-2.5 border-t border-hairline/60">
            <button
              type="button"
              onClick={() => setChecklistOpen(v => !v)}
              className="flex w-full items-center justify-between text-[11px] font-medium text-muted-ink transition-colors hover:text-ink"
            >
              <span className="flex items-center gap-1">
                <ChevronRightIcon
                  size={12}
                  className={cn(
                    'transition-transform',
                    checklistOpen && 'rotate-90',
                  )}
                />
                Checklist
              </span>
              {task.checklist.length > 0 && (
                <span className="tabular-nums text-[10.5px] text-muted-soft">
                  {task.checklist.filter(s => s.done).length}/
                  {task.checklist.length}
                </span>
              )}
            </button>

            {checklistOpen && (
              <div className="mt-2 flex flex-col gap-1.5">
                {task.checklist.map(step => (
                  <div
                    key={step.id}
                    className="group flex items-center gap-2 text-[12px]"
                  >
                    <button
                      type="button"
                      onClick={() => void handleToggleStep(step.id)}
                      className={cn(
                        'flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border transition-colors',
                        step.done
                          ? 'border-ink bg-ink text-surface'
                          : 'border-muted-soft hover:border-ink',
                      )}
                      aria-label={
                        step.done ? 'Mark step incomplete' : 'Mark step done'
                      }
                    >
                      {step.done && <CheckIcon size={9} strokeWidth={3} />}
                    </button>
                    <span
                      className={cn(
                        'min-w-0 flex-1 truncate',
                        step.done ? 'text-muted-soft line-through' : 'text-ink',
                      )}
                    >
                      {step.text}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleRemoveStep(step.id)}
                      className="rounded p-0.5 text-muted-soft opacity-0 transition-opacity hover:text-ink group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                      aria-label="Remove step"
                    >
                      <XIcon size={11} />
                    </button>
                  </div>
                ))}

                <div className="mt-1 flex items-center gap-1.5">
                  <Input
                    value={newStep}
                    onChange={e => setNewStep(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleAddStep();
                      }
                    }}
                    placeholder="Add a step…"
                    className="h-7 flex-1 text-[11.5px]"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!newStep.trim()}
                    onClick={() => void handleAddStep()}
                    className="h-7 px-2"
                    aria-label="Add step"
                  >
                    <PlusIcon size={12} />
                  </Button>
                </div>
              </div>
            )}
          </div>
        </SidebarSection>

        {/* 4. Loop Thread */}
        <SidebarSection title="Boxy thread">
          {task.thread ? (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-[12px] font-medium text-ink">
                  {(() => {
                    const need = threadStateNeed(task.thread.state);

                    if (need === 'running') {
                      return (
                        <SpinnerIcon
                          size={12}
                          className="shrink-0 text-muted-ink"
                        />
                      );
                    }

                    if (need) {
                      return (
                        <span className={cn('shrink-0', NEED_DOT[need])} />
                      );
                    }

                    return (
                      <CheckIcon
                        size={12}
                        className="shrink-0 text-muted-soft"
                      />
                    );
                  })()}
                  <span className="truncate">
                    {THREAD_STATE_LABEL[task.thread.state]}
                  </span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenThread(task.thread!.id)}
                  className="h-7 shrink-0 px-2.5 text-[11.5px]"
                >
                  Open thread
                </Button>
              </div>

              {task.thread.summary && (
                <p className="line-clamp-3 text-[12px] leading-relaxed text-muted-ink">
                  {task.thread.summary}
                </p>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <p className="shrink-0 text-[12px] text-muted-ink">
                  No thread linked yet.
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!selectedProject || running}
                  onClick={() => {
                    if (selectedProject) {
                      void handleRunInLoop(selectedProject.id);
                    }
                  }}
                  title={
                    selectedProject
                      ? `Start a draft thread in ${selectedProject.name}`
                      : projects.length > 0
                        ? 'Choose a workspace first'
                        : 'Add a workspace first'
                  }
                  className="h-7 shrink-0 gap-1.5 px-2.5 text-[11.5px]"
                >
                  {running ? (
                    <SpinnerIcon size={11} className="shrink-0" />
                  ) : (
                    <PlayIcon size={11} className="shrink-0" />
                  )}
                  <span>{running ? 'Opening…' : 'New thread'}</span>
                </Button>
              </div>

              {selectedProject ? (
                <p className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-soft">
                  <span className="shrink-0">Starts a draft thread in</span>
                  <span
                    className="inline-flex min-w-0 items-center gap-1 text-muted-ink"
                    title={selectedProject.name}
                  >
                    <ProjectGlyph icon={selectedProject.icon} size={11} />
                    <span className="truncate">{selectedProject.name}</span>
                  </span>
                </p>
              ) : (
                <p className="text-[11.5px] text-muted-soft">
                  {projects.length > 0
                    ? 'Choose a workspace to start a thread.'
                    : 'Add a workspace before starting a thread.'}
                </p>
              )}
            </div>
          )}
        </SidebarSection>
      </div>

      {/* Footer: Delete or Dismiss */}
      <div className="flex shrink-0 items-center justify-between border-t border-hairline px-4 py-2">
        {canDelete ? (
          <button
            type="button"
            disabled={busyAction === 'delete'}
            onClick={() => void handleDelete()}
            className="inline-flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-[11.5px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-danger disabled:opacity-50"
          >
            <Trash2Icon size={12} />
            Delete task
          </button>
        ) : (
          <button
            type="button"
            disabled={busyAction === 'dismiss'}
            onClick={() => void handleDismissToggle()}
            className="inline-flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-[11.5px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink disabled:opacity-50"
          >
            {task.dismissed ? (
              <>
                <RotateCcwIcon size={12} />
                Restore to Boxy
              </>
            ) : (
              'Dismiss from Boxy'
            )}
          </button>
        )}
      </div>
    </div>
  );
}
