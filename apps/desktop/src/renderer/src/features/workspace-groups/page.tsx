import type {TodoItem} from '@n8n-werk/protocol/host-api/todos';
import {
  projectLeadThreadId,
  projectProgress,
  projectScope,
} from '@n8n-werk/protocol/host-api/types';
import type {
  Workspace,
  AppState,
  WorkspaceGroup,
  LinearIssue,
  Worktree,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowLeft,
  Copy,
  GitBranch,
  MessageSquare,
  Plus,
  ChevronRight,
  Folder,
  Ellipsis,
  Pencil,
  Trash2,
} from 'lucide-react';
import {useCallback, useLayoutEffect, useMemo, useRef, useState} from 'react';

import {Page, PageHeader, PageTitle, PageDescription} from '@/components/page';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Tabs, TabsList, TabsTrigger, TabsContent} from '@/components/ui/tabs';
import {Textarea} from '@/components/ui/textarea';
import {requestNewWorktree} from '@/features/sidebar/new-worktree-request';
import {
  groupPlaces,
  homePlacement,
  isPlainProject,
  placesSignature,
  sidebarThreads,
} from '@/features/sidebar/project-places';
import type {TodosState} from '@/features/todos';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {CatchUp} from './catch-up';
import {DeleteProject} from './delete-project';
import {ProjectMemory} from './discover-memory';
import {ProjectPRs} from './project-prs';
import {ProjectTasks} from './project-tasks';
import {startPlainTask} from './start-plain-task';
import {
  assignWorktree,
  defaultGroup,
  openGroupPage,
  selectGroup,
  useGroupPage,
  useWorkspaceGroup,
} from './state';
import {ProjectTickets} from './tickets';
import {useProjectLinear} from './use-project-linear';

interface Props {
  todos: TodosState;
  project: Workspace;
  workspace: AppState;
  create: boolean;
}

export function GroupPage(props: Props): React.ReactNode {
  const group = useWorkspaceGroup(props.project);

  return (
    <Details
      key={JSON.stringify([props.project.id, group.id])}
      {...props}
      group={group}
    />
  );
}

type ProjectScope = 'active' | 'completed' | 'archived';
const projectStatuses = {
  planned: 'Planned',
  in_progress: 'In progress',
  paused: 'Paused',
  completed: 'Completed',
  canceled: 'Canceled',
} as const;

export function ProjectCollection({
  project,
  workspace,
  groups,
  todos,
  onOpen,
}: {
  project: Workspace;
  workspace: AppState;
  groups: WorkspaceGroup[];
  todos: TodosState;
  onOpen: (id: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<ProjectScope>('active');
  const [mode, setMode] = useState<'table' | 'board'>('table');
  const shown = groups.filter(
    g =>
      projectScope(g) === scope &&
      g.name.toLowerCase().includes(search.trim().toLowerCase()),
  );

  const item = (g: WorkspaceGroup) => (
    <ProjectCollectionItem
      key={g.id}
      project={project}
      workspace={workspace}
      group={g}
      mode={mode}
      todos={todos}
      onOpen={onOpen}
    />
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Search projects"
          placeholder="Search projects"
          value={search}
          onChange={e => setSearch(e.target.value)}
          className="max-w-64"
        />
        <div className="flex gap-1" aria-label="Project scope">
          {(['active', 'completed', 'archived'] as const).map(s => (
            <Button
              key={s}
              size="sm"
              variant={scope === s ? 'secondary' : 'ghost'}
              aria-pressed={scope === s}
              onClick={() => setScope(s)}
            >
              {s === 'active'
                ? 'Active'
                : s === 'completed'
                  ? 'Completed'
                  : 'Archived'}
            </Button>
          ))}
        </div>
        <div className="ml-auto flex gap-1" aria-label="View projects">
          {(['table', 'board'] as const).map(m => (
            <Button
              key={m}
              size="sm"
              variant={mode === m ? 'secondary' : 'ghost'}
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
            >
              {m === 'table' ? 'Table' : 'Board'}
            </Button>
          ))}
        </div>
      </div>
      {shown.length === 0 ? (
        <p className="text-muted-ink">No projects found.</p>
      ) : mode === 'table' ? (
        <div className={section}>
          <div className="grid grid-cols-[minmax(0,1fr)_7rem_6rem] gap-3 px-3 py-2 type-caption text-muted-ink">
            <span>Project</span>
            <span>Status</span>
            <span>Progress</span>
          </div>
          {shown.map(item)}
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-4">
          {(Object.keys(projectStatuses) as (keyof typeof projectStatuses)[])
            .filter(
              status =>
                scope === 'archived' ||
                (scope === 'active'
                  ? status !== 'completed' && status !== 'canceled'
                  : status === 'completed' || status === 'canceled'),
            )
            .map(status => (
              <section key={status}>
                <h3 className="mb-2 font-medium">{projectStatuses[status]}</h3>
                <div className="space-y-2">
                  {shown
                    .filter(g => (g.status ?? 'in_progress') === status)
                    .map(item)}
                </div>
              </section>
            ))}
        </div>
      )}
    </div>
  );
}

function ProjectCollectionItem({
  project,
  workspace,
  group,
  mode,
  todos,
  onOpen,
}: {
  project: Workspace;
  workspace: AppState;
  group: WorkspaceGroup;
  mode: 'table' | 'board';
  todos: TodosState;
  onOpen: (id: string) => void;
}) {
  const view = useProjectLinear(project, group, workspace.threads);
  const tasks =
    todos.snapshot?.tasks.filter(t => group.taskIds?.includes(t.id)) ?? [];

  const {done, total} = projectProgress(view.plan?.tickets ?? [], tasks);
  const linked = Boolean(
    group.issueIds.length ||
    group.linearProjectIds.length ||
    group.linearInitiativeIds?.length,
  );

  const pending =
    (linked && !view.plan) ||
    Boolean(group.taskIds?.length && todos.loading && !todos.snapshot);

  return (
    <button
      type="button"
      className={cn(
        row,
        mode === 'table'
          ? 'grid grid-cols-[minmax(0,1fr)_7rem_6rem]'
          : 'flex-col items-start border border-hairline-soft bg-surface-card',
      )}
      onClick={() => onOpen(group.id)}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3">
        {group.icon ? (
          <span aria-hidden="true">{group.icon}</span>
        ) : (
          <Folder size={15} className="shrink-0" />
        )}{' '}
        <span className="truncate">{group.name}</span>
      </span>{' '}
      {mode === 'table' && (
        <span className="type-caption text-muted-ink">
          {projectStatuses[group.status ?? 'in_progress']}
        </span>
      )}{' '}
      <span className="type-caption text-muted-ink">
        {pending ? (
          <>
            <span aria-hidden="true">—</span>
            <span className="sr-only">Progress unavailable</span>
          </>
        ) : (
          <span className="inline-flex items-center gap-1">
            <svg
              width="16"
              height="16"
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
                strokeDasharray={`${total ? (done / total) * 50.265 : 0} 50.265`}
              />
            </svg>
            {done}/{total}
          </span>
        )}
      </span>
    </button>
  );
}

const row =
  'flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left hover:bg-floor-hover';

const section =
  'divide-y divide-hairline-soft rounded-xl border border-hairline-soft';

function failed(err: unknown) {
  showNotice({tone: 'error', title: ipcErrorMessage(err)});
}

// A saved folder (or cached sidebar status) can predate git init. Only a live
// answer for this checkout can enable a direct start.
function useProjectMode(
  project: Workspace,
  workspace: AppState,
  signature: string,
) {
  const candidate = isPlainProject(null, project);
  const home = homePlacement(workspace);
  const sources = JSON.stringify(project.sources);

  // A new checkout needs a fresh answer, even when switching back to one
  // we saw before. Keep the rest of the page (including drafts) mounted.
  const checkout = useMemo(
    () => ({candidate, home, sources}),
    [candidate, home, sources],
  );

  const [result, setResult] = useState<{
    checkout: typeof checkout;
    plain: boolean | null;
  }>();

  const latest = useRef({seq: 0});
  const read = useCallback(async () => {
    if (!checkout.candidate) return false;
    const seq = ++latest.current.seq;

    const status = await host
      .getWorktreeStatus(project.id, checkout.home)
      .catch(error => {
        if (seq === latest.current.seq) failed(error);

        return null;
      });

    if (seq !== latest.current.seq) return null;
    const direct = status ? !status.git : null;
    setResult({checkout, plain: direct});

    return direct;
  }, [checkout, project.id]);

  useLayoutEffect(() => {
    if (!candidate) return;
    const requests = latest.current;

    const refresh = () => {
      setResult(prev => (prev?.plain ? undefined : prev));
      void read();
    };

    void read();
    window.addEventListener('focus', refresh);

    return () => {
      requests.seq++;
      window.removeEventListener('focus', refresh);
    };
  }, [candidate, read, signature]);

  const plain = result?.checkout === checkout ? result.plain : null;

  return {plain: candidate ? plain : false, read};
}

function Details({
  todos,
  project,
  workspace,
  group,
  create,
}: Props & {group: WorkspaceGroup}) {
  const [action, setAction] = useState<'edit' | 'delete'>();
  const [moving, setMoving] = useState(false);
  const [active, setActive] = useState<Worktree>();
  const [issue, setIssue] = useState<LinearIssue | TodoItem>();
  const [notesDraft, setNotesDraft] = useState<{
    base: string;
    value: string;
  } | null>(null);

  const notes =
    notesDraft?.base === group.notes ? notesDraft.value : group.notes;

  const [notesSaved, setNotesSaved] = useState(false);
  const groupPage = useGroupPage(project.id);
  const all = groupPage?.tab === 'All projects';

  const ownThreads = sidebarThreads(workspace.threads, project.id);
  const {visibleWorktrees: trees, visibleThreads} = groupPlaces(
    project,
    ownThreads,
    group,
  );

  const leadThreadId = projectLeadThreadId(project.id, group, visibleThreads);
  const threads = [...visibleThreads].sort(
    (a, b) => Number(b.id === leadThreadId) - Number(a.id === leadThreadId),
  );

  const close = () => openGroupPage(project.id);
  const groups = (project.groups ?? []).filter(g => g.id !== 'default');

  function go(id: string) {
    selectGroup(project.id, id);
    close();
  }

  function newTree() {
    if (!requestNewWorktree(project.id))
      failed(
        'Open the sidebar and select a Git workspace to create a worktree.',
      );
  }

  const worktrees = (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto font-semibold">Worktrees</h3>
        <Button
          size="sm"
          variant="outline"
          disabled={trees.length === project.worktrees.length}
          onClick={() => setMoving(true)}
        >
          Move existing
        </Button>
        <Button size="sm" onClick={newTree}>
          <Plus />
          New worktree
        </Button>
      </div>
      <div className={section}>
        {trees.length === 0 && (
          <p className="p-4 text-muted-ink">
            Create a worktree or move one here from another project.
          </p>
        )}
        {trees.map(tree => {
          const count = threads.filter(t => t.worktreeId === tree.id).length;

          return (
            <button
              key={tree.id}
              className={row}
              onClick={() => setActive(tree)}
            >
              <GitBranch size={15} />
              <span className="flex-1 truncate">{tree.name}</span>
              <span className="type-caption text-muted-ink">
                {count} {count === 1 ? 'thread' : 'threads'}
              </span>
              <ChevronRight size={14} />
            </button>
          );
        })}
      </div>
    </section>
  );

  const linearView = useProjectLinear(project, group, workspace.threads);
  const {plain, read} = useProjectMode(
    project,
    workspace,
    placesSignature(project, ownThreads),
  );

  const git = plain === false;
  // "No project" has no memory of its own, and a workspace with memory off keeps none.
  const hasMemory = group.id !== 'default' && !project.memoryOff;
  // The section shown; what opened the page may ask for one, e.g. a thread's line about what it remembered.
  const [tab, setTab] = useState(
    groupPage?.tab && groupPage.tab !== 'All projects'
      ? groupPage.tab
      : group.id === 'default'
        ? 'Resources'
        : 'Overview',
  );

  const [tabSeq, setTabSeq] = useState(groupPage?.seq);

  if (groupPage?.seq !== tabSeq) {
    setTabSeq(groupPage?.seq);
    if (groupPage?.tab && groupPage.tab !== 'All projects')
      setTab(groupPage.tab);
  }

  const activeTab =
    (tab === 'Memory' && !hasMemory) || (tab === 'Worktrees' && !git)
      ? group.id === 'default'
        ? 'Resources'
        : 'Overview'
      : tab;

  async function startWork(task: LinearIssue | TodoItem) {
    const direct = await read();
    if (direct === null) return;
    if (direct) void startPlainTask(project.id, group.id, task).catch(failed);
    else setIssue(task);
  }

  const tasks = (compact: boolean) => (
    <ProjectTasks
      todos={todos}
      view={linearView}
      project={project}
      group={group}
      compact={compact}
      linkedThreads={
        new Map(
          threads.flatMap(t =>
            t.issue?.id ? [[t.issue.id, t.id] as const] : [],
          ),
        )
      }
      onStart={plain === null ? undefined : startWork}
    />
  );

  return (
    <Page wide className="type-body text-ink">
      <div className="mb-5 flex items-center justify-between gap-2">
        {all ? (
          <Button size="sm" variant="ghost" onClick={close}>
            <ArrowLeft />
            Back to {group.id === 'default' ? defaultGroup.name : group.name}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => openGroupPage(project.id, false, 'All projects')}
          >
            <Folder />
            All projects
          </Button>
        )}
        {all && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => openGroupPage(project.id, true)}
          >
            <Plus />
            New project
          </Button>
        )}
        {!all && group.id !== 'default' && (
          <div className="flex items-center gap-1">
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label="Project actions"
                render={<Button variant="ghost" size="icon-sm" />}
              >
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => setAction('edit')}>
                  <Pencil size={14} />
                  Edit project
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    void navigator.clipboard.writeText(group.id).catch(failed)
                  }
                >
                  <Copy size={14} /> Copy project ID
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setAction('delete')}
                >
                  <Trash2 size={14} />
                  Delete project…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      {all ? (
        <>
          <PageHeader>
            <PageTitle>Projects</PageTitle>
          </PageHeader>
          <ProjectCollection
            project={project}
            workspace={workspace}
            groups={groups}
            todos={todos}
            onOpen={go}
          />
        </>
      ) : (
        <>
          <PageHeader>
            <PageTitle className="min-w-0 wrap-anywhere">
              {group.id === 'default' ? defaultGroup.name : group.name}
            </PageTitle>
            {group.description && (
              <PageDescription className="whitespace-pre-wrap break-words text-muted-ink">
                {group.description}
              </PageDescription>
            )}
          </PageHeader>
          <Tabs
            value={activeTab}
            onValueChange={value => setTab(String(value))}
            className="gap-6"
          >
            <TabsList
              variant="line"
              className="h-auto max-w-full overflow-x-auto pb-1.5"
              aria-label="Project sections"
            >
              {[
                'Overview',
                'Tasks',
                ...(git ? ['Worktrees'] : []),
                'Threads',
                ...(hasMemory ? ['Memory'] : []),
                'Resources',
              ].map(tab => (
                <TabsTrigger value={tab} key={tab}>
                  {tab}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="Overview" keepMounted className="space-y-5">
              <CatchUp
                workspaceId={project.id}
                group={group}
                threads={threads}
                trees={trees}
              />
              {git && <ProjectPRs project={project} workspace={workspace} />}
              <ProjectTickets
                plain={!git}
                onStart={plain === null ? undefined : startWork}
                view={linearView}
                key={JSON.stringify([
                  group.issueIds,
                  group.linearProjectIds,
                  group.linearInitiativeIds,
                  group.notes,
                  group.description,
                ])}
                workspaceId={project.id}
                group={group}
                threads={threads}
              />
              {tasks(true)}
            </TabsContent>
            <TabsContent value="Tasks">{tasks(false)}</TabsContent>
            {git && <TabsContent value="Worktrees">{worktrees}</TabsContent>}
            <TabsContent value="Threads">
              <ThreadRows threads={threads} />
            </TabsContent>
            {hasMemory && (
              <TabsContent value="Memory" className="flex flex-col gap-4">
                <ProjectMemory
                  project={project}
                  group={group}
                  projects={workspace.workspaces}
                  threads={workspace.threads}
                  threadCount={threads.length}
                />
              </TabsContent>
            )}
            <TabsContent value="Resources" className="space-y-3">
              <label htmlFor="group-notes">Project notes</label>
              <Textarea
                id="group-notes"
                maxLength={100000}
                className="mt-2 min-h-44"
                value={notes}
                onChange={e =>
                  setNotesDraft({base: group.notes, value: e.target.value})
                }
                placeholder="Add notes, links, or references…"
              />
              <div className="flex items-center gap-3">
                <Button
                  disabled={notes === group.notes}
                  onClick={() => {
                    setNotesSaved(false);
                    void host
                      .saveWorkspaceGroup(project.id, {...group, notes})
                      .then(() => setNotesSaved(true))
                      .catch(failed);
                  }}
                >
                  Save notes
                </Button>
                {notesSaved && notes === group.notes && (
                  <output className="type-caption text-muted-ink">Saved</output>
                )}
              </div>
            </TabsContent>
          </Tabs>
        </>
      )}
      {action === 'delete' && (
        <DeleteProject
          workspaceId={project.id}
          groupId={group.id}
          onClose={() => setAction(undefined)}
        />
      )}
      {(create || action === 'edit') && (
        <ProjectForm
          editing={action === 'edit' ? group : undefined}
          project={project}
          groups={[defaultGroup, ...groups]}
          onClose={() => {
            if (create) close();
            else setAction(undefined);
          }}
          onCreated={go}
        />
      )}
      {moving && (
        <MoveWorktrees
          project={project}
          group={group}
          trees={project.worktrees.filter(t => !trees.includes(t))}
          onClose={() => setMoving(false)}
        />
      )}
      {active && (
        <Dialog open onOpenChange={() => setActive(undefined)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{active.name}</DialogTitle>
              <DialogDescription>Threads in this worktree</DialogDescription>
            </DialogHeader>
            <ThreadRows
              threads={threads.filter(t => t.worktreeId === active.id)}
            />
            <DialogFooter>
              {group.id !== 'default' && (
                <Button
                  variant="outline"
                  onClick={() =>
                    void assignWorktree(project.id, 'default', active.id)
                      .then(() => setActive(undefined))
                      .catch(failed)
                  }
                >
                  Remove from project
                </Button>
              )}
              <Button
                onClick={() =>
                  void host
                    .newThread(project.id, active.id, active.placement)
                    .catch(() => {})
                }
              >
                New thread
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {git && issue && (
        <StartWork
          project={project}
          group={group}
          issue={issue}
          onClose={() => setIssue(undefined)}
        />
      )}
    </Page>
  );
}

function ThreadRows({threads}: {threads: ThreadSummary[]}) {
  return (
    <div className={section}>
      {!threads.length && <p className="p-4 text-muted-ink">No threads yet.</p>}
      {threads.map(t => (
        <button
          key={t.id}
          className={row}
          onClick={() => void host.openThread(t.id)}
        >
          <MessageSquare size={14} />
          <span className="truncate">{t.title}</span>
        </button>
      ))}
    </div>
  );
}

function ProjectForm({
  editing,
  project,
  groups,
  onClose,
  onCreated,
}: {
  project: Workspace;
  editing?: WorkspaceGroup;
  groups: WorkspaceGroup[];
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [name, setName] = useState(editing?.name ?? '');
  const [description, setDescription] = useState(editing?.description ?? '');
  const [saving, setSaving] = useState(false);
  const duplicate = groups.some(
    g =>
      g.id !== editing?.id &&
      g.name.toLowerCase() === name.trim().toLowerCase(),
  );

  async function save() {
    if (duplicate || !name.trim() || saving) return;
    const id = editing?.id ?? crypto.randomUUID();
    setSaving(true);

    try {
      await host.saveWorkspaceGroup(
        project.id,
        {
          ...(editing ?? defaultGroup),
          id,
          name: name.trim(),
          description: description.trim(),
        },
        editing ? 'edit' : 'create',
      );

      if (editing) onClose();
      else onCreated(id);
    } catch (err) {
      failed(err);
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={next => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{editing ? 'Edit project' : 'New project'}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={e => {
            e.preventDefault();
            void save();
          }}
        >
          <label htmlFor="group-name" className="flex flex-col gap-2">
            Project name
            <Input
              id="group-name"
              autoFocus
              required
              maxLength={200}
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="Review agent improvements"
            />
          </label>
          {duplicate && (
            <p className="text-danger">This project name is already in use.</p>
          )}
          <label htmlFor="group-description" className="flex flex-col gap-2">
            Description (optional)
            <Textarea
              id="group-description"
              maxLength={10000}
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder="What do you want to achieve?"
            />
          </label>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={saving || duplicate || !name.trim()}
            >
              {editing ? 'Save changes' : 'Create project'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MoveWorktrees({
  project,
  group,
  trees,
  onClose,
}: {
  project: Workspace;
  group: WorkspaceGroup;
  trees: Worktree[];
  onClose: () => void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  return (
    <Dialog
      open
      onOpenChange={next => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Move worktrees to {group.name}</DialogTitle>
          <DialogDescription>
            All threads in each selected worktree move with it. Files and
            branches do not change.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-72 overflow-auto">
          {trees.map(t => (
            <label key={t.id} className={row}>
              <input
                type="checkbox"
                checked={ids.includes(t.id)}
                onChange={e =>
                  setIds(
                    e.target.checked
                      ? [...ids, t.id]
                      : ids.filter(id => id !== t.id),
                  )
                }
              />
              <span className="truncate">{t.name}</span>
              <span className="ml-auto truncate text-muted-ink">
                {project.groups?.find(g => g.worktreeIds.includes(t.id))
                  ?.name ?? defaultGroup.name}
              </span>
            </label>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!ids.length || saving}
            onClick={() => {
              setSaving(true);
              void host
                .moveWorktreesToGroup(project.id, group.id, ids)
                .then(onClose)
                .catch((err: unknown) => {
                  setSaving(false);
                  failed(err);
                });
            }}
          >
            Move to project
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StartWork({
  project,
  group,
  issue,
  onClose,
}: {
  project: Workspace;
  group: WorkspaceGroup;
  issue: LinearIssue | TodoItem;
  onClose: () => void;
}) {
  const [branch, setBranch] = useState(() =>
    'source' in issue
      ? 'boxy/' +
        (issue.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 60)
          .replace(/^-|-$/g, '') || 'task')
      : 'boxy/' + issue.id.toLowerCase(),
  );

  const [busy, setBusy] = useState(false);

  async function start() {
    setBusy(true);
    let created = false;

    try {
      await host.startProjectTask(
        project.id,
        group.id,
        'source' in issue ? issue.id : {issueId: issue.id},
        branch.trim(),
        issue.title,
      );

      created = true;
    } catch (err) {
      failed(err);
    } finally {
      setBusy(false);
      if (created) onClose();
    }
  }

  return (
    <Dialog
      open
      onOpenChange={next => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Start work</DialogTitle>
          <DialogDescription>
            {'source' in issue ? issue.title : issue.id + ' · ' + issue.title}
          </DialogDescription>
        </DialogHeader>
        <label htmlFor="group-branch">
          New branch from the current checkout
          <Input
            id="group-branch"
            value={branch}
            onChange={e => setBranch(e.target.value)}
          />
        </label>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!branch.trim() || busy}
            onClick={() => void start()}
          >
            Create worktree and thread
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
