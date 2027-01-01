import type {
  Bot,
  BotFace as BotFaceId,
  BotInput,
  BotRoutine,
  BotShape,
} from '@n8n-werk/protocol/host-api/bots';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowUpToLineIcon,
  BellIcon,
  FolderInputIcon,
  BellOffIcon,
  ClockIcon,
  PlayIcon,
  Settings2Icon,
} from 'lucide-react';
import {
  type ComponentProps,
  Fragment,
  type PointerEvent as ReactPointerEvent,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import {createPortal} from 'react-dom';

import {
  ChevronDownIcon,
  MoreIcon,
  PlusIcon,
  TrashIcon,
} from '@/components/icons';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {menuItemDangerClass} from '@/components/ui/menu-styles';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {BotFace} from '@/features/bots/bot-face';
import {useBotFolds} from '@/features/bots/bot-folds';
import {
  botRowLines,
  botRowMood,
  showsStuck,
  stuckOf,
} from '@/features/bots/bot-owner';
import {BotWorkContext} from '@/features/bots/bot-owner-context';
import {moodOf} from '@/features/bots/bot-palette';
import {
  type BotDropTarget,
  type BotWaitingSummary,
  buildBotTree,
  flattenBotTree,
  fullSiblingIndex,
  siblingCountOf,
  validMoveTargets,
  waitingLabel,
} from '@/features/bots/bot-tree';
import {
  routineBusyReason,
  routineLine,
  routineScheduleLabel,
} from '@/features/bots/run-routine';
import {
  type BotTreeDrag,
  useBotTreeDnd,
} from '@/features/bots/use-bot-tree-dnd';
import {ROW_TARGET} from '@/features/vim/nav-targets';
import {host} from '@/lib/host';
import {isShortcut} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {loadBotsOpen, saveBotsOpen} from './bots-open';
import {
  SidebarAction,
  SidebarFold,
  SidebarFoldRow,
  SidebarRow,
  SidebarRowActions,
} from './sidebar-parts';
import {NEED_DOT, sideNeed} from './thread-needs';
import {ThreadStatusMark} from './thread-row';

const BOTS_HEIGHT_KEY = 'rokura.sidebar.botsHeight';
const INDENT = 20;
/** Horizontal offset of a parent's vertical guide line, centered under its 16px face (8px row padding + 8px half-face). */
const GUIDE_OFFSET = 15;
const DEFAULT_HEIGHT = 290;
const MIN_HEIGHT = 140;
const MAX_HEIGHT = 520;

/** The threads of the bots listed here: a bot hidden from this workspace doesn't light the collapsed section. */
function threadsOf(
  bots: readonly Bot[],
  threads: readonly ThreadSummary[],
): ThreadSummary[] {
  const places = new Set(bots.map(bot => bot.workspaceId));

  return threads.filter(thread => places.has(thread.workspaceId));
}

function dropProps(target: BotDropTarget | null, dragging: boolean) {
  return {
    'data-drop-kind': target?.kind,
    'data-drop-valid': target?.valid,
    className: cn(
      'shrink-0',
      dragging && 'opacity-35',
      target && !target.valid && 'bg-danger/10 ring-1 ring-danger/70',
      target?.valid &&
        target.kind === 'into' &&
        'bg-primary/15 ring-1 ring-primary',
    ),
  };
}

function DropSlot({
  target,
  slotRef,
}: {
  target: BotDropTarget;
  slotRef: (node: HTMLElement | null) => void;
}) {
  return (
    <div
      ref={slotRef}
      aria-hidden
      data-drop-slot={target.kind}
      style={{paddingLeft: target.depth * INDENT}}
      className="pointer-events-none relative flex h-[30px] shrink-0 items-center"
    >
      {Array.from({length: target.depth}, (_, level) => (
        <span
          key={level}
          aria-hidden
          style={{left: level * INDENT + GUIDE_OFFSET}}
          className="pointer-events-none absolute inset-y-0 w-px bg-hairline-soft"
        />
      ))}
      <div
        className={cn(
          'h-full flex-1 rounded-(--radius-sm) border border-dashed',
          target.valid
            ? 'border-primary/75 bg-primary/12'
            : 'border-danger/75 bg-danger/10',
        )}
      />
    </div>
  );
}

function BotDragGhost({drag, bots}: {drag: BotTreeDrag; bots: readonly Bot[]}) {
  const bot = bots.find(b => b.id === drag.id);
  if (!bot) return null;

  const drop = drag.drop;
  const subtreeCount = drag.descendants.size;
  const parentBot = drop?.parentId
    ? bots.find(b => b.id === drop.parentId)
    : undefined;

  let badge: {text: string; tone: 'primary' | 'danger' | 'muted'} | null = null;

  if (drop && !drop.valid && drop.reason) {
    badge = {text: drop.reason, tone: 'danger'};
  } else if (drop?.valid) {
    if (drop.kind === 'into' && parentBot) {
      badge = {text: `Under ${parentBot.name}`, tone: 'primary'};
    } else if (drop.parentId && parentBot) {
      badge = {text: `In ${parentBot.name}`, tone: 'muted'};
    } else {
      badge = {text: 'Top level', tone: 'muted'};
    }
  }

  return createPortal(
    <div
      aria-hidden
      style={{
        transform: `translate3d(${Math.round(drag.x + 16)}px, ${Math.round(drag.y)}px, 0) translateY(-50%)`,
      }}
      className="pointer-events-none fixed top-0 left-0 z-50 flex max-w-64 items-center gap-1.5 rounded-(--radius-sm) border border-hairline bg-surface px-2.5 py-1.5 text-ink shadow-lg"
    >
      <BotFace
        face={bot.face}
        shape={bot.shape}
        size={15}
        mood="idle"
        seed={bot.id}
      />
      <span className="truncate type-small font-medium">{bot.name}</span>
      {subtreeCount > 0 && (
        <span className="shrink-0 rounded-full bg-hairline-soft px-1.5 py-px text-[10px] font-medium text-muted-ink tabular-nums">
          +{subtreeCount}
        </span>
      )}
      {badge && (
        <span
          className={cn(
            'shrink-0 truncate rounded-(--radius-xs) px-1.5 py-px text-[10.5px] font-medium',
            badge.tone === 'primary' && 'bg-primary/15 text-attention-ink',
            badge.tone === 'danger' && 'bg-danger/15 text-danger',
            badge.tone === 'muted' && 'bg-hairline-soft text-muted-ink',
          )}
        >
          {badge.text}
        </span>
      )}
    </div>,
    document.body,
  );
}

function clampHeight(px: number): number {
  return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(px)));
}

function loadBotsHeight(): number {
  try {
    const raw = localStorage.getItem(BOTS_HEIGHT_KEY);
    if (!raw) return DEFAULT_HEIGHT;
    const parsed = Number(raw);

    return Number.isFinite(parsed) ? clampHeight(parsed) : DEFAULT_HEIGHT;
  } catch {
    return DEFAULT_HEIGHT;
  }
}

function saveBotsHeight(px: number): void {
  try {
    localStorage.setItem(BOTS_HEIGHT_KEY, String(clampHeight(px)));
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

const HERO_FACES: readonly {
  id: string;
  face: BotFaceId;
  shape: BotShape;
}[] = [
  {id: 'starter-1', face: 'iris', shape: 'orb'},
  {id: 'starter-2', face: 'lagoon', shape: 'cushion'},
  {id: 'starter-3', face: 'citrus', shape: 'puff'},
  {id: 'starter-4', face: 'dusk', shape: 'kitty'},
];

const STARTERS: readonly {
  label: string;
  tag: string;
  draft: BotInput;
}[] = [
  {
    label: 'Commit Reviewer',
    tag: 'on commit',
    draft: {
      name: 'Commit Reviewer',
      job: 'You review new commits for bugs, edge cases, regressions, and missing tests. Summarize what matters first, keep feedback concise, and flag only real issues.',
      face: 'lagoon',
      shape: 'cushion',
      mcpServers: [],
      policy: 'ask',
      routines: [],
      triggers: [
        {
          when: {source: 'loop', event: 'git.committed'},
          prompt:
            'Review the commit diff for bugs, edge cases, or missing tests, and summarize anything that needs fixing in a few lines.',
          enabled: true,
        },
      ],
    },
  },
  {
    label: 'Orchestrator',
    tag: 'on demand',
    draft: {
      name: 'Orchestrator',
      job: 'You coordinate work across my workspaces and bots. Break larger requests into focused coding threads, hand specialized tasks to the right bot, track progress, and report back concise outcomes with links.',
      face: 'citrus',
      shape: 'puff',
      mcpServers: [],
      policy: 'ask',
      routines: [],
      triggers: [],
      canCreateBots: true,
    },
  },
  {
    label: 'Standup Digest',
    tag: '9:00 AM',
    draft: {
      name: 'Standup Digest',
      job: "You put together a brief weekday morning update from recent threads and connected apps covering yesterday's progress, today's priorities, and anything blocked.",
      face: 'iris',
      shape: 'orb',
      mcpServers: [],
      policy: 'ask',
      routines: [
        {
          prompt:
            'Check my recent threads and connected apps, then summarize what moved forward since yesterday, what needs attention today, and anything blocked.',
          schedule: {kind: 'weekdays', time: '09:00'},
          enabled: true,
        },
      ],
    },
  },
];

/**
 * The collapsible, resizable Bots section pinned to the bottom of the unified sidebar.
 * Remembers its collapsed state and resized height across launches.
 */
export function BotsSection({
  bots,
  allBots,
  threads,
  activeBotId,
  maxDepth,
  waitingMap,
  onSelectBot,
  onNewBot,
  onBotSettings,
  onToggleBotMute,
  onDeleteBot,
  onRunBotRoutine,
}: {
  /** The bots this workspace's sidebar lists. */
  bots: readonly Bot[];
  /** Every bot, when `bots` leaves some out, so moving one keeps the others' places. */
  allBots?: readonly Bot[];
  threads: readonly ThreadSummary[];
  activeBotId: string | null;
  maxDepth?: number;
  waitingMap: ReadonlyMap<string, BotWaitingSummary>;
  onSelectBot: (bot: Bot) => void;
  onNewBot: (draft?: BotInput) => void;
  onBotSettings: (bot: Bot) => void;
  onToggleBotMute: (bot: Bot) => void;
  onDeleteBot: (bot: Bot) => void;
  onRunBotRoutine: (bot: Bot, routine: BotRoutine) => void;
}) {
  const [open, setOpen] = useState(loadBotsOpen);
  const [height, setHeight] = useState(loadBotsHeight);
  const [resizing, setResizing] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    startY: number;
    startH: number;
    lastH: number;
  } | null>(null);

  const toggleOpen = () => {
    setOpen(prev => {
      const next = !prev;
      saveBotsOpen(next);

      return next;
    });
  };

  const onResizeStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const measured = listRef.current?.getBoundingClientRect().height ?? height;
    const startH = clampHeight(measured);
    dragRef.current = {startY: e.clientY, startH, lastH: startH};
    setResizing(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const next = clampHeight(drag.startH + (drag.startY - e.clientY));
    drag.lastH = next;
    setHeight(next);
  };

  const onResizeEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setResizing(false);
    saveBotsHeight(drag.lastH);

    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const [lockedHeight, setLockedHeight] = useState<number | null>(null);
  const work = useContext(BotWorkContext);
  let collapsedNeed: {dot: string; text: string} | null = null;

  if (!open && bots.length > 0) {
    const own = threadsOf(bots, threads);
    const busy = own.some(
      t => t.status === 'waiting' || t.status === 'running',
    );

    if (bots.some(bot => waitingMap.get(bot.id)?.waiting))
      collapsedNeed = {dot: NEED_DOT.waiting, text: 'A bot needs your input'};
    else if (!busy && bots.some(bot => work.get(bot.id)?.stuck.length))
      collapsedNeed = {
        dot: NEED_DOT.failed,
        text: 'A thread one of your bots runs is stuck',
      };
    else collapsedNeed = sideNeed(own);
  }

  return (
    <div className="relative shrink-0 border-t border-hairline-soft px-2 py-1">
      {open && bots.length > 0 && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize Bots section"
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          className={cn(
            'group absolute inset-x-0 -top-1 z-10 flex h-2 cursor-row-resize items-center justify-center',
            resizing && 'select-none',
          )}
        >
          <span
            aria-hidden
            className={cn(
              'h-px w-full transition-colors',
              resizing ? 'bg-ink/35' : 'bg-transparent group-hover:bg-ink/25',
            )}
          />
        </div>
      )}

      <SidebarFoldRow>
        <span className="flex items-center gap-1.5">
          <SidebarFold
            open={open}
            count={bots.length > 0 ? bots.length : undefined}
            onClick={toggleOpen}
          >
            Bots
          </SidebarFold>
          {collapsedNeed && (
            <span
              aria-label={collapsedNeed.text}
              title={collapsedNeed.text}
              className={collapsedNeed.dot}
            />
          )}
        </span>
        <SidebarAction
          title="New bot"
          aria-label="New bot"
          onClick={() => onNewBot()}
        >
          <PlusIcon size={13} />
        </SidebarAction>
      </SidebarFoldRow>

      {open && bots.length > 0 && (
        <BotTreeList
          bots={bots}
          {...(allBots && {allBots})}
          threads={threads}
          activeBotId={activeBotId}
          maxDepth={maxDepth}
          waitingMap={waitingMap}
          onSelectBot={onSelectBot}
          onBotSettings={onBotSettings}
          onToggleBotMute={onToggleBotMute}
          onDeleteBot={onDeleteBot}
          onRunBotRoutine={onRunBotRoutine}
          listRef={listRef}
          style={{
            height: lockedHeight ?? undefined,
            maxHeight: height,
          }}
          className="min-h-[160px] overflow-y-auto pb-12 [scrollbar-width:thin]"
          onDragChange={id => {
            if (id) {
              const measured = listRef.current?.getBoundingClientRect().height;
              setLockedHeight(measured ? Math.ceil(measured) : null);
            } else {
              setLockedHeight(null);
            }
          }}
        />
      )}

      {open && bots.length === 0 && !!allBots?.length && (
        <p className="px-2 pt-1 pb-3 type-caption text-muted-soft">
          No bots in this workspace. Outside a workspace, the sidebar lists them
          all.
        </p>
      )}

      {open && bots.length === 0 && !allBots?.length && (
        <div className="pt-1 pb-2">
          <div className="rounded-[10px] border border-hairline-soft bg-gradient-to-b from-floor-hover/60 to-floor-hover/20 p-3">
            <div className="flex items-center gap-1.5">
              {HERO_FACES.map(b => (
                <BotFace
                  key={b.id}
                  face={b.face}
                  shape={b.shape}
                  size={20}
                  mood="idle"
                  seed={b.id}
                />
              ))}
            </div>
            <div className="mt-2.5 text-[13px] font-medium text-ink">
              Automate recurring work
            </div>
            <p className="mt-1 type-caption leading-relaxed text-muted-soft">
              Set a schedule or trigger and let a bot handle reviews, triage,
              and digests in the background.
            </p>
            <div className="mt-2.5 flex flex-wrap gap-1">
              {STARTERS.map(s => (
                <button
                  key={s.label}
                  type="button"
                  onClick={() => onNewBot(s.draft)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-hairline-soft bg-canvas/45 px-2 py-0.5 text-[11px] text-muted-soft transition-colors hover:border-hairline hover:bg-selected hover:text-ink"
                >
                  <span>{s.label}</span>
                  <span className="text-[10px] opacity-60">{s.tag}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => onNewBot()}
              className="mt-3 flex h-7 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[7px] border border-hairline bg-selected/85 text-[12px] font-medium text-ink transition-colors hover:bg-selected"
            >
              <PlusIcon size={12} />
              <span>New bot</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Shared bot tree list used in both the workspace sidebar BotsSection and the Bots rail sidebar,
 * so rows, folds, drag-and-drop, hover actions, context menus, and status marks are identical.
 */
export function BotTreeList({
  bots,
  allBots,
  threads,
  activeBotId,
  maxDepth,
  waitingMap,
  onSelectBot,
  onBotSettings,
  onToggleBotMute,
  onDeleteBot,
  onRunBotRoutine,
  listRef: externalRef,
  style,
  className,
  onDragChange,
}: {
  bots: readonly Bot[];
  /** Every bot, when `bots` leaves some out, so moving one keeps the others' places. */
  allBots?: readonly Bot[];
  threads: readonly ThreadSummary[];
  activeBotId: string | null;
  maxDepth?: number;
  waitingMap: ReadonlyMap<string, BotWaitingSummary>;
  onSelectBot: (bot: Bot) => void;
  onBotSettings: (bot: Bot) => void;
  onToggleBotMute: (bot: Bot) => void;
  onDeleteBot: (bot: Bot) => void;
  onRunBotRoutine: (bot: Bot, routine: BotRoutine) => void;
  listRef?: React.RefObject<HTMLDivElement | null>;
  style?: React.CSSProperties;
  className?: string;
  onDragChange?: (id: string | null) => void;
}) {
  const internalRef = useRef<HTMLDivElement>(null);
  const listRef = externalRef ?? internalRef;
  const [folds, toggleFold, setFolded] = useBotFolds();
  const work = useContext(BotWorkContext);
  const rows = useMemo(
    () => flattenBotTree(buildBotTree(bots), folds),
    [bots, folds],
  );

  const destinations = useMemo(
    () =>
      new Map(
        bots.map(bot => [
          bot.id,
          validMoveTargets(bots, bot.id, maxDepth, allBots ?? bots),
        ]),
      ),
    [bots, allBots, maxDepth],
  );

  function move(id: string, index: number, parentId: string | null) {
    const seen = new Set<string>();
    let current = parentId;

    while (current && !seen.has(current)) {
      seen.add(current);
      setFolded(current, false);
      current = bots.find(bot => bot.id === current)?.parentId ?? null;
    }

    const at =
      allBots && allBots !== bots
        ? fullSiblingIndex(bots, allBots, id, index, parentId)
        : index;

    void host
      .moveBot(id, at, parentId)
      .catch((error: unknown) => console.error(error));
  }

  const dnd = useBotTreeDnd(bots, rows, move, {
    maxDepth,
    ...(allBots && {allBots}),
    onExpand: id => setFolded(id, false),
    onDragChange,
    boundsContainer: () => listRef.current,
    scrollContainer: () => {
      let el: HTMLElement | null = listRef.current;
      while (el && el.scrollHeight <= el.clientHeight) el = el.parentElement;

      return el ?? listRef.current;
    },
  });

  const drop = dnd.drag?.drop;
  const threadById = useMemo(
    () => new Map(threads.map(t => [t.id, t])),
    [threads],
  );

  return (
    <>
      <div
        ref={listRef}
        style={style}
        className={cn(
          'relative flex flex-col gap-px',
          className,
          dnd.drag && 'select-none [&_*]:pointer-events-none',
        )}
      >
        {rows.map(row => {
          const {bot, depth, hasChildren, descendantCount, collapsed} = row;
          const target = drop?.targetId === bot.id ? drop : null;
          const summary = waitingMap.get(bot.id);
          const waitText = summary && waitingLabel(summary, collapsed);
          const targets = destinations.get(bot.id);
          const moveTo = (parentId: string | null) =>
            move(bot.id, siblingCountOf(bots, parentId, bot.id), parentId);

          const thread = threadById.get(bot.threadId);
          const active = activeBotId === bot.id;
          const stuck = stuckOf(bots, work, bot.id, collapsed);
          const lines = botRowLines({
            waiting: waitText,
            thread,
            working: work.get(bot.id)?.working ?? [],
            stuck,
          });

          const ownWork = work.get(bot.id);
          const mood = botRowMood(moodOf(thread), {
            waiting: Boolean(waitText),
            stuck: showsStuck(thread, stuck),
            busy: Boolean(ownWork?.working.length),
          });

          const routines = bot.routines.filter(r => r.prompt.trim());
          const busyReason = routineBusyReason(bot, thread);
          const foldLabel = collapsed
            ? descendantCount > 0
              ? `Expand ${bot.name} (${descendantCount} hidden ${descendantCount === 1 ? 'report' : 'reports'})`
              : `Expand ${bot.name} reports`
            : `Collapse ${bot.name} reports`;

          return (
            <Fragment key={bot.id}>
              {target?.kind === 'before' && (
                <DropSlot target={target} slotRef={dnd.slotRef} />
              )}
              <ContextMenu>
                <ContextMenuTrigger
                  render={
                    <SidebarRow
                      active={active}
                      ref={dnd.ref(bot.id)}
                      data-bot-id={bot.id}
                      data-bot-depth={depth}
                      data-bot-parent-id={row.parentId ?? ''}
                      data-bot-waiting={waitText ? 'true' : undefined}
                      style={{paddingLeft: depth * INDENT}}
                      {...dropProps(
                        target,
                        dnd.drag?.id === bot.id ||
                          Boolean(dnd.drag?.descendants.has(bot.id)),
                      )}
                    >
                      {Array.from({length: depth}, (_, level) => (
                        <span
                          key={level}
                          aria-hidden
                          style={{left: level * INDENT + GUIDE_OFFSET}}
                          className="pointer-events-none absolute inset-y-0 w-px bg-hairline-soft"
                        />
                      ))}
                      <div
                        className="relative flex h-full min-w-0 flex-1 items-center gap-2 px-2"
                        onPointerDown={e => {
                          if (
                            (e.target as Element).closest('[data-bot-fold]')
                          ) {
                            return;
                          }

                          dnd.onPointerDown(bot.id, e);
                        }}
                      >
                        <BotRowButton
                          name={bot.name}
                          lines={lines}
                          {...ROW_TARGET}
                          data-row-main
                          aria-label={bot.name}
                          aria-description={lines.join('. ')}
                          onClick={() => onSelectBot(bot)}
                          onKeyDown={e => {
                            if (isShortcut('reorder-item', e)) {
                              e.preventDefault();
                              dnd.moveBy(row, e.key === 'ArrowUp' ? -1 : 1);
                            } else if (
                              hasChildren &&
                              e.key === 'ArrowLeft' &&
                              !collapsed
                            ) {
                              e.preventDefault();
                              toggleFold(bot.id);
                            } else if (
                              hasChildren &&
                              e.key === 'ArrowRight' &&
                              collapsed
                            ) {
                              e.preventDefault();
                              toggleFold(bot.id);
                            }
                          }}
                          className="absolute inset-0 cursor-pointer rounded-(--radius-sm) outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring vim:focus-visible:outline-none"
                        />
                        <span className="pointer-events-none flex shrink-0 items-center">
                          <BotFace
                            face={bot.face}
                            shape={bot.shape}
                            size={16}
                            mood={mood}
                            seed={bot.id}
                          />
                        </span>
                        <span className="flex min-w-0 flex-1 items-center gap-1">
                          <span
                            data-bot-name
                            className="pointer-events-none min-w-0 truncate type-small"
                          >
                            {bot.name}
                          </span>
                          {hasChildren && (
                            <button
                              type="button"
                              data-bot-fold
                              aria-label={foldLabel}
                              aria-expanded={!collapsed}
                              onClick={() => toggleFold(bot.id)}
                              className="relative inline-flex h-4 shrink-0 cursor-pointer items-center gap-0.5 rounded-(--radius-xs) px-1 text-[10.5px] font-normal text-muted-soft transition-colors duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus-ring"
                            >
                              {collapsed && descendantCount > 0 && (
                                <span aria-hidden className="tabular-nums">
                                  {descendantCount}
                                </span>
                              )}
                              <ChevronDownIcon
                                size={11}
                                aria-hidden
                                className={cn(
                                  'transition-transform duration-(--duration-fast) ease-(--ease-out) motion-reduce:transition-none',
                                  collapsed && '-rotate-90',
                                )}
                              />
                            </button>
                          )}
                        </span>
                        {bot.muted && (
                          <BellOffIcon
                            size={11}
                            aria-label="Notifications muted"
                            className="pointer-events-none shrink-0 text-muted-soft"
                          />
                        )}
                        {target?.valid && target.kind === 'into' ? (
                          <span className="pointer-events-none shrink-0 rounded-(--radius-xs) bg-primary/20 px-1.5 py-px text-[10px] font-medium text-attention-ink">
                            Nest
                          </span>
                        ) : waitText ? (
                          <span
                            aria-label={waitText}
                            title={waitText}
                            className={cn(
                              'relative shrink-0',
                              NEED_DOT.waiting,
                            )}
                          />
                        ) : (
                          <BotMark
                            thread={thread}
                            stuck={showsStuck(thread, stuck)}
                          />
                        )}
                      </div>
                      <SidebarRowActions inline>
                        <SidebarAction
                          title="Bot settings"
                          aria-label={`Settings for ${bot.name}`}
                          onClick={() => onBotSettings(bot)}
                        >
                          <Settings2Icon size={12} />
                        </SidebarAction>
                        <DropdownMenu>
                          <DropdownMenuTrigger
                            render={
                              <SidebarAction
                                title={`${bot.name} actions`}
                                aria-label={`Actions for ${bot.name}`}
                              />
                            }
                          >
                            <MoreIcon size={14} />
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="end"
                            sideOffset={6}
                            className="min-w-48"
                          >
                            <BotMenuItems
                              kind="dropdown"
                              bot={bot}
                              routines={routines}
                              busyReason={busyReason}
                              targets={targets}
                              onMoveTo={moveTo}
                              onRunBotRoutine={onRunBotRoutine}
                              onToggleBotMute={onToggleBotMute}
                              onBotSettings={onBotSettings}
                              onDeleteBot={onDeleteBot}
                            />
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </SidebarRowActions>
                    </SidebarRow>
                  }
                />
                <ContextMenuContent className="min-w-48">
                  <BotMenuItems
                    kind="context"
                    bot={bot}
                    routines={routines}
                    busyReason={busyReason}
                    targets={targets}
                    onMoveTo={moveTo}
                    onRunBotRoutine={onRunBotRoutine}
                    onToggleBotMute={onToggleBotMute}
                    onBotSettings={onBotSettings}
                    onDeleteBot={onDeleteBot}
                  />
                </ContextMenuContent>
              </ContextMenu>
              {target?.kind === 'after' && (
                <DropSlot target={target} slotRef={dnd.slotRef} />
              )}
            </Fragment>
          );
        })}
        {dnd.drag && (
          <div
            aria-hidden
            data-drop-kind={
              drop?.kind === 'top-level-end' ? 'top-level-end' : undefined
            }
            className={cn(
              'mt-1.5 flex h-8 shrink-0 items-center justify-center rounded-(--radius-sm) border border-dashed text-[11px] font-medium transition-colors',
              drop?.kind === 'top-level-end'
                ? 'border-primary bg-primary/12 text-attention-ink'
                : 'border-hairline-soft text-muted-soft/80',
            )}
          >
            Drop here for top level
          </div>
        )}
      </div>
      {dnd.drag && <BotDragGhost drag={dnd.drag} bots={bots} />}
    </>
  );
}

/** The bot's own mark, or the failed dot when a thread it runs is stuck (see `showsStuck`). */
function BotMark({
  thread,
  stuck,
}: {
  thread: ThreadSummary | undefined;
  stuck: boolean;
}) {
  if (stuck)
    return <span aria-hidden className={cn('shrink-0', NEED_DOT.failed)} />;

  return thread ? <ThreadStatusMark thread={thread} /> : null;
}

/**
 * A bot row's button. Hovering it says what the bot has going, so the row itself stays quiet, led by the bot's name when
 * the row has no room for all of it.
 */
function BotRowButton({
  name,
  lines,
  ...props
}: {name: string; lines: readonly string[]} & ComponentProps<'button'>) {
  const ref = useRef<HTMLButtonElement>(null);
  const [cutOff, setCutOff] = useState(false);

  const measure = (open: boolean) => {
    if (!open) return;
    const label = ref.current
      ?.closest('[data-bot-id]')
      ?.querySelector('[data-bot-name]');

    setCutOff(Boolean(label && label.scrollWidth > label.clientWidth));
  };

  return (
    <Tooltip onOpenChange={measure}>
      <TooltipTrigger render={<button ref={ref} type="button" {...props} />} />
      <TooltipContent
        side="right"
        // Beside the whole row: the button ends where the row's actions start, and they'd be covered.
        anchor={() => ref.current?.closest('[data-bot-id]') ?? ref.current}
        className="flex-col items-start gap-0.5"
      >
        {cutOff && <span className="max-w-full break-words">{name}</span>}
        {lines.map((line, i) => (
          <span key={i} className="max-w-full break-words">
            {line}
          </span>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

export function BotMenuItems({
  kind,
  bot,
  routines,
  busyReason,
  targets,
  onMoveTo,
  onRunBotRoutine,
  onToggleBotMute,
  onBotSettings,
  onDeleteBot,
}: {
  kind: 'context' | 'dropdown';
  bot: Bot;
  routines: BotRoutine[];
  busyReason: string | undefined;
  targets:
    | {canMoveToTopLevel: boolean; parents: {bot: Bot; depth: number}[]}
    | undefined;
  onMoveTo: (parentId: string | null) => void;
  onRunBotRoutine: (bot: Bot, routine: BotRoutine) => void;
  onToggleBotMute: (bot: Bot) => void;
  onBotSettings: (bot: Bot) => void;
  onDeleteBot: (bot: Bot) => void;
}) {
  const Group = kind === 'context' ? ContextMenuGroup : DropdownMenuGroup;
  const Label = kind === 'context' ? ContextMenuLabel : DropdownMenuLabel;
  const Item = kind === 'context' ? ContextMenuItem : DropdownMenuItem;
  const Separator =
    kind === 'context' ? ContextMenuSeparator : DropdownMenuSeparator;

  const Sub = kind === 'context' ? ContextMenuSub : DropdownMenuSub;

  const SubTrigger =
    kind === 'context' ? ContextMenuSubTrigger : DropdownMenuSubTrigger;

  const routineItems = routines.map(r => (
    <Item
      key={r.id}
      disabled={Boolean(busyReason)}
      title={busyReason}
      className="h-auto items-start py-1.5"
      onClick={() => {
        if (!busyReason) onRunBotRoutine(bot, r);
      }}
    >
      <ClockIcon className="mt-0.5 size-3" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[12px] leading-[16px]">
          {routineLine(r)}
        </span>
        <span className="truncate text-[11px] leading-[15px] text-muted-soft/70">
          {routineScheduleLabel(r)}
        </span>
      </span>
    </Item>
  ));

  return (
    <>
      <Group>
        <Label>{bot.name}</Label>
        {routines.length > 0 && (
          <Sub>
            <SubTrigger>
              <PlayIcon size={13} />
              Run routine
            </SubTrigger>
            {kind === 'context' ? (
              <ContextMenuSubContent className="min-w-56 max-w-72">
                {routineItems}
              </ContextMenuSubContent>
            ) : (
              <DropdownMenuSubContent
                alignOffset={-5}
                sideOffset={2}
                className="min-w-56 max-w-72"
              >
                {routineItems}
              </DropdownMenuSubContent>
            )}
          </Sub>
        )}
        {targets &&
          (targets.canMoveToTopLevel || targets.parents.length > 0) && (
            <Sub>
              <SubTrigger>
                <FolderInputIcon size={13} />
                Move to
              </SubTrigger>
              {kind === 'context' ? (
                <ContextMenuSubContent className="min-w-48">
                  {targets.canMoveToTopLevel && (
                    <ContextMenuItem onClick={() => onMoveTo(null)}>
                      <ArrowUpToLineIcon size={13} />
                      Top level
                    </ContextMenuItem>
                  )}
                  {targets.parents.map(({bot: parent, depth: level}) => (
                    <ContextMenuItem
                      key={parent.id}
                      onClick={() => onMoveTo(parent.id)}
                    >
                      <span style={{marginLeft: level * 12}}>
                        <BotFace
                          face={parent.face}
                          shape={parent.shape}
                          size={14}
                          seed={parent.id}
                          mood="idle"
                        />
                      </span>
                      <span className="truncate">{parent.name}</span>
                    </ContextMenuItem>
                  ))}
                </ContextMenuSubContent>
              ) : (
                <DropdownMenuSubContent
                  alignOffset={-5}
                  sideOffset={2}
                  className="min-w-48"
                >
                  {targets.canMoveToTopLevel && (
                    <DropdownMenuItem onClick={() => onMoveTo(null)}>
                      <ArrowUpToLineIcon size={13} />
                      Top level
                    </DropdownMenuItem>
                  )}
                  {targets.parents.map(({bot: parent, depth: level}) => (
                    <DropdownMenuItem
                      key={parent.id}
                      onClick={() => onMoveTo(parent.id)}
                    >
                      <span style={{marginLeft: level * 12}}>
                        <BotFace
                          face={parent.face}
                          shape={parent.shape}
                          size={14}
                          seed={parent.id}
                          mood="idle"
                        />
                      </span>
                      <span className="truncate">{parent.name}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              )}
            </Sub>
          )}
        <Item onClick={() => onToggleBotMute(bot)}>
          {bot.muted ? <BellIcon size={13} /> : <BellOffIcon size={13} />}
          {bot.muted ? 'Unmute notifications' : 'Mute notifications'}
        </Item>
        <Item onClick={() => onBotSettings(bot)}>
          <Settings2Icon size={13} />
          Bot settings
        </Item>
      </Group>
      <Separator />
      <Item className={menuItemDangerClass} onClick={() => onDeleteBot(bot)}>
        <TrashIcon size={13} />
        Delete bot
      </Item>
    </>
  );
}
