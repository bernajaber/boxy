import {createHash} from 'node:crypto';

import {addCosts, type UsageMeter} from '@n8n-werk/core';
import type {CallCost, ModelPrice, UsageRecord} from '@n8n-werk/protocol';
import type {
  ThreadSpend,
  UsageEntry,
  UsageHourlyEntry,
} from '@n8n-werk/protocol/host-api/types';

import {FileDocuments, FileEntryLog} from './data/file-documents';
import type {DocumentStore, EntryLog} from './data/storage';
import {addUsage, dayKey, emptyUsage} from './usage';

const HOUR_MS = 3_600_000;
/** Keep recent hourly buckets in memory (72h covers Last 24h, Today across timezones, and clock skew). */
export const HOURLY_RETENTION_HOURS = 72;

/** Work no thread owns: it's shown on its own, not under whichever project's model it happened to run on. */
const UNOWNED = new Set<UsageRecord['feature']>(['memory.dream', 'skills']);

/** The bot a call is for, from whose thread and project it was: absent when it's no bot's. */
export type BotOf = (
  call: Pick<UsageRecord, 'threadId' | 'projectId'>,
) => string | undefined;

/** Bump to import threads' logs again, e.g. after fixing how they're read. */
const IMPORT_VERSION = 1;
/** Notes that the import from before the ledger was done, and which version of it. */
const IMPORTED = 'usage/imported.json';

function importMarker(text: string | undefined): {version?: number} | null {
  if (text === undefined) return null;

  try {
    return JSON.parse(text) as {version?: number} | null;
  } catch {
    return null;
  }
}

/** Bump when the monthly usage cache format changes. */
const CACHE_VERSION = 5;

/** A month's calls summed as they were recorded, with no bot matched to those that don't say. */
interface MonthTotals {
  entries: Map<string, UsageEntry>;
  hourlyEntries: Map<string, UsageHourlyEntry>;
  spends: Map<string, ThreadSpend>;
}

interface MonthCache {
  v: number;
  /** Which of the stream's calls are summed here; those after it are read and added on load. */
  cursor: string;
  /** Days are the user's, so the sums only hold in the time zone they were made in. */
  timeZone: string;
  /** The oldest hour `hourlyEntries` has. */
  hourlyCutoff: number;
  entries: UsageEntry[];
  hourlyEntries: UsageHourlyEntry[];
  spends: ThreadSpend[];
}

const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const checksum = (cache: MonthCache) =>
  createHash('sha1').update(JSON.stringify(cache)).digest('base64');

function cacheNameFor(stream: string): string {
  return stream
    .replace(/^usage\//, 'usage-cache/')
    .replace(/\.jsonl$/, '.json');
}

function scopeKeyOf(e: {
  threadId?: string;
  projectId?: string;
  botId?: string;
  feature: UsageRecord['feature'];
  modelId: string;
  approximate: boolean;
  subscription?: boolean;
}): string {
  return [
    e.threadId ?? '',
    e.projectId ?? '',
    e.botId ?? '',
    e.feature,
    e.modelId,
    e.approximate ? 'a' : '',
    e.subscription ? 'p' : '',
  ].join('\u0000');
}

function entryKey(e: {
  day: string;
  threadId?: string;
  projectId?: string;
  botId?: string;
  feature: UsageRecord['feature'];
  modelId: string;
  approximate: boolean;
  subscription?: boolean;
}): string {
  return `${e.day}\u0000${scopeKeyOf(e)}`;
}

function hourlyKey(e: {
  hourStartMs: number;
  threadId?: string;
  projectId?: string;
  botId?: string;
  feature: UsageRecord['feature'];
  modelId: string;
  approximate: boolean;
  subscription?: boolean;
}): string {
  return `${e.hourStartMs}\u0000${scopeKeyOf(e)}`;
}

function mergeEntryInto(
  target: Map<string, UsageEntry>,
  src: UsageEntry,
): void {
  const key = entryKey(src);
  const existing = target.get(key);

  if (!existing) {
    target.set(key, {
      ...src,
      usage: {...src.usage},
      cost: src.cost ? {...src.cost} : null,
    });

    return;
  }

  existing.calls += src.calls;
  existing.unreported += src.unreported;
  addUsage(existing.usage, src.usage);
  existing.cost = addCosts([existing.cost, src.cost]);
}

function mergeHourlyInto(
  target: Map<string, UsageHourlyEntry>,
  src: UsageHourlyEntry,
): void {
  const key = hourlyKey(src);
  const existing = target.get(key);

  if (!existing) {
    target.set(key, {
      ...src,
      usage: {...src.usage},
      cost: src.cost ? {...src.cost} : null,
    });

    return;
  }

  existing.calls += src.calls;
  existing.unreported += src.unreported;
  addUsage(existing.usage, src.usage);
  existing.cost = addCosts([existing.cost, src.cost]);
}

function mergeSpendInto(
  target: Map<string, ThreadSpend>,
  src: ThreadSpend,
): void {
  const existing = target.get(src.threadId);

  if (!existing) {
    target.set(src.threadId, {...src, usage: {...src.usage}});

    return;
  }

  addUsage(existing.usage, src.usage);
  existing.calls += src.calls;
  existing.cost += src.cost;
  if (src.planCost) existing.planCost = (existing.planCost ?? 0) + src.planCost;
  existing.unpriced += src.unpriced;
  existing.unreported += src.unreported;
  existing.estimated ||= src.estimated;
  existing.approximate ||= src.approximate;
}

/**
 * Every model call the app makes, one line each in `usage/YYYY-MM.jsonl`, written once when the call ends with the
 * price it was charged at. The usage page and each thread's spend are read from here alone, so they agree, and nothing
 * a thread does later (switching model, being forked or deleted) changes what was spent.
 *
 * It's read in full once, on first use, and kept summed by day, thread, feature and model; a month's file holds about
 * one line per model call. Each month's sums are cached beside its stream with a cursor to the calls they cover, so a
 * cold start reads only the calls made since. The cache is only ever made from what was read, never from calls this
 * process recorded, so another host's calls and failed writes can't throw it off.
 */
export class UsageLedger {
  private readonly docs: DocumentStore;
  private readonly logs: EntryLog;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private pendingWrite: Promise<void> = Promise.resolve();
  private readonly entries = new Map<string, UsageEntry>();
  private readonly hourlyEntries = new Map<string, UsageHourlyEntry>();
  private readonly spends = new Map<string, ThreadSpend>();
  private readonly listeners = new Set<
    (spend: ThreadSpend, call: UsageRecord) => void
  >();

  constructor(
    dataDir: string,
    /** Calls from before the ledger, to import on first use; see `importLegacy`. */
    private readonly legacy?: () => UsageRecord[] | Promise<UsageRecord[]>,
    /**
     * Which bot a call is for, as things stand now: asked once per recorded call, and once per load for lines written
     * before calls were stamped with their bot.
     */
    private readonly bots?: () => BotOf,
    /** Where the ledger is kept; files in the data folder when absent. */
    storage?: {documents: DocumentStore; logs: EntryLog},
    /** Wall clock in epoch ms, overridable for tests. */
    private readonly now: () => number = Date.now,
  ) {
    this.docs = storage?.documents ?? new FileDocuments(dataDir);
    this.logs = storage?.logs ?? new FileEntryLog(dataDir);
  }

  /** Called with a thread's spend whenever a call of its is recorded. */
  onSpend(
    listener: (spend: ThreadSpend, call: UsageRecord) => void,
  ): () => void {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  }

  /** Adds a call to the ledger. Never throws: a call that can't be recorded is logged and left out. */
  record(record: UsageRecord): void {
    const cutoff = this.hourlyCutoff();
    const r = this.withBot(normalized(record), this.bots?.());
    const stream = this.streamFor(r.at);
    this.addTo(r, cutoff, this.entries, this.hourlyEntries, this.spends);
    this.pruneHourly(cutoff);
    if (r.threadId) this.emit(r.threadId, r);

    const next = this.pendingWrite.then(async () => {
      try {
        // Loaded first, so the import of threads' logs from before the ledger can't also count this call.
        await this.load();
        await this.logs.append(stream, [r]);
      } catch (err) {
        console.warn(`Couldn't record a model call: ${(err as Error).message}`);
      }
    });

    this.pendingWrite = next;
  }

  async flush(): Promise<void> {
    await this.pendingWrite;
  }

  /** Every call so far, summed by day, thread, feature and model. */
  async report(): Promise<UsageEntry[]> {
    await this.load();

    return [...this.entries.values()];
  }

  /** Recent calls (within `HOURLY_RETENTION_HOURS`), summed by hour, thread, feature and model. */
  async reportHourly(): Promise<UsageHourlyEntry[]> {
    await this.load();
    this.pruneHourly();

    return [...this.hourlyEntries.values()];
  }

  /** What a thread's own calls cost so far; null when it made none. */
  async spend(threadId: string): Promise<ThreadSpend | null> {
    await this.load();

    return this.spends.get(threadId) ?? null;
  }

  /** Cached thread spend for synchronous views; null until loaded. */
  peekSpend(threadId: string): ThreadSpend | null {
    return this.spends.get(threadId) ?? null;
  }

  /** Whether the ledger has already been loaded from storage. */
  get isLoaded(): boolean {
    return this.loaded;
  }

  /** A meter that prices calls with `priceOf` and records them here. */
  meter(priceOf: UsageMeter['priceOf']): UsageMeter {
    return {priceOf, record: r => this.record(r)};
  }

  private streamFor(at: number): string {
    return `usage/${dayKey(at).slice(0, 7)}.jsonl`;
  }

  private hourlyCutoff(): number {
    const currentHour = Math.floor(this.now() / HOUR_MS) * HOUR_MS;

    return currentHour - HOURLY_RETENTION_HOURS * HOUR_MS;
  }

  private pruneHourly(cutoff = this.hourlyCutoff()): void {
    for (const [key, entry] of this.hourlyEntries) {
      if (entry.hourStartMs < cutoff) this.hourlyEntries.delete(key);
    }
  }

  /** The month's cached sums; null when there are none that hold now. */
  private async readMonthCache(
    stream: string,
    cutoff: number,
  ): Promise<MonthCache | null> {
    try {
      const raw = await this.docs.read(cacheNameFor(stream));
      if (!raw) return null;
      const {sum, ...cache} = JSON.parse(raw) as MonthCache & {sum?: string};

      return cache.v === CACHE_VERSION &&
        cache.timeZone === timeZone() &&
        cache.hourlyCutoff <= cutoff &&
        sum === checksum(cache)
        ? cache
        : null;
    } catch {
      return null;
    }
  }

  /** A month's calls summed: the cached sums plus the calls since, or every call when they can't be added to. */
  private async readMonth(
    stream: string,
    cutoff: number,
  ): Promise<MonthTotals> {
    const cached = await this.readMonthCache(stream, cutoff);
    const {entries, resumed, cursor} = await this.logs.readSince<UsageRecord>(
      stream,
      cached?.cursor,
    );

    const from = resumed ? cached : null;
    const month: MonthTotals = {
      entries: new Map(from?.entries.map(e => [entryKey(e), e])),
      hourlyEntries: new Map(from?.hourlyEntries.map(e => [hourlyKey(e), e])),
      spends: new Map(from?.spends.map(s => [s.threadId, s])),
    };

    for (const r of entries) {
      if (r && r.v === 1)
        this.addTo(r, cutoff, month.entries, month.hourlyEntries, month.spends);
    }

    if (cursor && cursor !== from?.cursor) {
      const cache: MonthCache = {
        v: CACHE_VERSION,
        cursor,
        timeZone: timeZone(),
        hourlyCutoff: cutoff,
        entries: [...month.entries.values()],
        hourlyEntries: [...month.hourlyEntries.values()].filter(
          e => e.hourStartMs >= cutoff,
        ),
        spends: [...month.spends.values()],
      };

      try {
        await this.docs.write(
          cacheNameFor(stream),
          JSON.stringify({...cache, sum: checksum(cache)}),
        );
      } catch {
        // Cache persistence is best-effort.
      }
    }

    return month;
  }

  async load(): Promise<void> {
    if (this.loaded) return;

    if (!this.loading) {
      this.loading = this.doLoad().finally(() => {
        this.loading = null;
      });
    }

    await this.loading;
  }

  private async doLoad(): Promise<void> {
    await this.importLegacy();
    const botOf = this.bots?.();
    const cutoff = this.hourlyCutoff();

    const months: MonthTotals[] = [];

    for (const stream of await this.logs.streams('usage/')) {
      if (/^usage\/\d{4}-\d{2}\.jsonl$/.test(stream))
        months.push(await this.readMonth(stream, cutoff));
    }

    // Added up once every month is read, so a load that fails partway leaves nothing to be counted again.
    for (const month of months) {
      for (const entry of month.entries.values())
        mergeEntryInto(this.entries, this.withEntryBot(entry, botOf));

      for (const hourly of month.hourlyEntries.values())
        mergeHourlyInto(this.hourlyEntries, this.withEntryBot(hourly, botOf));

      for (const spend of month.spends.values())
        mergeSpendInto(this.spends, spend);
    }

    this.pruneHourly(cutoff);
    this.loaded = true;
  }

  /**
   * Once, the calls threads' logs and dreaming's state knew of from before the ledger: summed per day, priced at the
   * rates their thread's model has now, and marked approximate. Calls made since are recorded as they end.
   */
  private async importLegacy(): Promise<void> {
    const done = importMarker(await this.docs.read(IMPORTED));
    if (done?.version !== undefined && done.version >= IMPORT_VERSION) return;

    if (done?.version === undefined && this.legacy) {
      let records: UsageRecord[] = [];

      try {
        records = await this.legacy();
      } catch (err) {
        console.warn(
          `Couldn't import usage from before the ledger: ${(err as Error).message}`,
        );
      }

      // Written a month's file at a time: one flush each, rather than one per record.
      const byStream = new Map<string, UsageRecord[]>();

      for (const r of records) {
        const stream = this.streamFor(r.at);
        const entries = byStream.get(stream) ?? [];
        entries.push(normalized({...r, approximate: true}));
        byStream.set(stream, entries);
      }

      for (const [stream, entries] of byStream)
        await this.logs.append(stream, entries);
    }

    await this.docs.write(
      IMPORTED,
      JSON.stringify({version: IMPORT_VERSION, at: Date.now()}),
    );
  }

  /** The call with the bot it was for, when it doesn't say and one is found. Never throws. */
  private withBot(r: UsageRecord, botOf: BotOf | undefined): UsageRecord {
    if (r.botId || !botOf || (!r.threadId && !r.projectId)) return r;
    let botId: string | undefined;

    try {
      botId = botOf(r);
    } catch {}

    return botId ? {...r, botId} : r;
  }

  /** Sums with the bot their calls were for, when the calls don't say and one is found. Never throws. */
  private withEntryBot<
    T extends {botId?: string; threadId?: string; projectId?: string},
  >(e: T, botOf: BotOf | undefined): T {
    if (e.botId || !botOf || (!e.threadId && !e.projectId)) return e;
    let botId: string | undefined;

    try {
      botId = botOf({threadId: e.threadId, projectId: e.projectId});
    } catch {}

    return botId ? {...e, botId} : e;
  }

  private addTo(
    r: UsageRecord,
    hourlyCutoff: number,
    entries: Map<string, UsageEntry>,
    hourlyEntries: Map<string, UsageHourlyEntry>,
    spends: Map<string, ThreadSpend>,
  ): void {
    const day = dayKey(r.at);
    const approximate = r.approximate ?? false;
    const scopeKey = scopeKeyOf({
      threadId: r.threadId,
      projectId: r.projectId,
      botId: r.botId,
      feature: r.feature,
      modelId: r.modelId,
      approximate,
      subscription: r.subscription,
    });

    const key = `${day}\u0000${scopeKey}`;
    const calls = r.calls ?? 1;
    let e = entries.get(key);

    if (!e) {
      e = {
        day,
        ...(r.threadId ? {threadId: r.threadId} : {}),
        ...(r.projectId ? {projectId: r.projectId} : {}),
        ...(r.botId ? {botId: r.botId} : {}),
        feature: r.feature,
        modelId: r.modelId,
        modelName: r.modelName,
        usage: emptyUsage(),
        cost: null,
        calls: 0,
        unreported: 0,
        approximate,
        ...(r.subscription ? {subscription: true} : {}),
      };

      entries.set(key, e);
    }

    accumulateCall(e, r, calls);

    if (r.at >= hourlyCutoff) {
      const hourStartMs = Math.floor(r.at / HOUR_MS) * HOUR_MS;
      const hKey = `${hourStartMs}\u0000${scopeKey}`;
      let he = hourlyEntries.get(hKey);

      if (!he) {
        he = {
          hourStartMs,
          ...(r.threadId ? {threadId: r.threadId} : {}),
          ...(r.projectId ? {projectId: r.projectId} : {}),
          ...(r.botId ? {botId: r.botId} : {}),
          feature: r.feature,
          modelId: r.modelId,
          modelName: r.modelName,
          usage: emptyUsage(),
          cost: null,
          calls: 0,
          unreported: 0,
          approximate,
          ...(r.subscription ? {subscription: true} : {}),
        };

        hourlyEntries.set(hKey, he);
      }

      accumulateCall(he, r, calls);
    }

    if (r.threadId) {
      const s = spends.get(r.threadId) ?? {
        threadId: r.threadId,
        usage: emptyUsage(),
        cost: 0,
        calls: 0,
        unpriced: 0,
        unreported: 0,
        estimated: false,
        approximate: false,
      };

      s.calls += calls;

      if (!r.usage) s.unreported += calls;
      else {
        addUsage(s.usage, {
          inputTokens: r.usage.input,
          outputTokens: r.usage.output,
          cacheReadTokens: r.usage.cacheRead,
          cacheWriteTokens: r.usage.cacheWrite,
          ...(r.usage.reasoning ? {reasoningTokens: r.usage.reasoning} : {}),
        });
      }

      if (r.cost) {
        s.cost += r.cost.total;
        if (r.subscription) s.planCost = (s.planCost ?? 0) + r.cost.total;
      } else if (r.usage) s.unpriced += calls;
      s.estimated ||= r.cost?.estimated ?? false;
      s.approximate ||= approximate;
      spends.set(r.threadId, s);
    }
  }

  private emit(threadId: string, call: UsageRecord): void {
    const s = this.spends.get(threadId);
    if (!s) return;

    for (const l of this.listeners) {
      try {
        l({...s, usage: {...s.usage}}, call);
      } catch {}
    }
  }
}

/** Sums a call's tokens, cost, and unreported count into a daily or hourly ledger bucket. */
function accumulateCall(
  e: Pick<UsageEntry, 'calls' | 'unreported' | 'usage' | 'cost'>,
  r: UsageRecord,
  calls: number,
): void {
  e.calls += calls;
  if (!r.usage) e.unreported += calls;
  else
    addUsage(e.usage, {
      inputTokens: r.usage.input,
      outputTokens: r.usage.output,
      cacheReadTokens: r.usage.cacheRead,
      cacheWriteTokens: r.usage.cacheWrite,
      ...(r.usage.reasoning ? {reasoningTokens: r.usage.reasoning} : {}),
    });

  e.cost = addCosts([e.cost, r.cost]);
}

/** A record as the ledger keeps it: work no thread owns isn't any project's either. */
function normalized(r: UsageRecord): UsageRecord {
  if (r.threadId || !UNOWNED.has(r.feature) || !r.projectId) return r;
  const {projectId: _, ...rest} = r;

  return rest;
}

/** The model a past call is priced as, when importing: its settings id, names, and rates now. */
export interface PricedModel {
  modelId: string;
  modelName: string;
  providerId: string;
  apiModel: string;
  price: ModelPrice | null;
}

function baseRates({tiers: _, ...base}: ModelPrice): ModelPrice {
  return base;
}

/** A ledger line for calls summed from an old log, priced at `model`'s rates now. */
export function importedRecord(
  base: Pick<UsageRecord, 'at' | 'feature' | 'threadId' | 'projectId'>,
  model: PricedModel,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    reasoningTokens?: number;
  },
  calls: number,
  price: (
    u: NonNullable<UsageRecord['usage']>,
    p: ModelPrice | null,
  ) => CallCost | null,
): UsageRecord {
  const callUsage = {
    input: usage.inputTokens,
    noCache: Math.max(
      usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens,
      0,
    ),
    cacheRead: usage.cacheReadTokens,
    cacheWrite: usage.cacheWriteTokens,
    output: usage.outputTokens,
    ...(usage.reasoningTokens ? {reasoning: usage.reasoningTokens} : {}),
  };

  return {
    v: 1,
    ...base,
    modelId: model.modelId,
    modelName: model.modelName,
    providerId: model.providerId,
    apiModel: model.apiModel,
    status: 'ok',
    usage: callUsage,
    price: model.price,
    // Summed calls are priced together, so a long-context tier can't be told apart: the base rates are used.
    cost: price(callUsage, model.price && baseRates(model.price)),
    calls,
    approximate: true,
  };
}
