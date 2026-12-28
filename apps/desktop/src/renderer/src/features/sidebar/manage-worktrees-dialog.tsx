import type {
  BranchPr,
  OutsideWorktree,
  Placement,
  Workspace,
  ThreadSummary,
  Worktree,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';
import {
  EyeIcon,
  EyeOffIcon,
  FolderGit2Icon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  PlusIcon,
} from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';

import {CheckIcon} from '@/components/icons';
import {PanelSubTabs} from '@/components/panel-header';
import {Button} from '@/components/ui/button';
import {
  CommandItem,
  CommandMeta,
  CommandNote,
  CommandSearch,
  KeyHint,
} from '@/components/ui/command';
import {Dialog, DialogContent} from '@/components/ui/dialog';
import {menuFooterClass} from '@/components/ui/menu-styles';
import {
  paletteContentClass,
  paletteFooterClass,
  paletteItemClass,
  paletteOverlayClass,
} from '@/features/command-palette/command-palette';
import {keyHint} from '@/lib/shortcut-labels';
import {cn} from '@/lib/utils';

import {
  type WorktreeFinished,
  branchesOf,
  displayPath,
  worktreeFinished,
} from './place-format';

interface InLoopItem {
  kind: 'in-loop';
  key: string;
  worktree: Worktree;
  label: string;
  branch: string;
  path: string;
  adopted: boolean;
  dirty: number;
  finished: WorktreeFinished | null;
  threadCount: number;
  hidden: boolean;
}

interface OutsideItem {
  kind: 'outside';
  key: string;
  branch: string;
  path: string;
}

type AnyItem = InLoopItem | OutsideItem;
type ManageTab = 'in-loop' | 'hidden' | 'outside';

function Checkbox({checked}: {checked: boolean}): ReactNode {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-3.5 shrink-0 items-center justify-center rounded-(--radius-xs) border transition-colors',
        checked ? 'border-ink bg-ink text-surface' : 'border-hairline',
      )}
    >
      {/* Menu rows tint and size their icons; the tick keeps the box's own. */}
      {checked && <CheckIcon className="size-2.5 text-surface!" />}
    </span>
  );
}

function StatusBadges({item}: {item: InLoopItem}): ReactNode {
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
      {item.finished === 'merged' && (
        <span className="inline-flex items-center gap-0.5 rounded-(--radius-xs) bg-hairline-soft px-1.5 py-0.5 text-muted-ink">
          <GitMergeIcon size={10} />
          Merged
        </span>
      )}
      {item.finished === 'closed' && (
        <span className="inline-flex items-center gap-0.5 rounded-(--radius-xs) bg-hairline-soft px-1.5 py-0.5 text-muted-ink">
          <GitPullRequestClosedIcon size={10} />
          PR closed
        </span>
      )}
      {item.finished === 'deleted' && (
        <span className="rounded-(--radius-xs) bg-hairline-soft px-1.5 py-0.5 text-muted-ink">
          Deleted
        </span>
      )}
      {item.dirty > 0 && (
        <span className="text-warning-ink">
          {item.dirty} {item.dirty === 1 ? 'change' : 'changes'}
        </span>
      )}
      {item.adopted && (
        <span className="rounded-(--radius-xs) border border-hairline px-1.5 py-0.5 text-[10.5px] text-muted-soft">
          External
        </span>
      )}
      {!item.finished && item.threadCount > 0 && (
        <span className="text-muted-soft">
          {item.threadCount} {item.threadCount === 1 ? 'thread' : 'threads'}
        </span>
      )}
    </span>
  );
}

/**
 * Manages worktrees both outside n8n Werk (found on disk) and tracked in n8n Werk, in the command palette's look:
 * Space selects rows in the search field. ⌘A selects all results. Enter adds
 * selected outside worktrees or opens the highlighted in-Loop worktree.
 */
export function ManageWorktreesDialog({
  project,
  placement,
  threads,
  status,
  prs,
  found,
  initialTab,
  hiddenIds,
  onClose,
  onImport,
  onDeleteOutside,
  onRemoveWorktree,
  onOpenWorktree,
  onNewWorktree,
  onHideWorktrees,
  onUnhideWorktrees,
}: {
  project: Workspace;
  placement: Placement;
  threads: ThreadSummary[];
  status: WorktreeStatus | null;
  prs: Record<string, BranchPr | null>;
  found: OutsideWorktree[];
  initialTab?: ManageTab;
  /** Worktree IDs hidden from the sidebar. */
  hiddenIds?: ReadonlySet<string>;
  onClose: () => void;
  /** Starts adding outside worktrees to Loop. */
  onImport: (paths: string[]) => void;
  /** Starts deleting outside worktrees from disk. */
  onDeleteOutside: (paths: string[]) => void;
  /** Removes a tracked worktree from Loop (and disk when Loop created it). */
  onRemoveWorktree: (worktreeId: string, force: boolean) => void;
  /** Opens a tracked worktree's latest thread or starts a new one there. */
  onOpenWorktree: (worktreeId: string) => void;
  /** Closes this dialog and opens the new worktree dialog. */
  onNewWorktree?: () => void;
  /** Hides tracked worktrees from the sidebar without deleting them. */
  onHideWorktrees?: (ids: string[]) => void;
  /** Restores hidden worktrees back to the sidebar. */
  onUnhideWorktrees?: (ids: string[]) => void;
}): ReactNode {
  const hasOutside = placement === 'local';

  const allTracked = useMemo<InLoopItem[]>(() => {
    return project.worktrees
      .filter(w => (w.placement ?? 'local') === placement)
      .map(w => {
        const ws = status?.worktrees[w.id];
        const pr = prs[w.id] ?? null;
        const threadCount = threads.filter(
          t => t.worktreeId === w.id && !t.archivedAt,
        ).length;

        const branch = branchesOf(w) || w.name;

        return {
          kind: 'in-loop',
          key: `in:${w.id}`,
          worktree: w,
          label: w.name,
          branch,
          path: w.repos[0]?.path ?? '',
          adopted: Boolean(w.adopted),
          dirty: ws?.dirty ?? 0,
          finished: worktreeFinished(w, ws, pr, threadCount > 0),
          threadCount,
          hidden: hiddenIds?.has(w.id) ?? false,
        };
      });
  }, [project.worktrees, placement, status, prs, threads, hiddenIds]);

  const inLoop = useMemo(() => allTracked.filter(w => !w.hidden), [allTracked]);
  const hidden = useMemo(() => allTracked.filter(w => w.hidden), [allTracked]);

  const outside = useMemo<OutsideItem[]>(() => {
    if (!hasOutside) return [];

    return found.map(w => ({
      kind: 'outside',
      key: `out:${w.path}`,
      branch: w.branch,
      path: w.path,
    }));
  }, [hasOutside, found]);

  const [tab, setTab] = useState<ManageTab>(() => {
    if (initialTab === 'outside' && !hasOutside) return 'in-loop';

    return (
      initialTab ?? (hasOutside && found.length > 0 ? 'outside' : 'in-loop')
    );
  });

  const [closedOnly, setClosedOnly] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);

  const switchTab = (next: ManageTab) => {
    if (next === 'outside' && !hasOutside) return;
    setTab(next);
    setPicked(new Set());
    setActive(0);
    setClosedOnly(false);
  };

  const closedCount = inLoop.filter(w => w.finished !== null).length;
  if (closedOnly && closedCount === 0) setClosedOnly(false);
  const effectiveClosedOnly = closedOnly && closedCount > 0;

  const q = query.trim().toLowerCase();
  const rows: AnyItem[] = useMemo(() => {
    if (tab === 'outside') {
      return outside.filter(
        w =>
          !q ||
          w.branch.toLowerCase().includes(q) ||
          w.path.toLowerCase().includes(q),
      );
    }

    const pool = tab === 'hidden' ? hidden : inLoop;

    return pool.filter(w => {
      if (tab === 'in-loop' && effectiveClosedOnly && !w.finished) return false;

      return (
        !q ||
        w.label.toLowerCase().includes(q) ||
        w.branch.toLowerCase().includes(q) ||
        w.path.toLowerCase().includes(q)
      );
    });
  }, [tab, outside, inLoop, hidden, effectiveClosedOnly, q]);

  const at = Math.min(active, Math.max(rows.length - 1, 0));
  const row = rows[at];

  useEffect(() => {
    list.current
      ?.querySelector(`[data-index="${at}"]`)
      ?.scrollIntoView({block: 'nearest'});
  }, [at]);

  const toggle = (key: string) =>
    setPicked(all => {
      const next = new Set(all);
      if (!next.delete(key)) next.add(key);

      return next;
    });

  // Ticks every row shown, or unticks them when they all are.
  const toggleAll = () =>
    setPicked(all => {
      const every = rows.length > 0 && rows.every(r => all.has(r.key));
      const next = new Set(all);

      for (const r of rows) {
        if (every) next.delete(r.key);
        else next.add(r.key);
      }

      return next;
    });

  const pickedOutside = outside.filter(w => picked.has(w.key));
  const pickedInLoop = (tab === 'hidden' ? hidden : inLoop).filter(w =>
    picked.has(w.key),
  );

  const count = tab === 'outside' ? pickedOutside.length : pickedInLoop.length;

  const handlePrimary = () => {
    if (tab === 'outside') {
      const paths = pickedOutside.length
        ? pickedOutside.map(w => w.path)
        : row?.kind === 'outside'
          ? [row.path]
          : [];

      if (!paths.length) return;
      onImport(paths);
      setPicked(new Set());

      return;
    }

    if (tab === 'hidden') {
      const ids = pickedInLoop.length
        ? pickedInLoop.map(w => w.worktree.id)
        : row?.kind === 'in-loop'
          ? [row.worktree.id]
          : [];

      if (!ids.length) return;
      onUnhideWorktrees?.(ids);
      setPicked(new Set());

      return;
    }

    if (pickedInLoop.length === 0 && row?.kind === 'in-loop') {
      onOpenWorktree(row.worktree.id);
      onClose();
    }
  };

  const handleHideSelected = () => {
    if (tab !== 'in-loop' || !pickedInLoop.length) return;
    onHideWorktrees?.(pickedInLoop.map(w => w.worktree.id));
    setPicked(new Set());
  };

  // Only ticked rows, never just the highlighted row: deleting can't be undone.
  const handleDelete = () => {
    if (tab === 'outside') {
      if (!pickedOutside.length) return;
      const n = pickedOutside.length;
      const what = n === 1 ? 'this worktree' : `these ${n} worktrees`;
      if (
        !confirm(
          `Delete ${what} from disk?\nTheir folders go. A branch is deleted too when it's merged; one with uncommitted changes is kept.`,
        )
      )
        return;
      onDeleteOutside(pickedOutside.map(w => w.path));
      setPicked(new Set());

      return;
    }

    if (!pickedInLoop.length) return;
    const adoptedItems = pickedInLoop.filter(i => i.adopted);
    const ownedItems = pickedInLoop.filter(i => !i.adopted);
    const totalThreads = pickedInLoop.reduce(
      (sum, i) => sum + i.threadCount,
      0,
    );

    const threadNote = totalThreads
      ? `${totalThreads === 1 ? 'Its thread is' : `Their ${totalThreads} threads are`} archived. `
      : '';

    let message: string;

    if (ownedItems.length === 0) {
      const what =
        adoptedItems.length === 1
          ? adoptedItems[0]!.label
          : `${adoptedItems.length} worktrees`;

      message = `Remove ${what} from Boxy?\n${threadNote}Folders and branches stay on disk.`;
    } else if (adoptedItems.length === 0) {
      const what =
        ownedItems.length === 1
          ? `the ${ownedItems[0]!.label} worktree`
          : `${ownedItems.length} worktrees`;

      message = `Delete ${what}${placement === 'cloud' ? ' from Cloud' : ''}?\n${threadNote}Branches are deleted too, unless they have unmerged work.`;
    } else {
      message = `Remove ${adoptedItems.length} external ${adoptedItems.length === 1 ? 'worktree' : 'worktrees'} from Boxy and delete ${ownedItems.length} Boxy ${ownedItems.length === 1 ? 'worktree' : 'worktrees'}?\n${threadNote}External folders stay on disk; Boxy folders and merged branches are deleted.`;
    }

    if (!confirm(message)) return;

    const dirtyOwned = ownedItems.filter(i => i.dirty > 0);
    const forceDirty =
      dirtyOwned.length > 0 &&
      confirm(
        `${dirtyOwned.length} of them ${dirtyOwned.length === 1 ? 'has' : 'have'} uncommitted changes that will be lost. Delete those anyway?`,
      );

    for (const item of adoptedItems) {
      onRemoveWorktree(item.worktree.id, false);
    }

    for (const item of ownedItems) {
      if (item.dirty > 0 && !forceDirty) continue;
      onRemoveWorktree(item.worktree.id, item.dirty > 0);
    }

    setPicked(new Set());
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const n = rows.length;

    if (!(e.target instanceof HTMLInputElement)) return;

    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault();
      setActive(n ? (at + 1) % n : 0);
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault();
      setActive(n ? (at - 1 + n) % n : 0);
    } else if (e.key === ' ' && row && query === '') {
      // Space ticks while nothing is typed; once a search is going it's part of it.
      e.preventDefault();
      toggle(row.key);
    } else if (e.key === 'a' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      toggleAll();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      handlePrimary();
    }
  };

  const inLoopDeleteLabel = useMemo(() => {
    if (!pickedInLoop.length) return null;
    const allAdopted = pickedInLoop.every(i => i.adopted);
    const noneAdopted = pickedInLoop.every(i => !i.adopted);
    if (allAdopted) return `Remove ${pickedInLoop.length} from Boxy`;
    if (noneAdopted) return `Delete ${pickedInLoop.length}`;

    return `Remove / Delete ${pickedInLoop.length}`;
  }, [pickedInLoop]);

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent
        aria-label="Manage worktrees"
        flush
        showCloseButton={false}
        overlayClassName={paletteOverlayClass}
        className={paletteContentClass}
        onKeyDown={onKeyDown}
      >
        <div className="flex items-end gap-2 border-b border-hairline-soft px-3.5 pt-2.5">
          <PanelSubTabs
            value={tab}
            onChange={switchTab}
            tabs={[
              {
                id: 'in-loop' as const,
                label: 'Workspace',
                count: inLoop.length,
              },
              ...(hidden.length > 0 || tab === 'hidden'
                ? [
                    {
                      id: 'hidden' as const,
                      label: 'Hidden',
                      count: hidden.length,
                    },
                  ]
                : []),
              ...(hasOutside
                ? [
                    {
                      id: 'outside' as const,
                      label: 'External',
                      count: outside.length,
                    },
                  ]
                : []),
            ]}
          />
          <span className="flex-1" />
          <div className="flex items-center gap-1.5 pb-1.5">
            {tab === 'in-loop' && closedCount > 0 && (
              <button
                type="button"
                aria-pressed={closedOnly}
                onClick={() => {
                  setClosedOnly(v => !v);
                  setActive(0);
                }}
                className={cn(
                  'inline-flex h-6 cursor-pointer items-center gap-1 rounded-(--radius-sm) border px-2 text-[11px] font-medium transition-colors',
                  closedOnly
                    ? 'border-ink/30 bg-selected text-ink'
                    : 'border-hairline text-muted-ink hover:bg-floor-hover hover:text-ink',
                )}
              >
                Closed ({closedCount})
              </button>
            )}
            {tab === 'in-loop' && onNewWorktree && (
              <Button size="xs" variant="ghost" onClick={onNewWorktree}>
                <PlusIcon size={12} />
                New
              </Button>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between px-3.5 pt-2 text-[11.5px] text-muted-soft">
          <span>
            {tab === 'outside'
              ? 'Worktrees of this repo created outside Boxy'
              : tab === 'hidden'
                ? 'Worktrees hidden from the sidebar — still on disk'
                : placement === 'cloud'
                  ? 'Cloud worktrees in this workspace'
                  : 'Worktrees in this workspace'}
          </span>
          <span className="tabular-nums">
            {count ? `${count} selected` : `${rows.length} shown`}
          </span>
        </div>

        <CommandSearch
          autoFocus
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={rows.length > 0}
          aria-controls={rows.length > 0 ? listId : undefined}
          aria-activedescendant={rows[at] ? `${listId}-${at}` : undefined}
          value={query}
          onChange={e => {
            setQuery(e.target.value);
            setActive(0);
          }}
          placeholder={
            tab === 'outside'
              ? 'Find an external worktree…'
              : tab === 'hidden'
                ? 'Find a hidden worktree…'
                : 'Find a worktree…'
          }
        />

        <div
          ref={list}
          id={listId}
          role={rows.length > 0 ? 'listbox' : 'status'}
          aria-label="Worktrees"
          aria-multiselectable={rows.length > 0 || undefined}
          className="max-h-90 overflow-y-auto p-1 [&::-webkit-scrollbar]:w-0"
        >
          {rows.length === 0 && (
            <CommandNote>
              {tab === 'outside'
                ? outside.length
                  ? 'No matching external worktrees'
                  : 'No worktrees found outside Boxy'
                : tab === 'hidden'
                  ? hidden.length
                    ? 'No matching hidden worktrees'
                    : 'No hidden worktrees'
                  : inLoop.length
                    ? 'No matching worktrees in Boxy'
                    : 'No worktrees tracked in Boxy yet'}
            </CommandNote>
          )}
          {rows.map((item, i) => {
            const on = picked.has(item.key);

            return (
              <CommandItem
                key={item.key}
                role="option"
                tabIndex={-1}
                id={`${listId}-${i}`}
                aria-selected={on}
                data-index={i}
                active={i === at}
                className={paletteItemClass}
                onMouseDown={e => e.preventDefault()}
                onMouseMove={() => setActive(i)}
                onClick={() => toggle(item.key)}
              >
                <Checkbox checked={on} />
                {item.kind === 'outside' ? (
                  <FolderGit2Icon className="text-warning-ink!" />
                ) : item.hidden ? (
                  <EyeOffIcon className="text-muted-soft!" />
                ) : (
                  <GitBranchIcon />
                )}
                <span className="min-w-0 flex-1 truncate text-left">
                  {item.kind === 'outside' ? item.branch : item.label}
                </span>
                {item.kind === 'outside' ? (
                  /* Cut from the start, so the folder's own name stays in view. */
                  <CommandMeta
                    className="max-w-[55%] truncate [direction:rtl]"
                    title={item.path}
                  >
                    <bdi>{displayPath(item.path)}</bdi>
                  </CommandMeta>
                ) : (
                  <StatusBadges item={item} />
                )}
              </CommandItem>
            );
          })}
        </div>

        <div
          className={cn(menuFooterClass, paletteFooterClass, 'items-center')}
        >
          <KeyHint k="space">Select</KeyHint>
          <KeyHint k={keyHint('A')}>All</KeyHint>
          <KeyHint k="esc">Close</KeyHint>
          <div className="ml-auto flex items-center gap-1.5">
            {count > 0 && (
              <Button
                size="xs"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={handleDelete}
              >
                {tab === 'outside'
                  ? `Delete ${count} from disk`
                  : inLoopDeleteLabel}
              </Button>
            )}
            {tab === 'in-loop' && count > 0 && onHideWorktrees && (
              <Button size="xs" variant="outline" onClick={handleHideSelected}>
                <EyeOffIcon size={12} />
                Hide {count}
              </Button>
            )}
            {tab === 'outside' ? (
              <Button
                size="xs"
                disabled={!count && !row}
                onClick={handlePrimary}
              >
                {count ? `Add ${count} to Boxy` : 'Add to Boxy'}
                <span className="opacity-60">↵</span>
              </Button>
            ) : tab === 'hidden' ? (
              <Button
                size="xs"
                disabled={!count && !row}
                onClick={handlePrimary}
              >
                <EyeIcon size={12} />
                {count ? `Unhide ${count}` : 'Unhide'}
                <span className="opacity-60">↵</span>
              </Button>
            ) : count === 0 && row ? (
              <Button size="xs" onClick={handlePrimary}>
                Open
                <span className="opacity-60">↵</span>
              </Button>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
