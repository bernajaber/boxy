import {
  type AgentSession,
  type AgentSessionAgent,
  type AgentSessionScope,
  MAX_SESSION_QUERY_CHARS,
} from '@n8n-werk/protocol/host-api/agent-sessions';
import type {Place} from '@n8n-werk/protocol/host-api/inputs';
import {
  CheckIcon,
  CopyIcon,
  FolderOpenIcon,
  Loader2Icon,
  MessageSquarePlusIcon,
  PlayIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import {type ReactElement, useEffect, useMemo, useState} from 'react';

import {
  PanelAction,
  PanelEmpty,
  PanelHeader,
  PanelSubTabs,
} from '@/components/panel-header';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {useArtifacts} from '@/features/artifacts/context';
import {type Edge, SplitContextSubmenu} from '@/features/panes';
import {local as localApi} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

import {groupSessionsByTime, shortCwd} from './agent-sessions-pure';
import {resumeCommand} from './resume-command';
import {SessionTranscriptDialog} from './session-transcript-dialog';
import {useAgentSessions} from './use-agent-sessions';

type AgentFilter = 'all' | AgentSessionAgent;

/** A session's own id plus its agent: matches land by this pair, since the two agents' ids share no namespace. */
function matchKey(agent: AgentSession['agent'], id: string): string {
  return `${agent}:${id}`;
}

/** What the last finished search of session bodies found, or why it failed. */
interface BodySearch {
  key: string;
  map: Map<string, string>;
  error: string | null;
}

const NOT_SEARCHED: BodySearch = {key: '', map: new Map(), error: null};

/** How long to wait after typing stops before searching session bodies on the host. */
const SEARCH_DEBOUNCE_MS = 250;

const AGENT_LABEL: Record<AgentSessionAgent, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

const AGENT_SHORT: Record<AgentSessionAgent, string> = {
  claude: 'Claude',
  codex: 'Codex',
};

function canImportToLoop(session: AgentSession): boolean {
  return session.agent === 'claude';
}

function CopySessionIdButton({id}: {id: string}) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      title="Copy session id"
      aria-label="Copy session id"
      onClick={e => {
        e.stopPropagation();
        void navigator.clipboard.writeText(id);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      }}
      className="flex size-6 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft hover:bg-floor-hover hover:text-ink"
    >
      {copied ? (
        <CheckIcon size={12} className="text-diff-insert-ink" />
      ) : (
        <CopyIcon size={12} />
      )}
    </button>
  );
}

function SessionContextMenu({
  session,
  onRun,
  onImport,
  onOpen,
  children,
}: {
  session: AgentSession;
  onRun?: (command: string, split?: Edge) => void;
  onImport?: (session: AgentSession) => void;
  onOpen: (session: AgentSession) => void;
  children: ReactElement;
}) {
  const {canSplit} = useArtifacts();
  const command = onRun && resumeCommand(session);
  const canImport = Boolean(onImport && canImportToLoop(session));

  return (
    <ContextMenu>
      <ContextMenuTrigger render={children} />
      <ContextMenuContent>
        <DropdownMenuItem onClick={() => onOpen(session)}>
          View transcript
        </DropdownMenuItem>
        {canImport && onImport && (
          <DropdownMenuItem onClick={() => onImport(session)}>
            Continue in Boxy
          </DropdownMenuItem>
        )}
        {command && (
          <>
            <DropdownMenuItem onClick={() => onRun(command)}>
              Resume in terminal
            </DropdownMenuItem>
            {canSplit && (
              <SplitContextSubmenu
                label="Resume in split"
                onSplit={edge => onRun(command, edge)}
              />
            )}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={() => void navigator.clipboard.writeText(session.id)}
        >
          Copy session id
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() =>
            void localApi()?.revealAgentSessionFile(session.filePath)
          }
        >
          Reveal file
        </DropdownMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function SessionRow({
  session,
  snippet,
  showCwd,
  importing,
  onRun,
  onImport,
  onOpen,
}: {
  session: AgentSession;
  /** The matching text from a content search, shown under the meta line. */
  snippet?: string;
  showCwd: boolean;
  importing: boolean;
  onRun?: (command: string, split?: Edge) => void;
  onImport?: (session: AgentSession) => void;
  onOpen: (session: AgentSession) => void;
}) {
  const command = onRun && resumeCommand(session);
  const canImport = Boolean(onImport && canImportToLoop(session));
  const cwd = showCwd ? shortCwd(session.cwd) : null;

  return (
    <SessionContextMenu
      session={session}
      onRun={onRun}
      onImport={onImport}
      onOpen={onOpen}
    >
      <div className="group relative flex items-start rounded-(--radius-sm) px-2 py-1.5 transition-colors hover:bg-floor-hover [@media(hover:none)]:flex-wrap [@media(hover:none)]:gap-x-2 [@media(hover:none)]:gap-y-1">
        <button
          type="button"
          aria-label={`Open session ${session.title}`}
          className="min-w-0 flex-1 cursor-pointer text-left [@media(hover:none)]:basis-36"
          onClick={() => onOpen(session)}
        >
          <div className="truncate text-[12.5px] font-medium text-ink">
            {session.title}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-soft">
            <span className="shrink-0 rounded-(--radius-xs) bg-surface px-1.5 py-[1px] text-[10px] font-medium text-muted-ink">
              {AGENT_LABEL[session.agent]}
            </span>
            <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
              {relativeTime(new Date(session.updatedAt).getTime())}
            </span>
            {cwd && (
              <>
                <span aria-hidden>·</span>
                <span
                  title={session.cwd ?? undefined}
                  className="min-w-0 truncate font-mono text-[10.5px]"
                >
                  {cwd}
                </span>
              </>
            )}
          </div>
          {snippet && (
            <div className="mt-1 truncate text-[11px] text-muted-ink italic">
              {snippet}
            </div>
          )}
        </button>
        <div
          className={cn(
            // Drawn over the row's right end on hover, so the title gets the row's full width the rest of the time.
            'absolute top-1 right-1 flex items-center gap-0.5 rounded-(--radius-xs) pl-1 transition-opacity [background:linear-gradient(var(--color-floor-hover),var(--color-floor-hover)),var(--color-canvas)] [@media(hover:none)]:static [@media(hover:none)]:ml-auto [@media(hover:none)]:shrink-0 [@media(hover:none)]:pl-0 [@media(hover:none)]:[background:none] [@media(hover:none)]:opacity-100',
            importing
              ? 'opacity-100'
              : 'pointer-events-none opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:none)]:pointer-events-auto',
          )}
        >
          {canImport && onImport && (
            <button
              type="button"
              disabled={importing}
              title="Continue in Boxy"
              aria-label="Continue in Boxy"
              onClick={e => {
                e.stopPropagation();
                onImport(session);
              }}
              className="flex size-6 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft hover:bg-floor-hover hover:text-ink disabled:cursor-wait disabled:opacity-60"
            >
              {importing ? (
                <Loader2Icon size={12} className="animate-spin" />
              ) : (
                <MessageSquarePlusIcon size={12} />
              )}
            </button>
          )}
          {command && (
            <button
              type="button"
              title="Resume in a new terminal tab"
              aria-label="Resume in a new terminal tab"
              onClick={e => {
                e.stopPropagation();
                onRun(command);
              }}
              className="flex size-6 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft hover:bg-floor-hover hover:text-ink"
            >
              <PlayIcon size={12} />
            </button>
          )}
          <CopySessionIdButton id={session.id} />
          <button
            type="button"
            title="Reveal file"
            aria-label="Reveal file"
            onClick={e => {
              e.stopPropagation();
              void localApi()?.revealAgentSessionFile(session.filePath);
            }}
            className="flex size-6 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft hover:bg-floor-hover hover:text-ink"
          >
            <FolderOpenIcon size={12} />
          </button>
        </div>
      </div>
    </SessionContextMenu>
  );
}

/** The right panel's Agents tab: past sessions of coding agents (Claude Code, Codex, …) in the project. */
export function AgentSessionsPanel(props: {
  place: Place | null;
  /** Whether the tab is in front. */
  active: boolean;
  /** Whether the current workspace is a git repository (labels the local tab "This checkout" vs "This workspace"). */
  hasGit?: boolean;
  /** Runs a command (resuming a session) in a new terminal tab of the checkout; absent without a local host. */
  onRun?: (command: string, split?: Edge) => void;
}): ReactElement {
  const {place, active, hasGit = true, onRun} = props;
  const [scope, setScope] = useState<AgentSessionScope>('checkout');
  const [agentFilter, setAgentFilter] = useState<AgentFilter>('all');
  const [query, setQuery] = useState('');
  const [matchState, setMatchState] = useState<BodySearch>(NOT_SEARCHED);

  const [open, setOpen] = useState<AgentSession | null>(null);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const {checkoutSessions, allSessions, loading, error, reload} =
    useAgentSessions(place, active);

  const handleImport = async (session: AgentSession) => {
    const api = localApi();
    if (!api || !place || importingId) return;
    const key = matchKey(session.agent, session.id);
    setImportingId(key);
    setImportError(null);

    try {
      await api.importAgentSession(
        session.filePath,
        session.agent,
        place.workspaceId,
      );

      setOpen(null);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingId(null);
    }
  };

  const sessions = scope === 'checkout' ? checkoutSessions : allSessions;

  const trimmedQuery = query.trim();
  const matchSearchKey =
    place && trimmedQuery
      ? `${place.workspaceId}:${place.worktreeId ?? ''}:${scope}:${trimmedQuery}`
      : '';

  const searching = matchSearchKey !== '' && matchState.key !== matchSearchKey;
  const searchError =
    matchState.key === matchSearchKey ? matchState.error : null;

  const matches = useMemo(
    () =>
      matchSearchKey && matchState.key === matchSearchKey
        ? matchState.map
        : new Map<string, string>(),
    [matchSearchKey, matchState],
  );

  // Body content search, on the host: debounced, and cleared as soon as the query is empty.
  useEffect(() => {
    const api = localApi();

    if (!place || !api || !trimmedQuery) {
      return undefined;
    }

    // A search takes seconds; one started for an older query mustn't land over a newer one.
    let stale = false;

    const timer = setTimeout(() => {
      void api
        .searchAgentSessions(place, scope, trimmedQuery)
        .then(results => {
          if (!stale)
            setMatchState({
              key: matchSearchKey,
              map: new Map(
                results.map(r => [matchKey(r.agent, r.id), r.snippet]),
              ),
              error: null,
            });
        })
        .catch((err: unknown) => {
          if (!stale)
            setMatchState({
              key: matchSearchKey,
              map: new Map(),
              error: ipcErrorMessage(err),
            });
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      stale = true;
      clearTimeout(timer);
      // The same query typed again is a new try.
      setMatchState(state => (state.error ? NOT_SEARCHED : state));
    };
  }, [place, scope, trimmedQuery, matchSearchKey]);

  const counts = useMemo(() => {
    let claude = 0;
    let codex = 0;

    for (const s of sessions) {
      if (s.agent === 'claude') claude += 1;
      else codex += 1;
    }

    return {claude, codex};
  }, [sessions]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();

    return sessions.filter(s => {
      if (agentFilter !== 'all' && s.agent !== agentFilter) return false;
      if (!q) return true;

      return (
        s.title.toLowerCase().includes(q) ||
        (s.cwd?.toLowerCase().includes(q) ?? false) ||
        matches.has(matchKey(s.agent, s.id))
      );
    });
  }, [sessions, agentFilter, query, matches]);

  const groups = useMemo(() => groupSessionsByTime(filtered), [filtered]);

  if (!place)
    return (
      <p className="px-4 py-2 type-small text-muted-ink">
        No checkout is open.
      </p>
    );

  if (!localApi())
    return (
      <p className="px-4 py-2 type-small text-muted-ink">
        ADE Sessions need a host running on this computer.
      </p>
    );

  const summaryParts: string[] = [];
  if (counts.claude > 0) summaryParts.push(`${counts.claude} Claude Code`);
  if (counts.codex > 0) summaryParts.push(`${counts.codex} Codex`);

  let emptyTitle = 'No sessions yet';

  if (searching) {
    emptyTitle = 'Searching…';
  } else if (searchError) {
    emptyTitle = "Couldn't search the sessions";
  } else if (query.trim()) {
    emptyTitle = `No sessions matching "${query.trim()}"`;
  } else if (agentFilter !== 'all') {
    emptyTitle = `No ${AGENT_LABEL[agentFilter]} sessions`;
  }

  const nextAgentFilter = (): AgentFilter => {
    if (agentFilter === 'all') return 'claude';
    if (agentFilter === 'claude') return 'codex';

    return 'all';
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelHeader
        title="ADE Sessions"
        actions={
          <Tooltip>
            <TooltipTrigger
              render={
                <PanelAction
                  aria-label="Refresh sessions"
                  onClick={() => void reload()}
                />
              }
            >
              <RefreshCwIcon
                size={13}
                className={cn(loading && 'animate-spin')}
              />
            </TooltipTrigger>
            <TooltipContent side="left">Refresh sessions</TooltipContent>
          </Tooltip>
        }
      >
        {(importError || error || searchError) && (
          <p aria-live="polite" className="mb-2 type-caption text-destructive">
            {importError ?? error ?? searchError}
          </p>
        )}
        <PanelSubTabs
          value={scope}
          onChange={setScope}
          tabs={[
            {
              id: 'checkout',
              label: hasGit ? 'This checkout' : 'This workspace',
              count: checkoutSessions.length,
            },
            {id: 'all', label: 'All sessions', count: allSessions.length},
          ]}
        />
      </PanelHeader>

      {/* Single scrollable tab body */}
      <div className="min-h-0 flex-1 overflow-y-auto pb-4">
        <div className="flex items-center gap-1.5 px-3 py-2">
          <div className="relative flex-1">
            <SearchIcon
              size={12}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-soft"
            />
            <input
              dir="auto"
              type="text"
              aria-label="Search sessions"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search sessions…"
              maxLength={MAX_SESSION_QUERY_CHARS}
              className="h-7 w-full rounded-(--radius-sm) bg-surface pr-7 pl-7 text-[12px] text-ink placeholder:text-muted-soft focus:ring-1 focus:ring-hairline focus:outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery('')}
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-muted-soft hover:text-ink"
              >
                <XIcon size={12} />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setAgentFilter(nextAgentFilter())}
            title="Filter by agent (All / Claude Code / Codex)"
            className={cn(
              'flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-(--radius-sm) px-2 text-[11px] transition-colors',
              agentFilter !== 'all'
                ? 'bg-selected/15 text-ink'
                : 'bg-surface text-muted-soft hover:bg-floor-hover hover:text-ink',
            )}
          >
            <span>
              {agentFilter === 'all' ? 'All agents' : AGENT_SHORT[agentFilter]}
            </span>
          </button>
        </div>

        {summaryParts.length > 0 && (
          <div className="px-3.5 pb-1 text-[11px] text-muted-soft">
            {summaryParts.join(' · ')}
          </div>
        )}

        {groups.length === 0 ? (
          <PanelEmpty title={emptyTitle}>
            {scope === 'checkout'
              ? `Claude Code and Codex sessions run in this ${hasGit ? 'checkout' : 'workspace'} will appear here.`
              : 'Claude Code and Codex sessions on this machine will appear here.'}
          </PanelEmpty>
        ) : (
          <div className="divide-y divide-hairline-soft">
            {groups.map(group => (
              <section key={group.bucket} className="px-2.5 py-2.5">
                <div className="mb-1.5 flex items-center justify-between px-1.5">
                  <span className="flex items-center gap-1.5 text-[11px] font-medium tracking-[0.02em] text-muted-soft">
                    <span>{group.bucket}</span>
                    <span className="rounded-full bg-surface px-1.5 py-[1px] font-mono text-[10px] text-muted-soft tabular-nums">
                      {group.sessions.length}
                    </span>
                  </span>
                </div>
                <div className="space-y-0.5">
                  {group.sessions.map(session => {
                    const key = matchKey(session.agent, session.id);

                    return (
                      <SessionRow
                        key={key}
                        session={session}
                        snippet={matches.get(key)}
                        showCwd={scope === 'all'}
                        importing={importingId === key}
                        onRun={onRun}
                        onImport={s => void handleImport(s)}
                        onOpen={setOpen}
                      />
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>

      <SessionTranscriptDialog
        session={open}
        importing={
          open !== null && importingId === matchKey(open.agent, open.id)
        }
        onClose={() => setOpen(null)}
        onRun={onRun}
        onImport={
          open && canImportToLoop(open) ? s => void handleImport(s) : undefined
        }
      />
    </div>
  );
}
