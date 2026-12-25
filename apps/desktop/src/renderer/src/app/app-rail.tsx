import type {
  KeepAwakeMode,
  KeepAwakeState,
} from '@n8n-werk/protocol/host-api/ipc';
import type {Project, ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {
  ArchiveIcon,
  BotIcon,
  ClockIcon,
  MessagesSquareIcon,
  Columns3Icon,
  FolderIcon,
  LayoutGridIcon,
  NotebookTextIcon,
  PanelLeftIcon,
} from 'lucide-react';
import {type ComponentProps, memo, type ReactNode} from 'react';

import {
  BrainIcon,
  CoffeeIcon,
  ComposeIcon,
  PlusIcon,
  SettingsIcon,
  TrashIcon,
} from '@/components/icons';
import {Logo} from '@/components/logo';
import {OptionIcon} from '@/components/settings-select';
import {ShareLogo} from '@/components/share-logo';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {menuItemDangerClass} from '@/components/ui/menu-styles';
import {Switch} from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {VirtualRows} from '@/components/virtual-rows';
import {SETTINGS_KEY} from '@/features/command-palette/app-commands';
import {useFeatureFlag} from '@/features/feature-flags';
import {MemoryPage} from '@/features/memory';
import {ModBoundary, modIcon, useModUiContext} from '@/features/mods';
import {ProjectTile} from '@/features/projects';
import {ScratchpadPage} from '@/features/scratchpad';
import {SettingsPage} from '@/features/settings';
import {NEED_DOT, sideNeed, useProjectSort} from '@/features/sidebar';
import {archiveThreads} from '@/lib/archive';
import {useBranding} from '@/lib/branding';
import {DELETE_WORKSPACE_NOTE} from '@/lib/delete-workspace';
import {useStableCallback} from '@/lib/hooks';
import {host, local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {KEEP_AWAKE_MODES, setKeepAwake, useKeepAwake} from '@/lib/keep-awake';
import {notify} from '@/lib/notify';
import {platformUi} from '@/lib/platform';
import {useRailBots} from '@/lib/rail-bots';
import {setRailNames, useRailNames} from '@/lib/rail-names';
import {useRailScratchpad} from '@/lib/rail-scratchpad';
import {isShortcut, shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {RailAccountButton} from './rail-account';

/** What the rail marks as current: a place in the app, or the workspace in front. */
export type RailView =
  | {kind: 'home'}
  | {kind: 'bots'}
  | {kind: 'project'; projectId: string}
  | {kind: 'todos'}
  | {kind: 'memory'}
  | {kind: 'scratchpad'}
  | {kind: 'settings'}
  | {kind: 'mod'; modId: string; pageId: string}
  | {kind: 'none'};

const moveProject = (id: string, index: number) =>
  void host.moveProject(id, index);

/** Above this many workspaces, only the icons in view (plus overscan) mount in the rail. */
const VIRTUALIZE_RAIL_OVER = 40;
/** `size-9` (36px) button plus `gap-1` (4px). */
const RAIL_ROW_HEIGHT = 40;
/** `size-9` icon + `gap-1` + up to two 13px label lines + `pb-0.5` + `gap-1`. */
const RAIL_LABELED_ROW_HEIGHT = 72;

interface AppRailProps {
  view: RailView;
  projects: readonly Project[];
  /** Each project's listed threads, for the dot that says what they need. */
  threadsByProject: ReadonlyMap<string, ThreadSummary[]>;
  /** True when the workspace thread list is capped, so project-wide actions must query the host. */
  threadsTruncated?: boolean;
  /** Bots needing input or working, for the Bots button's dot. */
  botsNeed?: {dot: string; text: string} | null;
  /** Tasks needing attention, for the Tasks button's dot. */
  todosPending?: number;
  /** Memory suggestions waiting for the user, for the Memory button's dot. */
  memorySuggestions: number;
  creatingProject: boolean;
  onHome: () => void;
  onBots: () => void;
  onProject: (id: string) => void;
  onNewProject: () => void;
  onNewThreadInProject: (project: Project) => void;
  onOpenProjectOverview: (project: Project) => void;
  onOpenProjectBoard: (project: Project) => void;
  onEditProject: (project: Project) => void;
  onTodos: () => void;
  onMemory: () => void;
  onScratchpad: () => void;
  onSettings: () => void;
  onAccountSettings: () => void;
  onOpenModRail?: (modId: string, pageId: string) => void;
}

/**
 * The app's first layer, left of the column: Home and every workspace as its icon plus a button to add one,
 * then Memory, Scratchpad and Settings at the foot. Labels show as tooltips. It stays when the column is hidden.
 *
 * The app re-renders with every update of the open thread's transcript and makes these handlers anew each time. The
 * rail is memoized on what it shows, so each handler goes to it with one identity that calls the newest.
 */
export function AppRail(props: AppRailProps): ReactNode {
  const onHome = useStableCallback(props.onHome);
  const onBots = useStableCallback(props.onBots);
  const onProject = useStableCallback(props.onProject);
  const onNewProject = useStableCallback(props.onNewProject);
  const onNewThreadInProject = useStableCallback(props.onNewThreadInProject);
  const onOpenProjectOverview = useStableCallback(props.onOpenProjectOverview);
  const onOpenProjectBoard = useStableCallback(props.onOpenProjectBoard);
  const onEditProject = useStableCallback(props.onEditProject);
  const onTodos = useStableCallback(props.onTodos);
  const onMemory = useStableCallback(props.onMemory);
  const onScratchpad = useStableCallback(props.onScratchpad);
  const onSettings = useStableCallback(props.onSettings);
  const onAccountSettings = useStableCallback(props.onAccountSettings);
  const onOpenModRail = useStableCallback((modId: string, pageId: string) =>
    props.onOpenModRail?.(modId, pageId),
  );

  return (
    <Rail
      {...props}
      onHome={onHome}
      onBots={onBots}
      onProject={onProject}
      onNewProject={onNewProject}
      onNewThreadInProject={onNewThreadInProject}
      onOpenProjectOverview={onOpenProjectOverview}
      onOpenProjectBoard={onOpenProjectBoard}
      onEditProject={onEditProject}
      onTodos={onTodos}
      onMemory={onMemory}
      onScratchpad={onScratchpad}
      onSettings={onSettings}
      onAccountSettings={onAccountSettings}
      onOpenModRail={onOpenModRail}
    />
  );
}

/** What a view marks as current, as text: the app makes the view anew on each render, so it's compared by this. */
const viewKey = (view: RailView) =>
  view.kind === 'project'
    ? `project:${view.projectId}`
    : view.kind === 'mod'
      ? `mod:${view.modId}:${view.pageId}`
      : view.kind;

function sameRail(a: AppRailProps, b: AppRailProps): boolean {
  const keys = Object.keys(a) as (keyof AppRailProps)[];

  return (
    keys.length === Object.keys(b).length &&
    keys.every(key => {
      if (key === 'view') return viewKey(a.view) === viewKey(b.view);
      if (key === 'botsNeed')
        return (
          a.botsNeed?.dot === b.botsNeed?.dot &&
          a.botsNeed?.text === b.botsNeed?.text
        );

      return a[key] === b[key];
    })
  );
}

const Rail = memo(function Rail({
  view,
  projects,
  threadsByProject,
  threadsTruncated = false,
  botsNeed = null,
  todosPending = 0,
  memorySuggestions,
  creatingProject,
  onHome,
  onBots,
  onProject,
  onNewProject,
  onNewThreadInProject,
  onOpenProjectOverview,
  onOpenProjectBoard,
  onEditProject,
  onTodos,
  onMemory,
  onScratchpad,
  onSettings,
  onAccountSettings,
  onOpenModRail,
}: AppRailProps) {
  const share = useBranding() === 'share';
  const {snapshot: modUi} = useModUiContext();
  const showNames = useRailNames();
  const showBots = useRailBots();
  const showScratchpad = useRailScratchpad();
  const toggleNamesLabel = showNames
    ? 'Hide workspace names'
    : 'Show workspace names';

  const toggleNames = () => setRailNames(!showNames);
  const iconSize = 17;
  const boardOn = useFeatureFlag('board');
  const todosOn = useFeatureFlag('todos');
  // Projects reorder by dragging their icons, as they did in the sidebar; Alt+Shift+Up/Down on a focused one too.
  const sort = useProjectSort(
    projects.map(p => p.id),
    moveProject,
  );

  const byId = new Map(projects.map(p => [p.id, p]));
  const {fileManager} = platformUi(host.platform);
  const virtualize = sort.order.length > VIRTUALIZE_RAIL_OVER;
  const virtualRows = virtualize
    ? sort.order.map((id, index) => ({id, index}))
    : null;

  const renderProjectItem = (id: string, index: number) => {
    const p = byId.get(id);
    if (!p) return null;
    const shortcut =
      index < 9 ? shortcutHint('pick-workspace', String(index + 1)) : undefined;

    const threads = threadsByProject.get(id) ?? [];
    const threadIds = threads.map(t => t.id);
    const need = sideNeed(threads);
    const active = view.kind === 'project' && view.projectId === id;
    const hasLocalFolder =
      Boolean(local()) && p.sources.some(s => s.kind === 'folder');

    return (
      <div
        key={id}
        ref={sort.ref(id)}
        style={sort.styleFor(id)}
        className="relative"
        onPointerDown={e => {
          if (e.button === 0) sort.onPointerDown(id, e);
        }}
        onKeyDown={e => {
          if (!isShortcut('reorder-item', e)) return;
          e.preventDefault();
          sort.moveBy(id, e.key === 'ArrowUp' ? -1 : 1);
        }}
      >
        {active && !showNames && <ActiveBar />}
        <ContextMenu>
          <ContextMenuTrigger
            render={
              <RailButton
                label={p.name}
                showLabel={showNames}
                shortcut={shortcut}
                status={need?.text}
                active={active}
                tile
                onClick={() => onProject(id)}
                dot={need?.dot ?? null}
              >
                <ProjectTile icon={p.icon} size={28} active={active} />
              </RailButton>
            }
          />
          <ContextMenuContent className="min-w-48">
            <ContextMenuGroup>
              <ContextMenuLabel>{p.name}</ContextMenuLabel>
              <ContextMenuItem onClick={() => onNewThreadInProject(p)}>
                <ComposeIcon size={13} />
                New thread
              </ContextMenuItem>
              <ContextMenuItem onClick={() => onOpenProjectOverview(p)}>
                <LayoutGridIcon size={13} />
                Open overview
              </ContextMenuItem>
              {boardOn && (
                <ContextMenuItem onClick={() => onOpenProjectBoard(p)}>
                  <Columns3Icon size={13} />
                  Open board
                </ContextMenuItem>
              )}
            </ContextMenuGroup>
            <ContextMenuSeparator />
            <ContextMenuGroup>
              <ContextMenuItem onClick={toggleNames}>
                <PanelLeftIcon size={13} />
                {toggleNamesLabel}
              </ContextMenuItem>
              {hasLocalFolder && (
                <ContextMenuItem
                  onClick={() =>
                    void local()
                      ?.openPlace({projectId: p.id, worktreeId: null}, 'reveal')
                      .catch((err: unknown) =>
                        notify(ipcErrorMessage(err), 'error'),
                      )
                  }
                >
                  <FolderIcon size={13} />
                  Reveal in {fileManager}
                </ContextMenuItem>
              )}
              <ContextMenuItem onClick={() => onEditProject(p)}>
                <SettingsIcon size={13} />
                Workspace settings
              </ContextMenuItem>
              <ContextMenuItem
                disabled={!threadsTruncated && threadIds.length === 0}
                onClick={() => {
                  void (async () => {
                    let ids = threadIds;

                    if (threadsTruncated) {
                      const all: string[] = [];
                      let offset = 0;

                      for (;;) {
                        const page = await host.listProjectThreads(p.id, {
                          limit: 1000,
                          offset,
                        });

                        for (const t of page.threads) {
                          if (!t.archivedAt && !t.privateTo) all.push(t.id);
                        }

                        if (!page.hasMore || page.threads.length === 0) break;
                        offset += page.threads.length;
                      }

                      ids = all;
                    }

                    if (ids.length === 0) return;
                    const n = ids.length;
                    const what = n === 1 ? 'its thread' : `all ${n} threads`;

                    if (
                      confirm(
                        `Archive ${what} in "${p.name}"? Running threads are stopped.`,
                      )
                    ) {
                      void archiveThreads(ids);
                    }
                  })().catch((err: unknown) =>
                    notify(ipcErrorMessage(err), 'error'),
                  );
                }}
              >
                <ArchiveIcon size={13} />
                Archive all threads
              </ContextMenuItem>
            </ContextMenuGroup>
            <ContextMenuSeparator />
            <ContextMenuItem
              className={menuItemDangerClass}
              onClick={() => {
                if (
                  confirm(
                    `Delete "${p.name}" and all of its threads? ${DELETE_WORKSPACE_NOTE}`,
                  )
                ) {
                  void host.deleteProject(p.id);
                }
              }}
            >
              <TrashIcon size={13} />
              Delete workspace
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
    );
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger
        // React bubbles a right-click inside a portaled menu or popover up to here; only the rail's own DOM opens this menu.
        onContextMenu={event => {
          const {target, currentTarget} = event;

          if (!(target instanceof Node && currentTarget.contains(target))) {
            event.preventBaseUIHandler();
          }
        }}
        render={
          <nav
            data-chrome="rail"
            aria-label="Workspaces"
            // Transparent so the window shows through; the shorthand also clears any image layers a theme gives [data-chrome].
            className="flex w-(--rail-width) shrink-0 flex-col items-center pt-1.5 pb-3 [background:transparent]"
          />
        }
      >
        <span className="mb-3 flex h-9 items-center justify-center select-none">
          {share ? <ShareLogo size={18} /> : <Logo size={15} />}
        </span>
        {/* Projects scroll on their own when there are more than fit, so the foot stays put. */}
        <div
          className={cn(
            'flex min-h-0 w-full flex-1 flex-col overflow-x-hidden overflow-y-auto [scrollbar-width:none]',
            'items-center gap-1',
            // Captioned items are taller, so the list scrolls sooner; it fades out at the foot to say so.
            showNames
              ? 'pb-6 [mask-image:linear-gradient(to_bottom,black_calc(100%-24px),transparent)]'
              : 'pb-1',
          )}
        >
          {showBots && (
            <div className="relative">
              {view.kind === 'bots' && !showNames && <ActiveBar />}
              <RailButton
                label="Bots"
                caption="Bots"
                showLabel={showNames}
                status={botsNeed?.text}
                active={view.kind === 'bots'}
                onClick={onBots}
                dot={botsNeed?.dot ?? null}
              >
                <BotIcon size={iconSize} />
              </RailButton>
            </div>
          )}
          <div className="relative">
            {view.kind === 'home' && !showNames && <ActiveBar />}
            <RailButton
              label={showBots ? 'Threads' : 'Recent threads'}
              caption={showBots ? 'Threads' : 'Recent'}
              showLabel={showNames}
              active={view.kind === 'home'}
              onClick={onHome}
            >
              {showBots ? (
                <MessagesSquareIcon size={iconSize} />
              ) : (
                <ClockIcon size={iconSize} />
              )}
            </RailButton>
          </div>
          <span
            aria-hidden
            className="my-1 h-px w-6 shrink-0 bg-hairline-soft"
          />
          {virtualRows ? (
            <div
              className={cn(
                'relative w-full',
                sort.dragging && '[&_*]:pointer-events-none',
              )}
            >
              <VirtualRows
                rows={virtualRows}
                rowHeight={
                  showNames ? RAIL_LABELED_ROW_HEIGHT : RAIL_ROW_HEIGHT
                }
                rowKey={r => r.id}
                renderRow={r => (
                  <div className="flex justify-center">
                    {renderProjectItem(r.id, r.index)}
                  </div>
                )}
              />
            </div>
          ) : (
            <div
              className={cn(
                'relative flex flex-col',
                'items-center gap-1',
                sort.dragging && '[&_*]:pointer-events-none',
              )}
            >
              {sort.order.map((id, index) => renderProjectItem(id, index))}
            </div>
          )}
          <RailButton
            label="New workspace"
            caption="New"
            showLabel={showNames}
            active={creatingProject}
            onClick={onNewProject}
          >
            <PlusIcon size={16} />
          </RailButton>
        </div>
        <div className="flex flex-col items-center gap-1 pt-2">
          {todosOn && (
            <RailButton
              label="Tasks"
              showLabel={showNames}
              status={
                todosPending
                  ? `${todosPending} need${todosPending === 1 ? 's' : ''} attention`
                  : undefined
              }
              active={view.kind === 'todos'}
              onClick={onTodos}
              dot={todosPending ? NEED_DOT.waiting : null}
            >
              <svg
                width={iconSize}
                height={iconSize}
                viewBox="0 0 16 16"
                fill="none"
              >
                <circle
                  cx="8"
                  cy="8"
                  r="5.75"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <path
                  d="M5.6 8.15L7.25 9.8L10.5 6.35"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </RailButton>
          )}
          <RailButton
            label="Memory"
            showLabel={showNames}
            status={
              memorySuggestions
                ? `${memorySuggestions} suggestion${memorySuggestions === 1 ? '' : 's'}`
                : undefined
            }
            active={view.kind === 'memory'}
            onPointerEnter={MemoryPage.preload}
            onFocus={MemoryPage.preload}
            onClick={onMemory}
            dot={memorySuggestions ? NEED_DOT.waiting : null}
          >
            <BrainIcon size={iconSize} />
          </RailButton>
          {showScratchpad && (
            <RailButton
              label="Scratchpad"
              showLabel={showNames}
              active={view.kind === 'scratchpad'}
              onPointerEnter={ScratchpadPage.preload}
              onFocus={ScratchpadPage.preload}
              onClick={onScratchpad}
            >
              <NotebookTextIcon size={iconSize} />
            </RailButton>
          )}
          {modUi.railPages.map(page => {
            const Icon = modIcon(page.icon);
            const isActive =
              view.kind === 'mod' &&
              view.modId === page.modId &&
              view.pageId === page.id;

            return (
              <ModBoundary
                key={`${page.modId}:${page.id}`}
                name={page.modId}
                resetKey={page}
              >
                <RailButton
                  label={page.title}
                  showLabel={showNames}
                  active={isActive}
                  dot={
                    page.badge !== undefined &&
                    page.badge !== '' &&
                    page.badge !== 0
                      ? NEED_DOT.waiting
                      : null
                  }
                  onClick={() => onOpenModRail?.(page.modId, page.id)}
                >
                  <Icon size={iconSize} />
                </RailButton>
              </ModBoundary>
            );
          })}
          <KeepAwakeButton showLabel={showNames} iconSize={iconSize} />
          <RailButton
            label="Settings"
            showLabel={showNames}
            shortcut={SETTINGS_KEY}
            active={view.kind === 'settings'}
            onPointerEnter={SettingsPage.preload}
            onFocus={SettingsPage.preload}
            onClick={onSettings}
          >
            <SettingsIcon size={iconSize} />
          </RailButton>
          <RailAccountButton onOpenAccountSettings={onAccountSettings} />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-48">
        <ContextMenuItem onClick={toggleNames}>
          <PanelLeftIcon size={13} />
          {toggleNamesLabel}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}, sameRail);

/** What the coffee button's tooltip says under its name. */
function keepAwakeStatus({mode, keepDisplay, active}: KeepAwakeState): string {
  if (mode === 'off') return 'Off';
  const screen = keepDisplay ? ' · screen on' : '';
  if (mode === 'always') return `Always on${screen}`;

  return active
    ? `Awake now: an agent is working${screen}`
    : `On while agents work${screen}`;
}

/**
 * Keeps this computer from sleeping: a click opens a menu of the choices, the same ones as Settings → Agent. The cup
 * steams while it's on, and the dot shows it's keeping the computer awake right now. Hidden on web.
 */
function KeepAwakeButton({
  showLabel,
  iconSize,
}: {
  showLabel: boolean;
  iconSize: number;
}) {
  const keepAwake = useKeepAwake();
  if (!keepAwake) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <RailButton
            label="Keep computer awake"
            caption="Keep awake"
            showLabel={showLabel}
            status={keepAwakeStatus(keepAwake)}
            active={false}
            dot={keepAwake.active ? NEED_DOT.running : null}
          >
            <CoffeeIcon size={iconSize} steam={keepAwake.mode !== 'off'} />
          </RailButton>
        }
      />
      <DropdownMenuContent
        side="right"
        align="end"
        sideOffset={12}
        className="w-72 overflow-hidden p-0"
      >
        <div className="p-1">
          <DropdownMenuGroup>
            <div className="flex items-center justify-between gap-2 px-2 pt-1.5 pb-1">
              <DropdownMenuLabel className="p-0">
                Keep computer awake
              </DropdownMenuLabel>
              {keepAwake.active && (
                <span className="inline-flex items-center gap-1.5 type-caption text-muted-ink">
                  <span className={NEED_DOT.running} />
                  Awake now
                </span>
              )}
              {!keepAwake.active && keepAwake.mode === 'agents' && (
                <span className="type-caption text-muted-soft">
                  Standing by
                </span>
              )}
            </div>
            <DropdownMenuRadioGroup
              value={keepAwake.mode}
              onValueChange={(mode: KeepAwakeMode) => setKeepAwake(mode)}
            >
              {KEEP_AWAKE_MODES.map(m => (
                <DropdownMenuRadioItem
                  key={m.value}
                  value={m.value}
                  closeOnClick
                  className="h-auto items-center gap-2.5 py-1.5"
                >
                  <OptionIcon>
                    <m.icon size={12} />
                  </OptionIcon>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate font-medium text-ink">
                      {m.label}
                    </span>
                    <span className="type-caption text-muted-soft">
                      {m.description}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </div>
        <label
          className={cn(
            'flex items-center justify-between gap-3 border-t border-hairline-soft bg-surface-card px-3 py-2',
            keepAwake.mode === 'off'
              ? 'cursor-not-allowed opacity-55'
              : 'cursor-pointer',
          )}
        >
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-[12px] leading-tight font-medium text-ink">
              Keep screen on
            </span>
            <span className="type-caption text-muted-soft">
              {keepAwake.mode !== 'off' && keepAwake.keepDisplay
                ? 'Screen stays on and unlocked.'
                : 'Screen still turns off and locks.'}
            </span>
          </span>
          <Switch
            checked={keepAwake.keepDisplay}
            disabled={keepAwake.mode === 'off'}
            onCheckedChange={keepDisplay => setKeepAwake({keepDisplay})}
            aria-label="Keep screen on"
          />
        </label>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The open project or bot gets a short bar at the rail's edge, so it reads as the column's subject. */
function ActiveBar() {
  return (
    <span
      aria-hidden
      className="absolute top-2 bottom-2 -left-2.5 w-[3px] rounded-r-[3px] bg-ink/70"
    />
  );
}

/**
 * A rail item: its icon on a tile that lifts off the floor when it's the current one, and an optional dot in its
 * corner for what needs you there. Its name shows in a tooltip, or under the icon as a short caption when names are on.
 */
function RailButton({
  active,
  tile = false,
  label,
  caption,
  showLabel = false,
  status,
  shortcut,
  dot,
  cutout = false,
  children,
  className,
  ...props
}: Omit<ComponentProps<'button'>, 'children'> & {
  active: boolean;
  /** The child already draws its own elevated tile and active highlight, so skip the button's outer halo. */
  tile?: boolean;
  label: string;
  /** A shorter name for the caption under the icon; the label otherwise. */
  caption?: string;
  /** Draws the name under the icon, up to two lines. */
  showLabel?: boolean;
  /** Optional secondary status line shown under the label in the tooltip. */
  status?: string;
  shortcut?: string;
  /** One of NEED_DOT's classes, drawn in the top right corner. */
  dot?: string | null;
  /** Rings the dot in the floor's colour, a gap that sets it apart from an icon that reaches the corner, like a bot's face. */
  cutout?: boolean;
  children: ReactNode;
}) {
  const ariaLabel = status ? `${label} · ${status}` : label;

  // With a caption the whole item is the target, so the icon's square reacts to hovering either part.
  const hover = showLabel
    ? 'group-hover/rail-item:bg-[color-mix(in_oklab,var(--color-floor-hover),var(--color-ink)_7%)] group-hover/rail-item:text-ink'
    : 'hover:bg-[color-mix(in_oklab,var(--color-floor-hover),var(--color-ink)_7%)] hover:text-ink';

  const square = tile
    ? cn(
        'size-9 justify-center',
        showLabel ? 'group-hover/rail-item:scale-[1.04]' : 'hover:scale-[1.04]',
      )
    : cn(
        'size-9 justify-center',
        hover,
        // A menu's trigger lifts like the current place while its menu is open (`aria-expanded`, not `data-popup-open`,
        // which Base UI's `TooltipTrigger` also sets while a rail button's tooltip is showing).
        showLabel
          ? 'group-aria-expanded/rail-item:bg-[color-mix(in_oklab,var(--color-surface),var(--color-ink)_9%)] group-aria-expanded/rail-item:text-ink group-aria-expanded/rail-item:shadow-(--shadow-card-edge)'
          : 'aria-expanded:bg-[color-mix(in_oklab,var(--color-surface),var(--color-ink)_9%)] aria-expanded:text-ink aria-expanded:shadow-(--shadow-card-edge)',
        active &&
          'bg-[color-mix(in_oklab,var(--color-surface),var(--color-ink)_9%)] text-ink shadow-(--shadow-card-edge)',
      );

  const base =
    'relative flex shrink-0 items-center rounded-[9px] text-muted-ink transition-[background-color,color,box-shadow,transform] duration-(--duration-fast) ease-(--ease-out)';

  const dotMark = dot && (
    <span
      aria-hidden
      className={cn(
        'absolute flex',
        tile ? 'top-0.5 right-0.5' : 'top-1.5 right-1.5',
      )}
    >
      <span className={cn(dot, (tile || cutout) && 'ring-2 ring-floor')} />
    </span>
  );

  const focus =
    'cursor-pointer outline-none focus-visible:outline-3 focus-visible:outline-focus-ring focus-visible:outline-solid';

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={ariaLabel}
            aria-current={active ? 'page' : undefined}
            className={cn(
              showLabel
                ? cn(
                    'group/rail-item flex w-16 shrink-0 flex-col items-center gap-1 rounded-[9px] pb-0.5',
                    focus,
                  )
                : cn(base, square, focus),
              className,
            )}
            {...props}
          />
        }
      >
        {showLabel ? (
          <>
            <span className={cn(base, square)}>
              {children}
              {dotMark}
            </span>
            <span
              className={cn(
                'line-clamp-2 w-full text-center text-[11px] leading-[13px] font-medium break-words transition-colors duration-(--duration-fast)',
                active
                  ? 'text-ink'
                  : 'text-muted-ink group-hover/rail-item:text-ink group-aria-expanded/rail-item:text-ink',
              )}
            >
              {caption ?? label}
            </span>
          </>
        ) : (
          <>
            {children}
            {dotMark}
          </>
        )}
      </TooltipTrigger>
      <RailTooltip
        // A caption can be cut off or shortened, so the tooltip keeps the full name then.
        label={showLabel && !tile && !caption ? undefined : label}
        shortcut={shortcut}
        status={status}
        dot={dot}
      />
    </Tooltip>
  );
}

/** Tooltip body; omitted when there is nothing to add beyond a label the row already shows. */
function RailTooltip({
  label,
  shortcut,
  status,
  dot,
}: {
  label?: string;
  shortcut?: string;
  status?: string;
  dot?: string | null;
}) {
  if (!label && !shortcut && !status) return null;

  return (
    <TooltipContent
      side="right"
      sideOffset={8}
      className="flex-col items-start gap-0.5 text-left"
    >
      {(label || shortcut) && (
        <div className="flex items-center gap-2">
          {label && <span>{label}</span>}
          {shortcut && <TooltipShortcut>{shortcut}</TooltipShortcut>}
        </div>
      )}
      {status && (
        <div className="flex items-center gap-1.5 text-[11px] leading-3.5 font-normal text-muted-soft">
          {dot && <span aria-hidden className={cn('shrink-0', dot)} />}
          <span>{status}</span>
        </div>
      )}
    </TooltipContent>
  );
}
