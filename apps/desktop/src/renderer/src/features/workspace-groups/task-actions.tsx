import type {TodoItem} from '@n8n-werk/protocol/host-api/todos';
import type {WorkspaceGroup} from '@n8n-werk/protocol/host-api/types';
import {Link2, Plus} from 'lucide-react';
import {useState, type ReactNode} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {Textarea} from '@/components/ui/textarea';
import {useFeatureFlags} from '@/features/feature-flags';
import type {TodosState} from '@/features/todos';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

import type {LinearData} from './linear-data';
import {currentIssueId, linearTaskKey} from './linear-links';
import {TaskDrawer} from './task-drawer';

interface Props {
  todos: TodosState;
  workspaceId: string;
  group: WorkspaceGroup;
  data?: LinearData;
  browse: () => void;
  onAdded: () => void;
}

export function TaskActions({
  todos,
  workspaceId,
  group,
  data,
  browse,
  onAdded,
}: Props): ReactNode {
  const flags = useFeatureFlags();
  const [modal, open] = useState<'link' | 'new'>();
  const {snapshot} = todos;

  function close() {
    open(undefined);
  }

  async function link(items: TodoItem[]) {
    const issueIds = new Set(group.issueIds),
      taskIds = new Set(group.taskIds);

    for (const item of items) {
      if (item.source === 'linear') {
        const key = linearTaskKey(item);
        if (!key)
          throw new Error(
            'This Linear task has no ticket identifier. Refresh Tasks and try again.',
          );
        issueIds.add(key);
      } else taskIds.add(item.id);
    }

    await host.saveWorkspaceGroup(workspaceId, {
      ...group,
      taskIds: [...taskIds],
      issueIds: [...issueIds],
    });

    onAdded();
  }

  if (!flags.enabled('todos'))
    return (
      <>
        <Button size="sm" variant="outline" onClick={browse}>
          Link from Linear
        </Button>
        <Button size="sm" onClick={() => flags.set('todos', true)}>
          Enable Tasks
        </Button>
      </>
    );
  if (!snapshot)
    return (
      <span className="text-muted-ink">{todos.error || 'Loading tasks…'}</span>
    );
  const issues = new Set([
    ...group.issueIds.map(id => currentIssueId(data, id)),
    ...(data?.issues.map(i => i.id) ?? []),
  ]);

  const linked = new Set(group.taskIds);
  for (const t of snapshot.tasks)
    if (t.source === 'linear' && issues.has(linearTaskKey(t) ?? ''))
      linked.add(t.id);

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => open('link')}>
        <Link2 />
        Link tasks
      </Button>
      <Button size="sm" onClick={() => open('new')}>
        <Plus />
        New task
      </Button>
      {modal === 'link' && (
        <TaskDrawer
          name={group.name}
          snapshot={snapshot}
          linked={linked}
          onLink={link}
          close={close}
          onLinear={() => {
            close();
            browse();
          }}
        />
      )}
      {modal === 'new' && (
        <NewTask {...{workspaceId, group, todos, link, close}} />
      )}
    </>
  );
}

function NewTask({
  workspaceId,
  group,
  todos,
  link,
  close,
}: Pick<Props, 'workspaceId' | 'group' | 'todos'> & {
  link: (items: TodoItem[]) => Promise<void>;
  close: () => void;
}) {
  const [title, T] = useState(''),
    [notes, N] = useState(''),
    [error, E] = useState('');

  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<TodoItem>();

  async function save() {
    setBusy(true);
    let task = created;

    try {
      task ??= await todos.create({source: 'local', workspaceId, title, notes});
      setCreated(task);
      await link([task]);
      close();
    } catch (err) {
      E(
        (task ? 'Task saved in Boxy but not linked. ' : '') +
          ipcErrorMessage(err),
      );

      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={o => {
        if (!o && !busy) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New task</DialogTitle>
          <DialogDescription>Boxy · {group.name}</DialogDescription>
        </DialogHeader>
        <Input
          autoFocus
          aria-label="Task title"
          placeholder="Task title"
          value={title}
          maxLength={1000}
          disabled={busy || !!created}
          onChange={e => T(e.target.value)}
        />
        <Textarea
          aria-label="Description"
          placeholder="Description (optional)"
          value={notes}
          maxLength={20000}
          disabled={busy || !!created}
          onChange={e => N(e.target.value)}
        />
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button disabled={busy || !title.trim()} onClick={() => void save()}>
            {created ? 'Retry link' : 'Create task'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
