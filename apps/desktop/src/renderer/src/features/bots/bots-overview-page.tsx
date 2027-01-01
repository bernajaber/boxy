import type {
  Bot,
  BotInput,
  BotRoutine,
  BotsView,
} from '@n8n-werk/protocol/host-api/bots';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';
import {
  BellOffIcon,
  BotIcon,
  ClockIcon,
  LayoutGridIcon,
  PlayIcon,
  SearchIcon,
  Settings2Icon,
  XIcon,
} from 'lucide-react';
import {useContext, useMemo, useState} from 'react';

import {MoreIcon, PlusIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {PixelDither} from '@/features/home/home';
import {ModStatusPills} from '@/features/mods';
import {BotMenuItems, BotTreeList} from '@/features/sidebar/bots-section';
import {
  SidebarAction,
  SidebarCaption,
  SidebarPageButton,
  SidebarPages,
} from '@/features/sidebar/sidebar-parts';
import {NEED_DOT} from '@/features/sidebar/thread-needs';
import {ThreadStatusMark} from '@/features/sidebar/thread-row';
import {host} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

import {BotFace} from './bot-face';
import {botRowMood, showsStuck} from './bot-owner';
import {BotWorkContext} from './bot-owner-context';
import {moodOf} from './bot-palette';
import {
  type BotWaitingSummary,
  buildBotTree,
  flattenBotTree,
  siblingCountOf,
  validMoveTargets,
  waitingLabel,
} from './bot-tree';
import {
  routineBusyReason,
  routineLine,
  routineScheduleLabel,
} from './run-routine';

export type BotsOverviewTab = 'all' | 'waiting' | 'routines';

const EMPTY_BOTS: readonly Bot[] = [];
const TREE_INDENT = 20;

function formatNextRun(nextRunAt: number | null): string | null {
  if (!nextRunAt) return null;
  const diffMs = nextRunAt - Date.now();
  if (diffMs <= 0) return 'due';
  if (diffMs < 60_000) return 'soon';
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `in ${hrs}h`;
  const days = Math.round(hrs / 24);

  return `in ${days}d`;
}

function threadMarkLabel(thread: ThreadSummary | undefined): {
  label: string;
  tone: string;
} | null {
  if (!thread) return null;
  if (thread.status === 'waiting')
    return {label: 'Needs your input', tone: 'text-attention-ink'};
  if (thread.status === 'running')
    return {label: 'Working', tone: 'text-muted-ink'};
  if (thread.failed) return {label: 'Failed', tone: 'text-danger'};
  if (thread.interrupted) return {label: 'Interrupted', tone: 'text-danger'};
  if (thread.unread) return {label: 'Done, not read yet', tone: 'text-ink'};

  return null;
}

/** The Bots column's own pages under its header, as a workspace's column shows its Overview. */
export function BotsOverviewPages({
  active,
  onSelect,
}: {
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <SidebarPages>
      <SidebarPageButton active={active} onClick={onSelect}>
        <LayoutGridIcon size={13} />
        <span className="truncate">Overview</span>
      </SidebarPageButton>
    </SidebarPages>
  );
}

/**
 * Left sidebar navigation for the Bots rail section.
 * Shares BotTreeList directly with the workspace sidebar's BotsSection so rows,
 * folds, drag-and-drop, hover actions, context menus, and status dots are identical.
 */
export function BotsOverviewNav({
  botsView,
  threads,
  maxDepth,
  waitingMap,
  selectedBotId,
  onSelectBot,
  onNewBot,
  onBotSettings,
  onToggleBotMute,
  onDeleteBot,
  onRunBotRoutine,
}: {
  botsView: BotsView | null;
  threads: readonly ThreadSummary[];
  maxDepth?: number;
  waitingMap: ReadonlyMap<string, BotWaitingSummary>;
  selectedBotId: string | null;
  onSelectBot: (bot: Bot) => void;
  onNewBot: (draft?: BotInput) => void;
  onBotSettings: (bot: Bot) => void;
  onToggleBotMute: (bot: Bot) => void;
  onDeleteBot: (bot: Bot) => void;
  onRunBotRoutine: (bot: Bot, routine: BotRoutine) => void;
}) {
  const bots = botsView?.bots ?? EMPTY_BOTS;

  return (
    <div className="flex flex-col pb-4">
      <div>
        <SidebarCaption
          actions={
            <SidebarAction
              title="New bot"
              aria-label="New bot"
              onClick={() => onNewBot()}
            >
              <PlusIcon size={13} />
            </SidebarAction>
          }
        >
          Bots
        </SidebarCaption>
        {bots.length > 0 ? (
          <BotTreeList
            bots={bots}
            threads={threads}
            activeBotId={selectedBotId}
            maxDepth={maxDepth}
            waitingMap={waitingMap}
            onSelectBot={onSelectBot}
            onBotSettings={onBotSettings}
            onToggleBotMute={onToggleBotMute}
            onDeleteBot={onDeleteBot}
            onRunBotRoutine={onRunBotRoutine}
          />
        ) : (
          <p className="px-2.5 py-2 type-caption text-muted-soft">
            No bots yet.
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Full Bots overview page shown when the Bots rail button is opened.
 * Aligned with the workspace OverviewPage layout, tabs, filter, row anatomy,
 * hover-action overlay, and empty states.
 */
export function BotsOverviewPage({
  botsView,
  threads,
  maxDepth,
  waitingMap,
  onSelectBot,
  onNewBot,
  onEditBot,
  onToggleBotMute,
  onDeleteBot,
  onRunBotRoutine,
}: {
  botsView: BotsView | null;
  threads: readonly ThreadSummary[];
  maxDepth?: number;
  waitingMap: ReadonlyMap<string, BotWaitingSummary>;
  onSelectBot: (bot: Bot) => void;
  onNewBot: (draft?: BotInput) => void;
  onEditBot: (bot: Bot) => void;
  onToggleBotMute: (bot: Bot) => void;
  onDeleteBot: (bot: Bot) => void;
  onRunBotRoutine: (bot: Bot, routine: BotRoutine) => void;
}) {
  const work = useContext(BotWorkContext);
  const [tab, setTab] = useState<BotsOverviewTab>('all');
  const [query, setQuery] = useState('');

  const bots = botsView?.bots ?? EMPTY_BOTS;
  const hasBots = bots.length > 0;
  const needle = query.trim().toLowerCase();

  const threadById = useMemo(
    () => new Map(threads.map(t => [t.id, t])),
    [threads],
  );

  const flatTree = useMemo(
    () => flattenBotTree(buildBotTree(bots), new Set()),
    [bots],
  );

  const destinations = useMemo(
    () =>
      new Map(
        bots.map(bot => [bot.id, validMoveTargets(bots, bot.id, maxDepth)]),
      ),
    [bots, maxDepth],
  );

  const waitingCount = useMemo(
    () =>
      bots.filter(b => {
        const w = waitingMap.get(b.id);
        const t = threadById.get(b.threadId);

        return Boolean(w?.directWaiting || t?.status === 'waiting');
      }).length,
    [bots, waitingMap, threadById],
  );

  const allRoutines = useMemo(() => {
    const out: {
      bot: Bot;
      routine: BotRoutine;
      thread: ThreadSummary | undefined;
    }[] = [];

    for (const b of bots) {
      const thread = threadById.get(b.threadId);

      for (const r of b.routines) {
        if (!r.prompt.trim()) continue;
        out.push({bot: b, routine: r, thread});
      }
    }

    return out.sort((a, b) => {
      if (a.routine.enabled !== b.routine.enabled)
        return a.routine.enabled ? -1 : 1;

      return (
        (a.routine.nextRunAt ?? Number.MAX_SAFE_INTEGER) -
        (b.routine.nextRunAt ?? Number.MAX_SAFE_INTEGER)
      );
    });
  }, [bots, threadById]);

  const effectiveTab: BotsOverviewTab =
    tab === 'waiting' && waitingCount === 0 ? 'all' : tab;

  const filteredTree = useMemo(() => {
    return flatTree.filter(({bot}) => {
      if (effectiveTab === 'waiting') {
        const w = waitingMap.get(bot.id);
        const t = threadById.get(bot.threadId);
        if (!w?.directWaiting && t?.status !== 'waiting') return false;
      }

      if (!needle) return true;

      return (
        bot.name.toLowerCase().includes(needle) ||
        bot.job.toLowerCase().includes(needle)
      );
    });
  }, [flatTree, effectiveTab, waitingMap, threadById, needle]);

  const filteredRoutines = useMemo(() => {
    if (!needle) return allRoutines;

    return allRoutines.filter(
      ({bot, routine}) =>
        bot.name.toLowerCase().includes(needle) ||
        routine.prompt.toLowerCase().includes(needle),
    );
  }, [allRoutines, needle]);

  const showTree = effectiveTab === 'all' && !needle;

  return (
    <div className="relative isolate flex min-h-full w-full flex-col">
      <PixelDither />
      <div className="mx-auto flex min-h-full w-full max-w-[800px] flex-1 flex-col px-6 pt-8 pb-10">
        <header
          className={cn(
            'flex items-center gap-2.5',
            hasBots ? 'pb-8' : 'border-b border-hairline-soft pb-5',
          )}
        >
          <BotIcon
            size={20}
            strokeWidth={1.75}
            className="shrink-0 text-muted-ink"
          />
          <h1 className="min-w-0 flex-1 truncate text-[18px] leading-tight font-semibold tracking-[-0.02em] text-ink">
            Bots
          </h1>
          {hasBots && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 border-hairline bg-surface-soft/60 px-2.5 type-caption text-ink hover:bg-floor-hover"
              onClick={() => onNewBot()}
            >
              <PlusIcon size={12} /> New bot
            </Button>
          )}
        </header>

        <ModStatusPills
          slot="bots"
          className={cn('px-0', hasBots ? '-mt-3 pt-0 pb-5' : 'pt-4 pb-0')}
        />

        {hasBots && (
          <div className="flex items-center gap-4 border-b border-hairline-soft">
            <div className="flex items-center gap-4">
              <button
                type="button"
                onClick={() => setTab('all')}
                className={cn(
                  'relative inline-flex cursor-pointer items-center gap-1.5 pb-2.5 type-caption font-medium transition-colors duration-(--duration-fast) outline-none focus-visible:outline-2 focus-visible:outline-focus-ring',
                  effectiveTab === 'all'
                    ? 'text-ink'
                    : 'text-muted-ink hover:text-ink',
                )}
              >
                All
                <span
                  className={cn(
                    'text-[11px] tabular-nums',
                    effectiveTab === 'all'
                      ? 'text-muted-ink'
                      : 'text-muted-soft',
                  )}
                >
                  {bots.length}
                </span>
                {effectiveTab === 'all' && (
                  <span className="absolute right-0 -bottom-px left-0 h-[1.5px] rounded-full bg-ink" />
                )}
              </button>

              {waitingCount > 0 && (
                <button
                  type="button"
                  onClick={() => setTab('waiting')}
                  className={cn(
                    'relative inline-flex cursor-pointer items-center gap-1.5 pb-2.5 type-caption font-medium transition-colors duration-(--duration-fast) outline-none focus-visible:outline-2 focus-visible:outline-focus-ring',
                    effectiveTab === 'waiting'
                      ? 'text-ink'
                      : 'text-muted-ink hover:text-ink',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn('shrink-0', NEED_DOT.waiting)}
                  />
                  Needs input
                  <span
                    className={cn(
                      'text-[11px] tabular-nums',
                      effectiveTab === 'waiting'
                        ? 'text-muted-ink'
                        : 'text-muted-soft',
                    )}
                  >
                    {waitingCount}
                  </span>
                  {effectiveTab === 'waiting' && (
                    <span className="absolute right-0 -bottom-px left-0 h-[1.5px] rounded-full bg-ink" />
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => setTab('routines')}
                className={cn(
                  'relative inline-flex cursor-pointer items-center gap-1.5 pb-2.5 type-caption font-medium transition-colors duration-(--duration-fast) outline-none focus-visible:outline-2 focus-visible:outline-focus-ring',
                  effectiveTab === 'routines'
                    ? 'text-ink'
                    : 'text-muted-ink hover:text-ink',
                )}
              >
                Routines
                <span
                  className={cn(
                    'text-[11px] tabular-nums',
                    effectiveTab === 'routines'
                      ? 'text-muted-ink'
                      : 'text-muted-soft',
                  )}
                >
                  {allRoutines.length}
                </span>
                {effectiveTab === 'routines' && (
                  <span className="absolute right-0 -bottom-px left-0 h-[1.5px] rounded-full bg-ink" />
                )}
              </button>
            </div>

            <span className="flex-1" />

            <div className="relative mb-1.5 w-44">
              <SearchIcon
                size={12}
                className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-soft"
              />
              <input
                dir="auto"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Filter…"
                aria-label={
                  effectiveTab === 'routines'
                    ? 'Filter routines'
                    : 'Filter bots'
                }
                spellCheck={false}
                className="h-6.5 w-full rounded-(--radius-sm) border border-transparent bg-transparent pr-6 pl-6.5 type-caption text-ink outline-none placeholder:text-muted-soft hover:bg-floor-hover/60 focus:border-hairline focus:bg-floor-hover"
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear filter"
                  onClick={() => setQuery('')}
                  className="absolute top-1/2 right-1.5 flex size-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-soft hover:text-ink"
                >
                  <XIcon size={11} />
                </button>
              )}
            </div>
          </div>
        )}

        {!hasBots ? (
          <div className="flex flex-1 flex-col items-center justify-center pb-16 text-center">
            <div className="flex max-w-[340px] flex-col items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-(--radius-lg) border border-hairline-soft bg-surface-soft text-muted-soft">
                <BotIcon size={17} strokeWidth={1.6} />
              </div>
              <div className="flex flex-col gap-1">
                <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                  No bots yet
                </h2>
                <p className="type-caption leading-relaxed text-muted-ink">
                  Create a bot to handle recurring routines, triage, or
                  background work.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                className="mt-1 h-8 px-3.5 type-caption"
                onClick={() => onNewBot()}
              >
                <PlusIcon size={12.5} /> New bot
              </Button>
            </div>
          </div>
        ) : effectiveTab === 'routines' ? (
          filteredRoutines.length > 0 ? (
            <ul className="-mx-2.5 mt-2 flex flex-1 flex-col gap-px">
              {filteredRoutines.map(({bot, routine, thread}) => {
                const next = routine.enabled
                  ? formatNextRun(routine.nextRunAt)
                  : null;

                const busyReason = routineBusyReason(bot, thread);

                return (
                  <li key={`${bot.id}:${routine.id}`}>
                    <div className="group/row relative flex items-center rounded-(--radius-sm) transition-colors duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover">
                      <button
                        type="button"
                        onClick={() => onSelectBot(bot)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 pr-2 pl-2.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-focus-ring"
                      >
                        <BotFace
                          face={bot.face}
                          shape={bot.shape}
                          size={18}
                          mood={moodOf(thread)}
                          seed={bot.id}
                        />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate type-small font-normal text-prose">
                            {routineLine(routine)}
                          </span>
                          <span className="flex min-w-0 items-center gap-1.5 type-caption text-muted-ink">
                            <span className="truncate">{bot.name}</span>
                            <span
                              aria-hidden
                              className="shrink-0 text-muted-soft"
                            >
                              ·
                            </span>
                            <span className="shrink-0 text-muted-soft">
                              {routineScheduleLabel(routine)}
                            </span>
                          </span>
                        </span>
                      </button>

                      <span className="grid shrink-0 pr-2 *:col-start-1 *:row-start-1">
                        <span className="flex items-center justify-end gap-2 transition-opacity duration-(--duration-fast) group-focus-within/row:pointer-events-none group-focus-within/row:opacity-0 group-hover/row:pointer-events-none group-hover/row:opacity-0 [@media(hover:none)]:pointer-events-none [@media(hover:none)]:opacity-0">
                          <span className="pointer-events-none text-right type-caption text-muted-soft tabular-nums">
                            {routine.enabled ? (next ?? 'scheduled') : 'paused'}
                          </span>
                        </span>
                        <span className="pointer-events-none flex items-center justify-end gap-0.5 opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={Boolean(busyReason)}
                            title={busyReason ?? `Run routine for ${bot.name}`}
                            className="h-6 px-2 type-caption"
                            onClick={() => onRunBotRoutine(bot, routine)}
                          >
                            <PlayIcon size={10.5} />
                            Run
                          </Button>
                        </span>
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center pb-16 text-center">
              <div className="flex max-w-[340px] flex-col items-center gap-3">
                <div className="flex size-10 items-center justify-center rounded-(--radius-lg) border border-hairline-soft bg-surface-soft text-muted-soft">
                  {needle ? (
                    <SearchIcon size={17} strokeWidth={1.6} />
                  ) : (
                    <ClockIcon size={17} strokeWidth={1.6} />
                  )}
                </div>
                {needle ? (
                  <>
                    <div className="flex flex-col gap-1">
                      <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                        No matching routines
                      </h2>
                      <p className="type-caption leading-relaxed text-muted-ink">
                        Nothing here matches &ldquo;{query.trim()}&rdquo;.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setQuery('')}
                    >
                      Clear search
                    </Button>
                  </>
                ) : (
                  <div className="flex flex-col gap-1">
                    <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                      No routines scheduled
                    </h2>
                    <p className="type-caption leading-relaxed text-muted-ink">
                      Add a schedule in a bot&rsquo;s settings to run it
                      automatically.
                    </p>
                  </div>
                )}
              </div>
            </div>
          )
        ) : filteredTree.length > 0 ? (
          <ul className="-mx-2.5 mt-2 flex flex-1 flex-col gap-px">
            {filteredTree.map(row => {
              const {bot} = row;
              const depth = showTree ? row.depth : 0;
              const thread = threadById.get(bot.threadId);
              const summary = waitingMap.get(bot.id);
              const waitText = summary ? waitingLabel(summary, false) : null;
              const stuckTitles = work.get(bot.id)?.stuck ?? [];
              const stuck = showsStuck(thread, stuckTitles);
              let mark = threadMarkLabel(thread);
              if (waitText)
                mark = {label: waitText, tone: 'text-attention-ink'};
              else if (stuck)
                mark = {
                  label:
                    stuckTitles.length === 1
                      ? `${stuckTitles[0]} is stuck`
                      : `${stuckTitles.length} threads are stuck`,
                  tone: 'text-danger',
                };

              const needsYou = Boolean(
                waitText ||
                stuck ||
                thread?.status === 'waiting' ||
                thread?.failed ||
                thread?.interrupted ||
                thread?.unread,
              );

              const routines = bot.routines.filter(r => r.prompt.trim());
              const enabledRoutines = routines.filter(r => r.enabled);
              const busyReason = routineBusyReason(bot, thread);
              const targets = destinations.get(bot.id);

              const moveTo = (parentId: string | null) => {
                void host
                  .moveBot(
                    bot.id,
                    siblingCountOf(bots, parentId, bot.id),
                    parentId,
                  )
                  .catch((error: unknown) => console.error(error));
              };

              const subtitle = bot.job.trim().split(/\r?\n/)[0] ?? '';

              return (
                <li key={bot.id}>
                  <ContextMenu>
                    <ContextMenuTrigger
                      render={
                        <div className="group/row relative flex items-center rounded-(--radius-sm) transition-colors duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover">
                          {Array.from({length: depth}, (_, level) => (
                            <span
                              key={level}
                              aria-hidden
                              style={{left: 10 + level * TREE_INDENT + 9}}
                              className="pointer-events-none absolute inset-y-0 w-px bg-hairline-soft"
                            />
                          ))}
                          <button
                            type="button"
                            onClick={() => onSelectBot(bot)}
                            style={{paddingLeft: 10 + depth * TREE_INDENT}}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 pr-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-focus-ring"
                          >
                            <BotFace
                              face={bot.face}
                              shape={bot.shape}
                              size={18}
                              mood={botRowMood(moodOf(thread), {
                                waiting: Boolean(waitText),
                                stuck,
                                busy: Boolean(work.get(bot.id)?.working.length),
                              })}
                              seed={bot.id}
                            />
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="flex min-w-0 items-center gap-2">
                                <span
                                  className={cn(
                                    'truncate type-small',
                                    needsYou
                                      ? 'font-semibold text-ink'
                                      : 'font-normal text-prose',
                                  )}
                                >
                                  {bot.name}
                                </span>
                                {bot.muted && (
                                  <BellOffIcon
                                    size={11}
                                    aria-label="Notifications muted"
                                    className="shrink-0 text-muted-soft"
                                  />
                                )}
                                {enabledRoutines.length > 0 && (
                                  <span className="shrink-0 type-caption font-normal text-muted-soft">
                                    {enabledRoutines.length === 1
                                      ? routineScheduleLabel(
                                          enabledRoutines[0]!,
                                        )
                                      : `${enabledRoutines.length} routines`}
                                  </span>
                                )}
                              </span>
                              {subtitle && (
                                <span className="truncate type-caption text-muted-ink">
                                  {subtitle}
                                </span>
                              )}
                            </span>
                          </button>

                          <span className="grid shrink-0 pr-2 *:col-start-1 *:row-start-1">
                            <span className="flex items-center justify-end gap-2 transition-opacity duration-(--duration-fast) group-focus-within/row:pointer-events-none group-focus-within/row:opacity-0 group-hover/row:pointer-events-none group-hover/row:opacity-0 [@media(hover:none)]:pointer-events-none [@media(hover:none)]:opacity-0">
                              {mark && (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <span
                                        role="img"
                                        className="flex size-4 items-center justify-center"
                                        aria-label={mark.label}
                                      />
                                    }
                                  >
                                    {waitText || stuck ? (
                                      <span
                                        className={cn(
                                          'shrink-0',
                                          waitText
                                            ? NEED_DOT.waiting
                                            : NEED_DOT.failed,
                                        )}
                                      />
                                    ) : (
                                      thread && (
                                        <ThreadStatusMark
                                          thread={thread}
                                          titled={false}
                                        />
                                      )
                                    )}
                                  </TooltipTrigger>
                                  <TooltipContent side="left">
                                    <span className={mark.tone}>
                                      {mark.label}
                                    </span>
                                  </TooltipContent>
                                </Tooltip>
                              )}
                              {thread && (
                                <span className="pointer-events-none text-right type-caption text-muted-soft tabular-nums dark:text-[color-mix(in_oklch,var(--color-muted-soft)_90%,var(--color-floor))]">
                                  {relativeTime(thread.updatedAt)}
                                </span>
                              )}
                            </span>
                            <span className="pointer-events-none flex items-center justify-end gap-0.5 opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="size-6"
                                title="Bot settings"
                                aria-label={`Settings for ${bot.name}`}
                                onClick={() => onEditBot(bot)}
                              >
                                <Settings2Icon size={12.5} />
                              </Button>
                              <DropdownMenu>
                                <DropdownMenuTrigger
                                  render={
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-sm"
                                      className="size-6"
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
                                    onBotSettings={onEditBot}
                                    onDeleteBot={onDeleteBot}
                                  />
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </span>
                          </span>
                        </div>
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
                        onBotSettings={onEditBot}
                        onDeleteBot={onDeleteBot}
                      />
                    </ContextMenuContent>
                  </ContextMenu>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center pb-16 text-center">
            <div className="flex max-w-[340px] flex-col items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-(--radius-lg) border border-hairline-soft bg-surface-soft text-muted-soft">
                <SearchIcon size={17} strokeWidth={1.6} />
              </div>
              <div className="flex flex-col gap-1">
                <h2 className="text-[14px] font-medium tracking-[-0.01em] text-ink">
                  No matching bots
                </h2>
                <p className="type-caption leading-relaxed text-muted-ink">
                  Nothing here matches &ldquo;{query.trim()}&rdquo;.
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setQuery('')}
              >
                Clear search
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
