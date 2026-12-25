import type {
  BranchChoice,
  BranchLog,
  LogCommit,
} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  RotateCwIcon,
} from 'lucide-react';
import {type ReactNode, useEffect, useMemo, useRef, useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {PanelEmpty} from '@/components/panel-header';
import {
  CommandFooter,
  CommandLabel,
  CommandNote,
  CommandSearch,
  commandPanelClass,
} from '@/components/ui/command';
import {menuItemClass} from '@/components/ui/menu-styles';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {SidebarAction} from '@/features/sidebar';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

export function SectionHeading({
  title,
  count,
  countTitle,
  right,
  collapsible,
  open,
  onToggle,
}: {
  title: string;
  count?: number | string;
  countTitle?: string;
  right?: ReactNode;
  collapsible?: boolean;
  open?: boolean;
  onToggle?: () => void;
}) {
  const inner = (
    <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium tracking-[0.02em] text-muted-soft">
      {collapsible && (
        <ChevronRightIcon
          size={12}
          className={cn('shrink-0 transition-transform', open && 'rotate-90')}
        />
      )}
      <span className="truncate">{title}</span>
      {count !== undefined && (
        <span
          title={countTitle}
          className="text-[11px] font-normal text-muted-soft opacity-70 tabular-nums"
        >
          {count}
        </span>
      )}
    </span>
  );

  return (
    <div
      className={cn(
        'flex min-h-6 items-center justify-between gap-1 px-2 whitespace-nowrap',
        (!collapsible || open) && 'mb-1.5',
      )}
    >
      {collapsible ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-w-0 cursor-pointer items-center hover:text-ink"
        >
          {inner}
        </button>
      ) : (
        inner
      )}
      {right}
    </div>
  );
}

/** A short age for a commit: 4m, 3h, 2d. */
function age(time: number): string {
  const minutes = Math.max(1, Math.round((Date.now() / 1000 - time) / 60));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;

  return `${Math.round(hours / 24)}d`;
}

/**
 * The branch's commits in a vertical timeline: its own above, HEAD and those not pushed yet badged, and the ones already
 * on the base collapsed below by default.
 */
export function CommitTimeline({
  log,
  query,
  showUnpushed,
  onToggleUnpushed,
  showOrigin,
  onToggleOrigin,
  onRefresh,
}: {
  log: BranchLog;
  query: string;
  showUnpushed: boolean;
  onToggleUnpushed: () => void;
  showOrigin: boolean;
  onToggleOrigin: () => void;
  onRefresh: () => void;
}) {
  const shownCommits = useMemo(
    () =>
      query
        ? log.commits.filter(
            c =>
              c.subject.toLowerCase().includes(query) ||
              c.hash.toLowerCase().includes(query) ||
              c.author.toLowerCase().includes(query),
          )
        : log.commits,
    [log.commits, query],
  );

  if (shownCommits.length === 0) {
    return (
      <PanelEmpty
        title={query ? `No commits matching "${query}"` : 'No commits yet'}
      />
    );
  }

  const {base} = log;
  const tracked = base !== null && base !== log.branch;
  const own = shownCommits.filter(c => tracked && !c.onBase);
  const rest = shownCommits.filter(c => !tracked || c.onBase);

  return (
    <div className="divide-y divide-hairline-soft">
      {own.length > 0 && (
        <section className="px-3 py-3">
          <SectionHeading
            title="On this branch"
            count={own.length}
            collapsible
            open={showUnpushed || !!query}
            onToggle={onToggleUnpushed}
            right={
              <Tooltip>
                <TooltipTrigger
                  render={
                    <SidebarAction
                      className="-mr-1"
                      aria-label="Refresh commits"
                      onClick={onRefresh}
                    />
                  }
                >
                  <RotateCwIcon size={12} />
                </TooltipTrigger>
                <TooltipContent>Refresh commits</TooltipContent>
              </Tooltip>
            }
          />
          {(showUnpushed || !!query) && (
            <ol className="relative ml-2.5 border-l border-hairline pl-3.5">
              {own.map(c => (
                <TimelineCommitRow
                  key={c.hash}
                  commit={c}
                  isHead={c.hash === log.head}
                />
              ))}
            </ol>
          )}
        </section>
      )}

      {rest.length > 0 && (
        <section className="px-3 py-3">
          <SectionHeading
            title={tracked ? `Already on ${base}` : 'Commits'}
            count={rest.length}
            collapsible
            open={tracked ? showOrigin || !!query : showUnpushed || !!query}
            onToggle={tracked ? onToggleOrigin : onToggleUnpushed}
            right={
              own.length === 0 ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <SidebarAction
                        className="-mr-1"
                        aria-label="Refresh commits"
                        onClick={onRefresh}
                      />
                    }
                  >
                    <RotateCwIcon size={12} />
                  </TooltipTrigger>
                  <TooltipContent>Refresh commits</TooltipContent>
                </Tooltip>
              ) : undefined
            }
          />
          {(tracked ? showOrigin || !!query : showUnpushed || !!query) && (
            <ol className="mt-1.5 space-y-0.5">
              {rest.map(c => (
                <li
                  key={c.hash}
                  title={`${c.subject}\n${c.author}, ${new Date(c.time * 1000).toLocaleString()}\n${c.hash.slice(0, 7)}`}
                  className="flex items-center gap-2 rounded-(--radius-sm) px-2 py-1.5 text-[12px] hover:bg-floor-hover"
                >
                  <GitCommitHorizontalIcon
                    size={13}
                    className="shrink-0 text-muted-soft opacity-60"
                  />
                  <span className="min-w-0 flex-1 truncate text-muted-soft">
                    {c.subject}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-muted-soft tabular-nums">
                    {age(c.time)}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </div>
  );
}

function TimelineCommitRow({
  commit: c,
  isHead,
}: {
  commit: LogCommit;
  isHead: boolean;
}) {
  return (
    <li
      title={`${c.subject}\n${c.author}, ${new Date(c.time * 1000).toLocaleString()}\n${c.hash.slice(0, 7)}`}
      className="relative pb-3 last:pb-0"
    >
      <span
        className={cn(
          'absolute top-1.5 -left-[18.5px] size-2 rounded-full ring-2 ring-canvas',
          isHead ? 'bg-ink' : 'bg-muted-soft',
        )}
      />
      <div className="-mx-2 rounded-(--radius-sm) px-2 py-1 transition-colors hover:bg-floor-hover">
        <p className="text-[13px] leading-snug font-medium text-ink">
          {c.subject}
        </p>
        <div className="mt-1 flex items-center gap-1.5 font-mono text-[11px] text-muted-soft tabular-nums">
          <span>{c.hash.slice(0, 7)}</span>
          <span>·</span>
          <span className="truncate font-sans">{c.author}</span>
          <span>·</span>
          <span>{age(c.time)}</span>
          <span className="ml-auto flex shrink-0 gap-1 font-sans text-[10px]">
            {!c.pushed && (
              <span
                role="img"
                aria-label="Not pushed"
                title="Not pushed"
                className="rounded-full bg-surface px-1.5 py-[1px] text-muted-ink"
              >
                ↑
              </span>
            )}
            {isHead && (
              <span className="rounded-full bg-surface px-1.5 py-[1px] text-ink">
                HEAD
              </span>
            )}
          </span>
        </div>
      </div>
    </li>
  );
}

/** The base the branch is compared against: a command-menu popover over the project's remote branches, remembered per project. */
export function CompareBase({
  variant = 'inline',
  projectId,
  placement,
  log,
  value: saved,
  onChange,
}: {
  variant?: 'inline' | 'field';
  projectId: string;
  placement: 'local' | 'cloud';
  log: BranchLog;
  value: string | null;
  onChange: (base: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<BranchChoice[] | null>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const defaultName = log.defaultBranch ?? 'Default branch';
  // A saved base that no longer exists isn't the one compared with: the host went back to automatic.
  const value = saved === log.base ? saved : null;
  // What "Automatic" resolves to. Unknown while a base is picked, because `log.base` is then the pick.
  const autoBase = value === null ? log.base : null;

  const q = query.trim();
  const needle = q.toLowerCase();

  interface BaseItem {
    key: string;
    label: string;
    value: string | null;
    /** Quiet text after the name. */
    hint?: string;
    title?: string;
  }

  const items: BaseItem[] = useMemo(() => {
    const list: BaseItem[] = [];
    const defaultItem: BaseItem = {
      key: '__default__',
      label: 'Automatic',
      value: null,
      hint: autoBase ?? undefined,
      title:
        "The open pull request's target, else the branch this one was created from, else the default branch",
    };

    if (
      !needle ||
      'automatic'.includes(needle) ||
      !!autoBase?.toLowerCase().includes(needle)
    ) {
      list.push(defaultItem);
    }

    if (branches) {
      for (const b of branches) {
        if (!needle || b.name.toLowerCase().includes(needle)) {
          list.push({
            key: b.name,
            label: b.name,
            value: b.name,
            hint:
              b.name === `origin/${log.defaultBranch}` ? 'default' : undefined,
          });
        }
      }
    }

    return list;
  }, [branches, autoBase, log.defaultBranch, needle]);

  const at = items.length > 0 ? Math.min(active, items.length - 1) : 0;

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-item="${at}"]`)
      ?.scrollIntoView({block: 'nearest'});
  }, [at]);

  const pick = (item: BaseItem | undefined) => {
    if (!item) return;
    setOpen(false);
    onChange(item.value);
  };

  const row = cn(menuItemClass, 'cursor-pointer');

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (!next) return;
        setQuery('');
        setActive(0);
        setBranches(null);
        void host
          .listBranches(projectId, '', placement)
          .then(list => setBranches(list.filter(b => b.kind === 'remote')))
          .catch(() => setBranches([]));
      }}
    >
      {variant === 'field' ? (
        <PopoverTrigger
          title={`Base branch (${value ?? log.base?.replace(/^origin\//, '') ?? defaultName})`}
          aria-label="Base branch"
          className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-(--radius-sm) bg-surface px-3 text-[12px] text-ink transition-colors hover:bg-floor-hover data-popup-open:bg-floor-hover"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 text-muted-soft">Base</span>
            <GitBranchIcon size={12} className="shrink-0 text-muted-soft" />
            <span className="truncate font-mono text-ink">
              {value ?? log.base?.replace(/^origin\//, '') ?? defaultName}
            </span>
          </span>
          <ChevronDownIcon size={12} className="shrink-0 text-muted-soft" />
        </PopoverTrigger>
      ) : (
        <PopoverTrigger
          title={`Change the branch to compare with (${log.base})`}
          className="inline-flex min-w-0 cursor-pointer items-center gap-0.5 rounded-(--radius-xs) px-1 py-0.5 -ml-1 font-mono text-[11px] text-muted-soft hover:bg-hairline-soft hover:text-ink data-popup-open:bg-hairline-soft data-popup-open:text-ink"
        >
          <span className="truncate">{log.base}</span>
          <ChevronDownIcon size={10} className="shrink-0 opacity-70" />
        </PopoverTrigger>
      )}
      <PopoverContent
        aria-label="Choose a branch"
        align="start"
        sideOffset={4}
        className={commandPanelClass}
      >
        <CommandSearch
          autoFocus
          value={query}
          onChange={e => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={e => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              if (items.length === 0) return;
              e.preventDefault();
              const step = e.key === 'ArrowDown' ? 1 : -1;
              setActive((at + step + items.length) % items.length);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(items[at]);
            }
          }}
          placeholder={
            variant === 'field'
              ? 'Choose base branch…'
              : 'Compare with base branch…'
          }
          aria-label={
            variant === 'field'
              ? 'Choose base branch'
              : 'Compare with base branch'
          }
        />
        <div ref={listRef} className="p-1">
          <div className="h-44 overflow-y-auto">
            {branches === null && (
              <CommandNote>
                <SpinnerIcon size={11} />
                Loading branches
              </CommandNote>
            )}
            {branches !== null && items.length === 0 && (
              <CommandNote>No matching branches</CommandNote>
            )}
            {branches !== null && items.length > 0 && (
              <CommandLabel>Base branches</CommandLabel>
            )}
            {branches !== null &&
              items.map((item, i) => {
                const isSelected = item.value === value;

                return (
                  <button
                    key={item.key}
                    type="button"
                    data-item={i}
                    data-active={i === at ? '' : undefined}
                    onMouseMove={() => i !== at && setActive(i)}
                    onClick={() => pick(item)}
                    className={row}
                    title={item.title}
                  >
                    <GitBranchIcon
                      size={14}
                      className="shrink-0 text-muted-ink"
                    />
                    <span
                      className={cn(
                        'min-w-0 flex-1 truncate',
                        isSelected && 'font-medium text-ink',
                      )}
                    >
                      {item.label}
                    </span>
                    {item.hint && (
                      <span className="max-w-1/2 shrink-0 truncate type-caption text-muted-soft">
                        {item.hint}
                      </span>
                    )}
                    {isSelected && (
                      <CheckIcon
                        size={14}
                        className="shrink-0 text-attention-ink!"
                      />
                    )}
                  </button>
                );
              })}
          </div>
        </div>
        <CommandFooter
          keys={[
            ['↵', variant === 'field' ? 'Select' : 'Compare'],
            ['esc', 'Close'],
          ]}
        />
      </PopoverContent>
    </Popover>
  );
}
