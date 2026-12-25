import type {
  TodoItem,
  TodoSourceId,
  TodosSnapshot,
} from '@n8n-werk/protocol/host-api/todos';
import {Check} from 'lucide-react';
import {useState, type ReactNode} from 'react';

import {SourceIcon} from '@/components/source-icons';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {ipcErrorMessage} from '@/lib/ipc-error';

import {linearTaskKey} from './linear-links';

interface Props {
  name: string;
  snapshot: TodosSnapshot;
  linked: Set<string>;
  onLink: (tasks: TodoItem[]) => Promise<void>;
  onLinear: () => void;
  close: () => void;
}

export function TaskDrawer({
  name,
  snapshot,
  linked,
  onLink,
  onLinear,
  close,
}: Props): ReactNode {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<TodoSourceId | 'all'>('all');
  const [picked, setPicked] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const sources = snapshot.sources.filter(
    s => s.id === 'local' || (s.connected && s.config.enabled),
  );

  const active = sources.some(s => s.id === filter) ? filter : 'all';
  const tasks = snapshot.tasks.filter(
    t => !t.dismissed && sources.some(s => s.id === t.source),
  );

  const selected = tasks.filter(
    t => picked.includes(t.id) && !linked.has(t.id),
  );

  const search = query.trim().toLowerCase();
  const results = tasks.filter(
    t =>
      (active === 'all' || t.source === active) &&
      [t.title, t.key, t.id, t.externalId, t.source]
        .join(' ')
        .toLowerCase()
        .includes(search),
  );

  function toggle(id: string) {
    setPicked(ids =>
      ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id],
    );
  }

  async function save() {
    setSaving(true);
    setError('');

    try {
      await onLink(selected);
      close();
    } catch (err) {
      setError(ipcErrorMessage(err));
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open && !saving) close();
      }}
    >
      <DialogContent
        flush
        className="top-0 right-0 left-auto flex h-dvh max-h-dvh w-full max-w-full translate-x-0 translate-y-0 flex-col rounded-none sm:max-w-[485px] wco:top-10 wco:h-[calc(100dvh-2.5rem)] wco:max-h-[calc(100dvh-2.5rem)]"
        overlayClassName="bg-black/30"
      >
        <DialogHeader className="px-6 pt-6 pb-4">
          <DialogTitle>Link tasks</DialogTitle>
          <DialogDescription>Choose tasks to add to {name}.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 px-6 pb-3">
          <Input
            autoFocus
            type="search"
            aria-label="Search by title or ID"
            placeholder="Search by title or ID"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          {sources.length > 1 && (
            <div className="flex flex-wrap gap-1">
              {[{id: 'all' as const, label: 'All'}, ...sources].map(
                ({id, label}) => (
                  <Button
                    key={id}
                    size="xs"
                    aria-pressed={active === id}
                    variant={active === id ? 'outline' : 'ghost'}
                    onClick={() => setFilter(id)}
                  >
                    {label}
                  </Button>
                ),
              )}
            </div>
          )}
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-ink"
            disabled={saving}
            onClick={onLinear}
          >
            <SourceIcon source="linear" size={13} />
            Browse Linear projects and tickets
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-6 type-small">
          {sources.map(({id, label}) => {
            const rows = results
              .filter(t => t.source === id)
              .sort(
                (a, b) => Number(linked.has(a.id)) - Number(linked.has(b.id)),
              );

            if (!rows.length) return null;

            return (
              <div key={id} className="mb-4">
                <div className="flex items-center gap-2 py-2 font-medium text-muted-ink">
                  <SourceIcon source={id} size={15} />
                  {label}
                </div>
                {rows.map(task => {
                  const already = linked.has(task.id);
                  const key = id === 'linear' ? linearTaskKey(task) : task.key;
                  const fallback = id === 'local' ? 'Local' : label;
                  const checked = already || picked.includes(task.id);

                  return (
                    <button
                      key={task.id}
                      disabled={already || saving}
                      aria-pressed={checked}
                      onClick={() => toggle(task.id)}
                      className="flex w-full items-center gap-3 border-b border-hairline-soft px-1 py-3 text-left enabled:hover:bg-floor-hover disabled:opacity-50"
                    >
                      <span className="flex size-4 shrink-0 items-center justify-center rounded border border-hairline">
                        {checked && <Check size={13} />}
                      </span>
                      <span className="min-w-0 flex-1 break-words">
                        {task.title}
                      </span>
                      <span className="type-caption text-muted-ink">
                        {already ? 'Linked' : (key ?? fallback)}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })}
          {!results.length && <p>No matching tasks.</p>}
        </div>
        {error && (
          <p role="alert" className="px-6 type-small text-danger">
            {error}
          </p>
        )}
        <div className="flex items-center gap-2 border-t border-hairline-soft p-5">
          <span className="mr-auto type-caption text-muted-ink">
            {selected.length} selected
          </span>
          <Button variant="ghost" disabled={saving} onClick={close}>
            Cancel
          </Button>
          <Button disabled={saving || !selected.length} onClick={save}>
            Link {selected.length || ''}{' '}
            {selected.length === 1 ? 'task' : 'tasks'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
