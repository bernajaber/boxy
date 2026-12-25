import type {
  UsageEntry,
  UsageHourlyEntry,
  UsageReport,
} from '@n8n-werk/protocol/host-api/types';

import {kindOf, type UsageKind} from './kinds';

export const HOUR_MS = 3_600_000;

/** Start of `ms`'s hour as epoch ms, matching `UsageHourlyEntry.hourStartMs`. */
export function hourStart(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/** A local calendar day as YYYY-MM-DD, matching the days in a usage report. */
function dayKey(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');

  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dayDate(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);

  return new Date(y!, m! - 1, d!);
}

/** The last `n` days, oldest first, ending today. */
export function lastDays(n: number, today = new Date()): string[] {
  return Array.from({length: n}, (_, i) => {
    const d = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() - (n - 1 - i),
    );

    return dayKey(d);
  });
}

/** Rolling 24 hourly buckets (epoch ms at each hour's start), oldest first, ending at `now`'s hour. */
export function last24Hours(now = new Date()): number[] {
  const end = hourStart(now.getTime());

  return Array.from({length: 24}, (_, i) => end - (23 - i) * HOUR_MS);
}

/** Every hour of `now`'s local calendar day (00:00 through 23:00), oldest first, as epoch ms. */
export function todayHours(now = new Date()): number[] {
  const start = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    0,
    0,
    0,
    0,
  ).getTime();

  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    0,
    0,
  ).getTime();

  const hours: number[] = [];

  for (let h = hourStart(start); h < nextMidnight; h += HOUR_MS) {
    hours.push(h);
  }

  return hours;
}

/** "Today", "Yesterday", else e.g. "Mon, Jun 3". */
export function dayLabel(key: string, today = new Date()): string {
  const days = lastDays(2, today);
  if (key === days[1]) return 'Today';
  if (key === days[0]) return 'Yesterday';

  return dayDate(key).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

/** e.g. "Jun 3". */
function shortDate(key: string): string {
  return dayDate(key).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

/** "00:00" .. "23:00" in local time. */
export function shortHour(hourStartMs: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');

  return `${pad(new Date(hourStartMs).getHours())}:00`;
}

/** e.g. "Today, 14:00–15:00" or "Yesterday, 22:00–23:00". */
export function hourLabel(hourStartMs: number, now = new Date()): string {
  const day = dayLabel(dayKey(new Date(hourStartMs)), now);

  return `${day}, ${shortHour(hourStartMs)}–${shortHour(hourStartMs + HOUR_MS)}`;
}

/** Compact token count for headlines: "450", "12.4k", "142k", "1.45M". */
export function compactTokens(n: number): string {
  if (n >= 1_000_000) {
    return `${+(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  }

  if (n >= 1_000) {
    return `${+(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  }

  return String(n);
}

/** A usage report's entries: each already priced by the host when its calls ran, at their own model's rates. */
export type PricedEntry = UsageEntry;

export function priceEntries(report: UsageReport): PricedEntry[] {
  return report.entries;
}

/** Where the usage page looks: everything, or one bot, project or model. */
export type UsageScope =
  | {kind: 'all'}
  | {kind: 'bot' | 'project' | 'model'; id: string};

/** Combinable filters across workspace/bot owner, model, and call kind. */
export interface UsageFilters {
  projectId?: string | null;
  botId?: string | null;
  modelName?: string | null;
  kind?: UsageKind | null;
}

export function hasActiveFilters(filters: UsageFilters): boolean {
  return Boolean(
    filters.projectId || filters.botId || filters.modelName || filters.kind,
  );
}

/**
 * Filters daily or hourly entries by combinable `projectId` / `botId`, `modelName`, and `kind`.
 * - `projectId`: narrows to that workspace's tasks (`e.projectId === projectId && !e.botId`).
 * - `botId`: narrows to that bot's calls (`e.botId === botId`).
 * - `modelName`: narrows both task and bot calls to that model (`(e.modelName || 'Unknown model') === modelName`).
 * - `kind`: narrows to that call kind (`kindOf(e.feature) === kind`).
 */
export function filterUsageEntries<
  E extends Pick<UsageEntry, 'botId' | 'projectId' | 'modelName' | 'feature'>,
>(entries: readonly E[], filters: UsageFilters): E[] {
  const {projectId, botId, modelName, kind} = filters;
  if (!projectId && !botId && !modelName && !kind) return [...entries];

  return entries.filter(e => {
    if (botId && e.botId !== botId) return false;

    if (projectId && (e.projectId !== projectId || Boolean(e.botId))) {
      return false;
    }

    if (modelName && (e.modelName || 'Unknown model') !== modelName) {
      return false;
    }

    if (kind && kindOf(e.feature) !== kind) return false;

    return true;
  });
}

/** Filters daily or hourly entries to `scope`, keeping bot work separate from its workspace. */
export function filterByScope<
  E extends Pick<UsageEntry, 'botId' | 'projectId' | 'modelName'>,
>(entries: readonly E[], scope: UsageScope): E[] {
  if (scope.kind === 'all') return [...entries];

  return entries.filter(e => {
    if (scope.kind === 'bot') return e.botId === scope.id;
    if (scope.kind === 'project') return e.projectId === scope.id && !e.botId;

    return (e.modelName || 'Unknown model') === scope.id;
  });
}

export interface UnitCostStat {
  /** Average USD cost per active unit (`totalCost / count`, or `0` when `count === 0`). */
  cost: number;
  /** Distinct active units (task `threadId`s with `!botId`, or `botId`s) with priced calls. */
  count: number;
  /** Total priced USD spend across those active units. */
  totalCost: number;
  /** Total calls across those priced entries. */
  calls: number;
  /** Total input + output tokens across those priced entries. */
  tokens: number;
  /** Total cache read tokens across those priced entries. */
  cacheReadTokens: number;
}

export interface WindowUnitCosts {
  task: UnitCostStat;
  bot: UnitCostStat;
}

export interface DayTotal {
  day: string;
  cost: number;
  /** The part of `cost` made on a Claude or ChatGPT plan, at API rates. */
  planCost: number;
  calls: number;
  tokens: number;
  cacheReadTokens: number;
}

export interface ChartBucket {
  /** Unique bucket key: YYYY-MM-DD for daily ranges, String(hourStartMs) for hourly ranges. */
  key: string;
  cost: number;
  /** The part of `cost` made on a subscription plan, estimated at pay-as-you-go rates. */
  planCost: number;
  calls: number;
  tokens: number;
  cacheReadTokens: number;
  /** Per-bucket average cost per active task (`threadId` present and `!botId`). */
  taskAvg: UnitCostStat;
  /** Per-bucket average cost per active bot (`botId` present). */
  botAvg: UnitCostStat;
  /** Full label for tooltip and selection header, e.g. "Today" or "Today, 14:00–15:00". */
  label: string;
  /** Compact x-axis tick label, e.g. "Nov 29" or "14:00". */
  axisLabel: string;
  /** Whether this bucket is today (daily) or the current hour (hourly). */
  current: boolean;
}

function emptyUnitCostStat(): UnitCostStat {
  return {
    cost: 0,
    count: 0,
    totalCost: 0,
    calls: 0,
    tokens: 0,
    cacheReadTokens: 0,
  };
}

interface BucketAccumulator {
  cost: number;
  planCost: number;
  calls: number;
  tokens: number;
  cacheReadTokens: number;
  taskIds: Set<string>;
  taskCost: number;
  taskCalls: number;
  taskTokens: number;
  taskCacheReadTokens: number;
  botIds: Set<string>;
  botCost: number;
  botCalls: number;
  botTokens: number;
  botCacheReadTokens: number;
}

function makeBucketAccumulator(): BucketAccumulator {
  return {
    cost: 0,
    planCost: 0,
    calls: 0,
    tokens: 0,
    cacheReadTokens: 0,
    taskIds: new Set(),
    taskCost: 0,
    taskCalls: 0,
    taskTokens: 0,
    taskCacheReadTokens: 0,
    botIds: new Set(),
    botCost: 0,
    botCalls: 0,
    botTokens: 0,
    botCacheReadTokens: 0,
  };
}

function addEntryToBucket(
  acc: BucketAccumulator,
  e: Pick<
    UsageEntry,
    'threadId' | 'botId' | 'cost' | 'calls' | 'usage' | 'subscription'
  >,
): void {
  acc.calls += e.calls;
  if (!e.cost) return;

  const c = e.cost.total;
  const tok = e.usage.inputTokens + e.usage.outputTokens;
  acc.cost += c;
  if (e.subscription) acc.planCost += c;
  acc.tokens += tok;
  acc.cacheReadTokens += e.usage.cacheReadTokens;

  if (e.botId) {
    acc.botIds.add(e.botId);
    acc.botCost += c;
    acc.botCalls += e.calls;
    acc.botTokens += tok;
    acc.botCacheReadTokens += e.usage.cacheReadTokens;
  } else if (e.threadId) {
    acc.taskIds.add(e.threadId);
    acc.taskCost += c;
    acc.taskCalls += e.calls;
    acc.taskTokens += tok;
    acc.taskCacheReadTokens += e.usage.cacheReadTokens;
  }
}

function finalizeBucketUnitCosts(acc: BucketAccumulator): {
  taskAvg: UnitCostStat;
  botAvg: UnitCostStat;
} {
  const taskCount = acc.taskIds.size;
  const botCount = acc.botIds.size;

  return {
    taskAvg: {
      cost: taskCount > 0 ? acc.taskCost / taskCount : 0,
      count: taskCount,
      totalCost: acc.taskCost,
      calls: acc.taskCalls,
      tokens: acc.taskTokens,
      cacheReadTokens: acc.taskCacheReadTokens,
    },
    botAvg: {
      cost: botCount > 0 ? acc.botCost / botCount : 0,
      count: botCount,
      totalCost: acc.botCost,
      calls: acc.botCalls,
      tokens: acc.botTokens,
      cacheReadTokens: acc.botCacheReadTokens,
    },
  };
}

/** What each of `days` cost, in their order; days without calls cost 0. */
export function dailyTotals(
  entries: readonly PricedEntry[],
  days: readonly string[],
): DayTotal[] {
  const totals = new Map(
    days.map(day => [
      day,
      {day, cost: 0, planCost: 0, calls: 0, tokens: 0, cacheReadTokens: 0},
    ]),
  );

  for (const e of entries) {
    const t = totals.get(e.day);
    if (!t) continue;
    t.cost += e.cost?.total ?? 0;
    if (e.subscription) t.planCost += e.cost?.total ?? 0;
    t.calls += e.calls;

    if (e.cost) {
      t.tokens += e.usage.inputTokens + e.usage.outputTokens;
      t.cacheReadTokens += e.usage.cacheReadTokens;
    }
  }

  return [...totals.values()];
}

export function dailyBuckets(
  entries: readonly PricedEntry[],
  days: readonly string[],
  now = new Date(),
): ChartBucket[] {
  const byDay = new Map(days.map(day => [day, makeBucketAccumulator()]));

  for (const e of entries) {
    const acc = byDay.get(e.day);
    if (acc) addEntryToBucket(acc, e);
  }

  return days.map((day, i) => {
    const acc = byDay.get(day)!;
    const current = i === days.length - 1;
    const {taskAvg, botAvg} = finalizeBucketUnitCosts(acc);

    return {
      key: day,
      cost: acc.cost,
      planCost: acc.planCost,
      calls: acc.calls,
      tokens: acc.tokens,
      cacheReadTokens: acc.cacheReadTokens,
      taskAvg,
      botAvg,
      label: dayLabel(day, now),
      axisLabel: current ? 'Today' : shortDate(day),
      current,
    };
  });
}

export function hourlyBuckets(
  entries: readonly UsageHourlyEntry[],
  hours: readonly number[],
  now = new Date(),
): ChartBucket[] {
  const currentHour = hourStart(now.getTime());
  const byHour = new Map(
    hours.map(hourStartMs => [hourStartMs, makeBucketAccumulator()]),
  );

  for (const e of entries) {
    const acc = byHour.get(e.hourStartMs);
    if (acc) addEntryToBucket(acc, e);
  }

  return hours.map(hourStartMs => {
    const acc = byHour.get(hourStartMs)!;
    const {taskAvg, botAvg} = finalizeBucketUnitCosts(acc);

    return {
      key: String(hourStartMs),
      cost: acc.cost,
      planCost: acc.planCost,
      calls: acc.calls,
      tokens: acc.tokens,
      cacheReadTokens: acc.cacheReadTokens,
      taskAvg,
      botAvg,
      label: hourLabel(hourStartMs, now),
      axisLabel: shortHour(hourStartMs),
      current: hourStartMs === currentHour,
    };
  });
}

const COST_PARTS = [
  {key: 'input', label: 'Input', color: 'bg-[#a39d93] dark:bg-[#c9c4bb]'},
  {key: 'cacheRead', label: 'Cache reads', color: 'bg-[#3c8f55]'},
  {key: 'cacheWrite', label: 'Cache writes', color: 'bg-[#d98a3d]'},
  {key: 'output', label: 'Output', color: 'bg-[#3d86d9]'},
] as const;

type CostPart = (typeof COST_PARTS)[number]['key'];

export interface Slice {
  id: string;
  label: string;
  cost: number;
  /** The part of `cost` made on a subscription plan, estimated at pay-as-you-go rates. */
  planCost: number;
  calls: number;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface Breakdown {
  total: number;
  /** Of `total`, what calls covered by a subscription plan would have cost at API rates. */
  planTotal: number;
  /** Models whose calls all ran on a subscription plan. */
  planModels: Set<string>;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  parts: Record<CostPart, number>;
  /** What each kind of call cost: the agent's turns, subagents, reviews, memory's. */
  kinds: Map<UsageKind, Slice>;
  models: Slice[];
  /** Bots' spend, which isn't in `projects`: a bot's conversation and the threads it started for itself. */
  bots: Slice[];
  projects: Slice[];
  threads: (Slice & {projectId: string; botId?: string})[];
  calls: number;
  /** Calls on models without listed prices; their tokens aren't in the totals. */
  unpricedCalls: number;
  /** Calls stopped or failed before their provider said what they used; counted, but they add no cost. */
  unreportedCalls: number;
  /** Cache prices weren't listed for some calls, so their cached tokens count at the input rate. */
  estimated: boolean;
  /** Some calls were dated from their thread, having no recorded start time. */
  approximate: boolean;
}

export interface BreakdownNames {
  bot(id: string): string;
  project(id: string): string;
  thread(id: string): string;
}

type UsageSample = Omit<UsageEntry, 'day'>;

function emptySlice(id: string, label: string): Slice {
  return {
    id,
    label,
    cost: 0,
    planCost: 0,
    calls: 0,
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
  };
}

function breakdownEntries<E extends UsageSample>(
  entries: readonly E[],
  include: (entry: E) => boolean,
  names: BreakdownNames,
): Breakdown {
  const result: Breakdown = {
    total: 0,
    planTotal: 0,
    planModels: new Set(),
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    parts: {input: 0, cacheRead: 0, cacheWrite: 0, output: 0},
    kinds: new Map(),
    models: [],
    bots: [],
    projects: [],
    threads: [],
    calls: 0,
    unpricedCalls: 0,
    unreportedCalls: 0,
    estimated: false,
    approximate: false,
  };

  const models = new Map<string, Slice>();
  const planSeen = new Set<string>();
  const apiSeen = new Set<string>();
  const bots = new Map<string, Slice>();
  const projects = new Map<string, Slice>();
  const threads = new Map<
    string,
    Slice & {projectId: string; botId?: string}
  >();

  const add = <K extends string, S extends Slice>(
    map: Map<K, S>,
    make: () => S,
    id: K,
    cost: number,
    planCost: number,
    calls: number,
    usage: UsageEntry['usage'],
  ) => {
    const s = map.get(id) ?? make();
    s.cost += cost;
    s.planCost += planCost;
    s.calls += calls;
    s.tokens += usage.inputTokens + usage.outputTokens;
    s.inputTokens += usage.inputTokens;
    s.outputTokens += usage.outputTokens;
    s.cacheReadTokens += usage.cacheReadTokens;
    map.set(id, s);
  };

  for (const e of entries) {
    if (!include(e)) continue;
    result.calls += e.calls;
    result.unreportedCalls += e.unreported;
    result.approximate ||= e.approximate;

    if (!e.cost) {
      result.unpricedCalls += e.calls - e.unreported;
      continue;
    }

    const cost = e.cost.total;
    const planCost = e.subscription ? cost : 0;
    result.total += cost;
    result.planTotal += planCost;
    result.tokens += e.usage.inputTokens + e.usage.outputTokens;
    result.inputTokens += e.usage.inputTokens;
    result.outputTokens += e.usage.outputTokens;
    result.cacheReadTokens += e.usage.cacheReadTokens;

    const kind = kindOf(e.feature);
    add(
      result.kinds,
      () => emptySlice(kind, kind),
      kind,
      cost,
      planCost,
      e.calls,
      e.usage,
    );

    result.estimated ||= e.cost.estimated;
    for (const p of COST_PARTS) result.parts[p.key] += e.cost[p.key];
    const model = e.modelName || 'Unknown model';
    if (e.subscription) planSeen.add(model);
    else apiSeen.add(model);
    add(
      models,
      () => emptySlice(model, model),
      model,
      cost,
      planCost,
      e.calls,
      e.usage,
    );

    // Work no project owns (dreaming, memory upkeep) counts under no project, and as one row, '', among threads. A
    // bot's work counts under the bot instead of the project its thread is in, so the two never add up to more.
    const {projectId, botId} = e;
    const threadId = e.threadId ?? '';

    if (botId)
      add(
        bots,
        () => emptySlice(botId, names.bot(botId)),
        botId,
        cost,
        planCost,
        e.calls,
        e.usage,
      );
    else if (projectId)
      add(
        projects,
        () => emptySlice(projectId, names.project(projectId)),
        projectId,
        cost,
        planCost,
        e.calls,
        e.usage,
      );

    add(
      threads,
      () => ({
        ...emptySlice(threadId, names.thread(threadId)),
        projectId: projectId ?? '',
        ...(botId && {botId}),
      }),
      threadId,
      cost,
      planCost,
      e.calls,
      e.usage,
    );
  }

  for (const m of planSeen) if (!apiSeen.has(m)) result.planModels.add(m);
  const byCost = (a: Slice, b: Slice) => b.cost - a.cost;
  result.models = [...models.values()].sort(byCost);
  result.bots = [...bots.values()].sort(byCost);
  result.projects = [...projects.values()].sort(byCost);
  result.threads = [...threads.values()].sort(byCost);

  return result;
}

/** Where the money went across `days`: by kind of token and of call, model, bot, project and thread, largest first. */
export function breakdown(
  entries: readonly PricedEntry[],
  days: ReadonlySet<string>,
  names: BreakdownNames,
): Breakdown {
  return breakdownEntries(entries, e => days.has(e.day), names);
}

/** Where the money went across `hours`: by kind of token and of call, model, bot, project and thread, largest first. */
export function hourlyBreakdown(
  entries: readonly UsageHourlyEntry[],
  hours: ReadonlySet<number>,
  names: BreakdownNames,
): Breakdown {
  return breakdownEntries(entries, e => hours.has(e.hourStartMs), names);
}

/**
 * Total priced spend in the immediately preceding window of the same length, for period-over-period comparison:
 * - `'today'`: yesterday's full daily spend
 * - `'24h'`: the 24 hours immediately before `last24Hours(now)` (`[current - 47h .. current - 24h]`)
 * - `daysCount` (`7`, `30`, `90`): the `daysCount` calendar days immediately before `lastDays(daysCount, now)`
 */
export function previousPeriodTotal(
  range: 'today' | '24h' | '7' | '30' | '90',
  daily: readonly PricedEntry[],
  hourly: readonly UsageHourlyEntry[],
  now = new Date(),
): number {
  if (range === '24h') {
    const current = hourStart(now.getTime());
    const prevHours = new Set(
      Array.from({length: 24}, (_, i) => current - (47 - i) * HOUR_MS),
    );

    let sum = 0;

    for (const e of hourly) {
      if (prevHours.has(e.hourStartMs) && e.cost) sum += e.cost.total;
    }

    return sum;
  }

  if (range === 'today') {
    const [prevDay, today] = lastDays(2, now);
    if (!prevDay || prevDay === today) return 0;
    let sum = 0;

    for (const e of daily) {
      if (e.day === prevDay && e.cost) sum += e.cost.total;
    }

    return sum;
  }

  const n = Number(range);
  const twoWindows = lastDays(n * 2, now);
  const prevDays = new Set(twoWindows.slice(0, n));
  let sum = 0;

  for (const e of daily) {
    if (prevDays.has(e.day) && e.cost) sum += e.cost.total;
  }

  return sum;
}

/** Human-readable period delta, e.g. "+14% vs prev 30d" or "-8% vs yesterday", or null when `previous <= 0`. */
export function formatSpendDelta(
  current: number,
  previous: number,
  comparisonLabel: string,
): {text: string; trend: 'up' | 'down' | 'flat'} | null {
  if (previous <= 0) return null;
  const pct = Math.round(((current - previous) / previous) * 100);

  if (pct === 0) {
    return {text: `0% vs ${comparisonLabel}`, trend: 'flat'};
  }

  const sign = pct > 0 ? '+' : '';

  return {
    text: `${sign}${pct}% vs ${comparisonLabel}`,
    trend: pct > 0 ? 'up' : 'down',
  };
}

function unitCostsFor<E extends UsageSample>(
  entries: readonly E[],
  include: (entry: E) => boolean,
): WindowUnitCosts {
  const acc = makeBucketAccumulator();

  for (const e of entries) {
    if (include(e)) addEntryToBucket(acc, e);
  }

  const {taskAvg, botAvg} = finalizeBucketUnitCosts(acc);

  return {task: taskAvg, bot: botAvg};
}

/** Distinct active tasks & bots and their average cost across `days`. */
export function windowUnitCosts(
  entries: readonly PricedEntry[],
  days: ReadonlySet<string>,
): WindowUnitCosts {
  return unitCostsFor(entries, e => days.has(e.day));
}

/** Distinct active tasks & bots and their average cost across `hours`. */
export function hourlyWindowUnitCosts(
  entries: readonly UsageHourlyEntry[],
  hours: ReadonlySet<number>,
): WindowUnitCosts {
  return unitCostsFor(entries, e => hours.has(e.hourStartMs));
}

/**
 * Average cost per active task and per active bot in the immediately preceding window of the same length:
 * - `'today'`: yesterday's full daily unit costs (falling back to yesterday's hourly buckets when `daily` is empty)
 * - `'24h'`: the 24 hours immediately before `last24Hours(now)` (`[current - 47h .. current - 24h]`)
 * - `'7' | '30' | '90'`: the `n` calendar days immediately before `lastDays(n, now)`
 */
export function previousPeriodUnitCosts(
  range: 'today' | '24h' | '7' | '30' | '90',
  daily: readonly PricedEntry[],
  hourly: readonly UsageHourlyEntry[],
  now = new Date(),
): WindowUnitCosts {
  if (range === '24h') {
    const current = hourStart(now.getTime());
    const prevHours = new Set(
      Array.from({length: 24}, (_, i) => current - (47 - i) * HOUR_MS),
    );

    return hourlyWindowUnitCosts(hourly, prevHours);
  }

  if (range === 'today') {
    const [prevDay, today] = lastDays(2, now);

    if (!prevDay || prevDay === today) {
      return {task: emptyUnitCostStat(), bot: emptyUnitCostStat()};
    }

    if (daily.length > 0) {
      return windowUnitCosts(daily, new Set([prevDay]));
    }

    return unitCostsFor(
      hourly,
      e => dayKey(new Date(e.hourStartMs)) === prevDay,
    );
  }

  const n = Number(range);
  const twoWindows = lastDays(n * 2, now);
  const prevDays = new Set(twoWindows.slice(0, n));

  return windowUnitCosts(daily, prevDays);
}

/**
 * Period-over-period delta for Avg Cost / Task or Avg Cost / Bot:
 * returns `null` when either period had 0 active units (`count === 0`) or `previous.cost <= 0`,
 * and renders `↓ X%` (`trend: 'down'`, green) when driving unit cost down.
 */
export function formatUnitCostDelta(
  current: UnitCostStat,
  previous: UnitCostStat,
  comparisonLabel: string,
): {text: string; pct: number; trend: 'up' | 'down' | 'flat'} | null {
  if (current.count <= 0 || previous.count <= 0 || previous.cost <= 0) {
    return null;
  }

  const pct = Math.round(
    ((current.cost - previous.cost) / previous.cost) * 100,
  );

  if (pct === 0) {
    return {text: `0% vs ${comparisonLabel}`, pct: 0, trend: 'flat'};
  }

  if (pct < 0) {
    return {
      text: `↓ ${Math.abs(pct)}% vs ${comparisonLabel}`,
      pct,
      trend: 'down',
    };
  }

  return {
    text: `↑ ${pct}% vs ${comparisonLabel}`,
    pct,
    trend: 'up',
  };
}

/**
 * Weighted average unit cost across active chart buckets (`sum(totalCost) / sum(count)`), guaranteed to sit within
 * `[minActiveBar, maxActiveBar]` for drawing a clean period reference line on the `Avg / task` and `Avg / bot` charts.
 */
export function bucketMetricAverage(
  buckets: readonly ChartBucket[],
  metric: 'taskAvg' | 'botAvg',
): {
  cost: number;
  activeBuckets: number;
  totalUnits: number;
  totalCost: number;
} {
  let totalCost = 0;
  let totalUnits = 0;
  let activeBuckets = 0;

  for (const b of buckets) {
    const stat = b[metric];

    if (stat.count > 0) {
      activeBuckets += 1;
      totalUnits += stat.count;
      totalCost += stat.totalCost;
    }
  }

  return {
    cost: totalUnits > 0 ? totalCost / totalUnits : 0,
    activeBuckets,
    totalUnits,
    totalCost,
  };
}

/**
 * Selects non-overlapping x-axis tick buckets for narrow (`compact = true`) and desktop (`compact = false`) charts.
 */
export function axisTicks(
  buckets: readonly ChartBucket[],
  granularity: 'day' | 'hour',
  compact = false,
): ChartBucket[] {
  const n = buckets.length;
  const first = buckets[0];
  const last = buckets[n - 1];
  if (!first || !last) return [];
  if (n === 1) return [first];

  if (granularity === 'hour') {
    if (n >= 20) {
      const indices = compact ? [0, 8, 16, n - 1] : [0, 6, 12, 18, n - 1];

      return indices.flatMap(i => {
        const b = buckets[i];

        return b ? [b] : [];
      });
    }

    if (n <= 4) return [first, last];
  } else if (n === 2) {
    return [first, last];
  } else if (!compact && n > 14) {
    const indices = [
      0,
      Math.round((n - 1) / 3),
      Math.round(((n - 1) * 2) / 3),
      n - 1,
    ];

    return indices.flatMap(i => {
      const b = buckets[i];

      return b ? [b] : [];
    });
  }

  const mid = buckets[Math.floor((n - 1) / 2)];

  return mid ? [first, mid, last] : [first, last];
}
