import {type ExtraTools, fail, ok, toolFromDef} from '@n8n-werk/core';
import type {
  CoreEvent,
  MessageIntent,
  PendingAction,
  TurnStatus,
} from '@n8n-werk/protocol';
import {
  type BotRequest,
  type BotRequestState,
  MESSAGE_BOT,
  handoffText,
  replyText,
  stripHandoff,
  taskReplyText,
} from '@n8n-werk/protocol/host-api/bots';
import {runDigest} from '@n8n-werk/protocol/host-api/run-digest';
import {z} from 'zod';

import type {OutgoingMessage} from '../threads/message-queue';
import {reportBack, workStart} from '../threads/report-back';
import {teamReports} from './bot-team';
import type {StoredBot} from './bots';

/** How many bots one request may pass through, the first sender included. A→B→C→D→E→F is fine; a seventh is refused. */
export const MAX_CHAIN = 6;
/** Handoffs one turn may make, so a bot can't fan work out without end. */
export const MAX_PER_TURN = 16;
/** Answers one request may come back with, so two bots can't trade messages without end. */
export const MAX_ROUNDS = 4;

export interface HandoffDeps {
  /** The bot whose conversation this is. */
  self(): StoredBot | undefined;
  bots(): readonly StoredBot[];
  events(threadId: string): readonly CoreEvent[];
  /** Sends the message as the conversation's next turn: at once when it's idle, after its current turn when not. */
  send(threadId: string, message: OutgoingMessage): void;
  /** Messages waiting to go into a conversation once its current turn ends. */
  queued?(threadId: string): readonly OutgoingMessage[];
  onHandoff?(kind: 'handoff' | 'handoff_reply'): void;
  now?(): number;
}

const Input = z.object({
  bot: z
    .string()
    .min(1)
    .max(200)
    .describe("The other bot's name, as the note listing the bots gives it"),
  message: z
    .string()
    .min(1)
    .max(8000)
    .describe(
      'What you need from it, complete on its own: it sees this message, not your conversation.',
    ),
  answering: z
    .boolean()
    .optional()
    .describe(
      'True when this passes on the result of work that bot asked you for in an earlier turn (e.g. a thread you started for it reported back). It arrives as your answer to its request, not a new request.',
    ),
});

type Handoff = Extract<MessageIntent, {kind: 'bot' | 'bot-reply'}>;

/** The handoff or answer that started the current turn, if one did. */
function startedBy(events: readonly CoreEvent[]): Handoff | undefined {
  const intent = workStart(events)?.intent;

  return intent?.kind === 'bot' || intent?.kind === 'bot-reply'
    ? intent
    : undefined;
}

/** The latest request `fromId` handed this conversation, as it arrived. */
function lastRequestFrom(
  events: readonly CoreEvent[],
  fromId: string,
): Extract<Handoff, {kind: 'bot'}> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (
      e?.type === 'turn.started' &&
      e.intent?.kind === 'bot' &&
      e.intent.fromId === fromId
    )
      return e.intent;
  }

  return undefined;
}

/**
 * Accepted `message_bot` calls in the current turn, read from completed `tool.finished` events with `ok: true`.
 * Counting `tool.started` instead double-counts calls (streaming emits `tool.started` on `tool-input-start` before
 * `ToolRunner` emits it again with input), pre-counts unexecuted parallel calls in the same step, and penalizes
 * failed/rejected calls.
 */
function handoffsThisTurn(events: readonly CoreEvent[]): number {
  const start = events.findLastIndex(e => e.type === 'turn.started');
  const turn = start < 0 ? events : events.slice(start);
  const started = new Set<string>();
  const accepted = new Set<string>();

  for (const e of turn) {
    if (e.type === 'tool.started' && e.tool === MESSAGE_BOT) {
      started.add(e.callId);
    } else if (e.type === 'tool.finished' && e.ok && started.has(e.callId)) {
      accepted.add(e.callId);
    }
  }

  return accepted.size;
}

type TurnStartedEvent = Extract<CoreEvent, {type: 'turn.started'}>;

function sameTurn(
  a: TurnStartedEvent | undefined,
  b: TurnStartedEvent | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.seq !== undefined && b.seq !== undefined) return a.seq === b.seq;
  if (a.at !== undefined && b.at !== undefined) return a.at === b.at;

  return false;
}

/** How another bot relates to `me` in the team hierarchy, if at all. */
function peerRole(
  b: StoredBot,
  me: StoredBot | undefined,
  lead: StoredBot | undefined,
): string | undefined {
  if (!me) return undefined;
  if (me.parentId && b.id === me.parentId) return 'your manager';
  if (lead === me) return 'reports to you';
  if (lead) return `reports to ${lead.name}`;

  if (me.parentId && b.parentId === me.parentId) return 'teammate';

  return undefined;
}

/** A bot as the others are told of it: its name, team relation if any, and the first line of its job. */
function describeBot(b: StoredBot, me?: StoredBot, lead?: StoredBot): string {
  const job = b.job.split('\n')[0]!.slice(0, 120);
  const role = peerRole(b, me, lead);

  return role ? `${b.name} [${role}] (${job})` : `${b.name} (${job})`;
}

/** The other bots, as the bots note lists them; undefined when nothing needs saying. */
export function botsNote(
  others: readonly StoredBot[],
  last: string | undefined,
  me?: StoredBot,
): {key: string; text: string} | undefined {
  const leads = new Map<string, StoredBot>();

  if (me) {
    for (const {manager, reports} of teamReports(me, others)) {
      for (const report of reports) leads.set(report.id, manager);
    }
  }

  const described = others.map(b => describeBot(b, me, leads.get(b.id)));
  const key = JSON.stringify(
    others.map((b, i) => [b.id, b.parentId ?? null, described[i]]),
  );

  // Nothing to say while there never were other bots; said again only when the bots change.
  if (key === last || (others.length === 0 && last === undefined))
    return undefined;

  return {
    key,
    text: others.length
      ? `The other bots you can hand work to with message_bot: ${described.join('; ')}.`
      : 'There are no other bots now, so message_bot has no one to ask.',
  };
}

/** The other bot `name` names, by name (any case) or id. */
function findBot(
  others: readonly StoredBot[],
  name: string,
): StoredBot | undefined {
  const want = name.trim().toLowerCase();

  return (
    others.find(b => b.name.trim().toLowerCase() === want) ??
    others.find(b => b.id === name.trim())
  );
}

/**
 * Lets a bot hand work to another: the message goes into the other bot's conversation, marked as from this one, and
 * this one carries on. The answer comes back later as a message of its own (see `handoffReply`), so the sender never
 * sits blocked while the other works or waits on the user. A request can't come back to a bot already working on it,
 * passes through at most `MAX_CHAIN` bots, and comes back at most `MAX_ROUNDS` times.
 *
 * Every bot's conversation has the tool, even with no other bot yet: the bots are looked up when it's called and listed
 * in a note refreshed each step, so a bot made mid-turn (with werk_bots) can be handed work in the same turn.
 */
export function botHandoffTools(deps: HandoffDeps): ExtraTools {
  if (!deps.self()) return {tools: {}};

  // Tracks accepted handoffs atomically within the current turn so parallel calls in one step can't race past
  // `MAX_PER_TURN` before `tool.finished` is emitted, while resetting cleanly on every new `turn.started`.
  let lastTurnIndex = -1;
  let lastTurnEvent: TurnStartedEvent | undefined;
  let usedInTurn = 0;

  const usedThisTurn = (events: readonly CoreEvent[]): number => {
    const start = events.findLastIndex(e => e.type === 'turn.started');
    const raw = start >= 0 ? events[start] : undefined;
    const turnEvent = raw?.type === 'turn.started' ? raw : undefined;

    if (start !== lastTurnIndex || !sameTurn(turnEvent, lastTurnEvent)) {
      lastTurnIndex = start;
      lastTurnEvent = turnEvent;
      usedInTurn = 0;
    }

    return Math.max(handoffsThisTurn(events), usedInTurn);
  };

  return {
    // A request stuck on the user's go-ahead in the other bot's chat is invisible from here; the bot is told at each
    // turn, so "and?" gets "Chief of Staff is waiting on you" rather than "no answer yet".
    notes: [
      // Which bots there are, kept out of the tool's description so one made mid-turn is known from the next step.
      {
        id: 'bot-roster',
        at: ['turn', 'step'],
        withContext: true,
        check({last}) {
          const me = deps.self();
          if (!me) return undefined;

          return botsNote(
            deps.bots().filter(b => b.id !== me.id),
            last,
            me,
          );
        },
      },
      {
        id: 'bot-open-requests',
        at: ['turn'],
        check({last}) {
          const me = deps.self();
          if (!me) return undefined;
          const requests = currentRequests(
            botRequests(me, deps.bots(), {
              events: deps.events,
              ...(deps.queued && {queued: deps.queued}),
            }),
            deps.now?.() ?? Date.now(),
          );

          const text = openRequestsNote(requests);
          // Told again only when something changed: a new request, one now waiting on a different card, or one ended.
          // Not on the live status line, which changes as the other bot works.
          const key = JSON.stringify(
            requests.map(({id, state, waitingFor}) => ({
              id,
              state,
              waitingFor,
            })),
          );

          if (!text || key === last) return undefined;

          return {key, text};
        },
      },
      // A refused card is easy to misread from here ("I didn't refuse anything"): the bot is told, as fact, what the
      // user said no to while the answer it's reading was being worked on.
      {
        id: 'bot-refusals',
        at: ['turn'],
        check({last}) {
          const me = deps.self();
          if (!me) return undefined;
          const refused = refusedForAnswer(me, deps.bots(), deps.events);
          if (!refused) return undefined;
          const key = JSON.stringify(refused);
          if (key === last) return undefined;

          return {key, text: refusalsNote(refused)};
        },
      },
    ],
    tools: {
      [MESSAGE_BOT]: toolFromDef({
        description: `Hand work to another of the user's bots. Use it when the work belongs to that bot's job. It works in its own conversation, with its own apps and rules, and may ask the user before it acts. You don't wait: its answer arrives later as a new message in this conversation, starting "[Answer from <name>]". Write the message as the request itself: the other bot sees who it's from, so don't introduce yourself. After asking, tell the user in a few words who you asked and end your turn; don't guess the answer. To pass on results of work another bot asked you for in an earlier turn, set answering: true, so it gets them as your answer rather than a new request. A note in the conversation lists the other bots; a bot you just made with werk_bots can be asked straight away.`,
        schema: Input,
        async run(input) {
          const me = deps.self();
          if (!me) return fail('This conversation is no longer a bot.');
          const others = deps.bots().filter(b => b.id !== me.id);
          if (others.length === 0)
            return fail(
              `There are no other bots yet, so there's no one to hand this to. Do the work yourself, or, if it needs a bot of its own, make one with werk_bots first and then ask it.`,
            );
          const target = findBot(others, input.bot);

          if (!target)
            return fail(
              `There's no other bot called ${input.bot}. The bots: ${others.map(b => b.name).join(', ')}.`,
            );

          const mine = deps.events(me.threadId);
          const by = startedBy(mine);

          // An answer, late, to what the other bot asked earlier: it goes back as an answer, as if the turn it asked in
          // had ended with it, so that bot picks its work back up instead of taking it as a new request to answer. Said
          // outright with `answering`, or plain from the turn: work came back (a thread it started reported, another bot
          // answered) and this goes to a bot that had asked it, which is reporting back, whatever the bot remembered to say.
          const start = workStart(mine)?.intent;
          const reportingBack =
            (start?.kind === 'task-reply' ||
              (start?.kind === 'bot-reply' && start.fromId !== target.id)) &&
            lastRequestFrom(mine, target.id) !== undefined;

          if (input.answering || reportingBack) {
            if (by?.kind === 'bot' && by.fromId === target.id)
              return fail(
                `${target.name} asked you in this turn: your last message goes back to it on its own. End your turn with the answer instead.`,
              );
            const request = lastRequestFrom(mine, target.id);
            if (!request)
              return fail(
                `${target.name} never asked you anything, so there's nothing to answer. Leave answering out to ask it.`,
              );
            const used = usedThisTurn(mine);
            if (used >= MAX_PER_TURN)
              return fail(
                `You've messaged other bots ${MAX_PER_TURN} times this turn. Carry on with what you have.`,
              );

            deps.send(target.threadId, {
              text: replyText(me.name, input.message),
              attachments: [],
              intent: {
                kind: 'bot-reply',
                fromId: me.id,
                fromName: me.name,
                chain: request.chain.slice(0, -1),
                round: (request.round ?? 0) + 1,
              },
            });

            usedInTurn = used + 1;
            deps.onHandoff?.('handoff_reply');

            return ok(
              `Sent to ${target.name} as your answer to what it asked. Tell the user in a few words.`,
              `Answered ${target.name}`,
            );
          }

          const round = by?.round ?? 0;
          const chain = [...(by?.chain ?? []), me.id];
          if (chain.includes(target.id))
            return fail(
              `${target.name} is already working on this request; it asked you. Answer it instead of asking it back.`,
            );
          if (chain.length >= MAX_CHAIN)
            return fail(
              `This request already went through ${chain.length} bots. Finish it yourself or tell the user what's missing.`,
            );
          if (round >= MAX_ROUNDS)
            return fail(
              `You and the other bots have gone back and forth ${round} times on this. Finish with what you have, or tell the user what's missing.`,
            );
          const used = usedThisTurn(mine);
          if (used >= MAX_PER_TURN)
            return fail(
              `You've handed off ${MAX_PER_TURN} times this turn. Carry on with what you have.`,
            );

          deps.send(target.threadId, {
            text: handoffText(me.name, input.message),
            attachments: [],
            intent: {
              kind: 'bot',
              fromId: me.id,
              fromName: me.name,
              chain,
              ...(round > 0 && {round}),
            },
          });

          usedInTurn = used + 1;
          deps.onHandoff?.('handoff');

          return ok(
            `Sent to ${target.name}. Its answer arrives as a new message in this conversation when it's done; end your turn now.`,
            `Asked ${target.name}`,
          );
        },
      }),
    },
  };
}

/** What an approval card asks the user, in a few words, for a bot telling the user what another bot is stuck on. */
export function cardAsks(action: PendingAction): string {
  switch (action.kind) {
    case 'exec':
      return action.summary ?? `run \`${action.command.slice(0, 120)}\``;
    case 'mcp':
      return action.summary ?? `use ${action.server}: ${action.tool}`;
    case 'write':
      return `write ${action.path}`;
    case 'external':
      return `reach ${action.path}`;
    case 'question':
      return `answer "${action.questions[0]!.prompt.slice(0, 200)}"`;
    case 'app':
      return 'change Boxy’s setup';
  }
}

/** How a request's last turn ending leaves it: answered, stopped by the user or a restart, or failed. */
function endedState(status: TurnStatus): BotRequestState {
  if (status === 'completed') return 'done';
  if (status === 'cancelled' || status === 'interrupted') return 'stopped';

  return 'failed';
}

/** How long a request that ended without an answer stays listed: the user may still want to know it didn't happen. */
export const ENDED_FOR_MS = 24 * 60 * 60 * 1000;

const OPEN_STATES: ReadonlySet<BotRequestState> = new Set([
  'queued',
  'working',
  'needs-you',
]);

export const isOpenRequest = (r: Pick<BotRequest, 'state'>) =>
  OPEN_STATES.has(r.state);

export interface RequestSources {
  events(threadId: string): readonly CoreEvent[];
  /** Messages waiting to go into a conversation once its current turn ends. */
  queued?(threadId: string): readonly OutgoingMessage[];
  /** What a bot is doing now, in a few words, while it works. */
  status?(botId: string): string | undefined;
  now?(): number;
}

export interface TargetRequest {
  fromId: string;
  request: BotRequest;
}

/**
 * Every bot-handed request recorded in one target bot's conversation events, without its live status line or queued
 * follow-ups. Scanned once per target bot so `Bots.view()` doesn't reread every bot's conversation for every other bot.
 */
export function scanTargetRequests(
  target: StoredBot,
  events: readonly CoreEvent[],
): TargetRequest[] {
  const out: TargetRequest[] = [];
  // Where each piece of work starts: a turn that isn't picking up one cut off before it.
  const starts = events.flatMap((e, i) =>
    e.type === 'turn.started' && e.intent?.kind !== 'resume' ? [i] : [],
  );

  starts.forEach((s, n) => {
    const start = events[s];
    if (start?.type !== 'turn.started' || start.intent?.kind !== 'bot') return;
    const fromId = start.intent.fromId;
    if (fromId === target.id) return;
    const latest = n === starts.length - 1;
    const work = events.slice(s, starts[n + 1] ?? events.length);
    // Its last turn decides: one cut off by a restart is followed by the turn resuming it.
    const since = work.slice(
      work.findLastIndex(e => e.type === 'turn.started') + 1,
    );

    const finished = since.findLast(e => e.type === 'turn.finished');
    const base = {
      id: `${target.id}:${start.seq}`,
      toId: target.id,
      toName: target.name,
      text: stripHandoff(start.text ?? ''),
      ...(start.at !== undefined && {at: start.at}),
    };

    if (finished?.type === 'turn.finished') {
      out.push({
        fromId,
        request: {...base, state: endedState(finished.status)},
      });

      return;
    }

    // Never finished, and other work started after it: it was cut off and not picked up.
    if (!latest) {
      out.push({fromId, request: {...base, state: 'stopped'}});

      return;
    }

    const resolved = new Set(
      since.flatMap(e => (e.type === 'approval.resolved' ? [e.requestId] : [])),
    );

    const card = since.findLast(
      e => e.type === 'approval.request' && !resolved.has(e.requestId),
    );

    out.push({
      fromId,
      request:
        card?.type === 'approval.request'
          ? {...base, state: 'needs-you', waitingFor: cardAsks(card.action)}
          : {...base, state: 'working'},
    });
  });

  return out;
}

/**
 * Every request this bot handed other bots, and where each stands there, read from their conversations and queues: not
 * from what any bot said. One is open while it waits in the queue, runs, or waits on a card; it's `done` once the other
 * bot answered, `stopped` when the user stopped it there (or the app closed on it) and `failed` when it ended without an
 * answer. Oldest first.
 */
export function botRequests(
  me: StoredBot,
  bots: readonly StoredBot[],
  src: RequestSources,
): BotRequest[] {
  const out: BotRequest[] = [];

  for (const b of bots) {
    if (b.id === me.id) continue;
    const status = src.status?.(b.id);

    for (const item of scanTargetRequests(b, src.events(b.threadId))) {
      if (item.fromId !== me.id) continue;
      out.push(
        item.request.state === 'working' && status
          ? {...item.request, status}
          : item.request,
      );
    }

    for (const [i, m] of (src.queued?.(b.threadId) ?? []).entries()) {
      if (m.intent?.kind !== 'bot' || m.intent.fromId !== me.id) continue;
      out.push({
        id: `${b.id}:queued:${i}:${m.text.length}`,
        toId: b.id,
        toName: b.name,
        text: stripHandoff(m.text),
        state: 'queued',
      });
    }
  }

  return out;
}

/**
 * The requests worth showing and telling the bot about: the open ones, and the ones that ended without an answer in the
 * last `ENDED_FOR_MS`. Answered ones are left out: the answer is in the conversation.
 */
export function currentRequests(
  all: readonly BotRequest[],
  now: number,
): BotRequest[] {
  return all.filter(
    r =>
      isOpenRequest(r) ||
      (r.state !== 'done' && r.at !== undefined && now - r.at < ENDED_FOR_MS),
  );
}

/**
 * The note a bot's turn gets while requests it handed other bots are open or ended without an answer, so it can say
 * where they're stuck, and knows that one the user stopped will never answer.
 */
export function openRequestsNote(
  requests: readonly BotRequest[],
): string | undefined {
  const open = requests.filter(isOpenRequest);
  const stopped = requests.filter(r => r.state === 'stopped');
  if (open.length === 0 && stopped.length === 0) return undefined;
  const what = (r: BotRequest) =>
    `("${r.text.replace(/\s+/g, ' ').trim().slice(0, 80)}")`;

  return [
    ...(open.length
      ? [
          "Requests you handed other bots, with no answer yet (their answers still arrive as messages here; don't ask again):",
          ...open.map(r => {
            if (r.state === 'needs-you')
              return `- ${r.toName} ${what(r)} is waiting on the user's go-ahead, to ${r.waitingFor}. It can't go on until the user answers, in ${r.toName}'s chat or on the card at the foot of yours; if the user asks how it's going, say that plainly.`;
            if (r.state === 'queued')
              return `- ${r.toName} ${what(r)} hasn't started it yet: it's finishing other work first.`;

            return `- ${r.toName} ${what(r)} is still working on it.`;
          }),
        ]
      : []),
    ...(stopped.length
      ? [
          "Requests that were stopped before they were answered, so no answer will come (the user stopped them, or the app closed on them). Don't ask again unless the user asks; if it matters to what you're doing, say in a sentence that it wasn't done:",
          ...stopped.map(r => `- ${r.toName} ${what(r)}`),
        ]
      : []),
  ].join('\n');
}

export interface Refusals {
  /** The bot whose answer this turn reads. */
  name: string;
  /** What each card the user said no to asked, while it worked on the request. */
  asks: string[];
}

/**
 * When this turn reads another bot's answer, the cards the user refused there while it worked on the request: on either
 * chat, the user's own answer. Undefined when the turn isn't an answer or nothing was refused.
 */
export function refusedForAnswer(
  me: StoredBot,
  bots: readonly StoredBot[],
  events: (threadId: string) => readonly CoreEvent[],
): Refusals | undefined {
  const by = startedBy(events(me.threadId));
  if (by?.kind !== 'bot-reply') return undefined;
  const from = bots.find(b => b.id === by.fromId);
  if (!from) return undefined;

  const ev = events(from.threadId);
  // The work that answered: from the latest request this bot made there, resumptions included.
  const start = ev.findLastIndex(
    e =>
      e.type === 'turn.started' &&
      e.intent?.kind === 'bot' &&
      e.intent.fromId === me.id,
  );

  if (start < 0) return undefined;
  const work = ev.slice(start);

  const refused = new Set(
    work.flatMap(e =>
      e.type === 'approval.resolved' && !e.approved ? [e.requestId] : [],
    ),
  );

  const asks = work.flatMap(e =>
    e.type === 'approval.request' && refused.has(e.requestId)
      ? [cardAsks(e.action)]
      : [],
  );

  return asks.length ? {name: from.name, asks: [...new Set(asks)]} : undefined;
}

/** The note for a turn reading an answer whose work the user refused part of. */
export function refusalsNote(r: Refusals): string {
  return `While ${r.name} worked on your request, the user said no to its asking to ${r.asks.join('; ')}. The user did this themselves, on the card in ${r.name}'s chat or at the foot of yours. Tell the user in a sentence what wasn't done because of it, without guessing who refused or offering to ask again; don't ask ${r.name} to try again unless the user asks.`;
}

/**
 * When a bot finishes work another bot handed it, the answer to send back into the sender's conversation, as a new
 * message there. Null when the turn wasn't a handoff, the sender is gone, or the user stopped it.
 */
export function handoffReply(
  me: StoredBot,
  events: readonly CoreEvent[],
  bots: readonly StoredBot[],
): {threadId: string; message: OutgoingMessage} | null {
  const intent = workStart(events)?.intent;
  if (intent?.kind !== 'bot') return null;
  const sender = bots.find(b => b.id === intent.fromId);
  if (!sender || sender.id === me.id) return null;

  const digest = runDigest(events);
  // Stopped by the user, who chose not to have it answered; or cut off by the app closing, to be picked up later.
  if (
    digest.status === null ||
    digest.status === 'cancelled' ||
    digest.status === 'interrupted'
  )
    return null;
  const failed = digest.status !== 'completed';
  const body = failed
    ? `I couldn't finish this${digest.error ? `: ${digest.error}` : '.'}`
    : withoutAddress(digest.answer ?? '', sender.name) || '(no answer)';

  return {
    threadId: sender.threadId,
    message: {
      text: replyText(me.name, body),
      attachments: [],
      intent: {
        kind: 'bot-reply',
        fromId: me.id,
        fromName: me.name,
        // The sender's place in the request, as it was when it asked.
        chain: intent.chain.slice(0, -1),
        round: (intent.round ?? 0) + 1,
        ...(failed && {failed: true}),
      },
    },
  };
}

/**
 * An answer without the bot's name it opens with ("Mira, I haven't…" → "I haven't…"): the chat already shows who it's
 * for, and models address the asker however often they're told not to.
 */
export function withoutAddress(text: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rest = text.replace(
    new RegExp(`^\\s*${escaped}\\s*[,:—–-]\\s*`, 'i'),
    '',
  );

  if (rest === text) return text;

  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/** The bot that handed this thread its current piece of work, whether it started the thread or messaged one there. */
export function taskAsker(events: readonly CoreEvent[]): string | undefined {
  const intent = workStart(events)?.intent;

  return intent?.kind === 'task' ? intent.fromId : undefined;
}

/**
 * When a thread a bot handed work to finishes the turn the bot started (or its resumption), the answer to send back
 * into the bot's conversation, as "[Message from <title>] …". Null for later turns the user started there themselves,
 * when the bot is gone, or when the user stopped it. With `post`, the answer is sent there too.
 */
export function taskReply(
  task: {id: string; title: string},
  events: readonly CoreEvent[],
  bot: StoredBot | undefined,
  post?: (threadId: string, message: OutgoingMessage) => void,
): {threadId: string; message: OutgoingMessage} | null {
  if (!bot) return null;

  const message = reportBack(events, {
    asked: intent => intent?.kind === 'task' && intent.fromId === bot.id,
    report: ({failed, answer, error}) => ({
      text: taskReplyText(
        task.title,
        failed
          ? `I couldn't finish this${error ? `: ${error}` : '.'}`
          : answer || '(no answer)',
      ),
      attachments: [],
      intent: {
        kind: 'task-reply',
        threadId: task.id,
        title: task.title.slice(0, 200),
        ...(failed && {failed: true}),
      },
    }),
    post: message => post?.(bot.threadId, message),
  });

  return message && {threadId: bot.threadId, message};
}
