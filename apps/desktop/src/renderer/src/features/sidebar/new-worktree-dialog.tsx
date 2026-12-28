import type {CreateWorktreeInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BranchChoice,
  Placement,
  PullRequestChoice,
} from '@n8n-werk/protocol/host-api/types';
import {
  ChevronRightIcon,
  CloudDownloadIcon,
  FolderGit2Icon,
  GitBranchIcon,
  GitBranchPlusIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
} from 'lucide-react';
import {
  Fragment,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {useStoredState} from '@/app/use-stored-state';
import {SpinnerIcon} from '@/components/icons';
import {
  CommandFooter,
  CommandItem,
  CommandLabel,
  CommandMeta,
  CommandNote,
  CommandSearch,
} from '@/components/ui/command';
import {Dialog, DialogContent} from '@/components/ui/dialog';
import {
  paletteContentClass,
  paletteFooterClass,
  paletteItemClass,
  paletteOverlayClass,
} from '@/features/command-palette/command-palette';
import {host} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

type Fetch = 'fetching' | 'done' | 'failed';

/** Fetches the remotes once, when the dialog opens, so branches pushed since the last fetch show up. */
function useFetch(workspaceId: string, placement: Placement): Fetch {
  const [state, setState] = useState<Fetch>('fetching');
  useEffect(() => {
    let live = true;
    host
      .fetchBranches(workspaceId, placement)
      .catch(() => false)
      .then(ok => live && setState(ok ? 'done' : 'failed'));

    return () => {
      live = false;
    };
  }, [workspaceId, placement]);

  return state;
}

/**
 * Every branch, read once when the dialog opens and again once the fetch is over. Typing filters this list rather than
 * asking git again: in a repository with thousands of branches each read takes a noticeable moment.
 */
function useBranches(
  workspaceId: string,
  placement: Placement,
  fetched: Fetch,
): BranchChoice[] | null {
  const [branches, setBranches] = useState<BranchChoice[] | null>(null);
  useEffect(() => {
    let live = true;
    host
      .listBranches(workspaceId, '', placement)
      .then(list => live && setBranches(list))
      .catch(() => live && setBranches(b => b ?? []));

    return () => {
      live = false;
    };
  }, [workspaceId, placement, fetched]);

  return branches;
}

function usePullRequests(
  workspaceId: string,
  placement: Placement,
): PullRequestChoice[] | null {
  const [prs, setPrs] = useState<PullRequestChoice[] | null>(null);
  useEffect(() => {
    if (placement !== 'local') return;

    let live = true;
    host
      .listPullRequests(workspaceId, placement)
      .then(list => live && setPrs(list))
      .catch(() => live && setPrs(prev => prev ?? []));

    return () => {
      live = false;
    };
  }, [workspaceId, placement]);

  return placement === 'local' ? prs : [];
}

/** Recognizes `#482`, `482`, or a GitHub pull request URL. */
function parsePrNumber(raw: string): number | null {
  const q = raw.trim();
  const urlMatch = q.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/i);
  if (urlMatch) return Number(urlMatch[1]);
  const numMatch = q.match(/^#?(\d{1,7})$/);

  if (numMatch) {
    const n = Number(numMatch[1]);

    return n >= 1 ? n : null;
  }

  return null;
}

function matchesPr(pr: PullRequestChoice, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const parsed = parsePrNumber(q);
  if (parsed !== null && pr.number === parsed) return true;

  return (
    `#${pr.number}`.includes(q) ||
    pr.title.toLowerCase().includes(q) ||
    pr.author.toLowerCase().includes(q.replace(/^@/, '')) ||
    pr.branch.toLowerCase().includes(q)
  );
}

type PickerTab = 'all' | 'branches' | 'prs';
const isPickerTab = (v: unknown): v is PickerTab =>
  v === 'all' || v === 'branches' || v === 'prs';

const ALL_TAB_PR_CAP = 3;

/** Rows shown of each kind, local and remote-only, so a long list stays quick to draw; typing narrows it. */
const SHOWN = 60;

/** The free branches whose name has `query` in it, at most `SHOWN` local and `SHOWN` remote-only ones. */
function filter(all: Branch[], query: string): Branch[] {
  const q = query.toLowerCase();
  const counts = {local: 0, remote: 0};

  return all.filter(b => {
    if (b.taken) return false;
    if (q && !b.name.toLowerCase().includes(q)) return false;
    const kind = b.remote ? 'remote' : 'local';

    return counts[kind]++ < SHOWN;
  });
}

/** One branch as the dialog shows it: a remote one goes by its plain name, as the local branch it will become. */
interface Branch {
  /** Shown, and the local branch's name: `feat/x` for `origin/feat/x`. */
  name: string;
  /** The remote it's only on, e.g. `origin`; null for a local branch. */
  remote: string | null;
  /** What git is given: the local branch, or the remote ref a local one is made to track. */
  ref: string;
  committedAt: number;
  /** Why it can't get a worktree, e.g. "in Local". */
  taken: string | null;
  isDefault: boolean;
  /** Where it's checked out, when a worktree Boxy doesn't track has it: picking it adds that worktree as it is. */
  path: string | null;
}

/**
 * One row per branch name: a local branch hides its remote twin (the host marks the twin taken), a remote-only one
 * drops its remote's prefix, and merge-queue branches are left out. Local ones first, default leading, then newest.
 */
function merge(list: BranchChoice[]): Branch[] {
  const seen = new Set<string>();
  const out: Branch[] = [];

  for (const b of list) {
    if (b.kind === 'remote' && b.taken) continue;
    if (b.name.includes('gh-readonly-queue/')) continue;
    const slash = b.name.indexOf('/');
    const remote = b.kind === 'remote' ? b.name.slice(0, slash) : null;
    const name = remote ? b.name.slice(slash + 1) : b.name;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      remote,
      ref: b.name,
      committedAt: b.committedAt,
      taken: b.kind === 'local' ? b.taken : null,
      isDefault: b.isDefault,
      path: b.worktreePath ?? null,
    });
  }

  return out.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      b.committedAt - a.committedAt,
  );
}

/** Local branches first, then the worktrees on disk, then the ones only on a remote. */
const rank = (b: Branch) => (b.remote ? 2 : b.path ? 1 : 0);

/** A path with the home folder shown as `~`. */
const tildify = (path: string) =>
  path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');

type PrGroup = 'Review requested' | 'Yours' | 'All open' | 'Pull requests';

type Row =
  | {kind: 'pr'; pr: PullRequestChoice; group: PrGroup}
  | {kind: 'pr-number'; number: number}
  | {kind: 'more-prs'; remaining: number}
  | {kind: 'create'; name: string}
  | {kind: 'branch'; branch: Branch};

/**
 * Starts a worktree, in the command palette's look: pick a branch, or type a name to make a new one from Local's
 * branch. A branch only on the remote shows as the local branch it becomes, which is made to track it.
 */
export function NewWorktreeDialog({
  workspaceId,
  placement = 'local',
  current,
  onClose,
  onCreate,
}: {
  workspaceId: string;
  /** The machine it's made on: this computer, or the project's cloud machine. */
  placement?: Placement;
  /** Local's branch, which a new branch starts from. */
  current: string | null;
  onClose: () => void;
  /** Starts making it. The dialog closes at once: making a worktree can take a while, so its progress is a notice. */
  onCreate: (input: CreateWorktreeInput) => void;
}): ReactNode {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [savedTab, setSavedTab] = useStoredState<PickerTab>(
    'n8n-werk:worktree-picker-tab',
    'all',
    isPickerTab,
  );

  const list = useRef<HTMLDivElement>(null);

  const fetched = useFetch(workspaceId, placement);
  const found = useBranches(workspaceId, placement, fetched);
  const prs = usePullRequests(workspaceId, placement);
  const hasPrs = placement === 'local' && (prs?.length ?? 0) > 0;
  const tab: PickerTab = hasPrs ? savedTab : 'all';
  const all = useMemo(() => merge(found ?? []), [found]);
  const matches = useMemo(() => filter(all, query.trim()), [all, query]);

  // Always start new worktrees from origin/<default> so they begin from the latest default branch, regardless of what
  // Local has checked out (falling back to the local default branch, then current when offline or without a remote).
  const createFrom = useMemo(() => {
    if (!found) return current;
    const def = found.find(b => b.kind === 'local' && b.isDefault)?.name;

    if (def) {
      const remoteRef = `origin/${def}`;

      if (found.some(b => b.kind === 'remote' && b.name === remoteRef)) {
        return remoteRef;
      }

      return def;
    }

    return current;
  }, [current, found]);

  // Spaces become dashes, since a branch name can't have them.
  const trimmed = query.trim();
  const parsedPr = placement === 'local' ? parsePrNumber(trimmed) : null;
  const prMatches = useMemo(
    () => (prs ?? []).filter(pr => matchesPr(pr, trimmed)),
    [prs, trimmed],
  );

  const name = trimmed.replace(/\s+/g, '-');
  const same = all.find(b => b.name === name);
  const prRows: Row[] = useMemo(() => {
    if (tab === 'branches') return [];
    const out: Row[] = [];

    if (parsedPr !== null && !prMatches.some(p => p.number === parsedPr)) {
      out.push({kind: 'pr-number', number: parsedPr});
    }

    if (tab === 'prs') {
      const reviewReq = prMatches.filter(p => p.reviewRequested);
      const yours = prMatches.filter(p => !p.reviewRequested && p.authoredByMe);
      const rest = prMatches.filter(p => !p.reviewRequested && !p.authoredByMe);
      for (const pr of reviewReq)
        out.push({kind: 'pr', pr, group: 'Review requested'});
      for (const pr of yours) out.push({kind: 'pr', pr, group: 'Yours'});
      for (const pr of rest) out.push({kind: 'pr', pr, group: 'All open'});

      return out;
    }

    if (trimmed) {
      for (const pr of prMatches.slice(0, 5))
        out.push({kind: 'pr', pr, group: 'Pull requests'});

      return out;
    }

    const capped = prMatches.slice(0, ALL_TAB_PR_CAP);
    for (const pr of capped) out.push({kind: 'pr', pr, group: 'Pull requests'});

    if (prMatches.length > ALL_TAB_PR_CAP) {
      out.push({
        kind: 'more-prs',
        remaining: prMatches.length - ALL_TAB_PR_CAP,
      });
    }

    return out;
  }, [parsedPr, prMatches, tab, trimmed]);

  const branchRows: Row[] = [
    ...matches.map(b => ({kind: 'branch' as const, branch: b})),
    ...(name && !same && (tab === 'branches' || parsedPr === null)
      ? [{kind: 'create' as const, name}]
      : []),
  ];

  const rows: Row[] =
    tab === 'prs'
      ? prRows
      : tab === 'branches'
        ? branchRows
        : [...prRows, ...branchRows];

  // Rows arrive as the search returns, so the highlight stays within them.
  const at = Math.min(active, Math.max(rows.length - 1, 0));
  const row = rows[at];

  useEffect(() => {
    list.current
      ?.querySelector(`[data-index="${at}"]`)
      ?.scrollIntoView({block: 'nearest'});
  }, [at]);

  const choose = (r: Row | undefined) => {
    if (!r) return;

    if (r.kind === 'more-prs') {
      setSavedTab('prs');
      setActive(0);

      return;
    }

    onCreate(
      r.kind === 'pr'
        ? {pr: r.pr.number, placement}
        : r.kind === 'pr-number'
          ? {pr: r.number, placement}
          : r.kind === 'create'
            ? {branch: r.name, placement}
            : r.branch.path
              ? {adopt: r.branch.path, placement}
              : {existing: r.branch.ref, placement},
    );

    onClose();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const n = rows.length;

    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault();
      setActive(n ? (at + 1) % n : 0);
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault();
      setActive(n ? (at - 1 + n) % n : 0);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(row);
    }
  };

  // A branch that's checked out somewhere already can't get a worktree; say so when it's the one typed.
  let empty: ReactNode = 'No branches yet';
  if (!found) empty = 'Loading branches…';
  else if (same?.taken) empty = `${same.name} is already open ${same.taken}`;
  else if (query.trim()) empty = 'No matches';

  const meta = (r: Row) => {
    if (r.kind === 'pr') {
      const tag = r.pr.worktreeId
        ? 'Checked out'
        : r.pr.reviewRequested
          ? 'Review requested'
          : r.pr.authoredByMe
            ? 'Yours'
            : null;

      const parts = [
        `@${r.pr.author}`,
        tag,
        r.pr.updatedAt ? relativeTime(r.pr.updatedAt) : null,
      ].filter(Boolean);

      return parts.join(' · ');
    }

    if (r.kind === 'pr-number') return 'Check out PR';
    if (r.kind === 'more-prs') return '';
    if (r.kind === 'create') return createFrom && `from ${createFrom}`;

    if (r.branch.path) return tildify(r.branch.path);

    return r.branch.isDefault ? 'default' : relativeTime(r.branch.committedAt);
  };

  // Local branches and ones only on a remote are listed under their own labels.
  const group = (r: Row | undefined) => {
    if (!r) return null;
    if (r.kind === 'pr') return r.group;
    if (r.kind === 'pr-number') return 'Pull requests';
    if (r.kind === 'more-prs') return 'Pull requests';
    if (r.kind !== 'branch') return null;
    if (r.branch.path) return 'Worktrees on disk';
    if (r.branch.remote) return `On ${r.branch.remote}`;

    return query.trim() ? 'Branches' : 'Recent branches';
  };

  const icon = (r: Row) => {
    if (r.kind === 'pr')
      return r.pr.isDraft ? (
        <GitPullRequestDraftIcon />
      ) : (
        <GitPullRequestIcon />
      );
    if (r.kind === 'pr-number') return <GitPullRequestIcon />;
    if (r.kind === 'more-prs') return <ChevronRightIcon />;
    if (r.kind === 'create') return <GitBranchPlusIcon />;
    if (r.branch.path) return <FolderGit2Icon />;

    return r.branch.remote ? <CloudDownloadIcon /> : <GitBranchIcon />;
  };

  const enter =
    row?.kind === 'pr' || row?.kind === 'pr-number'
      ? 'Check out PR'
      : row?.kind === 'more-prs'
        ? 'Show all PRs'
        : row?.kind === 'create'
          ? 'Create'
          : row?.branch.path
            ? 'Add to sidebar'
            : 'Open';

  const placeholder =
    placement !== 'local' || tab === 'branches'
      ? 'Find a branch, or name a new one…'
      : tab === 'prs'
        ? 'Filter PRs by #, title, author, or branch…'
        : 'Find a branch, PR # or URL, or name a new one…';

  const originStatus =
    fetched === 'fetching' ? (
      <>
        <SpinnerIcon size={11} />
        Checking origin…
      </>
    ) : fetched === 'failed' ? (
      'Couldn’t reach origin'
    ) : null;

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent
        flush
        showCloseButton={false}
        overlayClassName={paletteOverlayClass}
        className={paletteContentClass}
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center gap-1.5 px-3 pt-2.5 text-xs text-muted-ink">
          <span className="flex-1">
            {placement === 'cloud' ? 'New cloud worktree' : 'New worktree'}
          </span>
          {hasPrs && (
            <div
              role="tablist"
              aria-label="Worktree source"
              className="flex items-center rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[11px]"
            >
              {(['all', 'branches', 'prs'] as const).map(t => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  aria-selected={tab === t}
                  onClick={() => {
                    setSavedTab(t);
                    setActive(0);
                  }}
                  className={cn(
                    'flex cursor-pointer items-center gap-1 rounded-[calc(var(--radius-control)-2px)] px-2 py-0.5 transition-colors',
                    tab === t
                      ? 'bg-surface font-medium text-ink shadow-xs'
                      : 'text-muted-ink hover:text-ink',
                  )}
                >
                  <span>
                    {t === 'all'
                      ? 'All'
                      : t === 'branches'
                        ? 'Branches'
                        : 'PRs'}
                  </span>
                  {t === 'prs' && (
                    <span className="font-mono text-[10px] text-muted-soft tabular-nums">
                      {prs?.length}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
        <CommandSearch
          autoFocus
          value={query}
          onChange={e => {
            setQuery(e.target.value);
            setActive(0);
          }}
          placeholder={placeholder}
        />
        {/* No scrollbar track, as in the palette. */}
        <div
          ref={list}
          className="max-h-90 overflow-y-auto p-1 [&::-webkit-scrollbar]:w-0"
        >
          {rows.length === 0 && <CommandNote>{empty}</CommandNote>}
          {rows.map((r, i) => {
            const label = group(r);

            const rowKey =
              r.kind === 'pr'
                ? `pr:${r.pr.number}`
                : r.kind === 'pr-number'
                  ? `pr-num:${r.number}`
                  : r.kind === 'more-prs'
                    ? 'more-prs'
                    : r.kind === 'create'
                      ? 'create'
                      : r.branch.ref;

            return (
              <Fragment key={rowKey}>
                {label && label !== group(rows[i - 1]) && (
                  <CommandLabel>{label}</CommandLabel>
                )}
                <CommandItem
                  data-index={i}
                  active={i === at}
                  className={paletteItemClass}
                  onMouseMove={() => setActive(i)}
                  onClick={() => choose(r)}
                >
                  {icon(r)}
                  <span className="min-w-0 flex-1 truncate text-left">
                    {r.kind === 'pr' ? (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="shrink-0 font-mono text-[11.5px] text-muted-soft tabular-nums">
                          #{r.pr.number}
                        </span>
                        <span className="truncate">{r.pr.title}</span>
                      </span>
                    ) : r.kind === 'pr-number' ? (
                      <>
                        Check out{' '}
                        <span className="font-medium">PR #{r.number}</span>
                      </>
                    ) : r.kind === 'more-prs' ? (
                      <span className="text-muted-ink">
                        Show {r.remaining} more open PR
                        {r.remaining === 1 ? '' : 's'}…
                      </span>
                    ) : r.kind === 'create' ? (
                      <>
                        Create <span className="font-medium">{r.name}</span>
                      </>
                    ) : (
                      r.branch.name
                    )}
                  </span>
                  <CommandMeta>{meta(r)}</CommandMeta>
                </CommandItem>
              </Fragment>
            );
          })}
        </div>
        <CommandFooter
          className={paletteFooterClass}
          keys={[
            ['↑↓', 'Navigate'],
            ...(row ? [['↵', enter] as [string, ReactNode]] : []),
            ['esc', 'Close'],
          ]}
          right={originStatus}
        />
      </DialogContent>
    </Dialog>
  );
}
