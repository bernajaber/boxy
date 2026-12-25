import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {UsageHourlyEntry} from '@n8n-werk/protocol/host-api/types';

import {
  axisTicks,
  bucketMetricAverage,
  compactTokens,
  dailyBuckets,
  dailyTotals,
  filterByScope,
  filterUsageEntries,
  breakdown,
  formatSpendDelta,
  formatUnitCostDelta,
  hasActiveFilters,
  HOUR_MS,
  hourLabel,
  hourlyBreakdown,
  hourlyBuckets,
  hourlyWindowUnitCosts,
  hourStart,
  last24Hours,
  lastDays,
  type PricedEntry,
  previousPeriodTotal,
  previousPeriodUnitCosts,
  shortHour,
  todayHours,
  windowUnitCosts,
} from '../src/renderer/src/features/usage/aggregate.ts';

function sampleHourly(
  overrides: Partial<UsageHourlyEntry> & {hourStartMs: number},
): UsageHourlyEntry {
  return {
    feature: 'agent',
    threadId: 't1',
    projectId: 'p1',
    modelId: 'anthropic/sonnet',
    modelName: 'Claude Sonnet',
    usage: {
      inputTokens: 100_000,
      outputTokens: 20_000,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 0,
    },
    cost: {
      total: 1.5,
      input: 0.9,
      cacheRead: 0.1,
      cacheWrite: 0,
      output: 0.5,
      estimated: false,
    },
    calls: 2,
    unreported: 0,
    approximate: false,
    ...overrides,
  };
}

const names = {
  bot: (id: string) => `Bot ${id}`,
  project: (id: string) => `Workspace ${id}`,
  thread: (id: string) => (id === '' ? 'Memory upkeep' : `Thread ${id}`),
};

test('last24Hours returns 24 rolling hourly buckets ending at the current hour', () => {
  const now = new Date(2026, 10, 29, 14, 37, 12);
  const current = hourStart(now.getTime());
  const hours = last24Hours(now);

  assert.equal(hours.length, 24);
  assert.equal(hours[0], current - 23 * HOUR_MS);
  assert.equal(hours[23], current);
});

test('todayHours covers local calendar day 00:00 through 23:00 and marks only current hour active', () => {
  const now = new Date(2026, 10, 29, 14, 15, 0);
  const hours = todayHours(now);

  assert.equal(hours.length, 24);
  assert.equal(shortHour(hours[0]!), '00:00');
  assert.equal(shortHour(hours[14]!), '14:00');
  assert.equal(shortHour(hours[23]!), '23:00');

  const buckets = hourlyBuckets(
    [
      sampleHourly({
        hourStartMs: hours[9]!,
        cost: {...sampleHourly({hourStartMs: 0}).cost!, total: 2.25},
      }),
    ],
    hours,
    now,
  );

  assert.equal(buckets.length, 24);
  assert.equal(buckets[9]!.cost, 2.25);
  assert.equal(buckets[9]!.axisLabel, '09:00');
  assert.equal(buckets[9]!.label, 'Today, 09:00–10:00');
  assert.equal(buckets.filter(b => b.current).length, 1);
  assert.equal(buckets[14]!.current, true);
});

test('hourlyBreakdown scopes spend, tokens, calls, kinds, bots, workspaces, models and threads to 24h vs Today', () => {
  const now = new Date(2026, 10, 29, 14, 20, 0);
  const current = hourStart(now.getTime());
  const twoHoursAgo = current - 2 * HOUR_MS; // 12:00 today
  const yesterdayEvening = current - 18 * HOUR_MS; // 20:00 yesterday (inside 24h, outside Today)
  const thirtyHoursAgo = current - 30 * HOUR_MS; // outside both 24h and Today

  const entries: UsageHourlyEntry[] = [
    sampleHourly({
      hourStartMs: thirtyHoursAgo,
      threadId: 'old-thread',
      projectId: 'p-old',
      modelName: 'Old Model',
    }),
    sampleHourly({
      hourStartMs: yesterdayEvening,
      threadId: 'yesterday-bot-thread',
      projectId: 'p1',
      botId: 'b1',
      feature: 'subagent',
      modelName: 'Claude Haiku',
      calls: 3,
      cost: {
        total: 0.75,
        input: 0.5,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0.25,
        estimated: false,
      },
    }),
    sampleHourly({
      hourStartMs: twoHoursAgo,
      threadId: 'today-thread',
      projectId: 'p1',
      feature: 'agent',
      modelName: 'Claude Sonnet',
      calls: 4,
    }),
  ];

  // Last 24h includes yesterday 20:00 + today 12:00, and excludes 30h ago.
  const in24h = hourlyBreakdown(entries, new Set(last24Hours(now)), names);
  assert.equal(in24h.total, 2.25);
  assert.equal(in24h.calls, 7);
  // inputTokens already includes cacheReadTokens, so each entry above has 120k total tokens.
  assert.equal(in24h.tokens, 240_000);
  assert.equal(compactTokens(in24h.tokens), '240k');
  assert.deepEqual(
    in24h.bots.map(b => [b.id, b.cost]),
    [['b1', 0.75]],
  );

  assert.deepEqual(
    in24h.projects.map(p => [p.id, p.cost]),
    [['p1', 1.5]],
  );

  assert.deepEqual(
    in24h.models.map(m => [m.id, m.cost]),
    [
      ['Claude Sonnet', 1.5],
      ['Claude Haiku', 0.75],
    ],
  );

  assert.deepEqual(
    in24h.threads.map(t => t.id),
    ['today-thread', 'yesterday-bot-thread'],
  );

  assert.equal(in24h.kinds.get('agent')?.cost, 1.5);
  assert.equal(in24h.kinds.get('subagent')?.cost, 0.75);
  assert.equal(hourLabel(yesterdayEvening, now), 'Yesterday, 20:00–21:00');

  // Today includes only today 12:00, excluding yesterday 20:00 and 30h ago.
  const inToday = hourlyBreakdown(entries, new Set(todayHours(now)), names);
  assert.equal(inToday.total, 1.5);
  assert.equal(inToday.calls, 4);
  assert.equal(inToday.tokens, 120_000);
  assert.equal(inToday.bots.length, 0);
  assert.deepEqual(
    inToday.projects.map(p => [p.id, p.cost]),
    [['p1', 1.5]],
  );

  assert.deepEqual(
    inToday.threads.map(t => t.id),
    ['today-thread'],
  );

  // Scoping to bot b1 in 24h isolates only the bot's hourly entries.
  const botScoped = filterByScope(entries, {kind: 'bot', id: 'b1'});
  const bot24h = hourlyBreakdown(botScoped, new Set(last24Hours(now)), names);
  assert.equal(bot24h.total, 0.75);
  assert.equal(bot24h.calls, 3);
  assert.equal(in24h.inputTokens, 200_000);
  assert.equal(in24h.outputTokens, 40_000);
  assert.equal(in24h.cacheReadTokens, 80_000);
  assert.equal(in24h.models[0]?.tokens, 120_000);
  assert.equal(in24h.models[0]?.cacheReadTokens, 40_000);
});

test('bucket token totals, previousPeriodTotal, formatSpendDelta and compact axisTicks stay accurate', () => {
  const now = new Date(2026, 10, 29, 14, 20, 0);
  const current = hourStart(now.getTime());
  const days30 = lastDays(30, now);
  const days60 = lastDays(60, now);

  const daily: PricedEntry[] = [
    {
      day: days60[10]!, // in previous 30d window
      feature: 'agent',
      threadId: 't-prev',
      projectId: 'p1',
      modelId: 'anthropic/sonnet',
      modelName: 'Claude Sonnet',
      usage: {
        inputTokens: 50_000,
        outputTokens: 10_000,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 0,
      },
      cost: {
        total: 2.0,
        input: 1.2,
        cacheRead: 0.2,
        cacheWrite: 0,
        output: 0.6,
        estimated: false,
      },
      calls: 3,
      unreported: 0,
      approximate: false,
    },
    {
      day: days30[28]!, // yesterday
      feature: 'agent',
      threadId: 't-yest',
      projectId: 'p1',
      modelId: 'anthropic/sonnet',
      modelName: 'Claude Sonnet',
      usage: {
        inputTokens: 80_000,
        outputTokens: 20_000,
        cacheReadTokens: 50_000,
        cacheWriteTokens: 0,
      },
      cost: {
        total: 2.5,
        input: 1.4,
        cacheRead: 0.3,
        cacheWrite: 0,
        output: 0.8,
        estimated: false,
      },
      calls: 4,
      unreported: 0,
      approximate: false,
    },
  ];

  const hourly: UsageHourlyEntry[] = [
    sampleHourly({
      hourStartMs: current - 30 * HOUR_MS, // in previous 24h window
      cost: {
        total: 1.25,
        input: 0.8,
        cacheRead: 0.1,
        cacheWrite: 0,
        output: 0.35,
        estimated: false,
      },
    }),
    sampleHourly({
      hourStartMs: current - 2 * HOUR_MS, // in current 24h window
    }),
  ];

  assert.equal(previousPeriodTotal('30', daily, hourly, now), 2.0);
  assert.equal(previousPeriodTotal('today', daily, hourly, now), 2.5);
  assert.equal(previousPeriodTotal('24h', daily, hourly, now), 1.25);

  assert.deepEqual(formatSpendDelta(2.5, 2.0, 'prev 30d'), {
    text: '+25% vs prev 30d',
    trend: 'up',
  });

  assert.deepEqual(formatSpendDelta(1.5, 2.5, 'yesterday'), {
    text: '-40% vs yesterday',
    trend: 'down',
  });

  assert.equal(formatSpendDelta(1.5, 0, 'prev 7d'), null);

  const dBuckets = dailyBuckets(daily, days30, now);
  assert.equal(dBuckets[28]!.tokens, 100_000);
  assert.equal(dBuckets[28]!.cacheReadTokens, 50_000);
  assert.equal(axisTicks(dBuckets, 'day', true).length, 3);
  assert.equal(axisTicks(dBuckets, 'day', false).length, 4);

  const hBuckets = hourlyBuckets(hourly, todayHours(now), now);
  assert.equal(axisTicks(hBuckets, 'hour', true).length, 4);
  assert.equal(axisTicks(hBuckets, 'hour', false).length, 5);
});

function sampleDaily(
  overrides: Partial<PricedEntry> & {day: string},
): PricedEntry {
  return {
    feature: 'agent',
    threadId: 't1',
    projectId: 'p1',
    modelId: 'anthropic/sonnet',
    modelName: 'Claude Sonnet',
    usage: {
      inputTokens: 100_000,
      outputTokens: 20_000,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 0,
    },
    cost: {
      total: 1.5,
      input: 0.9,
      cacheRead: 0.1,
      cacheWrite: 0,
      output: 0.5,
      estimated: false,
    },
    calls: 2,
    unreported: 0,
    approximate: false,
    ...overrides,
  };
}

function makeCost(total: number): NonNullable<PricedEntry['cost']> {
  return {
    total,
    input: total * 0.6,
    cacheRead: total * 0.1,
    cacheWrite: 0,
    output: total * 0.3,
    estimated: false,
  };
}

test('dailyBuckets and hourlyBuckets compute Avg Cost / Task and Avg Cost / Bot with safe zero-bucket handling', () => {
  const now = new Date(2026, 11, 2, 15, 10, 0);
  const days7 = lastDays(7, now);
  const dayA = days7[4]!;
  const dayB = days7[6]!; // today

  const daily: PricedEntry[] = [
    // dayA: task t1 has both agent ($2.00) and subagent ($1.00) calls -> still 1 distinct task ($3.00)
    sampleDaily({
      day: dayA,
      threadId: 't1',
      projectId: 'p1',
      cost: makeCost(2),
    }),
    sampleDaily({
      day: dayA,
      threadId: 't1',
      projectId: 'p1',
      feature: 'subagent',
      cost: makeCost(1),
    }),
    // dayA: second task t2 ($5.00) -> dayA taskAvg = ($3 + $5) / 2 = $4.00 across 2 tasks
    sampleDaily({
      day: dayA,
      threadId: 't2',
      projectId: 'p2',
      cost: makeCost(5),
    }),
    // dayA: unpriced task t-unpriced -> ignored in taskAvg count & cost
    sampleDaily({
      day: dayA,
      threadId: 't-unpriced',
      projectId: 'p1',
      cost: null,
    }),
    // dayA: global dreaming without threadId -> ignored in taskAvg and botAvg
    sampleDaily({
      day: dayA,
      threadId: undefined,
      projectId: undefined,
      feature: 'memory.dream',
      cost: makeCost(0.4),
    }),
    // dayA: two bots b1 ($1.20 across two threads) and b2 ($0.80) -> botAvg = $2.00 / 2 = $1.00 across 2 bots
    sampleDaily({
      day: dayA,
      threadId: 'bt1',
      botId: 'b1',
      projectId: 'bp1',
      cost: makeCost(0.7),
    }),
    sampleDaily({
      day: dayA,
      threadId: 'bt2',
      botId: 'b1',
      projectId: 'bp1',
      cost: makeCost(0.5),
    }),
    sampleDaily({
      day: dayA,
      threadId: 'bt3',
      botId: 'b2',
      projectId: 'bp2',
      cost: makeCost(0.8),
    }),
    // dayB (today): driving unit costs down -> 2 tasks ($1.00 + $1.40 = $2.40 -> $1.20/task), 1 bot ($0.50/bot)
    sampleDaily({
      day: dayB,
      threadId: 't1',
      projectId: 'p1',
      cost: makeCost(1),
    }),
    sampleDaily({
      day: dayB,
      threadId: 't3',
      projectId: 'p1',
      cost: makeCost(1.4),
    }),
    sampleDaily({
      day: dayB,
      threadId: 'bt1',
      botId: 'b1',
      projectId: 'bp1',
      cost: makeCost(0.5),
    }),
  ];

  const buckets = dailyBuckets(daily, days7, now);

  // Empty bucket (days7[0]) must be 0, never NaN or Infinity
  assert.equal(buckets[0]!.taskAvg.cost, 0);
  assert.equal(buckets[0]!.taskAvg.count, 0);
  assert.equal(buckets[0]!.taskAvg.totalCost, 0);
  assert.equal(Number.isFinite(buckets[0]!.taskAvg.cost), true);
  assert.equal(buckets[0]!.botAvg.cost, 0);
  assert.equal(buckets[0]!.botAvg.count, 0);

  // dayA (index 4)
  assert.equal(buckets[4]!.taskAvg.count, 2);
  assert.equal(buckets[4]!.taskAvg.totalCost, 8);
  assert.equal(buckets[4]!.taskAvg.cost, 4);
  assert.equal(buckets[4]!.botAvg.count, 2);
  assert.equal(buckets[4]!.botAvg.totalCost, 2);
  assert.equal(buckets[4]!.botAvg.cost, 1);

  // dayB (index 6, today)
  assert.equal(buckets[6]!.taskAvg.count, 2);
  assert.ok(Math.abs(buckets[6]!.taskAvg.totalCost - 2.4) < 1e-9);
  assert.ok(Math.abs(buckets[6]!.taskAvg.cost - 1.2) < 1e-9);
  assert.equal(buckets[6]!.botAvg.count, 1);
  assert.ok(Math.abs(buckets[6]!.botAvg.cost - 0.5) < 1e-9);

  // Reference line weighted bucket average: ($8 + $2.40) / (2 + 2) = $2.60 across 2 active days
  const taskRef = bucketMetricAverage(buckets, 'taskAvg');
  assert.equal(taskRef.activeBuckets, 2);
  assert.equal(taskRef.totalUnits, 4);
  assert.ok(Math.abs(taskRef.cost - 2.6) < 1e-9);

  // Hourly buckets check
  const hours = todayHours(now);
  const h10 = hours[10]!;
  const hourly: UsageHourlyEntry[] = [
    sampleHourly({hourStartMs: h10, threadId: 't1', cost: makeCost(1.2)}),
    sampleHourly({hourStartMs: h10, threadId: 't2', cost: makeCost(1.8)}),
    sampleHourly({
      hourStartMs: h10,
      threadId: 'bt1',
      botId: 'b1',
      cost: makeCost(0.6),
    }),
  ];

  const hBuckets = hourlyBuckets(hourly, hours, now);
  assert.equal(hBuckets[0]!.taskAvg.cost, 0);
  assert.equal(hBuckets[0]!.botAvg.cost, 0);
  assert.equal(hBuckets[10]!.taskAvg.count, 2);
  assert.ok(Math.abs(hBuckets[10]!.taskAvg.cost - 1.5) < 1e-9);
  assert.equal(hBuckets[10]!.botAvg.count, 1);
  assert.ok(Math.abs(hBuckets[10]!.botAvg.cost - 0.6) < 1e-9);
});

test('windowUnitCosts, previousPeriodUnitCosts and formatUnitCostDelta measure cost-per-task and cost-per-bot trends', () => {
  const now = new Date(2026, 11, 2, 15, 10, 0);
  const currentHour = hourStart(now.getTime());
  const days14 = lastDays(14, now);
  const prev7Days = days14.slice(0, 7);
  const curr7Days = days14.slice(7);

  const daily: PricedEntry[] = [
    // Previous 7d: 2 tasks costing $6.00 + $4.00 = $10.00 -> $5.00 / task; 1 bot costing $2.00 -> $2.00 / bot
    sampleDaily({day: prev7Days[1]!, threadId: 'tp1', cost: makeCost(6)}),
    sampleDaily({day: prev7Days[3]!, threadId: 'tp2', cost: makeCost(4)}),
    sampleDaily({
      day: prev7Days[4]!,
      threadId: 'bp1',
      botId: 'b1',
      cost: makeCost(2),
    }),
    // Current 7d: task tc1 spans TWO days ($1.50 + $1.80 = $3.30) + tc2 ($3.30) -> 2 distinct tasks, $6.60 total -> $3.30 / task (-34%!)
    // Bots: b1 ($0.90) + b2 ($0.70) -> 2 distinct bots, $1.60 total -> $0.80 / bot (-60%!)
    sampleDaily({day: curr7Days[2]!, threadId: 'tc1', cost: makeCost(1.5)}),
    sampleDaily({day: curr7Days[5]!, threadId: 'tc1', cost: makeCost(1.8)}), // yesterday
    sampleDaily({day: curr7Days[6]!, threadId: 'tc2', cost: makeCost(3.3)}), // today
    sampleDaily({
      day: curr7Days[5]!,
      threadId: 'bc1',
      botId: 'b1',
      cost: makeCost(0.9),
    }),
    sampleDaily({
      day: curr7Days[6]!,
      threadId: 'bc2',
      botId: 'b2',
      cost: makeCost(0.7),
    }),
  ];

  const curr7 = windowUnitCosts(daily, new Set(curr7Days));
  assert.equal(curr7.task.count, 2);
  assert.ok(Math.abs(curr7.task.totalCost - 6.6) < 1e-9);
  assert.ok(Math.abs(curr7.task.cost - 3.3) < 1e-9);
  assert.equal(curr7.bot.count, 2);
  assert.ok(Math.abs(curr7.bot.cost - 0.8) < 1e-9);

  const prev7 = previousPeriodUnitCosts('7', daily, [], now);
  assert.equal(prev7.task.count, 2);
  assert.equal(prev7.task.cost, 5);
  assert.equal(prev7.bot.count, 1);
  assert.equal(prev7.bot.cost, 2);

  assert.deepEqual(formatUnitCostDelta(curr7.task, prev7.task, 'prev 7d'), {
    text: '↓ 34% vs prev 7d',
    pct: -34,
    trend: 'down',
  });

  assert.deepEqual(formatUnitCostDelta(curr7.bot, prev7.bot, 'prev 7d'), {
    text: '↓ 60% vs prev 7d',
    pct: -60,
    trend: 'down',
  });

  // Zero active units in current period returns null rather than a misleading -100%
  assert.equal(
    formatUnitCostDelta(
      {
        cost: 0,
        count: 0,
        totalCost: 0,
        calls: 0,
        tokens: 0,
        cacheReadTokens: 0,
      },
      prev7.task,
      'prev 7d',
    ),
    null,
  );

  // Rolling 24h vs prev 24h hourly unit cost comparison
  const hourly: UsageHourlyEntry[] = [
    sampleHourly({
      hourStartMs: currentHour - 30 * HOUR_MS,
      threadId: 'th-prev',
      cost: makeCost(2.0),
    }),
    sampleHourly({
      hourStartMs: currentHour - 3 * HOUR_MS,
      threadId: 'th-curr',
      cost: makeCost(2.5),
    }),
  ];

  const curr24 = hourlyWindowUnitCosts(hourly, new Set(last24Hours(now)));
  const prev24 = previousPeriodUnitCosts('24h', daily, hourly, now);
  assert.equal(curr24.task.cost, 2.5);
  assert.equal(prev24.task.cost, 2.0);
  assert.deepEqual(formatUnitCostDelta(curr24.task, prev24.task, 'prev 24h'), {
    text: '↑ 25% vs prev 24h',
    pct: 25,
    trend: 'up',
  });

  // Today vs yesterday (backed by daily)
  const prevToday = previousPeriodUnitCosts('today', daily, hourly, now);
  assert.equal(prevToday.task.count, 1);
  assert.ok(Math.abs(prevToday.task.cost - 1.8) < 1e-9);
  assert.equal(prevToday.bot.count, 1);
  assert.ok(Math.abs(prevToday.bot.cost - 0.9) < 1e-9);
});

test('filterUsageEntries combines Project, Bot, Model and Kind filters across daily and hourly entries', () => {
  const day = '2026-12-02';
  const entries: PricedEntry[] = [
    sampleDaily({
      day,
      threadId: 't-p1-sonnet',
      projectId: 'p1',
      modelName: 'Claude Sonnet',
      feature: 'agent',
      cost: makeCost(3),
    }),
    sampleDaily({
      day,
      threadId: 't-p1-haiku',
      projectId: 'p1',
      modelName: 'Claude Haiku',
      feature: 'subagent',
      cost: makeCost(0.5),
    }),
    sampleDaily({
      day,
      threadId: 't-p2-sonnet',
      projectId: 'p2',
      modelName: 'Claude Sonnet',
      feature: 'agent',
      cost: makeCost(4),
    }),
    sampleDaily({
      day,
      threadId: 'bt-sonnet',
      projectId: 'p1',
      botId: 'b1',
      modelName: 'Claude Sonnet',
      feature: 'agent',
      cost: makeCost(1.2),
    }),
    sampleDaily({
      day,
      threadId: 'bt-haiku',
      projectId: 'p1',
      botId: 'b1',
      modelName: 'Claude Haiku',
      feature: 'agent',
      cost: makeCost(0.3),
    }),
  ];

  assert.equal(hasActiveFilters({}), false);
  assert.equal(hasActiveFilters({modelName: 'Claude Sonnet'}), true);

  // Model filter alone narrows BOTH tasks and bots to Claude Sonnet
  const sonnetOnly = filterUsageEntries(entries, {modelName: 'Claude Sonnet'});
  assert.deepEqual(
    sonnetOnly.map(e => e.threadId),
    ['t-p1-sonnet', 't-p2-sonnet', 'bt-sonnet'],
  );

  const sonnetUnits = windowUnitCosts(sonnetOnly, new Set([day]));
  assert.equal(sonnetUnits.task.count, 2);
  assert.equal(sonnetUnits.task.cost, 3.5);
  assert.equal(sonnetUnits.bot.count, 1);
  assert.equal(sonnetUnits.bot.cost, 1.2);

  // Project + Model filter narrows to p1's tasks on Claude Sonnet (excluding bots and p2)
  const p1Sonnet = filterUsageEntries(entries, {
    projectId: 'p1',
    modelName: 'Claude Sonnet',
  });

  assert.deepEqual(
    p1Sonnet.map(e => e.threadId),
    ['t-p1-sonnet'],
  );

  // Bot + Model filter narrows to b1's calls on Claude Haiku
  const b1Haiku = filterUsageEntries(entries, {
    botId: 'b1',
    modelName: 'Claude Haiku',
  });

  assert.deepEqual(
    b1Haiku.map(e => e.threadId),
    ['bt-haiku'],
  );

  // Project + Model + Kind filter
  const p1Subagent = filterUsageEntries(entries, {
    projectId: 'p1',
    modelName: 'Claude Haiku',
    kind: 'subagent',
  });

  assert.deepEqual(
    p1Subagent.map(e => e.threadId),
    ['t-p1-haiku'],
  );
});

test('breakdown splits plan cost from API spend and badges only all-plan models', () => {
  const day = '2026-12-19';

  const entry = (over: Partial<PricedEntry>): PricedEntry => {
    const {hourStartMs: _, ...rest} = sampleHourly({hourStartMs: 0});

    return {...rest, day, ...over} as PricedEntry;
  };

  const b = breakdown(
    [
      entry({modelId: 'anthropic/sonnet', modelName: 'Claude Sonnet'}),
      entry({
        modelId: 'claude-subscription/haiku',
        modelName: 'Claude Haiku',
        subscription: true,
      }),
      // The same model signed in both ways: part of it is charged.
      entry({
        modelId: 'claude-subscription/opus',
        modelName: 'Claude Opus',
        subscription: true,
      }),
      entry({modelId: 'anthropic/opus', modelName: 'Claude Opus'}),
      // Plan call stopped before usage: no cost, so nothing to split.
      entry({
        modelId: 'chatgpt-subscription/gpt',
        modelName: 'GPT',
        subscription: true,
        cost: null,
        unreported: 2,
      }),
    ],
    new Set([day]),
    names,
  );

  assert.equal(b.total, 6);
  assert.equal(b.planTotal, 3);
  assert.deepEqual([...b.planModels], ['Claude Haiku']);
  assert.equal(b.calls, 10);
});

test('hourlyBreakdown keeps plan totals for Today and Last 24h', () => {
  const now = new Date(2026, 11, 19, 12);
  const h = hourStart(now.getTime());
  const b = hourlyBreakdown(
    [
      sampleHourly({
        hourStartMs: h,
        subscription: true,
        modelName: 'Claude Haiku',
      }),
      sampleHourly({hourStartMs: h}),
    ],
    new Set([h]),
    names,
  );

  assert.equal(b.total, 3);
  assert.equal(b.planTotal, 1.5);
});

test('dailyTotals counts the plan part of each day for the sidebar card', () => {
  const day = '2026-12-19';

  const entry = (over: Partial<PricedEntry>): PricedEntry => {
    const {hourStartMs: _, ...rest} = sampleHourly({hourStartMs: 0});

    return {...rest, day, ...over} as PricedEntry;
  };

  const [t] = dailyTotals(
    [
      entry({modelId: 'anthropic/sonnet'}),
      entry({modelId: 'claude-subscription/haiku', subscription: true}),
      entry({
        modelId: 'claude-subscription/haiku',
        subscription: true,
        cost: null,
      }),
    ],
    [day],
  );

  assert.equal(t?.cost, 3);
  assert.equal(t?.planCost, 1.5);
});
