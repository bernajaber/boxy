import type {Bot} from '@n8n-werk/protocol/host-api/bots';
import type {
  AppSettings,
  UsageHourlyEntry,
  AppState,
} from '@n8n-werk/protocol/host-api/types';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CpuIcon,
  InfoIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import {type ReactNode, useEffect, useMemo, useState} from 'react';

import {SubscriptionCostHint} from '@/components/cost-tag';
import {Mascot} from '@/components/mascot';
import {Page, PageHeader, PageTitle} from '@/components/page';
import {Pager} from '@/components/pager';
import {usePage} from '@/components/use-page';
import {BotFace} from '@/features/bots/bot-face';
import {isSubscriptionCredential} from '@/features/settings/credential-state';
import {ProjectGlyph} from '@/features/workspaces';
import {subscriptionCostNote, usd, usdCents} from '@/lib/cost';
import {moveTabFocus} from '@/lib/tab-keys';
import {telemetry} from '@/lib/telemetry';
import {cn} from '@/lib/utils';

import {
  breakdown,
  dailyBuckets,
  dayLabel,
  filterUsageEntries,
  formatSpendDelta,
  hasActiveFilters,
  hourLabel,
  hourlyBreakdown,
  hourlyBuckets,
  hourlyWindowUnitCosts,
  last24Hours,
  lastDays,
  previousPeriodTotal,
  previousPeriodUnitCosts,
  type PricedEntry,
  type Slice,
  todayHours,
  type UsageFilters,
  windowUnitCosts,
} from './aggregate';
import {KINDS, kindInfo, type UsageKind} from './kinds';
import {type ChartMetric, SpendChart} from './spend-chart';
import {UsageFilterBar} from './usage-filters';
import {describeUnitCostKpi} from './usage-kpi';

const NO_THREAD = '';

const RANGE_OPTIONS = [
  {value: 'today', label: 'Today', shortLabel: 'Today', prevLabel: 'yesterday'},
  {
    value: '24h',
    label: 'Last 24 hours',
    shortLabel: '24h',
    prevLabel: 'prev 24h',
  },
  {value: '7', label: 'Last 7 days', shortLabel: '7d', prevLabel: 'prev 7d'},
  {
    value: '30',
    label: 'Last 30 days',
    shortLabel: '30d',
    prevLabel: 'prev 30d',
  },
  {
    value: '90',
    label: 'Last 90 days',
    shortLabel: '90d',
    prevLabel: 'prev 90d',
  },
] as const;

type Range = (typeof RANGE_OPTIONS)[number]['value'];
type BreakdownDimension = 'models' | 'projects' | 'bots' | 'kinds';

function isHourlyRange(range: Range): range is '24h' | 'today' {
  return range === '24h' || range === 'today';
}

function rangePhrase(range: Range): string {
  if (range === 'today') return 'Today (00:00–23:59)';
  if (range === '24h') return 'Last 24 hours';

  return `Last ${range} days`;
}

function prevLabel(range: Range): string {
  return RANGE_OPTIONS.find(o => o.value === range)?.prevLabel ?? 'prev period';
}

function formatTokens(n: number): string {
  if (n >= 1_000_000_000) {
    return `${+(n / 1_000_000_000).toFixed(n >= 10_000_000_000 ? 1 : 2)}B`;
  }

  if (n >= 1_000_000) {
    return `${+(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  }

  if (n >= 1_000) {
    return `${+(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  }

  return String(n);
}

function formatCostFigure(n: number): string {
  if (n > 0 && n < 0.01) return usd(n);

  return usdCents(n);
}

function spendPrefix(approximate: boolean, estimated: boolean): string {
  if (approximate) return '≈';
  if (estimated) return '~';

  return '';
}

function percent(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return '0%';
  const pct = (part / whole) * 100;
  if (pct < 1) return '<1%';

  return `${Math.round(pct)}%`;
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${n === 1 ? word : `${word}s`}`;
}

interface UsageProps {
  entries: PricedEntry[] | null;
  hourlyEntries?: readonly UsageHourlyEntry[] | null;
  error: string | null;
  hourlyError?: string | null;
  workspace: AppState;
  bots: readonly Bot[];
  settings?: AppSettings | null;
  onClose?: () => void;
  onOpenThread: (threadId: string) => void;
}

function splitDelta(sub: string): {delta: string | null; rest: string} {
  const m = /^([↑↓]\s*[\d.,]+%|[+-][\d.,]+%)(?:\s+(.*))?$/.exec(sub.trim());
  if (!m) return {delta: null, rest: sub};

  return {delta: m[1]!.trim(), rest: (m[2] ?? '').trim()};
}

export function UsagePage({entries, error, onClose, ...props}: UsageProps) {
  useEffect(() => {
    telemetry.track('usage_page_viewed', {});
  }, []);

  if (error || !entries || entries.length === 0) {
    return (
      <Page
        wide
        className="max-md:px-3.5 max-md:pt-3.5 max-md:pb-[calc(1.5rem+env(safe-area-inset-bottom))]"
        onEscape={onClose}
      >
        <PageHeader>
          <PageTitle>Usage</PageTitle>
        </PageHeader>
        {error ? (
          <p className="type-small text-error-ink">{error}</p>
        ) : !entries ? (
          <p className="type-small text-muted-ink">Loading…</p>
        ) : (
          <NoUsage />
        )}
      </Page>
    );
  }

  return <Explorer entries={entries} onClose={onClose} {...props} />;
}

function NoUsage() {
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <Mascot size={56} />
      <p className="type-body-strong text-ink">Nothing spent yet</p>
      <p className="max-w-[340px] type-small text-muted-ink">
        Once the agent answers a message, what it cost shows up here, day by
        day.
      </p>
    </div>
  );
}

function Explorer({
  entries,
  hourlyEntries,
  hourlyError,
  workspace,
  bots,
  settings,
  onClose,
  onOpenThread,
}: Omit<UsageProps, 'entries' | 'error'> & {
  entries: PricedEntry[];
}) {
  const subscriptionModels = useMemo(() => {
    const names = new Set<string>();
    if (!settings) return names;
    const subCredIds = new Set(
      settings.credentials.filter(isSubscriptionCredential).map(c => c.id),
    );

    if (subCredIds.size === 0) return names;

    for (const m of settings.models) {
      if (m.credentialId && subCredIds.has(m.credentialId)) {
        names.add(m.name);
        names.add(m.modelId);
        names.add(m.id);
      }
    }

    return names;
  }, [settings]);

  const [range, setRange] = useState<Range>('30');
  const [workspaceId, setProjectId] = useState<string | null>(null);
  const [botId, setBotId] = useState<string | null>(null);
  const [modelName, setModelName] = useState<string | null>(null);
  const [kind, setKind] = useState<UsageKind | null>(null);
  const [chartMetric, setChartMetric] = useState<ChartMetric>('spend');
  const [selected, setSelected] = useState<string | null>(null);
  const [dimension, setDimension] = useState<BreakdownDimension>('models');
  const [showDeletedBots, setShowDeletedBots] = useState(false);
  const [hideDeletedThreads, setHideDeletedThreads] = useState(false);
  const [threadQuery, setThreadQuery] = useState('');
  const [notesOpen, setNotesOpen] = useState(false);

  const hourly = isHourlyRange(range);

  const userProjects = useMemo(() => {
    const botProjectIds = new Set(bots.map(b => b.workspaceId));

    return workspace.workspaces.filter(
      p => !p.botId && !botProjectIds.has(p.id),
    );
  }, [workspace.workspaces, bots]);

  const lookup = useMemo(() => {
    const byId = new Map(bots.map(b => [b.id, b]));
    const projects = new Map(workspace.workspaces.map(p => [p.id, p]));
    const threads = new Map(workspace.threads.map(t => [t.id, t]));
    const models = new Map<string, string>();
    for (const e of entries)
      if (e.feature === 'agent' && e.threadId && e.modelName)
        models.set(e.threadId, e.modelName);
    for (const e of hourlyEntries ?? [])
      if (e.feature === 'agent' && e.threadId && e.modelName)
        models.set(e.threadId, e.modelName);

    return {
      bot: (id: string) => byId.get(id),
      project: (id: string) => projects.get(id),
      thread: (id: string) => threads.get(id),
      names: {
        bot: (id: string) => byId.get(id)?.name ?? 'Deleted bot',
        project: (id: string) => projects.get(id)?.name ?? 'Deleted workspace',
        thread: (id: string) => {
          if (id === NO_THREAD) return 'Memory upkeep';
          const t = threads.get(id);

          return t ? (t.title ?? 'Untitled thread') : 'Deleted thread';
        },
      },
      model: (threadId: string) => models.get(threadId),
    };
  }, [entries, hourlyEntries, workspace, bots]);

  const {
    navAll,
    all,
    here,
    b,
    rangeTotal,
    prevTotal,
    unitCosts,
    prevUnits,
    buckets,
  } = useMemo(() => {
    const recent = hourlyEntries ?? [];
    const baseFilters: UsageFilters = {workspaceId, botId, modelName};
    const scopedDaily = filterUsageEntries(entries, baseFilters);
    const pickedDaily = kind
      ? filterUsageEntries(scopedDaily, {kind})
      : scopedDaily;

    const scopedHourly = filterUsageEntries(recent, baseFilters);
    const pickedHourly = kind
      ? filterUsageEntries(scopedHourly, {kind})
      : scopedHourly;

    const prev = previousPeriodTotal(range, pickedDaily, pickedHourly);
    const prevUnitStats = previousPeriodUnitCosts(
      range,
      pickedDaily,
      pickedHourly,
    );

    if (isHourlyRange(range)) {
      const hours = range === '24h' ? last24Hours() : todayHours();
      const fullSpan = new Set(hours);
      const hourSpan = selected ? new Set([Number(selected)]) : fullSpan;
      const fullPicked = hourlyBreakdown(pickedHourly, fullSpan, lookup.names);

      return {
        navAll: hourlyBreakdown(recent, fullSpan, lookup.names),
        all: hourlyBreakdown(recent, hourSpan, lookup.names),
        here: hourlyBreakdown(scopedHourly, hourSpan, lookup.names),
        b: selected
          ? hourlyBreakdown(pickedHourly, hourSpan, lookup.names)
          : fullPicked,
        rangeTotal: fullPicked.total,
        prevTotal: prev,
        unitCosts: hourlyWindowUnitCosts(pickedHourly, hourSpan),
        prevUnits: prevUnitStats,
        buckets: hourlyBuckets(pickedHourly, hours),
      };
    }

    const days = lastDays(Number(range));
    const fullSpan = new Set(days);
    const daySpan = selected ? new Set([selected]) : fullSpan;
    const fullPicked = breakdown(pickedDaily, fullSpan, lookup.names);

    return {
      navAll: breakdown(entries, fullSpan, lookup.names),
      all: breakdown(entries, daySpan, lookup.names),
      here: breakdown(scopedDaily, daySpan, lookup.names),
      b: selected ? breakdown(pickedDaily, daySpan, lookup.names) : fullPicked,
      rangeTotal: fullPicked.total,
      prevTotal: prev,
      unitCosts: windowUnitCosts(pickedDaily, daySpan),
      prevUnits: prevUnitStats,
      buckets: dailyBuckets(pickedDaily, days),
    };
  }, [
    range,
    selected,
    entries,
    hourlyEntries,
    workspaceId,
    botId,
    modelName,
    kind,
    lookup,
  ]);

  const filteredThreads = useMemo(() => {
    const q = threadQuery.trim().toLowerCase();

    return b.threads.filter(t => {
      const isDeleted = t.id !== NO_THREAD && !lookup.thread(t.id);
      if (hideDeletedThreads && isDeleted) return false;
      if (!q) return true;
      const model = lookup.model(t.id) ?? '';

      return (
        t.label.toLowerCase().includes(q) || model.toLowerCase().includes(q)
      );
    });
  }, [b.threads, hideDeletedThreads, threadQuery, lookup]);

  const {visible, pager, reset} = usePage(filteredThreads, 8);

  const filters: UsageFilters = {workspaceId, botId, modelName, kind};
  const anyFilters = hasActiveFilters(filters);

  const clearFilters = () => {
    setProjectId(null);
    setBotId(null);
    setModelName(null);
    setKind(null);
    setSelected(null);
    reset();
  };

  const selectWorkspace = (nextId: string | null) => {
    setProjectId(nextId);
    setBotId(null);
    setSelected(null);
    reset();
  };

  const selectBot = (nextId: string | null) => {
    setBotId(nextId);
    setProjectId(null);
    setSelected(null);
    reset();
  };

  const selectModel = (nextModel: string | null) => {
    setModelName(nextModel);
    setSelected(null);
    reset();
  };

  const selectKind = (nextKind: UsageKind | null) => {
    setKind(nextKind);
    setSelected(null);
    reset();
  };

  const botFace = (id: string, size: number) => {
    const bot = lookup.bot(id);

    return (
      <BotFace
        face={bot?.face}
        shape={bot?.shape}
        size={size}
        seed={id}
        className="shrink-0"
      />
    );
  };

  // Kind rows as first-class breakdown tab
  const kindSlices = useMemo(() => {
    return KINDS.map(kInfo => {
      const stat = here.kinds.get(kInfo.id);

      return {
        id: kInfo.id,
        label: kInfo.label,
        about: kInfo.about,
        color: kInfo.color,
        icon: kInfo.icon,
        cost: stat?.cost ?? 0,
        tokens: stat?.tokens ?? 0,
        calls: stat?.calls ?? 0,
      };
    })
      .filter(kRow => kRow.cost > 0 || kRow.calls > 0)
      .sort((a, z) => z.cost - a.cost);
  }, [here.kinds]);

  const activeBots = useMemo(
    () => b.bots.filter(row => Boolean(lookup.bot(row.id))),
    [b.bots, lookup],
  );

  const deletedBots = useMemo(
    () => b.bots.filter(row => !lookup.bot(row.id)),
    [b.bots, lookup],
  );

  const deletedBotsSummary = useMemo(() => {
    return deletedBots.reduce(
      (acc, r) => ({
        cost: acc.cost + r.cost,
        tokens: acc.tokens + r.tokens,
        inputTokens: acc.inputTokens + r.inputTokens,
        cacheReadTokens: acc.cacheReadTokens + r.cacheReadTokens,
        calls: acc.calls + r.calls,
      }),
      {cost: 0, tokens: 0, inputTokens: 0, cacheReadTokens: 0, calls: 0},
    );
  }, [deletedBots]);

  const breakdownTabs = useMemo(() => {
    const tabs: {id: BreakdownDimension; label: string; count: number}[] = [];
    if (!modelName && b.models.length > 0)
      tabs.push({id: 'models', label: 'Models', count: b.models.length});
    if (!workspaceId && !botId && b.projects.length > 0)
      tabs.push({
        id: 'projects',
        label: 'Workspaces',
        count: b.projects.length,
      });
    if (!botId && !workspaceId && b.bots.length > 0)
      tabs.push({id: 'bots', label: 'Bots', count: activeBots.length});
    if (kindSlices.length > 0)
      tabs.push({id: 'kinds', label: 'Call kinds', count: kindSlices.length});

    return tabs;
  }, [
    modelName,
    workspaceId,
    botId,
    b.models.length,
    b.projects.length,
    b.bots.length,
    activeBots.length,
    kindSlices.length,
  ]);

  const activeTab =
    breakdownTabs.find(t => t.id === dimension) ?? breakdownTabs[0] ?? null;

  // KPI calculations
  const comparisonLabel = prevLabel(range);
  const spendDelta = !selected
    ? formatSpendDelta(b.total, prevTotal, comparisonLabel)
    : null;

  let spendSub = rangePhrase(range);

  if (selected) {
    spendSub =
      rangeTotal > 0
        ? `${percent(b.total, rangeTotal)} of ${range === 'today' ? 'today' : range === '24h' ? '24h' : `${range}d`}`
        : hourly
          ? 'Selected hour'
          : 'Selected day';
  } else if (spendDelta) {
    spendSub = anyFilters
      ? `${spendDelta.text} · ${percent(b.total, all.total)} share`
      : spendDelta.text;
  } else if (anyFilters) {
    spendSub = `${percent(b.total, all.total)} of all spend`;
  }

  const spendPlanNote = subscriptionCostNote(b.total, b.planTotal);
  const paidAmount = Math.max(0, b.total - b.planTotal);

  const taskKpi = describeUnitCostKpi({
    stat: unitCosts.task,
    prevStat: prevUnits.task,
    unit: 'task',
    selected: selected !== null,
    comparisonLabel,
  });

  const botKpi = describeUnitCostKpi({
    stat: unitCosts.bot,
    prevStat: prevUnits.bot,
    unit: 'bot',
    selected: selected !== null,
    comparisonLabel,
  });

  const cacheHitPct =
    b.inputTokens > 0
      ? `${Math.round((b.cacheReadTokens / b.inputTokens) * 100)}%`
      : '–';

  const notes = [
    b.unpricedCalls > 0 &&
      `${plural(b.unpricedCalls, 'call')} ran on models without a price and aren't counted. You can give a custom model one in Settings → Models.`,
    b.unreportedCalls > 0 &&
      `${plural(b.unreportedCalls, 'call')} stopped or failed before the provider reported usage, so they aren't priced.`,
    b.estimated &&
      'Some tokens have no listed price (cache tokens on some models, hour-long cache writes), so they are counted at the nearest rate and the total is a lower bound.',
    b.approximate &&
      'Calls from before Boxy recorded each one are priced at their thread’s model now, and may be dated by their thread.',
  ].filter(Boolean) as string[];

  const k = kind ? kindInfo(kind) : null;
  const scopeParts: string[] = [];
  if (botId) scopeParts.push(lookup.names.bot(botId));
  else if (workspaceId) scopeParts.push(lookup.names.project(workspaceId));
  if (modelName) scopeParts.push(modelName);
  if (k) scopeParts.push(k.label);

  const DreamIcon = kindInfo('dreaming').icon;
  const deletedThreadCount = useMemo(
    () =>
      b.threads.filter(t => t.id !== NO_THREAD && !lookup.thread(t.id)).length,
    [b.threads, lookup],
  );

  return (
    <div
      className="h-full w-full overflow-y-auto"
      onKeyDown={e => {
        if (!e.defaultPrevented && e.key === 'Escape' && onClose) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="mx-auto flex w-full max-w-[920px] min-w-0 flex-col gap-6 px-6 pt-8 pb-12 max-md:px-3.5 max-md:pt-4 max-md:pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
        {/* Page Header — mirrors OverviewPage's crisp single-column header */}
        <header className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-center gap-1.5">
                {anyFilters ? (
                  <>
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="cursor-pointer text-[18px] leading-tight font-semibold tracking-[-0.02em] text-muted-ink transition-colors hover:text-ink"
                    >
                      Usage
                    </button>
                    <span className="text-[16px] text-muted-soft">/</span>
                    <h1 className="truncate text-[18px] leading-tight font-semibold tracking-[-0.02em] text-ink">
                      {scopeParts.join(' · ')}
                    </h1>
                  </>
                ) : (
                  <h1 className="text-[18px] leading-tight font-semibold tracking-[-0.02em] text-ink">
                    Usage
                  </h1>
                )}
              </div>
              <p className="type-caption text-muted-ink">
                {selected
                  ? hourly
                    ? hourLabel(Number(selected))
                    : dayLabel(selected)
                  : rangePhrase(range)}
                {b.planTotal > 0 && !selected && (
                  <span className="text-muted-soft">
                    {' '}
                    · Paid {formatCostFigure(paidAmount)} · Subscription ~
                    {formatCostFigure(b.planTotal)}
                  </span>
                )}
              </p>
            </div>

            <fieldset
              aria-label="Time range"
              className="m-0 inline-flex shrink-0 items-center gap-0.5 rounded-(--radius-control) border border-hairline-soft bg-surface-card p-0.5"
            >
              {RANGE_OPTIONS.map(opt => {
                const active = range === opt.value;

                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setRange(opt.value);
                      setSelected(null);
                      reset();
                    }}
                    className={cn(
                      'inline-flex h-7 cursor-pointer items-center justify-center rounded-(--radius-xs) px-2.5 type-caption font-medium whitespace-nowrap tabular-nums transition-colors duration-(--duration-fast)',
                      active
                        ? 'bg-selected text-ink shadow-[0_1px_2px_rgb(0_0_0/8%)]'
                        : 'text-muted-ink hover:bg-floor-hover hover:text-ink',
                    )}
                  >
                    {opt.shortLabel}
                  </button>
                );
              })}
            </fieldset>
          </div>

          <UsageFilterBar
            projects={navAll.projects}
            bots={navAll.bots}
            models={navAll.models}
            kinds={navAll.kinds}
            workspaceProjects={userProjects}
            workspaceBots={bots}
            workspaceId={workspaceId}
            botId={botId}
            modelName={modelName}
            kind={kind}
            projectIcon={id => lookup.project(id)?.icon}
            workspaceName={lookup.names.project}
            botName={lookup.names.bot}
            renderBotFace={botFace}
            hasReset={anyFilters || selected !== null}
            onProjectChange={selectWorkspace}
            onBotChange={selectBot}
            onModelChange={selectModel}
            onKindChange={selectKind}
            onReset={clearFilters}
          />
        </header>

        {/* Hero Analytics Card: unified metric tabs + SpendChart + quiet secondary strip */}
        <section
          aria-label="Spend overview"
          className="overflow-hidden rounded-(--radius-card) border border-hairline bg-surface-card"
        >
          {/* Top metric tabs (replace both the 6 KPI boxes and the duplicate chart pills) */}
          <div
            role="tablist"
            tabIndex={-1}
            aria-label="Chart metric"
            onKeyDown={moveTabFocus}
            className="grid grid-cols-3 divide-x divide-hairline-soft border-b border-hairline-soft max-sm:grid-cols-1 max-sm:divide-x-0 max-sm:divide-y"
          >
            <MetricTab
              active={chartMetric === 'spend'}
              onClick={() => setChartMetric('spend')}
              label="Total spend"
              info={spendPlanNote}
              value={`${spendPrefix(b.approximate, b.estimated)}${formatCostFigure(b.total)}`}
              sub={spendSub}
            />
            <MetricTab
              active={chartMetric === 'taskAvg'}
              onClick={() => setChartMetric('taskAvg')}
              label="Avg / task"
              info={unitCosts.task.totalCost > 0 ? spendPlanNote : null}
              value={taskKpi.value}
              sub={taskKpi.sub}
            />
            <MetricTab
              active={chartMetric === 'botAvg'}
              onClick={() => setChartMetric('botAvg')}
              label="Avg / bot"
              info={unitCosts.bot.totalCost > 0 ? spendPlanNote : null}
              value={botKpi.value}
              sub={botKpi.sub}
            />
          </div>

          {/* Chart canvas — real SpendChart without duplicate metric pill row */}
          <div className="px-5 pt-4 pb-3.5">
            {hourly && hourlyError && (
              <p role="alert" className="mb-3 type-caption text-error-ink">
                Hourly usage is unavailable: {hourlyError}
              </p>
            )}
            <SpendChart
              buckets={buckets}
              granularity={hourly ? 'hour' : 'day'}
              metric={chartMetric}
              selected={selected}
              onSelect={setSelected}
            />
          </div>

          {/* Quiet secondary telemetry strip */}
          <div className="@container/stats border-t border-hairline-soft bg-surface-soft/35 px-2 py-2.5">
            <div className="grid gap-1.5 divide-hairline-soft @2xl/stats:grid-cols-3 @2xl/stats:gap-0 @2xl/stats:divide-x">
              <SecondaryStat
                label="Tokens"
                value={b.tokens > 0 ? formatTokens(b.tokens) : '0'}
                detail={
                  b.tokens > 0
                    ? `${formatTokens(b.inputTokens)} in · ${formatTokens(b.outputTokens)} out`
                    : 'No priced tokens'
                }
              />
              <SecondaryStat
                label="Cache hit"
                value={cacheHitPct}
                detail={
                  b.cacheReadTokens > 0
                    ? `${formatTokens(b.cacheReadTokens)} cached`
                    : 'No cache reads'
                }
              />
              <SecondaryStat
                label="Model calls"
                value={b.calls.toLocaleString()}
                detail={
                  b.calls > 0 && b.total > 0
                    ? `${usd(b.total / b.calls)} / call`
                    : 'No priced calls'
                }
              />
            </div>
          </div>
        </section>

        {/* Breakdown section — OverviewPage-style underline tabs + structured non-wrapping table */}
        {activeTab && (b.total > 0 || b.tokens > 0) && (
          <section className="flex min-w-0 flex-col gap-3">
            <div className="flex items-center justify-between gap-4 border-b border-hairline-soft">
              <div
                role="tablist"
                tabIndex={-1}
                aria-label="Cost breakdown"
                onKeyDown={moveTabFocus}
                className="flex items-center gap-5"
              >
                {breakdownTabs.map(tab => {
                  const on = tab.id === activeTab.id;

                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={on}
                      onClick={() => setDimension(tab.id)}
                      className={cn(
                        'relative inline-flex cursor-pointer items-center gap-1.5 pb-2.5 type-small font-medium transition-colors duration-(--duration-fast)',
                        on ? 'text-ink' : 'text-muted-ink hover:text-ink',
                      )}
                    >
                      {tab.label}
                      <span
                        className={cn(
                          'type-caption tabular-nums',
                          on ? 'text-muted-ink' : 'text-muted-soft',
                        )}
                      >
                        {tab.count}
                      </span>
                      {on && (
                        <span className="absolute right-0 -bottom-px left-0 h-[1.5px] rounded-full bg-ink" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="overflow-x-auto rounded-(--radius-card) border border-hairline-soft bg-surface-card *:min-w-[680px]">
              {/* Column header row */}
              <div className="grid grid-cols-[minmax(0,1fr)_136px_92px_68px_80px_96px] items-center gap-3 border-b border-hairline-soft bg-surface-soft/30 px-4 py-2 type-caption text-muted-soft">
                <span>
                  {activeTab.id === 'models'
                    ? 'Model'
                    : activeTab.id === 'projects'
                      ? 'Workspace'
                      : activeTab.id === 'bots'
                        ? 'Bot'
                        : 'Call kind'}
                </span>
                <span className="text-right">Share</span>
                <span className="text-right">Tokens</span>
                <span className="text-right">Cache</span>
                <span className="text-right">Calls</span>
                <span className="text-right">Spend</span>
              </div>

              {activeTab.id === 'kinds' ? (
                <div className="divide-y divide-hairline-soft">
                  {kindSlices.map(row => {
                    const share =
                      here.total > 0 ? Math.min(row.cost / here.total, 1) : 0;

                    const Icon = row.icon;

                    return (
                      <button
                        key={row.id}
                        type="button"
                        onClick={() =>
                          selectKind(kind === row.id ? null : row.id)
                        }
                        title={row.about}
                        className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_136px_92px_68px_80px_96px] items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-floor-hover"
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <span
                            className={cn(
                              'size-2 shrink-0 rounded-full',
                              row.color,
                            )}
                          />
                          <Icon size={14} className="shrink-0 text-muted-ink" />
                          <span className="truncate type-small font-medium text-ink">
                            {row.label}
                          </span>
                        </span>
                        <ShareCell
                          share={share}
                          pct={percent(row.cost, here.total)}
                        />
                        <span className="text-right type-caption whitespace-nowrap text-muted-ink tabular-nums">
                          {row.tokens > 0 ? formatTokens(row.tokens) : '–'}
                        </span>
                        <span className="text-right type-caption whitespace-nowrap text-muted-soft tabular-nums">
                          –
                        </span>
                        <span className="text-right type-caption whitespace-nowrap text-muted-soft tabular-nums">
                          {row.calls.toLocaleString()}
                        </span>
                        <span className="text-right type-small font-medium whitespace-nowrap text-ink tabular-nums">
                          {formatCostFigure(row.cost)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="divide-y divide-hairline-soft">
                  {(activeTab.id === 'models'
                    ? b.models.slice(0, 10)
                    : activeTab.id === 'projects'
                      ? b.projects.slice(0, 10)
                      : activeBots
                  ).map(row => (
                    <BreakdownRow
                      key={row.id}
                      dim={
                        activeTab.id === 'models'
                          ? 'models'
                          : activeTab.id === 'projects'
                            ? 'projects'
                            : 'bots'
                      }
                      row={row}
                      total={b.total}
                      subscriptionModels={subscriptionModels}
                      planModels={b.planModels}
                      mixedModels={b.mixedModels}
                      icon={
                        activeTab.id === 'models' ? (
                          <CpuIcon
                            size={14}
                            className="shrink-0 text-muted-ink"
                          />
                        ) : activeTab.id === 'bots' ? (
                          botFace(row.id, 15)
                        ) : (
                          <ProjectGlyph
                            icon={lookup.project(row.id)?.icon}
                            size={14}
                          />
                        )
                      }
                      onClick={() => {
                        if (activeTab.id === 'models') selectModel(row.id);
                        else if (activeTab.id === 'projects')
                          selectWorkspace(row.id);
                        else selectBot(row.id);
                      }}
                    />
                  ))}

                  {/* Collapsible Deleted Bots roll-up instead of 11+ identical rows */}
                  {activeTab.id === 'bots' && deletedBots.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => setShowDeletedBots(v => !v)}
                        className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_136px_92px_68px_80px_96px] items-center gap-3 bg-surface-soft/20 px-4 py-2.5 text-left transition-colors hover:bg-floor-hover"
                      >
                        <span className="flex min-w-0 items-center gap-2 text-muted-ink">
                          {showDeletedBots ? (
                            <ChevronDownIcon size={13} className="shrink-0" />
                          ) : (
                            <ChevronRightIcon size={13} className="shrink-0" />
                          )}
                          <span className="truncate type-small">
                            Deleted bots ({deletedBots.length})
                          </span>
                        </span>
                        <ShareCell
                          share={
                            b.total > 0 ? deletedBotsSummary.cost / b.total : 0
                          }
                          pct={percent(deletedBotsSummary.cost, b.total)}
                        />
                        <span className="text-right type-caption whitespace-nowrap text-muted-ink tabular-nums">
                          {deletedBotsSummary.tokens > 0
                            ? formatTokens(deletedBotsSummary.tokens)
                            : '–'}
                        </span>
                        <span className="text-right type-caption whitespace-nowrap text-muted-soft tabular-nums">
                          {deletedBotsSummary.inputTokens > 0 &&
                          deletedBotsSummary.cacheReadTokens > 0
                            ? `${Math.round((deletedBotsSummary.cacheReadTokens / deletedBotsSummary.inputTokens) * 100)}%`
                            : '–'}
                        </span>
                        <span className="text-right type-caption whitespace-nowrap text-muted-soft tabular-nums">
                          {deletedBotsSummary.calls.toLocaleString()}
                        </span>
                        <span className="text-right type-small font-medium whitespace-nowrap text-muted-ink tabular-nums">
                          {formatCostFigure(deletedBotsSummary.cost)}
                        </span>
                      </button>

                      {showDeletedBots &&
                        deletedBots.map(row => (
                          <BreakdownRow
                            key={row.id}
                            dim="bots"
                            row={row}
                            total={b.total}
                            muted
                            icon={botFace(row.id, 14)}
                            onClick={() => selectBot(row.id)}
                          />
                        ))}
                    </>
                  )}
                </div>
              )}
            </div>
          </section>
        )}

        {/* Threads section — matches Breakdown card + OverviewPage search/filter polish */}
        <section className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h2 className="type-small font-semibold text-ink">
                Threads{' '}
                <span className="font-normal text-muted-ink tabular-nums">
                  {filteredThreads.length.toLocaleString()}
                </span>
              </h2>
              {deletedThreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setHideDeletedThreads(v => !v);
                    reset();
                  }}
                  className={cn(
                    'cursor-pointer rounded-(--radius-xs) border px-2 py-0.5 type-caption transition-colors',
                    hideDeletedThreads
                      ? 'border-hairline bg-selected text-ink'
                      : 'border-hairline-soft bg-surface-card text-muted-ink hover:text-ink',
                  )}
                >
                  {hideDeletedThreads
                    ? 'Deleted hidden'
                    : `Hide deleted (${deletedThreadCount})`}
                </button>
              )}
            </div>

            <div className="flex items-center gap-3">
              <div className="relative w-44">
                <SearchIcon
                  size={12}
                  className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-soft"
                />
                <input
                  dir="auto"
                  value={threadQuery}
                  onChange={e => {
                    setThreadQuery(e.target.value);
                    reset();
                  }}
                  placeholder="Filter threads…"
                  aria-label="Filter threads"
                  spellCheck={false}
                  className="h-7 w-full rounded-(--radius-sm) border border-hairline-soft bg-surface-card pr-6 pl-6.5 type-caption text-ink outline-none placeholder:text-muted-soft focus:border-hairline"
                />
                {threadQuery && (
                  <button
                    type="button"
                    aria-label="Clear filter"
                    onClick={() => {
                      setThreadQuery('');
                      reset();
                    }}
                    className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer text-muted-soft hover:text-ink"
                  >
                    <XIcon size={11} />
                  </button>
                )}
              </div>
              <Pager {...pager} />
            </div>
          </div>

          <div className="overflow-x-auto rounded-(--radius-card) border border-hairline-soft bg-surface-card *:min-w-[600px]">
            <div className="grid grid-cols-[minmax(0,1fr)_148px_84px_60px_96px] items-center gap-3 border-b border-hairline-soft bg-surface-soft/30 px-4 py-2 type-caption text-muted-soft">
              <span>Thread</span>
              <span>Model</span>
              <span className="text-right">Tokens</span>
              <span className="text-right">Share</span>
              <span className="text-right">Spend</span>
            </div>

            {visible.length === 0 ? (
              <p className="px-4 py-6 text-center type-small text-muted-ink">
                No matching threads in this window.
              </p>
            ) : (
              <div className="divide-y divide-hairline-soft">
                {visible.map(t => {
                  const p = lookup.project(t.workspaceId);
                  const isDeleted = t.id !== NO_THREAD && !lookup.thread(t.id);
                  const dreaming = t.id === NO_THREAD;
                  const model = dreaming
                    ? 'every workspace'
                    : lookup.model(t.id);

                  const threadPlanNote = subscriptionCostNote(
                    t.cost,
                    t.planCost,
                  );

                  const rowIcon = dreaming ? (
                    <DreamIcon size={14} className="shrink-0 text-muted-ink" />
                  ) : t.botId ? (
                    botFace(t.botId, 14)
                  ) : (
                    <ProjectGlyph icon={p?.icon} size={14} />
                  );

                  return (
                    <button
                      key={t.id}
                      type="button"
                      disabled={dreaming || isDeleted}
                      onClick={() => onOpenThread(t.id)}
                      className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_148px_84px_60px_96px] items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-floor-hover disabled:cursor-default disabled:hover:bg-transparent"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        {rowIcon}
                        <span
                          className={cn(
                            'truncate type-small',
                            isDeleted
                              ? 'text-muted-ink'
                              : 'font-medium text-ink',
                          )}
                        >
                          {t.label}
                        </span>
                      </span>
                      <span className="truncate type-caption text-muted-ink">
                        {model ?? '–'}
                      </span>
                      <span className="text-right type-caption whitespace-nowrap text-muted-ink tabular-nums">
                        {t.tokens > 0 ? formatTokens(t.tokens) : '–'}
                      </span>
                      <span className="text-right type-caption whitespace-nowrap text-muted-soft tabular-nums">
                        {percent(t.cost, b.total)}
                      </span>
                      <span className="inline-flex items-center justify-end gap-1 type-small font-medium whitespace-nowrap text-ink tabular-nums">
                        <span>{formatCostFigure(t.cost)}</span>
                        {threadPlanNote && (
                          <SubscriptionCostHint
                            asSpan
                            size={11}
                            note={threadPlanNote}
                          />
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Collapsible pricing notes footer */}
        {notes.length > 0 && (
          <div className="border-t border-hairline-soft pt-3">
            <button
              type="button"
              onClick={() => setNotesOpen(v => !v)}
              className="inline-flex cursor-pointer items-center gap-1.5 type-caption text-muted-soft transition-colors hover:text-muted-ink"
            >
              <InfoIcon size={12} />
              <span>
                {notes.length} pricing {notes.length === 1 ? 'note' : 'notes'}
              </span>
              {notesOpen ? (
                <ChevronDownIcon size={12} />
              ) : (
                <ChevronRightIcon size={12} />
              )}
            </button>
            {notesOpen && (
              <ul className="mt-2 flex flex-col gap-1 pl-4 type-caption text-muted-soft">
                {notes.map(n => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function MetricTab({
  label,
  info,
  value,
  sub,
  active,
  onClick,
}: {
  label: string;
  info?: string | null;
  value: string;
  sub: string;
  active: boolean;
  onClick: () => void;
}) {
  const {delta, rest} = splitDelta(sub);

  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        'relative flex min-w-0 cursor-pointer flex-col gap-1 px-5 py-3.5 text-left transition-colors duration-(--duration-fast)',
        active ? 'bg-surface-soft/35' : 'hover:bg-floor-hover/50',
      )}
    >
      <span className="inline-flex items-center gap-1 type-caption font-medium text-muted-ink">
        <span>{label}</span>
        {info && <SubscriptionCostHint asSpan size={11} note={info} />}
      </span>
      <span className="text-[22px] leading-7 font-semibold tracking-[-0.025em] whitespace-nowrap text-ink tabular-nums">
        {value}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 truncate type-caption text-muted-soft tabular-nums">
        {delta ? (
          <>
            <span className="shrink-0 font-medium text-prose">{delta}</span>
            {rest && <span className="truncate">{rest}</span>}
          </>
        ) : (
          <span className="truncate">{sub}</span>
        )}
      </span>
      {active && (
        <span className="absolute right-0 bottom-0 left-0 h-[2px] bg-ink" />
      )}
    </button>
  );
}

function SecondaryStat({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2 px-3">
      <div className="flex shrink-0 items-baseline gap-2">
        <span className="shrink-0 type-caption text-muted-soft">{label}</span>
        <span className="type-small font-semibold whitespace-nowrap text-ink tabular-nums">
          {value}
        </span>
      </div>
      <span className="truncate type-caption text-muted-soft tabular-nums">
        {detail}
      </span>
    </div>
  );
}

function ShareCell({share, pct}: {share: number; pct: string}) {
  return (
    <span className="flex items-center justify-end gap-2.5">
      <span
        aria-hidden
        className="h-1.5 w-20 overflow-hidden rounded-full bg-hairline-soft"
      >
        <span
          className="block h-full rounded-full bg-accent-3/75"
          style={{width: `${Math.max(share * 100, share > 0 ? 2 : 0)}%`}}
        />
      </span>
      <span className="w-8 text-right type-caption whitespace-nowrap text-muted-soft tabular-nums">
        {pct}
      </span>
    </span>
  );
}

function BreakdownRow({
  dim,
  row,
  total,
  subscriptionModels,
  planModels,
  mixedModels,
  icon,
  muted,
  onClick,
}: {
  dim: 'models' | 'projects' | 'bots';
  row: Slice;
  total: number;
  subscriptionModels?: ReadonlySet<string>;
  planModels?: ReadonlySet<string>;
  mixedModels?: ReadonlySet<string>;
  icon: ReactNode;
  muted?: boolean;
  onClick: () => void;
}) {
  const share = total > 0 ? Math.min(row.cost / total, 1) : 0;
  const cachePct =
    row.inputTokens > 0 && row.cacheReadTokens > 0
      ? `${Math.round((row.cacheReadTokens / row.inputTokens) * 100)}%`
      : '–';

  const isPlanModel =
    dim === 'models' &&
    row.tokens > 0 &&
    Boolean(
      planModels?.has(row.id) ||
      (!mixedModels?.has(row.id) &&
        (subscriptionModels?.has(row.id) ||
          subscriptionModels?.has(row.label))),
    );

  const rowPlanNote = subscriptionCostNote(
    row.cost,
    row.planCost > 0 ? row.planCost : isPlanModel ? row.cost : 0,
  );

  return (
    <button
      type="button"
      onClick={onClick}
      className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_136px_92px_68px_80px_96px] items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-floor-hover"
    >
      <span className="flex min-w-0 items-center gap-2.5">
        {icon}
        <span
          className={cn(
            'truncate type-small',
            muted ? 'text-muted-ink' : 'font-medium text-ink',
          )}
        >
          {row.label}
        </span>
        {isPlanModel && (
          <span
            title="Included in your subscription. Cost is estimated from pay-as-you-go rates."
            className="shrink-0 rounded-sm bg-surface-soft px-1.5 py-0.5 text-[10px] leading-none font-medium text-muted-ink ring-1 ring-hairline-soft ring-inset"
          >
            Plan
          </span>
        )}
      </span>
      <ShareCell share={share} pct={percent(row.cost, total)} />
      <span className="text-right type-caption whitespace-nowrap text-muted-ink tabular-nums">
        {row.tokens > 0 ? formatTokens(row.tokens) : '–'}
      </span>
      <span className="text-right type-caption whitespace-nowrap text-muted-soft tabular-nums">
        {cachePct}
      </span>
      <span className="text-right type-caption whitespace-nowrap text-muted-soft tabular-nums">
        {row.calls.toLocaleString()}
      </span>
      <span className="inline-flex items-center justify-end gap-1 type-small font-medium whitespace-nowrap text-ink tabular-nums">
        <span>{formatCostFigure(row.cost)}</span>
        {rowPlanNote && (
          <SubscriptionCostHint asSpan size={11} note={rowPlanNote} />
        )}
      </span>
    </button>
  );
}
