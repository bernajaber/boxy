import type {Bot} from '@n8n-werk/protocol/host-api/bots';
import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import type {BotMood} from './bot-palette';
import {type BotNodeLike, descendantIdsOf} from './bot-tree';

/** A bot as the threads it runs show it. */
export type BotOwner = Pick<Bot, 'id' | 'name' | 'threadId' | 'face' | 'shape'>;

type OwnedThread = Pick<ThreadSummary, 'startedBy' | 'privateTo'>;
type ThreadState = Pick<ThreadSummary, 'status' | 'failed' | 'interrupted'>;

/**
 * The bot that runs a thread: the one whose conversation started it. A thread has one, or none when it's the user's,
 * however many other bots leave messages in it.
 */
export function ownerOf<T extends Pick<Bot, 'id' | 'threadId'>>(
  bots: readonly T[],
  thread: OwnedThread,
): T | undefined {
  const {startedBy, privateTo} = thread;
  if (!startedBy && !privateTo) return undefined;

  return bots.find(
    b =>
      (startedBy !== undefined && b.threadId === startedBy) ||
      (privateTo !== undefined && b.id === privateTo),
  );
}

const isStuck = (t: ThreadState) =>
  t.status === 'idle' && (t.failed || t.interrupted);

/** What a bot's thread is doing or needs, in a line that names the bot; null once it's settled and read. */
export function ownerStatus(
  owner: Pick<BotOwner, 'name'>,
  thread: ThreadState & Pick<ThreadSummary, 'unread'>,
): string | null {
  if (thread.status === 'running') return `${owner.name} is working on this`;
  if (thread.status === 'waiting') return `${owner.name} needs your input`;

  if (isStuck(thread)) return `${owner.name} is stuck`;

  // Not "finished": a message left for it, or the user marking it, makes a thread unread too.
  return thread.unread ? `Unread, run by ${owner.name}` : null;
}

/** The titles of the threads a bot has going, and of those in the user's lists that stopped on an error. */
export interface BotWork {
  working: readonly string[];
  stuck: readonly string[];
}

/**
 * What each bot has going, by bot id; a bot with nothing isn't in it. A thread the bot keeps to itself counts while it
 * works, but not as stuck: it's in no list of the user's, and the bot is told and picks it up itself.
 */
export function computeBotWork(
  bots: readonly Pick<Bot, 'id' | 'threadId'>[],
  threads: readonly (OwnedThread &
    ThreadState &
    Pick<ThreadSummary, 'title' | 'archivedAt'>)[],
): ReadonlyMap<string, BotWork> {
  const work = new Map<string, {working: string[]; stuck: string[]}>();

  for (const t of threads) {
    if (t.archivedAt) continue;
    const id = ownerOf(bots, t)?.id;
    const stuck = isStuck(t) && !t.privateTo;
    if (!id || !(stuck || t.status === 'running')) continue;

    const entry = work.get(id) ?? {working: [], stuck: []};
    entry[stuck ? 'stuck' : 'working'].push(t.title.trim() || 'A thread');
    work.set(id, entry);
  }

  return work;
}

/** A bot's stuck threads, with those of the bots folded away under it, each led by its bot's name. */
export function stuckOf(
  bots: readonly BotNodeLike[],
  work: ReadonlyMap<string, BotWork>,
  id: string,
  collapsed: boolean,
): readonly string[] {
  const own = work.get(id)?.stuck ?? [];
  if (!collapsed) return own;
  const under = descendantIdsOf(bots, id);

  return [
    ...own,
    ...bots
      .filter(b => under.has(b.id))
      .flatMap(b =>
        (work.get(b.id)?.stuck ?? []).map(title => `${b.name} › ${title}`),
      ),
  ];
}

/**
 * Whether a bot's mark should say a thread it runs is stuck. That comes before an unread message, as in every other
 * list: the bot is told when its thread fails, so its own chat is nearly always unread by then.
 */
export function showsStuck(
  thread: ThreadState | undefined,
  stuck: readonly string[],
): boolean {
  return (
    stuck.length > 0 &&
    thread?.status !== 'running' &&
    thread?.status !== 'waiting'
  );
}

/**
 * The face a bot has in a list of bots. It goes with the mark beside it: worried when a thread it runs is stuck, and busy
 * with threads at work even while its own chat rests.
 */
export function botRowMood(
  own: BotMood,
  {waiting, stuck, busy}: {waiting: boolean; stuck: boolean; busy: boolean},
): BotMood {
  if (waiting) return 'waiting';
  if (stuck) return 'stuck';

  return own === 'idle' && busy ? 'working' : own;
}

const MAX_LINES = 3;

function capped(titles: readonly string[], line: (title: string) => string) {
  const lines = titles.slice(0, MAX_LINES).map(line);
  const more = titles.length - lines.length;

  return more > 0 ? [...lines, `and ${more} more`] : lines;
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What a bot's row says on hover: what needs the user first, then what's stuck, then what it's working on. */
export function botRowLines({
  waiting,
  thread,
  working,
  stuck,
}: {
  /** What waits on the user, as `waitingLabel` words it. */
  waiting: string | null | undefined;
  /** The bot's own conversation. */
  thread: ThreadState | undefined;
  working: readonly string[];
  stuck: readonly string[];
}): string[] {
  const lines = [
    ...(waiting ? [sentence(waiting)] : []),
    ...capped(stuck, title => `${title} is stuck`),
    ...capped(working, title => `Working on ${title}`),
  ];

  if (lines.length > 0) return lines;
  if (thread?.status === 'running') return ['Working'];
  if (thread && isStuck(thread)) return ['Stuck'];

  return ['Nothing running'];
}
