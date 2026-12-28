import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

import type {
  ApprovalPolicy,
  CoreEvent,
  PermissionRule,
} from '@n8n-werk/protocol';
import {
  type Bot,
  type BotInput,
  type BotRequest,
  type BotRoutine,
  type BotsView,
  DEFAULT_BOT_TEAM_MAX_DEPTH,
  MAX_BOT_RULES,
  randomBotFace,
  stripHandoff,
} from '@n8n-werk/protocol/host-api/bots';
import {answerSummary, runDigest} from '@n8n-werk/protocol/host-api/run-digest';
import {
  type BotTrigger,
  MAX_GATHERED,
  type TriggerEvent,
  triggerMatches,
  triggerSummary,
  triggerText,
} from '@n8n-werk/protocol/host-api/triggers';

import {JsonDoc} from '../data/json-doc';
import type {DocumentStore} from '../data/storage';
import type {OutgoingMessage} from '../threads/message-queue';
import {formatQueuedBotItem} from './bot-guidance';
import {
  currentRequests,
  handoffReply,
  scanTargetRequests,
  type TargetRequest,
  taskAsker,
  taskReply,
} from './bot-handoff';
import {advanceAfterRun, isDue, plannedRun} from './routine-runs';

/** How often the scheduler looks for routines that are due. */
const TICK_MS = 30_000;

/**
 * How many of a bot's trigger messages may wait in its queue at once. A burst beyond it (twenty threads failing at once)
 * is dropped rather than queued, so a bot isn't buried under its own triggers.
 */
const MAX_WAITING_TRIGGERS = 5;

interface BotsFile {
  bots: StoredBot[];
  /** Custom bot order (ids); absent until the user reorders, in which case `createdAt` order is used. */
  order?: string[];
}

/**
 * Bots in their display order: follows `order` when saved, ignoring missing or duplicate ids, and appends any unlisted
 * bots sorted by `createdAt` ascending (which is also the full order when no `order` has been saved yet).
 */
function orderedBots(data: BotsFile): StoredBot[] {
  const byCreated = data.bots.toSorted((a, b) => a.createdAt - b.createdAt);
  if (!data.order?.length) return byCreated;
  const byId = new Map(byCreated.map(b => [b.id, b]));
  const ordered: StoredBot[] = [];

  for (const id of data.order) {
    const bot = byId.get(id);
    if (!bot) continue;
    ordered.push(bot);
    byId.delete(id);
  }

  for (const bot of byId.values()) ordered.push(bot);

  return ordered;
}

/**
 * Validates that assigning `parentId` to `botId` keeps the bot hierarchy acyclic and within `maxLevels`
 * (e.g. 4 levels = depth 0 to 3). Throws a clear error when invalid.
 */
export function validateBotParent(
  bots: readonly StoredBot[],
  botId: string,
  parentId: string | undefined,
  maxLevels: number = DEFAULT_BOT_TEAM_MAX_DEPTH,
): void {
  if (parentId === undefined) return;

  if (parentId === botId) {
    throw new Error('A bot cannot report to itself.');
  }

  const byId = new Map(bots.map(b => [b.id, b]));

  if (!byId.has(parentId)) {
    throw new Error(`Manager bot not found: ${parentId}.`);
  }

  // Walk up from parentId to detect cycles and compute parent's depth.
  let parentDepth = 0;
  let cur: string | undefined = parentId;
  const seen = new Set<string>([botId]);

  while (cur) {
    if (seen.has(cur)) {
      throw new Error('Cannot set manager: that would create a cycle.');
    }

    seen.add(cur);
    const nextParent: string | undefined = byId.get(cur)?.parentId;
    if (nextParent) parentDepth += 1;
    cur = nextParent;
  }

  // Compute the maximum height of botId's existing subtree (0 if no children).
  const subtreeHeight = (id: string, visited = new Set<string>()): number => {
    if (visited.has(id)) return 0;
    visited.add(id);
    let max = 0;

    for (const b of bots) {
      if (b.parentId === id) {
        max = Math.max(max, 1 + subtreeHeight(b.id, visited));
      }
    }

    return max;
  };

  const newDepth = parentDepth + 1;
  const deepest = newDepth + subtreeHeight(botId);
  const maxDepth = Math.max(0, maxLevels - 1);

  if (deepest > maxDepth) {
    const levelWord = maxLevels === 1 ? 'level' : 'levels';
    throw new Error(
      `Bot hierarchy cannot exceed ${maxLevels} ${levelWord} (depth 0 to ${maxDepth}).`,
    );
  }
}

/**
 * Returns the thread ids of every bot whose team context (manager, direct/nested reports, or teammates) changes when
 * `botId` moves from `oldParentId` to `newParentId`.
 */
function affectedTeamThreadIds(
  bots: readonly StoredBot[],
  botId: string,
  oldParentId: string | undefined,
  newParentId: string | undefined,
): string[] {
  const byId = new Map(bots.map(b => [b.id, b]));
  const ids = new Set<string>();

  const add = (b: StoredBot | undefined) => {
    if (b) ids.add(b.threadId);
  };

  add(byId.get(botId));

  for (const parentId of [oldParentId, newParentId]) {
    if (!parentId) continue;
    let ancestor = byId.get(parentId);
    const seen = new Set<string>();

    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      add(ancestor);
      ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
    }

    for (const b of bots) {
      if (b.parentId === parentId) add(b);
    }
  }

  return [...ids];
}

/** A bot as kept; clients see all of it. */
export type StoredBot = Bot;

/** What the bots need from the rest of the host. */
export interface BotsDeps {
  /** Where `bots.json` is kept: the data folder's files, or a database. */
  documents: DocumentStore;
  /** Makes the bot's place (a project on a folder of its own) and its conversation; returns their ids. */
  makePlace(bot: {id: string; name: string; input: BotInput}): {
    workspaceId: string;
    threadId: string;
    /** The icon its place got, picked for it when the input had none. */
    icon?: Bot['icon'];
    /** The model its conversation started on, picked for it when the input had none. */
    model?: string;
  };
  /** Brings the place and conversation in line with the bot: name, icon, apps and what it may do. */
  syncPlace(bot: StoredBot, previous?: StoredBot): void;
  /** Deletes the place, its folder and its conversation. */
  removePlace(bot: StoredBot): void;
  /** Whether the conversation has a turn running or waiting on the user. */
  busy(threadId: string): boolean;
  /** Whether the conversation's last turn ended in context-full: scheduled routines wait until it's condensed. */
  contextFull?(threadId: string): boolean;
  /** Starts a turn in the conversation. Throws, saying why, when it can't. */
  send(threadId: string, message: OutgoingMessage): void | Promise<void>;
  /** Sends the message as the conversation's next turn: at once when it's idle, after the current turn when not. */
  post(
    threadId: string,
    message: OutgoingMessage,
  ): string | null | void | Promise<void>;
  /** The conversation's history. */
  events(
    threadId: string,
  ): readonly CoreEvent[] | Promise<readonly CoreEvent[]>;
  /** Changes whenever `events(threadId)` changes, so the view can reuse scanned requests without rereading threads. */
  eventsVersion?(threadId: string): string | Promise<string>;
  /** Messages waiting to go into a conversation once its current turn ends. */
  queued?(threadId: string): readonly OutgoingMessage[];
  /** Called when a bot trigger fires and posts a message. */
  onTriggerFired?(trigger: BotTrigger): void;
  /** Optional gate deciding whether a bot is allowed to receive a trigger event (e.g. mod workspace scope). */
  allowTrigger?(bot: StoredBot, event: TriggerEvent): boolean;
  /** Bot messages currently queued on a specific thread (for trigger awareness of prior/other-bot queued messages). */
  threadBotQueue?(threadId: string): {
    paused: boolean;
    reason?: string;
    messages: readonly {
      id: string;
      fromId?: string;
      fromName?: string;
      text: string;
    }[];
  };
  /** A thread's title, and the thread that started it, if one did. */
  thread(threadId: string): {title: string; startedBy?: string} | undefined;
  /** Tells clients the bots changed. */
  changed(): void;
  /** Rebuilds conversations whose team context changed (e.g. after reparenting or deleting a teammate). */
  invalidateThreads?(threadIds: readonly string[]): void;
  /** A few words on what a message asks for ("Checking Friday's work"), for the line under the bot while it works. */
  describeWork?(
    message: string,
    signal: AbortSignal,
    bot: StoredBot,
  ): Promise<string | null>;
  /** Maximum hierarchy levels allowed for bot teams (e.g. 4 = depth 0 to 3). Defaults to `DEFAULT_BOT_TEAM_MAX_DEPTH`. */
  maxDepth?(): number;
  now?(): number;
}

/**
 * Bots, in the `bots.json` document. A bot is a name, a job and one ongoing conversation in a place of its own; its
 * routines post into that conversation on their schedules, so what it did on its own reads in line with what it was
 * asked. Read afresh on every call, so two copies of the app on one folder agree.
 */
export class Bots {
  private readonly doc: JsonDoc<Partial<BotsFile>>;
  private cache: BotsFile = {bots: []};
  private pendingWrite: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  private ticking = false;
  /** What each working bot is doing, by bot id; kept in memory only, as it lasts one turn. */
  private readonly status = new Map<string, string>();
  /** The status being written for each working bot's turn, to drop when the turn ends first. */
  private readonly describing = new Map<string, AbortController>();
  /** The messages each working bot's turn is about: the one that started it and those sent while it works. */
  private readonly asked = new Map<string, string[]>();
  /** Each bot's latest line, by conversation, read once from its history and dropped when a message comes or goes. */
  private readonly lastLines = new Map<string, string | null>();
  /** Incoming bot requests scanned from each bot's events, reused while its events version and name match. */
  private readonly incomingRequests = new Map<
    string,
    {version: string; name: string; items: readonly TargetRequest[]}
  >();

  private constructor(private readonly deps: BotsDeps) {
    this.doc = new JsonDoc<Partial<BotsFile>>(
      deps.documents,
      'bots.json',
      {},
      {onError: err => void deps.documents.setAside('bots.json', String(err))},
    );
  }

  static async open(deps: BotsDeps): Promise<Bots> {
    const bots = new Bots(deps);
    await bots.reload();

    return bots;
  }

  async reload(): Promise<void> {
    const data = await this.doc.read();
    const file: BotsFile = {
      bots: Array.isArray(data.bots) ? data.bots : [],
      ...(Array.isArray(data.order) && {
        order: data.order.filter((id): id is string => typeof id === 'string'),
      }),
    };

    // Migrate legacy bots: face assignment, workspaceId -> workspaceId, and trigger match.project -> match.workspace.
    let migrated = false;

    for (const bot of file.bots) {
      if (!bot.face) {
        bot.face = randomBotFace(file.bots.map(b => b.face));
        migrated = true;
      }

      if (!Array.isArray(bot.mcpServers)) {
        bot.mcpServers = [];
        migrated = true;
      }

      const legacy = bot as StoredBot & {projectId?: string};

      if (legacy.projectId !== undefined) {
        if (!bot.workspaceId) bot.workspaceId = legacy.projectId;
        delete (legacy as {projectId?: string}).projectId;
        migrated = true;
      }

      if (Array.isArray(bot.triggers)) {
        for (const t of bot.triggers) {
          const match = (
            t.when && typeof t.when === 'object' && 'match' in t.when
              ? t.when.match
              : undefined
          ) as Record<string, unknown> | undefined;

          if (match && 'project' in match) {
            if (!('workspace' in match)) match.workspace = match.project;
            delete match.project;
            migrated = true;
          }
        }
      }

      if (Array.isArray(bot.rules)) {
        for (const rule of bot.rules) {
          const m = (rule as unknown as {match?: Record<string, unknown>})
            ?.match;

          if (!m || typeof m !== 'object') continue;

          if (m.kind === 'external' && 'project' in m && !('workspace' in m)) {
            m.workspace = m.project;
            delete m.project;
            migrated = true;
          } else if (
            m.kind === 'app' &&
            (m.scope === 'project' || m.domain === 'project')
          ) {
            if (m.scope === 'project') m.scope = 'workspace';
            if (m.domain === 'project') m.domain = 'workspace';
            migrated = true;
          }
        }
      }
    }

    if (migrated) {
      await this.doc.write(file, 2);
    }

    this.cache = file;
  }

  async flush(): Promise<void> {
    await this.pendingWrite;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private maxLevels(): number {
    return this.deps.maxDepth?.() ?? DEFAULT_BOT_TEAM_MAX_DEPTH;
  }

  private read(): BotsFile {
    return structuredClone(this.cache);
  }

  /**
   * One bot, copied, without copying the whole file: lookups run once per project on every workspace change and per
   * thread event, so cloning every bot each time made them cost bots × projects.
   */
  private find(match: (b: StoredBot) => boolean): StoredBot | undefined {
    const bot = this.cache.bots.find(match);

    return bot && structuredClone(bot);
  }

  private update<T>(change: (data: BotsFile) => T): T {
    const data = this.read();
    const result = change(data);
    this.cache = data;
    const snapshot = structuredClone(data);
    this.pendingWrite = this.pendingWrite
      .then(() => this.doc.write(snapshot, 2))
      .catch(err => console.warn('[bots] save failed:', err));

    return result;
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
    this.first = setTimeout(() => this.tick(), 5_000);
    this.first.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.first);
    this.timer = undefined;
    this.first = undefined;
  }

  async view(): Promise<BotsView> {
    const bots = orderedBots(this.read());
    const lastEntries: Array<readonly [string, string]> = [];
    const byAsker = new Map<string, BotRequest[]>();

    const pushRequest = (fromId: string, request: BotRequest) => {
      let list = byAsker.get(fromId);

      if (!list) {
        list = [];
        byAsker.set(fromId, list);
      }

      list.push(request);
    };

    const perBot = await Promise.all(
      bots.map(async b => {
        let loaded: Promise<readonly CoreEvent[]> | undefined;
        const getEvents = () =>
          (loaded ??= Promise.resolve(this.deps.events(b.threadId)));

        const line = await this.lastLine(b.threadId, getEvents);
        const items =
          bots.length > 1 ? await this.targetRequests(b, getEvents) : [];

        return {bot: b, line, items};
      }),
    );

    for (const {bot: b, line, items} of perBot) {
      if (line) lastEntries.push([b.id, line]);

      if (bots.length <= 1) continue;

      const status = this.status.get(b.id);

      for (const item of items) {
        pushRequest(
          item.fromId,
          item.request.state === 'working' && status
            ? {...item.request, status}
            : item.request,
        );
      }

      for (const [i, m] of (this.deps.queued?.(b.threadId) ?? []).entries()) {
        if (m.intent?.kind !== 'bot' || m.intent.fromId === b.id) continue;
        pushRequest(m.intent.fromId, {
          id: `${b.id}:queued:${i}:${m.text.length}`,
          toId: b.id,
          toName: b.name,
          text: stripHandoff(m.text),
          state: 'queued',
        });
      }
    }

    const last = Object.fromEntries(lastEntries);
    const now = this.now();

    const requests = Object.fromEntries(
      bots.flatMap(b => {
        const list = currentRequests(byAsker.get(b.id) ?? [], now);

        return list.length > 0 ? [[b.id, list] as const] : [];
      }),
    );

    return {
      bots,
      ...(this.status.size > 0 && {status: Object.fromEntries(this.status)}),
      ...(Object.keys(last).length > 0 && {last}),
      ...(Object.keys(requests).length > 0 && {requests}),
    };
  }

  /** Incoming bot requests scanned from one bot's events, cached while its events version and name match. */
  private async targetRequests(
    bot: StoredBot,
    getEvents: () => Promise<readonly CoreEvent[]>,
  ): Promise<readonly TargetRequest[]> {
    const version = await this.deps.eventsVersion?.(bot.threadId);

    if (version !== undefined) {
      const kept = this.incomingRequests.get(bot.threadId);
      if (kept && kept.version === version && kept.name === bot.name)
        return kept.items;
    }

    const items = scanTargetRequests(bot, await getEvents());
    if (version !== undefined)
      this.incomingRequests.set(bot.threadId, {version, name: bot.name, items});

    return items;
  }

  /** The conversation's latest line: the first of its last answer, else the last message it got. */
  private async lastLine(
    threadId: string,
    getEvents: () => Promise<readonly CoreEvent[]> = () =>
      Promise.resolve(this.deps.events(threadId)),
  ): Promise<string | null> {
    const kept = this.lastLines.get(threadId);
    if (kept !== undefined) return kept;
    const events = await getEvents();
    const asked = events.findLast(
      e => e.type === 'turn.started' || e.type === 'turn.steered',
    );

    const line =
      answerSummary(runDigest(events).answer) ??
      (asked && 'text' in asked
        ? answerSummary(stripHandoff(asked.text))
        : null);

    this.lastLines.set(threadId, line);

    return line;
  }

  /**
   * Follows bots' conversations to say what each is doing: a turn starting gets a few words written for it, shown under
   * the bot's name until the turn ends.
   */
  onThreadEvent(threadId: string, event: CoreEvent): void {
    // A card coming or going moves a request between working and needing the user, in the asking bot's list.
    if (
      event.type === 'approval.request' ||
      event.type === 'approval.resolved'
    ) {
      if (this.ofThread(threadId)) {
        this.incomingRequests.delete(threadId);
        this.deps.changed();
      }

      return;
    }

    if (
      event.type !== 'turn.started' &&
      event.type !== 'turn.steered' &&
      event.type !== 'turn.finished'
    )
      return;
    const bot = this.ofThread(threadId);
    if (!bot) return;

    // A message in or an answer out changes the line the bot's row shows.
    this.lastLines.delete(threadId);
    this.incomingRequests.delete(threadId);
    this.describing.get(bot.id)?.abort();
    this.describing.delete(bot.id);

    // A message sent while the bot works joins its turn: the line is written again for everything the turn is now
    // about, and the old one stays up until the new one comes.
    if (event.type === 'turn.steered') {
      const asked = [
        ...(this.asked.get(bot.id) ?? []),
        stripHandoff(event.text),
      ];

      this.asked.set(bot.id, asked);
      this.deps.changed();
      this.describe(bot, asked);

      return;
    }

    this.status.delete(bot.id);
    this.asked.delete(bot.id);
    this.deps.changed();

    if (event.type === 'turn.finished' || !this.deps.describeWork) return;

    const asked = [stripHandoff(event.text)];
    this.asked.set(bot.id, asked);
    this.describe(bot, asked);
  }

  /** What the bot of this conversation is doing, as its status line says, while it works. */
  statusOf(threadId: string): string | undefined {
    const bot = this.ofThread(threadId);

    return bot && this.status.get(bot.id);
  }

  /** Writes the line under a working bot for the messages its turn is about. */
  private describe(bot: StoredBot, asked: readonly string[]): void {
    if (!this.deps.describeWork) return;
    const botId = bot.id;
    const abort = new AbortController();
    this.describing.set(botId, abort);
    const message =
      asked.length === 1
        ? asked[0]!
        : asked.map((m, i) => `Message ${i + 1}: ${m}`).join('\n\n');

    this.deps
      .describeWork(message, abort.signal, bot)
      .then(text => {
        if (abort.signal.aborted || !text) return;
        this.status.set(botId, text);
        this.deps.changed();
      })
      .catch(() => {})
      .finally(() => {
        if (this.describing.get(botId) === abort) this.describing.delete(botId);
      });
  }

  /** The bot whose conversation this is, if any. */
  ofThread(threadId: string): StoredBot | undefined {
    return this.find(b => b.threadId === threadId);
  }

  all(): readonly StoredBot[] {
    return this.read().bots;
  }

  /**
   * Sends a message the user didn't type into a bot's conversation, e.g. another bot's request or answer; it waits for
   * the turn running there, if any, and shows as unread.
   */
  deliver(threadId: string, message: OutgoingMessage): string | null {
    const queuedId = this.deps.post(threadId, message);
    this.deps.changed();

    return typeof queuedId === 'string' ? queuedId : null;
  }

  /**
   * A turn ended in some conversation: if it was a bot doing work another bot handed it, or a thread doing work a bot
   * handed it, the answer goes back to the bot that asked.
   */
  async onTurnFinished(threadId: string): Promise<void> {
    const bots = this.read().bots;
    const me = bots.find(b => b.threadId === threadId);

    const post = (to: string, message: OutgoingMessage) => {
      try {
        this.deliver(to, message);
      } catch (err) {
        console.error(
          `[bots] the answer from ${me?.name ?? `thread ${threadId}`} couldn't be sent back:`,
          err,
        );
      }
    };

    if (!me) return this.taskAnswer(threadId, bots, post);
    const reply = handoffReply(me, await this.deps.events(threadId), bots);
    if (reply) post(reply.threadId, reply.message);
  }

  /** Sends the answer of a thread a bot started, or sent a message to, back to that bot. */
  private async taskAnswer(
    threadId: string,
    bots: readonly StoredBot[],
    post: (threadId: string, message: OutgoingMessage) => void,
  ) {
    const task = this.deps.thread(threadId);
    if (!task) return;
    const events = await this.deps.events(threadId);
    const asker = taskAsker(events);
    const bot = asker && bots.find(b => b.id === asker);
    if (bot) taskReply({id: threadId, title: task.title}, events, bot, post);
  }

  /** The bot that lives in this project, if any. */
  ofWorkspace(workspaceId: string): StoredBot | undefined {
    return this.find(b => b.workspaceId === workspaceId);
  }

  save(id: string | null, input: BotInput): Bot {
    const now = this.now();
    const existing = this.read().bots;
    const old = id ? existing.find(b => b.id === id) : undefined;
    if (id && !old) throw new Error('Bot not found.');
    const ids = input.triggers?.flatMap(t => (t.id ? [t.id] : [])) ?? [];
    if (new Set(ids).size !== ids.length)
      throw new Error('Duplicate trigger ID.');
    const botId = old?.id ?? randomUUID();

    const nextParentId: string | undefined =
      input.parentId === undefined
        ? old?.parentId
        : (input.parentId ?? undefined);

    if (!old || nextParentId !== old.parentId) {
      validateBotParent(existing, botId, nextParentId, this.maxLevels());
    }

    // A new bot's place is made before it's saved, so a bot on file always has one.
    const place =
      old ?? this.deps.makePlace({id: botId, name: input.name, input});

    const routines: BotRoutine[] = input.routines.map(r => {
      const had = r.id ? old?.routines.find(x => x.id === r.id) : undefined;

      return {
        id: had?.id ?? randomUUID(),
        prompt: r.prompt,
        schedule: r.schedule,
        // A one-off routine whose time is already in the past has no future run, so it stays off.
        ...plannedRun(r.schedule, r.enabled, had, now),
        lastRunAt: had?.lastRunAt ?? null,
      };
    });

    const triggers: BotTrigger[] = (input.triggers ?? []).map(t => {
      const previous = t.id
        ? old?.triggers?.find(x => x.id === t.id)
        : undefined;

      // A new binding must never inherit another subscription's cursor, gathered work or receipts.
      const had =
        (previous?.when.source === 'mcp' || t.when.source === 'mcp') &&
        (!isDeepStrictEqual(previous?.when, t.when) ||
          (t.enabled && !previous?.enabled))
          ? undefined
          : previous;

      return {
        id: had?.id ?? randomUUID(),
        when: t.when,
        prompt: t.prompt,
        enabled: t.enabled,
        ...(t.gather && {gather: t.gather}),
        lastFiredAt: had?.lastFiredAt ?? null,
        fired: had?.fired ?? 0,
        // What it's gathering stays through an edit; turned off, it's let go. Gathering turned off fires it next tick.
        ...(had?.gathered && t.enabled && {gathered: had.gathered}),
      };
    });

    const {
      icon,
      face: chosenFace,
      shape: chosenShape,
      routines: _,
      triggers: ___,
      model: __,
      parentId: _parentId,
      workspaces,
      ...rest
    } = input;

    const face =
      chosenFace ??
      old?.face ??
      randomBotFace(this.read().bots.map(b => b.face));

    const shape = chosenShape ?? old?.shape;

    // An edit without one keeps its model; a new bot records the one its conversation started on.
    const model = input.model ?? place.model;
    const bot: StoredBot = {
      ...rest,
      ...((icon ?? place.icon) && {icon: icon ?? place.icon}),
      face,
      ...(shape && {shape}),
      ...(model && {model}),
      ...(nextParentId && {parentId: nextParentId}),
      // None listed means every workspace, so an empty list isn't kept.
      ...(workspaces?.length && {workspaces: [...new Set(workspaces)]}),
      id: botId,
      workspaceId: place.workspaceId,
      threadId: place.threadId,
      routines,
      ...(triggers.length > 0 && {triggers}),
      createdAt: old?.createdAt ?? now,
      updatedAt: now,
    };

    this.update(data => {
      data.bots = old
        ? data.bots.map(b => (b.id === old.id ? bot : b))
        : [...data.bots, bot];

      if (!old && data.order) data.order = [...data.order, bot.id];
    });

    if (old) this.deps.syncPlace(bot, old);

    if (old?.parentId !== bot.parentId) {
      const affected = affectedTeamThreadIds(
        this.read().bots,
        bot.id,
        old?.parentId,
        bot.parentId,
      ).filter(threadId => threadId !== bot.threadId);

      if (affected.length > 0) this.deps.invalidateThreads?.(affected);
    }

    this.deps.changed();

    return bot;
  }

  /** Updates a bot's policy when changed from its conversation's composer, without re-syncing its place. */
  setPolicy(botId: string, policy: ApprovalPolicy): boolean {
    let changed = false;
    this.update(data => {
      const bot = data.bots.find(b => b.id === botId);
      if (!bot || bot.policy === policy) return;
      bot.policy = policy;
      bot.updatedAt = this.now();
      changed = true;
    });

    if (changed) this.deps.changed();

    return changed;
  }

  /** Mutes or unmutes a bot's notifications without re-syncing its place. */
  setMuted(botId: string, muted: boolean): void {
    let changed = false;
    this.update(data => {
      const bot = data.bots.find(b => b.id === botId);
      if (!bot) throw new Error('Bot not found.');
      if (Boolean(bot.muted) === muted) return;
      if (muted) bot.muted = true;
      else delete bot.muted;
      bot.updatedAt = this.now();
      changed = true;
    });

    if (changed) this.deps.changed();
  }

  /** Adds standing answers given on one of the bot's approval cards to its own rules, newest first. */
  remember(botId: string, rules: readonly PermissionRule[]): void {
    if (!rules.length) return;
    const key = (r: PermissionRule) => JSON.stringify(r.match);
    this.update(data => {
      const bot = data.bots.find(b => b.id === botId);
      if (!bot) return;
      const fresh = new Set(rules.map(key));
      bot.rules = [
        ...rules,
        ...(bot.rules ?? []).filter(r => !fresh.has(key(r))),
      ].slice(0, MAX_BOT_RULES);

      bot.updatedAt = this.now();
    });

    this.deps.changed();
  }

  delete(id: string): void {
    const before = this.read().bots;
    const bot = before.find(b => b.id === id);
    if (!bot) return;
    const now = this.now();
    const affected = affectedTeamThreadIds(
      before,
      id,
      bot.parentId,
      undefined,
    ).filter(tid => tid !== bot.threadId);

    this.update(data => {
      data.bots = data.bots.filter(b => b.id !== id);

      // Direct reports move up one level; their own teams stay attached.
      for (const child of data.bots) {
        if (child.parentId !== id) continue;
        if (bot.parentId) child.parentId = bot.parentId;
        else delete child.parentId;
        child.updatedAt = now;
        affected.push(child.threadId);
      }

      if (data.order) data.order = data.order.filter(x => x !== id);
    });

    this.describing.get(id)?.abort();
    this.describing.delete(id);
    this.status.delete(id);
    this.asked.delete(id);
    this.lastLines.delete(bot.threadId);
    this.incomingRequests.delete(bot.threadId);
    this.deps.removePlace(bot);
    if (affected.length) this.deps.invalidateThreads?.(affected);
    this.deps.changed();
  }

  /**
   * Moves the bot to `index` in the flat list (when `parentId` is omitted), or atomically moves it under `parentId`
   * (`null` for top-level) and positions it at sibling index `index`.
   */
  move(id: string, index: number, parentId?: string | null): void {
    const data = this.read();
    const bot = data.bots.find(b => b.id === id);
    if (!bot) throw new Error('Bot not found.');

    const oldParentId = bot.parentId;
    const nextParentId =
      parentId === undefined ? oldParentId : (parentId ?? undefined);

    if (oldParentId !== nextParentId) {
      validateBotParent(data.bots, id, nextParentId, this.maxLevels());
    }

    const ordered = orderedBots(data);
    const siblings =
      parentId === undefined
        ? ordered
        : ordered.filter(b => b.parentId === nextParentId);

    const from = siblings.indexOf(bot);
    const peers = siblings.filter(b => b !== bot);
    const to = Math.max(0, Math.min(peers.length, index));
    if (from === to) return;

    // Insert before the target sibling, or just after the last one when appending.
    const rest = ordered.filter(b => b !== bot);
    const target = peers[to];
    const last = peers.at(-1);
    let position = rest.length;
    if (target) position = rest.indexOf(target);
    else if (last) position = rest.indexOf(last) + 1;

    rest.splice(position, 0, bot);
    this.update(next => {
      next.order = rest.map(b => b.id);
      if (oldParentId === nextParentId) return;
      const moved = next.bots.find(b => b.id === id);
      if (!moved) throw new Error('Bot not found.');
      if (nextParentId) moved.parentId = nextParentId;
      else delete moved.parentId;
      moved.updatedAt = this.now();
    });

    if (oldParentId !== nextParentId) {
      const affected = affectedTeamThreadIds(
        this.read().bots,
        id,
        oldParentId,
        nextParentId,
      );

      if (affected.length > 0) this.deps.invalidateThreads?.(affected);
    }

    this.deps.changed();
  }

  /** Sends a routine now, whatever its schedule; a one-off is then done. */
  runRoutine(botId: string, routineId: string): void {
    const bot = this.read().bots.find(b => b.id === botId);
    const routine = bot?.routines.find(r => r.id === routineId);
    if (!bot || !routine) throw new Error('Routine not found.');
    if (this.deps.busy(bot.threadId))
      throw new Error(`${bot.name} is busy. Try again when it's done.`);
    this.deps.send(bot.threadId, routineMessage(routine));
    this.update(data => {
      const b = data.bots.find(x => x.id === botId);
      const r = b?.routines.find(x => x.id === routineId);
      if (!b || !r) return;
      if (advanceAfterRun(r, this.now()) === 'remove')
        b.routines = b.routines.filter(x => x !== r);
    });

    this.deps.changed();
  }

  /**
   * Posts a trigger's message for what happened, unless the bot already has `MAX_WAITING_TRIGGERS` waiting. Returns
   * whether it went.
   */
  private postTrigger(
    bot: StoredBot,
    trigger: BotTrigger,
    events: readonly TriggerEvent[],
    dropped = 0,
  ): boolean {
    const waiting = (this.deps.queued?.(bot.threadId) ?? []).filter(
      m => m.intent?.kind === 'trigger',
    ).length;

    const what = triggerSummary(events, dropped);

    if (waiting >= MAX_WAITING_TRIGGERS) {
      console.warn(
        `[bots] ${bot.name} has ${waiting} triggers waiting; dropped one for ${what}`,
      );

      return false;
    }

    try {
      const queueNote = this.queuedNoticeForTrigger(bot, events);
      this.deps.post(
        bot.threadId,
        triggerMessage(trigger, events, dropped, queueNote),
      );

      this.deps.onTriggerFired?.(trigger);

      return true;
    } catch (err) {
      console.error(`[bots] ${bot.name}'s trigger failed to fire:`, err);

      return false;
    }
  }

  /**
   * Something happened that triggers may wait for: every bot with an enabled trigger it matches gets the trigger's
   * message, after the turn it's on if it's busy, so no event is lost to a long turn. A trigger that gathers keeps the
   * event instead, and `tick` sends what it gathered as one message when its window closes. A bot is never triggered by
   * its own conversation, nor by a thread it handed work to (that answer comes back to it anyway).
   */
  async onTrigger(event: TriggerEvent): Promise<void> {
    return this.handleTrigger(event);
  }

  private async handleTrigger(event: TriggerEvent): Promise<void> {
    const bots = this.read().bots;
    // Who handed the thread its work, read once and only when some trigger matches.
    let asker: {id: string | undefined} | undefined;
    const askerOf = async () =>
      (asker ??= {
        id: event.threadId
          ? taskAsker(await this.deps.events(event.threadId))
          : undefined,
      }).id;

    const fired: {botId: string; triggerId: string}[] = [];
    const gathered: {botId: string; triggerId: string}[] = [];

    for (const bot of bots) {
      const matched = (bot.triggers ?? []).filter(
        t => t.enabled && triggerMatches(t.when, event),
      );

      if (!matched.length) continue;
      if (this.deps.allowTrigger && !this.deps.allowTrigger(bot, event))
        continue;
      if (event.threadId === bot.threadId || (await askerOf()) === bot.id)
        continue;

      for (const trigger of matched) {
        const ids = {botId: bot.id, triggerId: trigger.id};
        if (trigger.gather) gathered.push(ids);
        else if (this.postTrigger(bot, trigger, [event])) fired.push(ids);
      }
    }

    if (!fired.length && !gathered.length) return;
    const find = (f: {botId: string; triggerId: string}, data: BotsFile) =>
      data.bots
        .find(b => b.id === f.botId)
        ?.triggers?.find(x => x.id === f.triggerId);

    this.update(data => {
      for (const f of fired) {
        const t = find(f, data);
        if (!t) continue;
        t.lastFiredAt = event.at;
        t.fired = (t.fired ?? 0) + 1;
      }

      for (const f of gathered) {
        const t = find(f, data);
        if (!t) continue;
        t.gathered ??= {since: event.at, events: []};
        if (t.gathered.events.length < MAX_GATHERED)
          t.gathered.events.push(event);
        else t.gathered.dropped = (t.gathered.dropped ?? 0) + 1;
      }
    });

    this.deps.changed();
  }

  /**
   * Sends what each gathering trigger gathered once its window has closed, as one message. Claimed in the file before
   * it's sent, like a routine, so another copy of the app doesn't send it too.
   */
  private sendGathered(now: number): boolean {
    let sent = false;

    for (const bot of this.read().bots)
      for (const trigger of bot.triggers ?? []) {
        const g = trigger.gathered;
        if (!g || (trigger.gather && g.since + trigger.gather * 60_000 > now))
          continue;

        const claimed = this.update(data => {
          const t = data.bots
            .find(b => b.id === bot.id)
            ?.triggers?.find(x => x.id === trigger.id);

          if (!t?.gathered || t.gathered.since !== g.since) return undefined;
          const taken = t.gathered;
          delete t.gathered;
          if (!t.enabled || !taken.events.length) return undefined;
          t.lastFiredAt = now;
          t.fired = (t.fired ?? 0) + 1;

          return taken;
        });

        sent = true;
        if (claimed)
          this.postTrigger(bot, trigger, claimed.events, claimed.dropped);
      }

    return sent;
  }

  /**
   * Builds a short note for a trigger message when any referenced thread already has queued bot messages
   * (either from this bot's previous runs or from other listening bots), so the bot can update/remove its own
   * instead of stacking duplicates, or avoid conflicting with another bot.
   */
  private queuedNoticeForTrigger(
    bot: StoredBot,
    events: readonly TriggerEvent[],
  ): string | undefined {
    if (!this.deps.threadBotQueue) return undefined;
    const seen = new Set<string>();
    const sections: string[] = [];

    for (const event of events) {
      const tid = event.threadId;
      if (!tid || seen.has(tid)) continue;
      seen.add(tid);
      const q = this.deps.threadBotQueue(tid);
      if (!q.messages.length) continue;
      const title = this.deps.thread(tid)?.title ?? tid;
      const status = q.paused ? `paused: ${q.reason ?? 'working'}` : 'active';
      const lines = q.messages.map(m =>
        formatQueuedBotItem(m, bot.id, {
          mineLabel: ' (yours - already queued from a previous run)',
          indent: '',
        }),
      );

      sections.push(
        `Already queued on "${title}" (thread ${tid}, ${status}):\n${lines.join('\n')}`,
      );
    }

    if (!sections.length) return undefined;

    return [
      'Note on already-queued bot messages (consider these before sending another message; use werk_threads queue_update / queue_remove to edit or drop your own, or coordinate with other bots):',
      ...sections,
    ].join('\n');
  }

  /**
   * Sends every routine that's due. One whose bot is busy waits for a later tick rather than being skipped, so a long
   * conversation doesn't lose the morning brief; one due while the app was closed runs once when it opens.
   */
  tick(): void {
    if (this.ticking) return;
    this.ticking = true;

    try {
      const now = this.now();
      let sent = false;

      for (const bot of this.read().bots) {
        const ordered = [...bot.routines].sort(
          (a, b) =>
            (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) -
            (b.nextRunAt ?? Number.MAX_SAFE_INTEGER),
        );

        for (const routine of ordered) {
          if (
            !isDue(routine, now) ||
            this.deps.busy(bot.threadId) ||
            this.deps.contextFull?.(bot.threadId)
          )
            continue;

          // Claimed before it's sent, so another copy of the app reading the file next sees it isn't due any more.
          const claimed = this.update(data => {
            const b = data.bots.find(x => x.id === bot.id);
            const r = b?.routines.find(x => x.id === routine.id);

            if (!b || !r || !isDue(r, now)) return false;

            // One-off routines are removed once claimed so they don't linger or re-fire.
            if (advanceAfterRun(r, now) === 'remove')
              b.routines = b.routines.filter(x => x.id !== routine.id);

            return true;
          });

          if (!claimed) continue;
          sent = true;

          try {
            this.deps.send(bot.threadId, routineMessage(routine));
          } catch (err) {
            console.error(`[bots] ${bot.name}'s routine failed to run:`, err);
          }

          // One routine per bot per tick; any other due routine stays unclaimed until the bot is idle again.
          break;
        }
      }

      if (this.sendGathered(now)) sent = true;
      if (sent) this.deps.changed();
    } finally {
      this.ticking = false;
    }
  }
}

function triggerMessage(
  trigger: BotTrigger,
  events: readonly TriggerEvent[],
  dropped = 0,
  queueNote?: string,
): OutgoingMessage {
  const base = triggerText(trigger.prompt, events, dropped);

  return {
    text: queueNote ? `${base}\n\n${queueNote}` : base,
    attachments: [],
    intent: {
      kind: 'trigger',
      triggerId: trigger.id,
      event: events[0]!.type,
      summary: triggerSummary(events, dropped).slice(0, 500),
    },
  };
}

function routineMessage(routine: BotRoutine): OutgoingMessage {
  return {
    text: routine.prompt,
    attachments: [],
    intent: {kind: 'routine', routineId: routine.id},
  };
}
