import {cn} from 'cn';
import {ChevronDownIcon, ChevronRightIcon} from 'lucide-react';
import {
  Fragment,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useMemo,
  useId,
  useRef,
  useState,
} from 'react';

import {
  CommandFooter,
  CommandItem,
  CommandLabel,
  CommandMeta,
  CommandNote,
  CommandSearch,
} from '@/components/ui/command';
import {Dialog, DialogContent} from '@/components/ui/dialog';
import {COMPOSER_INPUT} from '@/lib/focus';
import {keyHint} from '@/lib/shortcut-labels';
import {telemetry} from '@/lib/telemetry';

import {MAX_SHOWN, matchCommands, selectedIndex} from './match-commands';

/** One row of the palette. Give `items` instead of `run` to open a nested list (e.g. the model picker). */
export interface PaletteCommand {
  id: string;
  group: string;
  label: string;
  labelClassName?: string;
  icon?: ReactNode;
  /** Shown on the right: a shortcut, a project name, the current value. */
  meta?: ReactNode;
  /**
   * Shown instead of `meta` while something is typed. Matches are ranked across groups without their headings, so a
   * row whose group says where it is (a thread under its project) can say it here instead.
   */
  searchMeta?: ReactNode;
  keywords?: string;
  /**
   * Why it can't run now. Such a row is left out until its name is typed, and then shows this in place of `meta` and
   * can't be chosen.
   */
  unavailable?: string;
  run?: () => void;
  /** In a nested list: after `run`, go back to the list above instead of closing the palette. */
  back?: boolean;
  items?: () => PaletteCommand[] | Promise<PaletteCommand[]>;
  /** Search placeholder once `items` is open. */
  placeholder?: string;
  /**
   * Once `items` is open, more rows for what's typed, found elsewhere (the explorer searches file contents). Shown
   * under the filtered items, under their own group's header.
   */
  search?: (query: string) => Promise<PaletteCommand[]>;
  /** Once `items` is open and empty, what to type, e.g. "Type to search inside files." */
  emptyHint?: string;
  /** Hidden until something is typed: rows also reachable through a group, like each thread under "Threads". */
  searchOnly?: boolean;
  /**
   * Matches only when what's typed appears whole in the label or keywords, not letter by letter: for rows with long
   * keyword lists (each settings tab), which a scattered-letters match would find for almost anything.
   */
  wholeWords?: boolean;
  /** A second, quieter line under the label, e.g. where a code match is. */
  detail?: ReactNode;
  /** More to show under the row when it's expanded (Tab, or its chevron), e.g. the code around a match. */
  expand?: () => Promise<ReactNode>;
}

/** The palette's look, shared with other ⌘K-style dialogs (the new worktree one). */
export const paletteOverlayClass =
  'bg-black/15 backdrop-blur-[2px] dark:bg-black/45';

// Glass: a see-through surface that blurs and brightens what's behind, with a light top edge and inner sheen.
// Light mode: a frosted white sheet with a dark hairline instead.
export const paletteContentClass =
  'top-[18%] translate-y-0 bg-white/75 bg-linear-to-b from-white/40 to-transparent shadow-[inset_0_1px_0_rgb(255_255_255/0.6),0_24px_64px_-12px_rgb(0_0_0/0.25)] ring-black/10 backdrop-blur-2xl backdrop-saturate-150 sm:max-w-160 dark:bg-black/50 dark:from-white/[0.04] dark:shadow-[inset_0_1px_0_rgb(255_255_255/0.12),0_24px_64px_-12px_rgb(0_0_0/0.45)] dark:ring-white/12';

export const paletteItemClass =
  'data-active:bg-ink/12 data-active:text-ink data-active:shadow-[inset_0_1px_0_rgb(255_255_255/0.06)] data-active:[&_svg]:text-ink data-active:[&_[data-mod-icon=mono]]:text-ink';

export const paletteFooterClass = 'bg-black/[0.03] dark:bg-white/[0.03]';

/** What Enter does on a row: nothing on one that can't run. A row with a list opens on either key, so one hint names both. */
function enterHint(c: PaletteCommand | undefined): [string, string][] {
  if (c?.unavailable) return [];
  if (c?.items) return [['↵ / tab', 'Open']];

  return [['↵', c?.expand ? 'Open' : 'Run']];
}

export interface PaletteHandle {
  open(): void;
  close(): void;
  toggle(startAt?: string): void;
}

export function CommandPalette({
  ref,
  commands,
  search,
}: {
  ref: Ref<PaletteHandle>;
  commands: () => PaletteCommand[];
  /** Optional host-side search merged into top-level results when the workspace thread list is truncated. */
  search?: (query: string) => Promise<PaletteCommand[]>;
}) {
  const [open, setOpen] = useState(false);
  const [startAt, setStartAt] = useState<string>();

  useImperativeHandle(
    ref,
    () => ({
      open() {
        setStartAt(undefined);
        setOpen(true);
      },
      close() {
        setOpen(false);
      },
      toggle(page) {
        setStartAt(page);
        setOpen(value => !value);
      },
    }),
    [],
  );

  const [query, setQuery] = useState('');
  const [stack, setStack] = useState<PaletteCommand[]>([]);
  // The row the user went to, by its id: rows found later can come in above it. Null for the first one.
  const [picked, setPicked] = useState<string | null>(null);
  // Rows opened with Tab or their chevron, and what each shows once loaded.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [details, setDetails] = useState<ReadonlyMap<string, ReactNode>>(
    new Map(),
  );

  const list = useRef<HTMLDivElement>(null);
  // Whether the palette is still open, read when its search takes focus back: while it closes, a row's run may have
  // given focus to something of its own (the file tree's name field).
  const isOpen = useRef(open);
  const lastFocused = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open && !isOpen.current) {
      telemetry.track('command_palette_used', {mode: 'commands'});
    }

    isOpen.current = open;
  }, [open]);

  // Remember the last focused control outside the palette while it is closed, so closing it returns focus there.
  useEffect(() => {
    if (open) return;

    const remember = (el: Element | null) => {
      if (
        el instanceof HTMLElement &&
        el !== document.body &&
        !el.closest('[data-command-palette]')
      ) {
        lastFocused.current = el;
      }
    };

    remember(document.activeElement);
    const onFocusIn = (e: FocusEvent) => remember(e.target as Element | null);
    document.addEventListener('focusin', onFocusIn, true);

    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, [open]);

  // Where each level of the stack was left: its search, the row that was opened and how far the list was scrolled,
  // so going back lands exactly there.
  const trail = useRef<{query: string; id: string; scroll: number}[]>([]);
  // The row to select once the list gone back to has it (a nested list may still be loading), and its scroll.
  const reselect = useRef<string | undefined>(undefined);
  const rescroll = useRef<number | undefined>(undefined);

  // Each opening starts fresh, at the top level (or `startAt`'s list) with an empty search.
  const [wasOpen, setWasOpen] = useState(open);
  const [wasStart, setWasStart] = useState(startAt);

  if (open !== wasOpen || (open && startAt !== wasStart)) {
    setWasOpen(open);
    setWasStart(startAt);

    if (open) {
      const start = startAt
        ? commands().find(c => c.id === startAt && c.items)
        : undefined;

      setQuery('');
      setStack(start ? [start] : []);
      setPicked(null);
      setExpanded(new Set());
      setDetails(new Map());
    }
  }

  const parent = stack.at(-1);
  // A nested list may load (the explorer reads a folder), so it lands in state; undefined while it loads.
  const [loaded, setLoaded] = useState<
    {for: PaletteCommand; items: PaletteCommand[] | {error: string}} | undefined
  >();

  useEffect(() => {
    if (!parent?.items) return;
    let live = true;
    Promise.resolve()
      .then(() => parent.items!())
      .then(
        items => live && setLoaded({for: parent, items}),
        (err: unknown) =>
          live && setLoaded({for: parent, items: {error: String(err)}}),
      );

    return () => {
      live = false;
    };
  }, [parent]);

  const nested = parent && loaded?.for === parent ? loaded.items : undefined;
  let empty = 'Empty';
  if (parent && !nested) empty = 'Loading…';
  else if (nested && !Array.isArray(nested)) empty = nested.error;
  else if (query.trim()) empty = 'No matches';
  else if (parent?.search)
    empty = parent.emptyHint ?? 'Empty. Type to search inside files.';
  const source = useMemo(
    () =>
      parent ? (Array.isArray(nested) ? nested : []) : open ? commands() : [],
    [parent, nested, commands, open],
  );

  // The open list's own search, run a moment after typing stops.
  const [found, setFound] = useState<{
    for: string;
    items: PaletteCommand[] | {error: string};
  }>();

  const term = query.trim();
  const activeSearch = parent ? parent.search : search;
  const activeSearchRef = useRef(activeSearch);
  useEffect(() => {
    activeSearchRef.current = activeSearch;
  }, [activeSearch]);

  const hasSearch = Boolean(activeSearch);
  const minLen = parent ? 2 : 1;
  const debounceMs = parent ? 200 : 120;
  const searchKey = hasSearch && term.length >= minLen ? term : '';
  useEffect(() => {
    if (!searchKey || !hasSearch) return;
    let live = true;
    const timer = setTimeout(() => {
      const fn = activeSearchRef.current;
      if (!fn) return;
      fn(searchKey).then(
        items => live && setFound({for: searchKey, items}),
        (err: unknown) =>
          live &&
          setFound({
            for: searchKey,
            items: {
              error: err instanceof Error ? err.message : String(err),
            },
          }),
      );
    }, debounceMs);

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [hasSearch, parent, debounceMs, searchKey]);

  const results =
    searchKey && found?.for === searchKey ? found.items : undefined;

  const searching = Boolean(searchKey) && !results;

  const {shown, truncatedCount} = useMemo(
    () => matchCommands(source, term, Array.isArray(results) ? results : []),
    [source, term, results],
  );

  const active = selectedIndex(shown, picked);
  const pick = (i: number) => setPicked(shown[i]?.id ?? null);

  const searchGroups = new Set(
    Array.isArray(results) ? results.map(r => r.group) : [],
  );

  // A fresh opening forgets a row still waiting to be reselected.
  useEffect(() => {
    if (!open) return;
    // Going up from a list opened on (`startAt`) lands on the top level, not where an earlier opening was left.
    if (startAt) trail.current = [];
    reselect.current = undefined;
    rescroll.current = undefined;
  }, [open, startAt]);

  useEffect(() => {
    if (!reselect.current) setPicked(null);
  }, [query, parent]);

  useEffect(() => {
    if (!reselect.current) return;
    const i = shown.findIndex(c => c.id === reselect.current);
    if (i < 0) return;
    reselect.current = undefined;
    // Rows are on screen by now: put the list back where it was, so the selected row is where it was left.
    if (list.current && rescroll.current !== undefined)
      list.current.scrollTop = rescroll.current;
    rescroll.current = undefined;
    setPicked(shown[i]!.id);
  }, [shown]);

  useEffect(() => {
    list.current
      ?.querySelector(`[data-index="${active}"]`)
      ?.scrollIntoView({block: 'nearest'});
  }, [active]);

  const choose = (c: PaletteCommand | undefined) => {
    if (!c || c.unavailable) return;

    if (c.items) {
      // Cut to the stack's depth: a fresh opening starts with an empty stack but keeps the old trail.
      trail.current = [
        ...trail.current.slice(0, stack.length),
        {query, id: c.id, scroll: list.current?.scrollTop ?? 0},
      ];

      reselect.current = undefined;
      rescroll.current = undefined;
      if (list.current) list.current.scrollTop = 0;
      setStack(s => [...s, c]);
      setQuery('');

      return;
    }

    if (c.back && stack.length) {
      c.run?.();
      back();

      return;
    }

    isOpen.current = false;
    setOpen(false);
    c.run?.();
  };

  // Up one level, back to the search and row it was left on.
  const back = () => {
    const left = trail.current.at(-1);
    trail.current = trail.current.slice(0, -1);
    reselect.current = left?.id;
    rescroll.current = left?.scroll;
    setStack(s => s.slice(0, -1));
    setQuery(left?.query ?? '');
  };

  const toggle = (c: PaletteCommand | undefined) => {
    if (!c?.expand) return;
    // One open at a time: opening a row closes the others.
    setExpanded(expanded.has(c.id) ? new Set() : new Set([c.id]));
    if (details.has(c.id)) return;
    c.expand().then(
      node => setDetails(d => new Map(d).set(c.id, node)),
      (err: unknown) =>
        setDetails(d =>
          new Map(d).set(
            c.id,
            <CommandNote>
              {err instanceof Error ? err.message : String(err)}
            </CommandNote>,
          ),
        ),
    );
  };

  const listId = useId();

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || !(e.target instanceof HTMLInputElement))
      return;
    const n = shown.length;

    if (e.key === 'Tab' && e.shiftKey && stack.length) {
      e.preventDefault();
      back();
    } else if (e.key === 'Tab' && !e.shiftKey && shown[active]?.items) {
      e.preventDefault();
      choose(shown[active]);
    } else if (e.key === 'Tab' && !e.shiftKey && shown[active]?.expand) {
      e.preventDefault();
      toggle(shown[active]);
    } else if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault();
      if (n) pick((active + 1) % n);
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault();
      if (n) pick((active - 1 + n) % n);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(shown[active]);
    } else if (e.key === 'Backspace' && !query && stack.length) {
      e.preventDefault();
      back();
    } else if (e.key === 'Escape' && stack.length) {
      e.preventDefault();
      e.stopPropagation();
      back();
    }
  };

  // Group headers only when not searching, where the filtered rows are one ranked list; search results keep theirs.

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        aria-label="Command palette"
        data-command-palette=""
        flush
        showCloseButton={false}
        finalFocus={() => {
          const prev = lastFocused.current;
          if (prev?.isConnected) return prev;

          return document.querySelector<HTMLElement>(COMPOSER_INPUT) ?? false;
        }}
        overlayClassName={paletteOverlayClass}
        className={paletteContentClass}
        onKeyDown={onKeyDown}
      >
        {parent && (
          <div className="flex items-center gap-1 px-3 pt-2.5 text-xs text-muted-ink">
            {stack.map(s => (
              <span key={s.id} className="flex items-center gap-1">
                {s.label}
                <ChevronRightIcon className="size-3" />
              </span>
            ))}
          </div>
        )}
        <CommandSearch
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={shown.length > 0}
          aria-controls={shown.length > 0 ? listId : undefined}
          aria-activedescendant={
            shown[active] ? `${listId}-${active}` : undefined
          }
          autoFocus
          // A row that keeps the palette open (`back`) may open something that grabs focus, like a new thread's
          // composer; take it back so the keys keep working here.
          onBlur={e => {
            const input = e.currentTarget;
            const dialog = input.closest('[role="dialog"]');
            if (!dialog?.contains(e.relatedTarget as Node | null))
              requestAnimationFrame(
                () => isOpen.current && input.isConnected && input.focus(),
              );
          }}
          value={query}
          onChange={e => {
            reselect.current = undefined;
            rescroll.current = undefined;
            if (list.current) list.current.scrollTop = 0;
            setQuery(e.target.value);
          }}
          placeholder={parent?.placeholder ?? 'Search commands and workspaces…'}
        />
        {/* No scrollbar track: the app's is 10px and invisible until scrolling, which left the rows lopsided. */}
        <div
          ref={list}
          role={shown.length > 0 ? 'listbox' : 'status'}
          aria-label="Command palette results"
          id={listId}
          className="max-h-90 overflow-y-auto p-1 [&::-webkit-scrollbar]:w-0"
        >
          {shown.length === 0 && !searching && (
            <CommandNote>{empty}</CommandNote>
          )}
          {shown.map((c, i) => {
            const prevGroup = i > 0 ? shown[i - 1]?.group : undefined;
            const header =
              c.group !== prevGroup &&
              // Rows after a headed group need a heading too, or they'd seem to belong to it.
              (!term ||
                searchGroups.has(c.group) ||
                (prevGroup !== undefined && searchGroups.has(prevGroup)))
                ? c.group
                : undefined;

            const meta =
              c.unavailable ?? (term ? (c.searchMeta ?? c.meta) : c.meta);

            const item = (
              <CommandItem
                role="option"
                id={`${listId}-${i}`}
                aria-selected={i === active}
                aria-disabled={c.unavailable ? true : undefined}
                tabIndex={-1}
                data-index={i}
                active={i === active}
                className={cn(
                  paletteItemClass,
                  c.detail && 'h-auto py-1.5',
                  c.expand && 'relative pr-9',
                  c.unavailable && 'cursor-default [&_svg]:opacity-50',
                )}
                onMouseMove={() => setPicked(c.id)}
                // Focus stays in the search box, so typing still filters after a click opens or leaves a list.
                onMouseDown={e => e.preventDefault()}
                title={
                  c.expand
                    ? expanded.has(c.id)
                      ? 'Press Tab to collapse.'
                      : 'Press Tab to expand.'
                    : undefined
                }
                onClick={event => {
                  if (
                    event.target instanceof Element &&
                    event.target.closest('[data-expand]')
                  )
                    toggle(c);
                  else choose(c);
                }}
              >
                {c.icon}
                {c.detail ? (
                  <span className="flex min-w-0 flex-1 flex-col text-left">
                    <span className={cn('truncate', c.labelClassName)}>
                      {c.label}
                    </span>
                    <span className="truncate text-xs text-muted-ink">
                      {c.detail}
                    </span>
                  </span>
                ) : (
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate',
                      c.labelClassName,
                      c.unavailable && 'opacity-50',
                    )}
                  >
                    {c.label}
                  </span>
                )}
                {meta && (
                  // The reason is what's worth reading on a row that can't run.
                  <CommandMeta
                    className={c.unavailable ? 'text-muted-ink' : undefined}
                  >
                    {meta}
                  </CommandMeta>
                )}
                {c.items && (
                  <ChevronRightIcon className="size-3.5 text-muted-ink" />
                )}
                {c.expand && (
                  <span
                    aria-hidden="true"
                    data-expand=""
                    className="absolute top-1.5 right-1.5 rounded-(--radius-xs) p-1.5 text-muted-ink hover:bg-floor-hover hover:text-ink"
                  >
                    <ChevronDownIcon
                      className={cn(
                        'size-3.5 transition-transform',
                        !expanded.has(c.id) && '-rotate-90',
                      )}
                    />
                  </span>
                )}
              </CommandItem>
            );

            return (
              <Fragment key={c.id}>
                {header && <CommandLabel>{header}</CommandLabel>}
                {item}
                {expanded.has(c.id) && (
                  // Edge to edge: out past the list's padding to the palette's sides.
                  <div className="-mx-1 mt-1 mb-1">
                    {details.get(c.id) ?? <CommandNote>Loading…</CommandNote>}
                  </div>
                )}
              </Fragment>
            );
          })}
          {truncatedCount > 0 && (
            <CommandNote>
              Showing top {MAX_SHOWN} of {MAX_SHOWN + truncatedCount} matches —
              type more to narrow.
            </CommandNote>
          )}
          {searching && <CommandNote>Searching files…</CommandNote>}
          {results && !Array.isArray(results) && (
            <CommandNote>{results.error}</CommandNote>
          )}
        </div>
        <CommandFooter
          className={paletteFooterClass}
          keys={[
            ['↑↓', 'Navigate'],
            ...enterHint(shown[active]),
            ...(shown[active]?.expand && !shown[active]?.items
              ? [['tab', 'Expand'] as [string, string]]
              : []),
            ...(stack.length
              ? [
                  [keyHint('tab', ['shift'], {spaced: true}), 'Back'] as [
                    string,
                    string,
                  ],
                ]
              : []),
            ['esc', stack.length ? 'Back' : 'Close'],
          ]}
        />
      </DialogContent>
    </Dialog>
  );
}
