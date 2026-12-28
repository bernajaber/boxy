import type {TodoItem, TodoSourceId} from '@n8n-werk/protocol/host-api/todos';
import type {LinearIssue} from '@n8n-werk/protocol/host-api/types';
import {CheckIcon, SearchIcon, XIcon} from 'lucide-react';
import {type FormEvent, useEffect, useMemo, useState} from 'react';

import {SourceIcon} from '@/components/source-icons';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from '@/components/ui/dialog';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {cn} from '@/lib/utils';

import {StatusIcon} from './linear';

const ISSUE_REF_RE =
  /^(?:[a-z][a-z0-9]*-\d+|th_[a-z0-9]{6,}|(?:https?:\/\/)?linear\.app\/[^/\s]+\/issue\/[a-z][a-z0-9]*-\d+(?:[/?#]\S*)?|(?:https?:\/\/)?app\.plain\.com\/(?:workspace\/[^/\s]+\/)?thread\/[a-z0-9_-]+(?:[/?#]\S*)?)$/i;

/**
 * Searchable issue picker: lists assigned & recent issues from the connected tracker, filters live, and also accepts
 * a pasted issue ID or URL. Only Loop's link changes, never the issue in the tracker.
 */
export function IssueLinkDialog({
  threadId,
  current,
  open,
  onOpenChange,
}: {
  threadId: string;
  /** The issue it's linked to now, when changing it. */
  current?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  const [recent, setRecent] = useState<LinearIssue[] | null>(null);
  const [todos, setTodos] = useState<TodoItem[] | null>(null);
  const [remote, setRemote] = useState<{
    query: string;
    items: LinearIssue[];
  } | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const close = () => {
    setQuery('');
    setRemote(null);
    setError(null);
    onOpenChange(false);
  };

  useEffect(() => {
    if (!open) return;
    let live = true;
    host
      .listRecentIssues()
      .then(list => {
        if (live) setRecent(list);
      })
      .catch(() => {
        if (live) setRecent([]);
      });

    host
      .todosSnapshot()
      .then(snap => {
        if (live)
          setTodos(
            snap.tasks.filter(
              t => t.source !== 'linear' && !t.completed && !t.dismissed,
            ),
          );
      })
      .catch(() => {
        if (live) setTodos([]);
      });

    return () => {
      live = false;
    };
  }, [open]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!open || !trimmed || ISSUE_REF_RE.test(trimmed)) return;

    let live = true;
    const timer = setTimeout(() => {
      host
        .listRecentIssues(trimmed)
        .then(list => {
          if (live) setRemote({query: trimmed, items: list});
        })
        .catch(() => {
          if (live) setRemote(null);
        });
    }, 220);

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, query]);

  const loading = open && recent === null && todos === null;

  const items = useMemo(() => {
    const trimmed = query.trim();
    const lower = trimmed.toLowerCase();
    const activeRemote =
      remote && remote.query === trimmed ? remote.items : null;

    const base = activeRemote ?? recent ?? [];
    if (!lower) return base;
    if (activeRemote) return activeRemote;

    return base.filter(
      item =>
        item.id.toLowerCase().includes(lower) ||
        item.title.toLowerCase().includes(lower),
    );
  }, [query, recent, remote]);

  const trimmed = query.trim();
  const isDirectRef = ISSUE_REF_RE.test(trimmed);

  const filteredTodos = useMemo(() => {
    const list = todos ?? [];
    const lower = query.trim().toLowerCase();
    if (!lower) return list.slice(0, 12);

    return list
      .filter(
        t =>
          t.title.toLowerCase().includes(lower) ||
          t.id.toLowerCase().includes(lower) ||
          (t.key && t.key.toLowerCase().includes(lower)) ||
          t.source.toLowerCase().includes(lower),
      )
      .slice(0, 12);
  }, [query, todos]);

  const linkRef = (ref: string, source?: TodoSourceId, key?: string) => {
    const text = ref.trim();
    if (!text || saving) return;
    setSaving(true);
    setError(null);
    host
      .linkThreadTask(threadId, {
        ref: text,
        ...(source ? {source} : {}),
        ...(key ? {key} : {}),
      })
      .then(close)
      .catch((err: unknown) => setError(ipcErrorMessage(err)))
      .finally(() => setSaving(false));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();

    if (isDirectRef) {
      linkRef(trimmed);

      return;
    }

    // Match the visual display order: non-Linear tasks first, then Linear issues.
    if (filteredTodos[0]) {
      linkRef(
        filteredTodos[0].id,
        filteredTodos[0].source,
        filteredTodos[0].key,
      );

      return;
    }

    if (items[0]) {
      linkRef(items[0].id, 'linear', items[0].id);

      return;
    }

    if (trimmed) linkRef(trimmed);
  };

  return (
    <Dialog open={open} onOpenChange={next => !next && close()}>
      <DialogContent
        showCloseButton={false}
        className="gap-0 overflow-hidden p-0 sm:max-w-[380px]"
      >
        <DialogTitle className="sr-only">Link task</DialogTitle>
        <form onSubmit={submit} className="flex flex-col">
          <div className="flex items-center gap-2 border-b border-hairline-soft py-2 pr-2 pl-3">
            <SearchIcon size={13} className="shrink-0 text-muted-soft" />
            <input
              dir="auto"
              autoFocus
              aria-label="Search tasks or paste ID or URL"
              placeholder="Search tasks, or paste Linear / Plain URL…"
              value={query}
              spellCheck={false}
              onChange={e => {
                setQuery(e.target.value);
                if (error) setError(null);
              }}
              className="min-w-0 flex-1 bg-transparent text-[12px] leading-4 text-ink placeholder:text-muted-soft focus:outline-none"
            />
            <DialogClose
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0 text-muted-ink hover:text-ink"
                />
              }
            >
              <XIcon size={13} />
              <span className="sr-only">Close</span>
            </DialogClose>
          </div>

          <div className="max-h-64 overflow-y-auto px-2 py-1.5">
            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-muted-soft">
              {trimmed ? 'Results' : 'Assigned & recent'}
            </div>

            {isDirectRef &&
              !items.some(i => i.id.toLowerCase() === trimmed.toLowerCase()) &&
              !filteredTodos.some(
                t =>
                  t.id.toLowerCase() === trimmed.toLowerCase() ||
                  t.key?.toLowerCase() === trimmed.toLowerCase(),
              ) && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => linkRef(trimmed)}
                  className="mb-0.5 flex w-full cursor-pointer items-center gap-2 rounded-(--radius-control) bg-floor-hover px-2 py-1.5 text-left text-[12px] text-ink transition-colors hover:bg-selected"
                >
                  <span className="text-muted-soft">Link directly:</span>
                  <span className="truncate font-mono font-medium">
                    {trimmed}
                  </span>
                </button>
              )}

            {filteredTodos.length > 0 && (
              <div className="mb-1.5 flex flex-col gap-0.5">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-muted-soft">
                  Tasks & Plain
                </div>
                {filteredTodos.map(t => (
                  <button
                    key={t.id}
                    type="button"
                    disabled={saving}
                    onClick={() => linkRef(t.id, t.source, t.key)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-(--radius-control) px-2 py-1.5 text-left text-ink transition-colors hover:bg-floor-hover"
                  >
                    <SourceIcon
                      source={t.source}
                      size={13}
                      className="shrink-0"
                    />
                    {t.key && (
                      <span className="shrink-0 font-mono text-[11px] text-muted-soft">
                        {t.key}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-[12px]">
                      {t.title}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {items.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {items.map(item => {
                  const isCurrent = current === item.id;

                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={saving}
                      onClick={() => linkRef(item.id, 'linear', item.id)}
                      className={cn(
                        'flex w-full cursor-pointer items-center gap-2 rounded-(--radius-control) px-2 py-1.5 text-left transition-colors',
                        isCurrent
                          ? 'bg-selected text-ink'
                          : 'text-ink hover:bg-floor-hover',
                      )}
                    >
                      <StatusIcon status={item.status} size={13} />
                      <span className="shrink-0 font-mono text-[11px] text-muted-soft">
                        {item.id}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[12px]">
                        {item.title}
                      </span>
                      {isCurrent && (
                        <CheckIcon size={13} className="shrink-0 text-ink" />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : filteredTodos.length === 0 && !isDirectRef ? (
              <div className="px-2 py-4 text-center type-caption text-muted-soft">
                {loading
                  ? 'Loading tasks…'
                  : 'No matching tasks. Paste a task ID or URL to link directly.'}
              </div>
            ) : null}

            {error && (
              <p className="px-2 pt-1.5 type-caption text-danger" role="alert">
                {error}
              </p>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-hairline-soft px-3 py-2 text-[11px] text-muted-soft">
            <span>Only updates Boxy&apos;s link</span>
            <span className="font-mono">↵ Link</span>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
