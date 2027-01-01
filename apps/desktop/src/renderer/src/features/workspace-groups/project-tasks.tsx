import type {TodoItem} from '@n8n-werk/protocol/host-api/todos';
import type {
  LinearIssue,
  ProjectTicket,
  Workspace,
  WorkspaceGroup,
} from '@n8n-werk/protocol/host-api/types';
import {
  Check,
  RefreshCw,
  ChevronDown,
  Ellipsis,
  Link2,
  SquareCheck,
  Search,
  Settings2,
  Unlink,
} from 'lucide-react';
import {type ReactNode, useState} from 'react';

import {SourceIcon} from '@/components/source-icons';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {statusKind} from '@/features/issues/issue-link';
import type {TodosState} from '@/features/todos';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';
import {viewState} from '@/lib/view-state';

import {type LinearData, type Link} from './linear-data';
import {LinkDrawer, ProjectMark} from './linear-drawer';
import {currentIssueId} from './linear-links';
import {TaskActions} from './task-actions';
import {TicketRow, TaskRow} from './tickets';
import type {LinearView} from './use-project-linear';

interface ProjectTasksProps {
  todos: TodosState;
  view: LinearView;
  project: Workspace;
  group: WorkspaceGroup;
  compact: boolean;
  linkedThreads: Map<string, string>;
  onStart?: (issue: LinearIssue | TodoItem) => void;
}

const DIRECT = 'direct';

function removedCount(
  group: WorkspaceGroup,
  data: LinearData | undefined,
  remove?: Link,
) {
  if (!remove || !data) return;
  const isProject = remove.field === 'linearProjectIds';
  const isInitiative = remove.field === 'linearInitiativeIds';
  const remainingProjectIds = new Set([
    ...group.linearProjectIds.filter(id => !isProject || id !== remove.id),
    ...(data.initiatives ?? [])
      .filter(i => !isInitiative || i.id !== remove.id)
      .flatMap(i => i.projectIds ?? []),
  ]);

  const remaining = new Set([
    ...group.issueIds
      .filter(id => isProject || isInitiative || id !== remove.id)
      .map(id => currentIssueId(data, id)),
    ...data.projects
      .filter(p => remainingProjectIds.has(p.id))
      .flatMap(p => p.issueIds ?? []),
  ]);

  return data.issues.filter(t => !remaining.has(t.id)).length;
}

function AutoStatus({
  project,
  group,
}: Pick<ProjectTasksProps, 'project' | 'group'>) {
  return (
    <div className="flex items-start gap-3 rounded-md border border-hairline-soft px-3 py-2.5">
      <Switch
        className="mt-0.5"
        aria-label="Automatically update Linear ticket status"
        checked={group.autoLinearStatus !== false}
        onCheckedChange={autoLinearStatus =>
          void host
            .saveWorkspaceGroup(project.id, {...group, autoLinearStatus})
            .catch((err: unknown) =>
              showNotice({tone: 'error', title: ipcErrorMessage(err)}),
            )
        }
      />
      <span className="min-w-0">
        <span className="block font-medium">
          Automatically update Linear ticket status
        </span>
        <span className="block type-caption text-muted-ink">
          Moves a ticket to In Progress when an agent starts work on it, to In
          Review when its pull request opens, and to Done when its pull request
          is merged. Stopping an agent does not move the ticket back.
        </span>
      </span>
    </div>
  );
}

export function ProjectTasks(props: ProjectTasksProps): ReactNode {
  const {project, group, compact} = props;
  const [drawer, setDrawer] = useState<'All'>();
  const [remove, setRemove] = useState<
    Link | {field: 'taskIds'; id: string; label: string}
  >();

  const [version, reset] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const initiatives = group.linearInitiativeIds?.length ?? 0;
  const projects = group.linearProjectIds.length;
  const direct = group.issueIds.length;
  const linked = initiatives + projects + direct > 0;
  const data = props.view.links;

  const isDisconnect =
    remove?.field === 'linearProjectIds' ||
    remove?.field === 'linearInitiativeIds';

  const lost = removedCount(
    group,
    data,
    remove?.field === 'taskIds' ? undefined : remove,
  );

  function ask(link: NonNullable<typeof remove>) {
    setError('');
    setRemove(link);
  }

  async function unlink() {
    if (!remove) return;
    setSaving(true);

    try {
      await host.saveWorkspaceGroup(project.id, {
        ...group,
        [remove.field]: (group[remove.field] ?? []).filter(
          id => id !== remove.id,
        ),
      });

      setRemove(undefined);
      setDrawer(undefined);
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  if (compact && linked && !group.taskIds?.length) return null;

  return (
    <section className="space-y-4 type-small text-ink">
      <TaskContent
        {...props}
        version={version}
        onAdded={() => reset(v => v + 1)}
        ask={ask}
        browse={() => setDrawer('All')}
        linked={linked}
      />
      {drawer && (
        <LinkDrawer
          workspaceId={project.id}
          group={group}
          linked={data}
          initial={drawer}
          ask={ask}
          close={() => setDrawer(undefined)}
        />
      )}
      {remove && (
        <Dialog
          open
          onOpenChange={v => {
            if (!v && !saving) setRemove(undefined);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {isDisconnect ? 'Disconnect' : 'Unlink'} {remove.label}?
              </DialogTitle>
              <DialogDescription>
                {lost !== undefined && (
                  <>
                    {lost === 0
                      ? 'Other links keep these tickets visible.'
                      : lost +
                        ' ' +
                        (lost === 1 ? 'ticket will' : 'tickets will') +
                        ' leave this list.'}{' '}
                  </>
                )}
                The original tasks, worktrees and threads stay unchanged.
              </DialogDescription>
            </DialogHeader>
            {error && (
              <p role="alert" className="text-danger">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button
                variant="outline"
                disabled={saving}
                onClick={() => setRemove(undefined)}
              >
                Cancel
              </Button>
              <Button disabled={saving} onClick={() => void unlink()}>
                {isDisconnect ? 'Disconnect' : 'Unlink'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

function Actions({link, ask}: {link: Link; ask: (link: Link) => void}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={'Actions for ' + link.label}
        render={<Button variant="ghost" size="icon-xs" />}
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => ask(link)}>
          <Unlink size={14} />
          {link.field === 'issueIds'
            ? 'Unlink ticket'
            : link.field === 'linearInitiativeIds'
              ? 'Disconnect initiative'
              : 'Disconnect project'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function taskState(t: TodoItem): ProjectTicket['state'] {
  if (t.completed || t.dismissed) return 'done';
  if (t.remoteStatus?.type === 'canceled') return 'canceled';

  return t.linkedThreadId ? 'active' : 'ready';
}

function Summary({
  tasks,
  tickets,
}: {
  tasks: TodoItem[];
  tickets: ProjectTicket[];
}) {
  const states = [...tasks.map(taskState), ...tickets.map(t => t.state)];

  return (
    <p className="type-caption text-muted-ink mt-1">
      {Object.entries({
        ready: 'ready',
        active: 'in progress',
        blocked: 'blocked',
        done: 'done',
        unknown: 'unverified',
        canceled: 'canceled',
      })
        .flatMap(([k, label]) => {
          const count = states.filter(s => s === k).length;

          return count ? [count + ' ' + label] : [];
        })
        .join(' · ')}
    </p>
  );
}

type SourceProps = ProjectTasksProps & {
  data?: LinearData;
  tasks: TodoItem[];
  ask: (link: Link | {field: 'taskIds'; id: string; label: string}) => void;
};
interface Source {
  id: string;
  name: string;
  icon: ReactNode;
  action?: ReactNode;
  rows: {id: string; search: string; done: boolean; row: ReactNode}[];
}

function sourcesFor({
  data,
  todos,
  tasks,
  group,
  view,
  linkedThreads,
  onStart,
  ask,
}: SourceProps): Source[] {
  const sources: Source[] = [];

  for (const src of todos.snapshot?.sources ?? []) {
    const items = tasks.filter(t => t.source === src.id);
    if (!items.length) continue;
    const name = src.id === 'local' ? 'Boxy / Local tasks' : src.label;
    sources.push({
      id: src.id,
      name,
      icon: <SourceIcon source={src.id} size={15} />,
      rows: items.map(t => ({
        id: t.id,
        search: [t.title, t.key, t.id, t.source].join(' '),
        done: taskState(t) === 'done',
        row: (
          <TaskRow
            title={t.title}
            source={name}
            label={t.key ?? (src.id === 'local' ? 'Local' : src.label)}
            url={t.url}
            state={taskState(t)}
            thread={t.linkedThreadId ?? undefined}
            onStart={onStart && (() => onStart(t))}
          >
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={'Unlink ' + t.title}
              onClick={() => ask({field: 'taskIds', id: t.id, label: t.title})}
            >
              <Unlink size={13} />
            </Button>
          </TaskRow>
        ),
      })),
    });
  }

  if (!data) return sources;
  const tickets = new Map(view.plan?.tickets.map(t => [t.issue.id, t]));
  const lookup = new Map(data.issues.map(i => [i.id, i]));
  const stored = new Map(
    group.issueIds.map(id => [currentIssueId(data, id), id]),
  );

  const projects = [...data.projects];
  if (stored.size)
    projects.push({
      id: DIRECT,
      name: 'Linked directly',
      summary: '',
      issueIds: [...stored.keys()],
    });

  for (const p of projects) {
    const manual = p.id === DIRECT;
    const directProject = group.linearProjectIds.includes(p.id);
    const parentInitiative =
      !manual && p.initiativeId
        ? data.initiatives?.find(i => i.id === p.initiativeId)
        : undefined;

    const name = parentInitiative
      ? `Linear / ${parentInitiative.name} / ${p.name}`
      : 'Linear / ' + p.name;

    sources.push({
      id: 'linear:' + p.id,
      name,
      icon: manual ? <Link2 size={15} /> : <ProjectMark id={p.id} />,
      action:
        !manual && directProject ? (
          <Actions
            link={{id: p.id, label: p.name, field: 'linearProjectIds'}}
            ask={ask}
          />
        ) : parentInitiative ? (
          <Actions
            link={{
              id: parentInitiative.id,
              label: parentInitiative.name,
              field: 'linearInitiativeIds',
            }}
            ask={ask}
          />
        ) : undefined,
      rows: (p.issueIds ?? []).flatMap(id => {
        const issue = lookup.get(id);
        if (!issue) return [];

        return [
          {
            id,
            search: id + ' ' + issue.title,
            done: statusKind(issue.status) === 'done',
            row: (
              <TicketRow
                issue={issue}
                thread={linkedThreads.get(id)}
                ticket={tickets.get(id)}
                onStart={onStart}
              >
                {manual && (
                  <Actions
                    link={{
                      field: 'issueIds',
                      id: stored.get(id) ?? id,
                      label: id,
                    }}
                    ask={ask}
                  />
                )}
              </TicketRow>
            ),
          },
        ];
      }),
    });
  }

  return sources;
}

function SourceList(props: SourceProps) {
  const {project, group, compact} = props;
  const sources = sourcesFor(props);
  const key = 'tasks.' + project.id + '.' + group.id;
  const ids = sources.map(s => s.id);
  const [closed, setClosed] = useState<string[]>(() => {
    const saved = viewState.get(key);

    return Array.isArray(saved)
      ? saved.filter((v): v is string => typeof v === 'string')
      : [];
  });

  const [query, setQuery] = useState(''),
    [hide, setHide] = useState(false);

  const [folded, setFolded] = useState<string[]>([]);
  const q = query.trim().toLowerCase();
  const visible = sources
    .map(s => ({
      ...s,
      items: s.rows.filter(
        t =>
          (!hide || !t.done) &&
          (s.name + ' ' + t.search).toLowerCase().includes(q),
      ),
    }))
    .filter(s => s.items.length || (!q && !hide));

  const hidden = q ? folded : closed;
  const allOpen = visible.every(s => !hidden.includes(s.id));

  function fold(next: string[]) {
    if (q) setFolded(next);
    else {
      setClosed(next);
      viewState.set(key, next);
    }
  }

  return (
    <div className="space-y-4">
      {!compact && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-44 flex-1">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-ink"
              size={15}
            />
            <Input
              type="search"
              aria-label="Search tasks or IDs"
              value={query}
              onChange={e => {
                setQuery(e.target.value);
                setFolded([]);
              }}
              className="pl-8"
              placeholder="Search tasks or IDs"
            />
          </div>
          <Button
            size="sm"
            variant={hide ? 'secondary' : 'ghost'}
            aria-pressed={hide}
            onClick={() => setHide(!hide)}
          >
            {hide && <Check />}Hide completed
          </Button>
          <Button
            size="sm"
            disabled={!visible.length}
            variant="ghost"
            onClick={() => fold(allOpen ? ids : [])}
          >
            {allOpen ? 'Collapse all' : 'Expand all'}
          </Button>
        </div>
      )}
      {!visible.length && !!sources.length && (
        <p className="text-muted-ink">No matching tasks.</p>
      )}
      {visible.map(s => {
        const open = !hidden.includes(s.id);

        return (
          <section key={s.id}>
            <div className="flex items-center gap-2 border-b border-hairline-soft">
              <button
                aria-expanded={open}
                onClick={() =>
                  fold(
                    open ? [...hidden, s.id] : hidden.filter(id => id !== s.id),
                  )
                }
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 py-2 text-left font-medium transition-colors hover:bg-floor-hover"
              >
                <ChevronDown
                  size={14}
                  className={
                    open
                      ? 'shrink-0 transition-transform'
                      : 'shrink-0 -rotate-90 transition-transform'
                  }
                />
                {s.icon}
                <span className="truncate">{s.name}</span>
                <span className="ml-auto shrink-0 tabular-nums text-muted-ink type-caption">
                  {s.rows.filter(t => t.done).length} of {s.rows.length} done
                </span>
              </button>
              {s.action}
            </div>
            {open && (
              <div className="divide-y divide-hairline-soft">
                {s.items.map(t => (
                  <div key={t.id}>{t.row}</div>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function TaskContent(
  props: ProjectTasksProps & {
    version: number;
    linked: boolean;
    ask: SourceProps['ask'];
    browse: () => void;
    onAdded: () => void;
  },
) {
  const {project, group, compact, version, linked, browse, onAdded, ask} =
    props;

  const {links: data, checking, warning, error: loadError} = props.view;
  const snapshot = props.todos.snapshot;
  const tasks =
    snapshot?.tasks.filter(t => group.taskIds?.includes(t.id)) ?? [];

  const missing = snapshot
    ? (group.taskIds?.filter(id => !tasks.some(t => t.id === id)) ?? [])
    : [];

  const count = tasks.length + (data?.issues.length ?? 0);
  const empty = !linked && !group.taskIds?.length;
  const actions = (
    <div className="flex items-center gap-2">
      <TaskActions
        workspaceId={project.id}
        group={group}
        todos={props.todos}
        data={data}
        browse={browse}
        onAdded={onAdded}
      />
    </div>
  );

  return (
    <>
      {empty ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-hairline-soft px-6 py-10">
          <SquareCheck size={24} className="text-muted-ink" />
          <h3 className="font-semibold">Add your first task</h3>
          <p className="text-muted-ink text-center max-w-sm">
            Create a task in Boxy or link one from your task list. No external
            account required.
          </p>
          {actions}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-medium">
                {compact && linked ? 'Other tasks' : 'Project tasks'}{' '}
                <span className="ml-1 text-muted-ink">
                  {compact ? tasks.length : count}
                </span>
              </h3>
              <Summary
                tasks={tasks}
                tickets={compact ? [] : (props.view.plan?.tickets ?? [])}
              />
            </div>
            {actions}
          </div>
          {!compact && (
            <>
              {checking && !data && <output>Loading Linear…</output>}
              {warning && (
                <output className="text-warning-ink">{warning}</output>
              )}
              {loadError && (
                <p role="alert" className="text-danger">
                  {loadError}
                </p>
              )}
            </>
          )}
          <SourceList
            key={version}
            {...props}
            data={compact ? undefined : data}
            tasks={tasks}
            ask={ask}
          />
          {missing.map(id => (
            <div key={id} className="flex gap-2 text-muted-ink">
              <span className="truncate">Task unavailable · {id}</span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => ask({field: 'taskIds', id, label: id})}
              >
                Unlink
              </Button>
            </div>
          ))}
        </>
      )}
      {!compact && linked && <LinearSettings {...props} browse={browse} />}
      {!compact && linked && <AutoStatus project={project} group={group} />}
    </>
  );
}

function LinearSettings({
  view: {checking, refresh},
  browse,
}: ProjectTasksProps & {browse: () => void}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Button size="xs" variant="ghost" onClick={browse}>
          <Settings2 />
          Manage Linear links
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Refresh Linear"
          disabled={checking}
          onClick={refresh}
        >
          <RefreshCw className={checking ? 'animate-spin' : undefined} />
        </Button>
      </div>
    </div>
  );
}
