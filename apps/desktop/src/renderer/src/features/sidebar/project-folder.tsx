import {projectProgress, projectScope} from '@n8n-werk/protocol/host-api/types';
import type {
  Workspace,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {
  CornerDownLeftIcon,
  CopyIcon,
  FolderIcon,
  FolderPlusIcon,
  GitBranchPlusIcon,
  InfoIcon,
  MessageSquarePlusIcon,
  PlusIcon,
  Trash2Icon,
} from 'lucide-react';
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useRef,
  useState,
} from 'react';

import {ChevronDownIcon, MoreIcon} from '@/components/icons';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {useFeatureFlag} from '@/features/feature-flags';
import {useTodos} from '@/features/todos/use-todos';
import {DeleteProject} from '@/features/workspace-groups/delete-project';
import {
  defaultGroup,
  openGroupPage,
  selectGroup,
  useGroupPage,
  useWorkspaceGroup,
} from '@/features/workspace-groups/state';
import {useProjectLinear} from '@/features/workspace-groups/use-project-linear';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';
import {isShortcut} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {NeedMark} from './need-mark';
import {requestNewWorktree} from './new-worktree-request';
import {ProjectDropTarget} from './project-drag';
import {ProjectDropZone} from './project-drop-zone';
import type {groupPlaces} from './project-places';
import {SidebarAction} from './sidebar-parts';
import {useProjectSort} from './use-project-sort';

import './project-tree.css';

export type FolderSection = {group: WorkspaceGroup} & ReturnType<
  typeof groupPlaces
>;

export interface FolderState {
  folds: ReadonlySet<string>;
  setFolded: (key: string, folded: boolean) => void;
  reveal: (id: string) => void;
  newProject: () => void;
}

export function ProjectFolders({
  project,
  sections,
  folders,
  worktrees = false,
  canWorktree = false,
  onNewThread,
  children,
}: {
  project: Workspace;
  sections: FolderSection[];
  folders: FolderState;
  /** A Git workspace: its projects hold worktrees, so + offers one beside a thread. */
  worktrees?: boolean;
  canWorktree?: boolean;
  onNewThread?: (group: WorkspaceGroup) => void;
  children: (section: FolderSection) => ReactNode;
}): ReactNode {
  const todosOn = useFeatureFlag('todos');
  const todos = useTodos(todosOn);
  // Named projects reorder by dragging their rows, as worktrees do; No project stays first.
  const named = sections.flatMap(s =>
    s.group.id === 'default' || projectScope(s.group) !== 'active'
      ? []
      : [s.group.id],
  );

  // The order saved is the one shown: a second move may come before the first one's answer.
  const sort = useProjectSort(named, (_id, _index, next) =>
    host
      .reorderWorkspaceGroups(
        project.id,
        (() => {
          let i = 0;

          return sections
            .filter(s => s.group.id !== 'default')
            .map(s =>
              projectScope(s.group) === 'active' ? next[i++]! : s.group.id,
            );
        })(),
      )
      .catch(err => {
        showNotice({tone: 'error', title: ipcErrorMessage(err)});
        throw err;
      }),
  );

  const byId = new Map(sections.map(s => [s.group.id, s]));
  const ordered = [
    ...sections.filter(s => s.group.id === 'default'),
    ...sort.order.flatMap(id => {
      const section = byId.get(id);

      return section && projectScope(section.group) === 'active'
        ? [section]
        : [];
    }),
  ];

  return (
    <ProjectDropZone
      threadGroups={sections.map(s =>
        s.group.id === 'default'
          ? {...s.group, name: defaultGroup.name}
          : s.group,
      )}
      project={project}
      onReveal={folders.reveal}
    >
      {ordered.map(section => {
        const id = section.group.id;
        const key = 'group:' + id;
        const open = !folders.folds.has(key);

        return (
          <ProjectFolder
            key={id}
            project={project}
            section={section}
            tasks={todos.snapshot?.tasks}
            tasksLoading={todos.loading && !todos.snapshot}
            open={open}
            onNewProject={folders.newProject}
            onToggle={() => folders.setFolded(key, open)}
            onReveal={() => folders.reveal(id)}
            onNewThread={onNewThread}
            worktrees={worktrees}
            canCreate={canWorktree}
            sortable={
              id === 'default'
                ? undefined
                : {
                    ref: sort.ref(id),
                    style: sort.styleFor(id),
                    lifted: sort.dragging === id,
                    sorting: sort.dragging !== null,
                    onPointerDown: e => sort.onPointerDown(id, e),
                    moveBy: by => sort.moveBy(id, by),
                  }
            }
          >
            {id === 'default' && open && children(section)}
          </ProjectFolder>
        );
      })}
    </ProjectDropZone>
  );
}

function ProjectFolder({
  onNewProject,
  onNewThread,
  project,
  section,
  tasks,
  tasksLoading,
  open,
  onToggle,
  onReveal,
  worktrees,
  canCreate,
  sortable,
  children,
}: {
  project: Workspace;
  /** How a named project reorders among the others. */
  sortable?: {
    ref: (el: HTMLElement | null) => void;
    style: CSSProperties | undefined;
    /** It is the one being dragged: it folds to its row, as a dragged worktree does. */
    lifted: boolean;
    /** A project is being dragged. */
    sorting: boolean;
    onPointerDown: (e: ReactPointerEvent) => void;
    moveBy: (by: number) => void;
  };
  onNewThread?: (group: WorkspaceGroup) => void;
  section: FolderSection;
  tasks: import('@n8n-werk/protocol/host-api/todos').TodoItem[] | undefined;
  tasksLoading: boolean;
  onNewProject: () => void;
  open: boolean;
  onToggle: () => void;
  onReveal: () => void;
  worktrees: boolean;
  canCreate: boolean;
  children: ReactNode;
}): ReactNode {
  const [deleting, setDeleting] = useState(false);
  const skipMenuFocus = useRef(false);

  const menuFinalFocus = () => {
    if (!skipMenuFocus.current) return true;
    skipMenuFocus.current = false;

    return false;
  };

  const {group, visibleThreads} = section;
  const selected = useWorkspaceGroup(project);
  const page = useGroupPage(project.id);
  const active = Boolean(
    page && page.tab !== 'All projects' && selected.id === group.id,
  );

  const linear = useProjectLinear(project, group, visibleThreads);
  const linkedTasks = tasks?.filter(t => group.taskIds?.includes(t.id)) ?? [];
  const progress = projectProgress(linear.plan?.tickets ?? [], linkedTasks);
  const progressPending =
    Boolean(
      (group.issueIds.length ||
        group.linearProjectIds.length ||
        group.linearInitiativeIds?.length) &&
      !linear.plan,
    ) || Boolean(group.taskIds?.length && tasksLoading);

  const details = () => {
    onReveal();
    selectGroup(project.id, group.id);
    openGroupPage(project.id);
  };

  const newThread =
    onNewThread &&
    (() => {
      onReveal();
      onNewThread(group);
    });

  const newWorktree = () => {
    onReveal();
    requestNewWorktree(project.id, group);
  };

  const targeted = useContext(ProjectDropTarget) === group.id;
  const headerClass =
    // Its fill stays 1px inside the row, top and bottom, like a thread's (project-tree.css).
    'group/head flex h-7 items-center rounded-(--radius-sm) border-y border-transparent bg-clip-padding pr-1 transition-colors duration-(--duration-fast) hover:bg-floor-hover has-data-popup-open:bg-floor-hover';

  // The tree's 16px slot, with the chevron every fold in it has.
  const chevron = (
    <span className="flex size-4 shrink-0 items-center justify-center">
      <ChevronDownIcon
        className={cn(
          'transition-transform duration-(--duration-fast) ease-(--ease-out) motion-reduce:transition-none',
          !open && '-rotate-90',
        )}
        size={12}
      />
    </span>
  );

  const unassigned = group.id === 'default';
  const name = unassigned ? defaultGroup.name : group.name;
  const label = (
    <>
      <span className="truncate">{name}</span>
      {unassigned && !open && visibleThreads.some(t => t.unread) && (
        <span
          role="img"
          aria-label="Unread threads"
          className="size-1.5 shrink-0 rounded-full bg-unread"
        />
      )}
    </>
  );

  const newItems = (
    <>
      {newThread && (
        <DropdownMenuItem onClick={newThread}>
          <MessageSquarePlusIcon size={13} />
          New thread
        </DropdownMenuItem>
      )}
      {worktrees && canCreate && (
        <DropdownMenuItem onClick={newWorktree}>
          <GitBranchPlusIcon size={13} />
          New worktree…
        </DropdownMenuItem>
      )}
    </>
  );

  // A Git project takes threads of its own and worktrees, so + asks which; elsewhere it starts a thread.
  const createAction = worktrees
    ? (newThread || canCreate) && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarAction
                title="New thread or worktree"
                aria-label={'New in ' + name}
                className="sr-only group-hover/head:not-sr-only group-has-[:focus-visible]/head:not-sr-only data-popup-open:not-sr-only [@media(hover:none)]:not-sr-only"
              />
            }
          >
            <PlusIcon size={14} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">{newItems}</DropdownMenuContent>
        </DropdownMenu>
      )
    : newThread && (
        <SidebarAction
          title="New thread"
          aria-label={'New thread in ' + name}
          className="sr-only group-hover/head:not-sr-only group-has-[:focus-visible]/head:not-sr-only [@media(hover:none)]:not-sr-only"
          onClick={newThread}
        >
          <PlusIcon size={14} />
        </SidebarAction>
      );

  const actions = (
    <>
      <DropdownMenuItem onClick={details}>
        <InfoIcon size={13} />
        Project details
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() =>
          void navigator.clipboard
            .writeText(group.id)
            .catch(error =>
              showNotice({tone: 'error', title: ipcErrorMessage(error)}),
            )
        }
      >
        <CopyIcon size={13} /> Copy project ID
      </DropdownMenuItem>
      {worktrees
        ? newItems
        : newThread && (
            <DropdownMenuItem onClick={newThread}>
              <PlusIcon size={13} />
              New thread
            </DropdownMenuItem>
          )}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onClick={() => {
          skipMenuFocus.current = true;
          onNewProject();
        }}
      >
        <FolderPlusIcon size={13} />
        New project
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => setDeleting(true)}>
        <Trash2Icon size={13} />
        Delete project
      </DropdownMenuItem>
    </>
  );

  return (
    <section
      ref={sortable?.ref}
      style={sortable?.style}
      data-project-group={group.id}
      data-open={open || undefined}
      className={cn(
        'relative rounded-md',
        targeted && 'bg-primary/10 ring-1 ring-inset ring-primary/50',
        sortable?.sorting && 'select-none [&_*]:pointer-events-none',
      )}
    >
      {unassigned ? (
        <div className={headerClass}>
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 pl-1 type-caption font-medium text-ink"
          >
            {chevron}
            {label}
          </button>
          {createAction}
          {/* Older workspaces could save notes and links on the implicit group. */}
          {group.notes ||
          group.taskIds?.length ||
          group.issueIds.length ||
          group.linearProjectIds.length ||
          group.linearInitiativeIds?.length ? (
            <SidebarAction
              title="Saved notes and links"
              aria-label="Saved notes and links"
              onClick={details}
            >
              <InfoIcon size={14} />
            </SidebarAction>
          ) : null}
        </div>
      ) : (
        <ContextMenu>
          <ContextMenuTrigger
            className={cn(
              headerClass,
              active && 'bg-selected',
              sortable?.lifted &&
                'bg-surface-card/90 shadow-xs ring-1 ring-hairline-soft',
            )}
            // The row is the handle; its + and menu keep their own presses.
            onPointerDown={e => {
              // A press in its menu bubbles here through React, though the menu is drawn elsewhere.
              if (!e.currentTarget.contains(e.target as Node)) return;
              const control = (e.target as Element).closest(
                '[aria-haspopup], [data-slot=button], [data-need]',
              );

              if (!control || control === e.currentTarget)
                sortable?.onPointerDown(e);
            }}
            onKeyDown={e => {
              if (!sortable || !isShortcut('reorder-item', e)) return;
              e.preventDefault();
              sortable.moveBy(e.key === 'ArrowUp' ? -1 : 1);
            }}
          >
            <button
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={details}
              title={group.name}
              className="ml-1 flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 type-caption font-medium text-ink"
            >
              {group.icon ? (
                <span aria-hidden="true">{group.icon}</span>
              ) : (
                <FolderIcon size={14} className="shrink-0" />
              )}
              {label}{' '}
              {!progressPending && (
                <span className="ml-auto text-muted-ink">
                  <span className="inline-flex items-center gap-1">
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 20 20"
                      aria-hidden="true"
                      className="-rotate-90"
                    >
                      <circle
                        cx="10"
                        cy="10"
                        r="8"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className="text-hairline"
                      />
                      <circle
                        cx="10"
                        cy="10"
                        r="8"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className="text-success-ink"
                        strokeDasharray={`${progress.total ? (progress.done / progress.total) * 50.265 : 0} 50.265`}
                      />
                    </svg>
                    {progress.done}/{progress.total}
                  </span>
                </span>
              )}
            </button>
            <NeedMark threads={visibleThreads} />
            {createAction}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <SidebarAction
                    aria-label={'Actions for ' + group.name}
                    title="Project actions"
                    className="sr-only group-hover/head:not-sr-only group-has-[:focus-visible]/head:not-sr-only data-popup-open:not-sr-only [@media(hover:none)]:not-sr-only"
                  />
                }
              >
                <MoreIcon size={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" finalFocus={menuFinalFocus}>
                {actions}
              </DropdownMenuContent>
            </DropdownMenu>
          </ContextMenuTrigger>
          <ContextMenuContent finalFocus={menuFinalFocus}>
            {actions}
          </ContextMenuContent>
        </ContextMenu>
      )}
      <div hidden={!open || sortable?.lifted} className="project-tree">
        {unassigned && children}
      </div>
      {deleting && (
        <DeleteProject
          workspaceId={project.id}
          groupId={group.id}
          onClose={() => setDeleting(false)}
        />
      )}
    </section>
  );
}

export function NewProjectRow({
  project,
  inputRef,
  onClose,
  onEscape,
}: {
  project: Workspace;
  inputRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onEscape: () => void;
}): ReactNode {
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const name = value.trim();
  const duplicate = [defaultGroup, ...(project.groups ?? [])].some(
    g => g.name.toLowerCase() === name.toLowerCase(),
  );

  async function create() {
    if (!name || duplicate || saving) return;
    setSaving(true);
    const id = crypto.randomUUID();

    try {
      await host.saveWorkspaceGroup(
        project.id,
        {...defaultGroup, id, name},
        'create',
      );

      onClose();
      // A new project starts with one empty pinned thread: open it, ready for the first message.
      const first = (await host.getAppState()).threads.find(
        t =>
          t.workspaceId === project.id && t.workspaceGroupId === id && t.pinned,
      );

      if (first) void host.openThread(first.id);
      requestAnimationFrame(() =>
        document
          .querySelector('[data-project-group="' + id + '"]')
          ?.scrollIntoView({block: 'nearest'}),
      );
    } catch (err) {
      setSaving(false);
      showNotice({tone: 'error', title: ipcErrorMessage(err)});
    }
  }

  return (
    <form
      className="py-1"
      onSubmit={event => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="flex min-h-[30px] items-center gap-2 rounded-(--radius-sm) border border-hairline-strong bg-surface pr-1 pl-2 text-muted-ink focus-within:border-primary/65">
        <FolderPlusIcon size={14} className="shrink-0" />
        <input
          dir="auto"
          autoFocus
          ref={inputRef}
          aria-label="Project name"
          placeholder="Project name"
          maxLength={200}
          aria-invalid={duplicate}
          disabled={saving}
          value={value}
          onChange={e => setValue(e.target.value)}
          onBlur={() => {
            if (!name) onClose();
          }}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              event.preventDefault();
              onClose();
              onEscape();
            }
          }}
          className="min-w-0 flex-1 type-caption font-medium text-ink outline-none"
        />
        <SidebarAction
          type="submit"
          aria-label="Create project"
          title="Create project (Enter)"
          disabled={saving || !name || duplicate}
          className="size-5 bg-floor-hover"
        >
          <CornerDownLeftIcon size={13} />
        </SidebarAction>
      </div>
      {duplicate && (
        <p role="alert" className="mt-1 type-caption text-attention-ink">
          This project name is already in use.
        </p>
      )}
    </form>
  );
}
