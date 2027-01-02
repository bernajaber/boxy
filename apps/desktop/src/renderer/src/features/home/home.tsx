import type {McpRequest, McpServerStatus, McpView} from '@n8n-werk/protocol';
import type {
  Placement,
  Workspace,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowRightIcon,
  ChevronDownIcon,
  GitBranchIcon,
  GitForkIcon,
  Loader2Icon,
  PlugIcon,
  RotateCwIcon,
} from 'lucide-react';
import {useContext, useEffect, useRef, useState, type ReactNode} from 'react';
import {createPortal} from 'react-dom';

import {CheckIcon, PlusIcon} from '@/components/icons';
import {Mascot} from '@/components/mascot';
import {PlaceMenu} from '@/components/place-menu';
import {StatusDot} from '@/components/status-dot';
import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  pickFreshWorktree,
  useFreshWorktree,
} from '@/features/composer/fresh-worktree';
import {McpLogo} from '@/features/mcp';
import {N8nOnlyBadge} from '@/features/mcp/n8n-only';
import {isN8nOnlyClient} from '@/features/mcp/sign-in-clients';
import {useMcpCatalog} from '@/features/mcp/use-mcp-catalog';
import {useMcpView} from '@/features/mcp/use-mcp-view';
import {ThreadStatusMark} from '@/features/sidebar/thread-row';
import {cachedWorktreeStatus} from '@/features/sidebar/use-worktree-status';
import {ProjectGlyph} from '@/features/workspaces';
import {host} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {subscribeTheme} from '@/lib/theme';
import {cn} from '@/lib/utils';

import {BackdropHostContext} from './backdrop-host';

export function StartError({
  error,
  source,
  card,
  standalone,
  onOpenSettings,
  onEditProject,
  onRetry,
  onNewThread,
}: {
  error: string;
  /** Replaces the plain alert, e.g. the API key card that fixes the error in place. */
  card?: ReactNode;
  /** The card says it all and has the only way out, e.g. deleting a broken worktree: no heading, no settings or project button. */
  standalone?: boolean;
  source: 'workspace' | 'settings' | 'cloud' | 'thread' | null;
  onOpenSettings: () => void;
  onEditProject: () => void;
  onRetry?: () => void;
  onNewThread?: () => void;
}) {
  const isLoadFailure = source === 'thread' || source === null;
  const heading =
    source === 'thread'
      ? "Couldn't open this thread"
      : source === null
        ? 'Something went wrong'
        : 'Almost ready to build';

  return (
    // Laid out like the new thread greeting, so a setup gap reads as a step, not a crash.
    <div className="relative isolate flex min-h-full w-full animate-[rise-in_300ms_var(--ease-out)] flex-col items-center justify-center gap-5 px-6 py-10 text-center">
      <PixelDither />
      <Mascot size={88} expression="worried" />
      {standalone ? (
        card
      ) : (
        <>
          <div className="flex max-w-[440px] flex-col gap-1.5">
            <h1 className="text-[20px] leading-tight font-normal text-ink">
              {heading}
            </h1>
            {!card && <p className="type-small text-muted-ink">{error}</p>}
          </div>
          {card && <div className="w-full max-w-[560px] text-left">{card}</div>}
        </>
      )}
      {standalone ? null : source === 'workspace' ? (
        <Button
          onClick={onEditProject}
          className="bg-ink font-medium text-surface hover:bg-ink/85 hover:text-surface"
        >
          Workspace settings
          <ArrowRightIcon />
        </Button>
      ) : isLoadFailure ? (
        <div className="flex items-center gap-2">
          {onRetry && (
            <Button
              onClick={onRetry}
              className="bg-ink font-medium text-surface hover:bg-ink/85 hover:text-surface"
            >
              <RotateCwIcon />
              Try again
            </Button>
          )}
          {onNewThread && (
            <Button variant="outline" onClick={onNewThread}>
              New thread
            </Button>
          )}
        </div>
      ) : (
        <Button
          onClick={onOpenSettings}
          className="bg-ink font-medium text-surface hover:bg-ink/85 hover:text-surface"
        >
          Open settings
          <ArrowRightIcon />
        </Button>
      )}
    </div>
  );
}

const RECENT_LIMIT = 5;
const TOOLS_LIMIT = 5;
const SUGGESTED_LIMIT = 3;

/**
 * The project's threads that need you or just finished, if any; nothing when it has threads but none of those (the
 * sidebar lists them); and the MCP tools the agent can use when it has no threads yet.
 */
function StartingPoints({
  threads,
  hasThreads,
  onOpenThread,
  onOpenMcpSettings,
}: {
  threads: ThreadSummary[];
  /** The project has threads, even if none are listed. */
  hasThreads: boolean;
  onOpenThread: (threadId: string) => void;
  onOpenMcpSettings: () => void;
}) {
  if (threads.length > 0)
    return (
      <ListSection label="Needs attention">
        {threads.map(t => (
          <ListRow key={t.id} onClick={() => onOpenThread(t.id)}>
            <span className="flex-1 truncate text-ink">
              {t.title || 'Untitled thread'}
            </span>
            <ThreadStatusMark thread={t} />
            <span className="shrink-0 text-muted-ink tabular-nums">
              {relativeTime(t.updatedAt)}
            </span>
          </ListRow>
        ))}
      </ListSection>
    );

  if (hasThreads) return null;

  return <Tools onOpenMcpSettings={onOpenMcpSettings} />;
}

function formatToolName(name: string): string {
  return name
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * A server's state on the home page as one short action, or a quiet note while it's busy. Calmer than the settings
 * labels: nothing is coloured as a warning here, since a server that isn't signed in yet is a next step, not a fault.
 */
function homeAction(
  s: McpServerStatus,
  clients: McpView['clients'],
): {
  label: string | null;
  busy?: boolean;
  request?: McpRequest;
} {
  switch (s.state) {
    case 'needs-auth':
      if (s.client && !clients.includes(s.client)) {
        return {label: 'OAuth broker disabled'};
      }

      return {
        label: 'Sign in',
        request: {type: 'mcp.signIn', name: s.name},
      };
    case 'error':
      return {label: 'Retry', request: {type: 'mcp.restart', name: s.name}};
    case 'authorizing':
      return {label: 'Signing in…', busy: true};
    case 'starting':
      return {label: 'Connecting…', busy: true};
    default:
      return {label: null};
  }
}

function ToolRowTrailing({
  connected,
  busy,
  needsAction,
  label,
}: {
  connected: boolean;
  busy: boolean;
  needsAction: boolean;
  label: string | null;
}) {
  if (connected) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] text-muted-soft">
        Connected
        <StatusDot tone="good" />
      </span>
    );
  }

  if (busy && label) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] text-muted-soft">
        <Loader2Icon className="size-3 animate-spin" />
        {label}
      </span>
    );
  }

  if (needsAction && label) {
    return (
      <span className="inline-flex h-6 shrink-0 items-center rounded-md border border-hairline bg-surface px-2 text-[11.5px] font-medium text-ink transition-colors group-hover:border-hairline-strong">
        {label}
      </span>
    );
  }

  if (label) {
    return (
      <span className="shrink-0 text-[12px] text-muted-soft">{label}</span>
    );
  }

  return null;
}

function CatalogToolIcon({icon}: {icon?: string}) {
  const [broken, setBroken] = useState(false);

  if (icon && !broken) {
    return (
      <div className="flex size-7 shrink-0 items-center justify-center rounded-md border border-hairline-soft bg-white/90">
        <img
          src={icon}
          alt=""
          width={16}
          height={16}
          onError={() => setBroken(true)}
          className="size-4 shrink-0 rounded-[3px] object-contain"
        />
      </div>
    );
  }

  return (
    <div className="flex size-7 shrink-0 items-center justify-center rounded-md border border-hairline-soft bg-surface">
      <PlugIcon size={15} className="shrink-0 text-muted-ink" />
    </div>
  );
}

function Tools({onOpenMcpSettings}: {onOpenMcpSettings: () => void}) {
  const {view, run} = useMcpView();
  const servers = (view?.servers ?? []).filter(s => s.state !== 'disabled');
  // The curated list is only worth fetching when there's nothing connected to show.
  const catalog = useMcpCatalog({}, view !== null && servers.length === 0);

  // Hidden while loading, so the page doesn't flicker from one list to the other.
  if (!view) return null;

  if (servers.length > 0) {
    const connectedCount = servers.filter(s => s.state === 'connected').length;
    const shown = [...servers]
      .sort(
        (a, b) =>
          Number(a.state !== 'connected') - Number(b.state !== 'connected'),
      )
      .slice(0, TOOLS_LIMIT);

    return (
      <ListSection
        label="Tools"
        count={`${connectedCount}/${servers.length}`}
        action={{label: 'Manage', onClick: onOpenMcpSettings}}
      >
        {shown.map(s => {
          const {label, busy, request} = homeAction(s, view.clients);

          return (
            <ListRow
              key={s.name}
              onClick={request ? () => void run(request) : onOpenMcpSettings}
            >
              <McpLogo server={s.name} size={16} />
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span className="truncate font-medium text-ink">
                  {formatToolName(s.name)}
                </span>
                {isN8nOnlyClient(s.client, view?.localClients) && (
                  <N8nOnlyBadge client={s.client} />
                )}
              </div>
              <ToolRowTrailing
                connected={s.state === 'connected'}
                busy={Boolean(busy)}
                needsAction={Boolean(request)}
                label={label}
              />
              {s.state === 'authorizing' && (
                // A span, since the row is itself a button and buttons can't nest.
                <span
                  role="button"
                  tabIndex={0}
                  onClick={e => {
                    e.stopPropagation();
                    void run({type: 'mcp.cancelSignIn', name: s.name});
                  }}
                  onKeyDown={e => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    e.stopPropagation();
                    void run({type: 'mcp.cancelSignIn', name: s.name});
                  }}
                  className="inline-flex h-6 shrink-0 items-center rounded-md border border-hairline bg-surface px-2 text-[11.5px] font-medium text-ink transition-colors hover:border-hairline-strong"
                >
                  Cancel
                </span>
              )}
            </ListRow>
          );
        })}
      </ListSection>
    );
  }

  if (!catalog) return null;

  return (
    <ListSection
      label="Connect a tool"
      action={{label: 'Browse all', onClick: onOpenMcpSettings}}
    >
      {catalog.entries.slice(0, SUGGESTED_LIMIT).map(e => (
        <ListRow
          key={e.id}
          onClick={onOpenMcpSettings}
          className="h-auto gap-3 py-2.5"
        >
          <CatalogToolIcon icon={e.icon} />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <div className="truncate text-[13px] font-medium text-ink">
                {e.name}
              </div>
              {isN8nOnlyClient(e.client, view?.localClients) && (
                <N8nOnlyBadge client={e.client} />
              )}
            </div>
            <div className="truncate text-[12px] text-muted-soft">
              {e.description}
            </div>
          </div>
          <span className="inline-flex h-6 shrink-0 items-center rounded-md border border-hairline bg-surface px-2 text-[11.5px] font-medium text-ink transition-colors group-hover:border-hairline-strong">
            Connect
          </span>
        </ListRow>
      ))}
    </ListSection>
  );
}

function ListSection({
  label,
  count,
  action,
  children,
}: {
  label: string;
  count?: string;
  action?: {label: string; onClick: () => void};
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col text-left">
      <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-2">
          <span className="type-eyebrow uppercase text-muted-soft">
            {label}
          </span>
          {count && (
            <span className="text-[11px] text-muted-soft tabular-nums">
              {count}
            </span>
          )}
        </div>
        {action && (
          <button
            type="button"
            onClick={action.onClick}
            className="inline-flex cursor-pointer items-center gap-1 rounded-(--radius-xs) px-1 py-0.5 text-[12px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
          >
            {action.label}
            <ArrowRightIcon className="size-3" />
          </button>
        )}
      </div>
      <div className="overflow-hidden rounded-(--radius-card) border border-hairline raised">
        <div className="flex flex-col divide-y divide-hairline-soft">
          {children}
        </div>
      </div>
    </section>
  );
}

function ListRow({
  onClick,
  className,
  children,
}: {
  onClick: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'group flex h-10 w-full min-w-0 cursor-pointer items-center gap-2.5 px-3.5 text-left text-[13px] transition-colors outline-none hover:bg-floor-hover focus-visible:bg-floor-hover',
        className,
      )}
    >
      {children}
    </button>
  );
}

/** 4×4 Bayer matrix, as thresholds in 0..1, for ordered dithering. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(
  v => (v + 0.5) / 16,
);

/** Grid pitch and dot size, in CSS pixels. */
const CELL = 5;
const DOT = 2;
/** How strongly the dots show over the page, at their brightest. */
const DOTS_OPACITY = 0.18;

/**
 * A pixelated, dithered dot grid behind the empty thread: dense and bright in the bottom-right corner,
 * thinning out to a sparse grid across the page. Tinted with the theme's primary colour.
 *
 * A theme replaces it by setting `--backdrop` to any CSS `background` value (a gradient, `url(...) center / cover`), or `none`
 * for a plain page.
 */
export function PixelDither() {
  const ref = useRef<HTMLCanvasElement>(null);
  const host = useContext(BackdropHostContext);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;

    const draw = () => {
      const {width, height} = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      // The theme paints its own backdrop as the canvas's CSS background; no dots over it.
      if (getComputedStyle(canvas).getPropertyValue('--backdrop').trim())
        return;
      ctx.fillStyle = getComputedStyle(canvas).color;
      const cols = Math.ceil(width / CELL);
      const rows = Math.ceil(height / CELL);
      const reach = Math.hypot(width, height) * 0.55;

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          // Laid out from the bottom-right corner, so the densest dots sit flush with both edges.
          const x = width - DOT - c * CELL;
          const y = height - DOT - r * CELL;
          // Glow from the bottom-right corner, with a floor so the whole page keeps a faint grid.
          const glow = Math.max(
            0,
            1 - Math.hypot(width - x, (height - y) * 1.4) / reach,
          );

          const intensity = 0.12 + 0.75 * glow * glow;
          if (intensity <= (BAYER[(r % 4) * 4 + (c % 4)] ?? 0)) continue;
          ctx.globalAlpha = DOTS_OPACITY * (0.25 + 0.75 * glow);
          ctx.fillRect(x, y, DOT, DOT);
        }
      }
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    // Picking or editing a theme changes the tint, or swaps the dots for the theme's backdrop.
    const unsubscribe = subscribeTheme(draw);

    return () => {
      observer.disconnect();
      unsubscribe();
    };
  }, [host]);

  const canvas = (
    <canvas
      ref={ref}
      aria-hidden
      className={cn(
        'pointer-events-none absolute inset-0 size-full text-primary',
        !host && '-z-10',
      )}
      style={{background: 'var(--backdrop, none)'}}
    />
  );

  return host ? createPortal(canvas, host) : canvas;
}

/**
 * "on <place>" under the greeting: where the new thread starts, Local by its branch, a worktree by its name, or a new
 * worktree, as a menu to start it elsewhere. Only shown when there's a choice: worktrees on this machine, or a new one
 * to make.
 */
function PlacePicker({
  project,
  worktreeId,
  placement,
  groupId,
  onPlace,
  onNewWorktree,
}: {
  project: Workspace;
  worktreeId: string | null;
  placement: Placement;
  groupId?: string;
  onPlace: (worktreeId: string | null, fresh?: boolean) => boolean;
  onNewWorktree?: () => void;
}) {
  const worktrees = project.worktrees.filter(w => w.placement === placement);
  const key = `${project.id}:${placement}`;
  const freshPicked = useFreshWorktree(project.id, placement, groupId);

  // The branch git last gave for this project and placement; undefined while it hasn't answered yet.
  const [read, setRead] = useState<{
    key: string;
    git: boolean;
    branch: string | null;
    defaultBranch?: string | null;
  }>();

  // Until git answers, start from what the sidebar last read, so the line opens on the branch rather than on "Local"
  // and then jumping to it a moment later.
  const cached =
    read?.key === key ? null : cachedWorktreeStatus(project.id, placement);

  const isGit = read?.key === key ? read.git : Boolean(cached?.git);
  const shown = worktrees.length > 0 || isGit || !!onNewWorktree;

  let branch: string | null | undefined;

  if (read?.key === key) branch = read.branch;
  else if (cached) branch = cached.git ? cached.branch : null;

  // Local's branch can change outside the app, so it's read again when the window comes back into focus.
  useEffect(() => {
    let live = true;
    const load = () =>
      host
        .getWorktreeStatus(project.id, placement)
        .then(
          s =>
            live &&
            setRead({
              key,
              git: s.git,
              branch: s.git ? s.branch : null,
              defaultBranch: s.git ? s.defaultBranch : null,
            }),
        )
        .catch(() => live && setRead({key, git: false, branch: null}));

    load();
    window.addEventListener('focus', load);

    return () => {
      live = false;
      window.removeEventListener('focus', load);
    };
  }, [project.id, placement, key]);

  if (!shown) return null;

  const current = worktreeId
    ? worktrees.find(w => w.id === worktreeId)
    : undefined;

  const localName = placement === 'cloud' ? 'Cloud' : 'Local';
  const mainLabel = branch ?? localName;
  const defaultBranch =
    read?.key === key
      ? (read.defaultBranch ?? null)
      : cached?.git
        ? cached.defaultBranch
        : null;

  const fresh = isGit
    ? {
        on: freshPicked.on,
        base: defaultBranch,
        first: freshPicked.byDefault,
        onPick: (on: boolean) =>
          pickFreshWorktree(project.id, placement, on, groupId),
      }
    : undefined;

  const freshNow = !!fresh?.on && !current;
  let name = current ? current.name : mainLabel;
  if (freshNow) name = 'a new worktree';

  const Icon = current || freshNow ? GitForkIcon : GitBranchIcon;

  return (
    <p
      className={cn(
        'inline-flex max-w-56 items-center gap-1 text-[13px] text-muted-soft',
        // Nothing read yet on Local: hold the line's room but leave it blank rather than flash "Local".
        !current && !freshNow && branch === undefined && 'invisible',
      )}
    >
      <span className="shrink-0 opacity-70">on</span>
      <PlaceMenu
        project={project}
        worktreeId={worktreeId}
        placement={placement}
        mainLabel={mainLabel}
        onPlace={onPlace}
        onNewWorktree={onNewWorktree}
        fresh={fresh}
        title={`${name}. Choose where the thread starts`}
        triggerClassName="inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 outline-none hover:bg-floor-hover hover:text-ink data-popup-open:text-ink"
      >
        <Icon size={12} className="shrink-0" />
        <span className="truncate">{name}</span>
        <ChevronDownIcon size={12} className="shrink-0" />
      </PlaceMenu>
    </p>
  );
}

/** New-thread pages already shown this session, by place: only a page opened for the first time rises in, so coming back to a draft (from Bots, another thread) doesn't replay the entrance. */
const shownNewThreads = new Set<string>();

/** An empty thread: the project it works in, the composer front and centre, and a way back to recent work. */
export function NewThread({
  project,
  projects,
  onProject,
  onNewProject,
  composer,
  threads,
  onOpenThread,
  onOpenMcpSettings,
  worktreeId,
  placement,
  groupName,
  groupId,
  onPlace,
  onNewWorktree,
}: {
  project: Workspace;
  /** The workspace's project the thread is started in with no worktree: named in place of the place picker. */
  groupName?: string;
  /** The worktree the new thread starts in, or null for the main checkout. */
  worktreeId: string | null;
  /** The machine it starts on; only that machine's worktrees are offered. */
  placement: Placement;
  /** The named project it's in, which a new worktree made for it joins; absent in none. */
  groupId?: string;
  /** Starts the thread in a worktree instead, or the main checkout for null. Returns false when it can't. `fresh` is for a new worktree of its own. */
  onPlace: (worktreeId: string | null, fresh?: boolean) => boolean;
  /** Opens the new worktree dialog; absent when the project can't make one now. */
  onNewWorktree?: () => void;
  /** The threads in the place the new thread starts in; the page lists this project's most recent ones. */
  threads: ThreadSummary[];
  onOpenThread: (threadId: string) => void;
  /** Opens Settings on the MCP tab. */
  onOpenMcpSettings: () => void;
  /** Projects the thread could start in instead; picking one starts it there. */
  projects: Workspace[];
  onProject: (workspaceId: string) => void;
  /** Opens the form for a new project. */
  onNewProject: () => void;
  /** The composer, with the line saying where the thread works under it. */
  composer: ReactNode;
}) {
  const place = `${project.id}:${worktreeId ?? placement}`;
  // Read once on mount, so the page keeps its first answer while it stays open.
  const [rise] = useState(() => !shownNewThreads.has(place));

  useEffect(() => {
    shownNewThreads.add(place);
  }, [place]);

  return (
    // The greeting fills the page and the composer sits at the bottom, where the docked one will be once it starts.
    <div
      className={cn(
        'relative isolate flex min-h-full w-full flex-col pt-8 max-md:pt-2',
        rise && 'animate-[rise-in_300ms_var(--ease-out)]',
      )}
    >
      <PixelDither />
      <div className="flex flex-1 flex-col items-center justify-center gap-5 px-4 py-10 text-center max-md:gap-3 max-md:py-4">
        <Mascot size={88} />
        <div className="flex flex-col items-center gap-1.5">
          <h1 className="text-[20px] leading-tight font-normal text-ink">
            What would you like to do in{' '}
            <DropdownMenu>
              <DropdownMenuTrigger
                className="cursor-pointer underline decoration-muted-soft decoration-dotted underline-offset-4 outline-none hover:decoration-ink"
                title="Choose a workspace"
              >
                {project.name}
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="center"
                sideOffset={6}
                className="min-w-48"
              >
                {projects.map(p => (
                  <DropdownMenuItem key={p.id} onClick={() => onProject(p.id)}>
                    <ProjectGlyph icon={p.icon} size={13} />
                    <span className="flex-1 truncate">{p.name}</span>
                    {p.id === project.id && <CheckIcon size={13} />}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onNewProject}>
                  <PlusIcon size={13} />
                  <span className="flex-1">New workspace</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            ?
          </h1>
          {groupName ? (
            <p className="inline-flex max-w-56 items-center gap-1 text-[13px] text-muted-soft">
              <span className="shrink-0 opacity-70">in</span>
              <span className="truncate" title={groupName}>
                {groupName}
              </span>
            </p>
          ) : (
            <PlacePicker
              project={project}
              worktreeId={worktreeId}
              placement={placement}
              groupId={groupId}
              onPlace={onPlace}
              onNewWorktree={onNewWorktree}
            />
          )}
        </div>
      </div>

      {/* Reserves a scrollbar gutter like the composer's dock, so both centre alike; the extra inset keeps the list
      just inside the composer's edges. Reserving a steady height for up to 5 tools + footer keeps the greeting above
      in one place when switching between branches/worktrees with different lists. */}
      <div className="w-full overflow-hidden md:[scrollbar-gutter:stable_both-edges]">
        <div className="mx-auto flex min-h-[272px] w-full max-w-(--content-width) flex-col justify-end px-8 pb-4 max-md:min-h-0 max-md:px-4 max-md:pb-2">
          <StartingPoints
            {...(() => {
              const own = threads.filter(
                t =>
                  t.workspaceId === project.id &&
                  t.archivedAt === null &&
                  !t.automationId &&
                  !t.reviewOf &&
                  !t.privateTo,
              );

              return {
                hasThreads: own.length > 0,
                // Only what needs you or just finished: running, waiting, failed, interrupted, or done and not yet read.
                threads: own
                  .filter(
                    t =>
                      t.status === 'running' ||
                      t.status === 'waiting' ||
                      t.failed ||
                      t.interrupted ||
                      t.unread,
                  )
                  .sort((a, b) => b.updatedAt - a.updatedAt)
                  .slice(0, RECENT_LIMIT),
              };
            })()}
            onOpenThread={onOpenThread}
            onOpenMcpSettings={onOpenMcpSettings}
          />
        </div>
      </div>

      {composer}
    </div>
  );
}
