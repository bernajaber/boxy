import {
  isOutsideSource,
  memorySourceKind,
  PROFILE_TOPIC,
  type MemoryEntry,
  type MemoryProposalInput,
  type MemoryScope,
  type MemoryStore,
} from '@n8n-werk/protocol';
import {generateText} from 'ai';

import {searchWords} from '../../shared/bm25.ts';
import {ROLE} from '../../shared/constants.ts';
import {withTimeout} from '../../shared/signal.ts';
import {DAY_MS as DAY} from '../../shared/units.ts';
import {dreamSystem} from './dream-prompts.ts';
import {
  DREAM_LINE,
  DREAM_VERBS,
  type DreamVerb,
  newDreamParse,
  PROFILE_REASON,
} from './dream-verbs.ts';
import {memoryEntryLine} from './entry-line.ts';
import {type MemoryModel, type MemoryUsage, trackedCall} from './types.ts';

/**
 * Dreaming: a pass over one scope's long-term memory that tidies it the way the Reflector tidies a thread's log.
 * It merges duplicates, flags contradictions and marks what looks out of date, and checks a few entries against the
 * thread they came from: confirming, fixing or dropping them. Filing (topics, cues, checks, the core set) and
 * rewordings that keep what an entry says are made directly in a project's memory and can be undone from the
 * history; anything that removes an entry, marks it out of date or changes what it says waits for the user, in every
 * scope. A named project's memory (a `group` scope) is a flat list: nothing is filed under topics, added or moved out
 * of it, and any change to what a pinned entry says waits for the user. Plain function over a store, so a desktop timer or a server cron can run it.
 */

export interface DreamInput {
  store: MemoryStore;
  scope: MemoryScope;
  model: MemoryModel;
  /** Names the run in each proposal's source, e.g. a date. */
  runId: string;
  /** At most this many entries are looked at, the most recent first. */
  maxEntries?: number;
  /** A thread's transcript as plain text, for checking entries against where they came from. Without it, nothing is checked. */
  transcript?(threadId: string): Promise<string | undefined>;
  /** At most this many entries are checked against their source per run. */
  maxChecks?: number;
  /** Entries checked within this long are not checked again. */
  recheckMs?: number;
  /** Current text of a file an entry was read from (`file:<path>` in its evidence), for checking code facts. */
  readSource?(scope: MemoryScope, from: string): Promise<string | undefined>;
  /** Recent threads in this scope, for finding patterns across conversations. */
  recentThreads?(): Promise<string[]>;
  /** In how many conversations each entry was seen, by id, so what keeps coming up is kept up front. */
  seen?(): Promise<Record<string, number>>;
  /** For entries that name code the codebase no longer has (a removed function, a deleted file): those names, by id. */
  gone?(
    scope: MemoryScope,
    entries: readonly MemoryEntry[],
  ): Promise<Record<string, string[]>>;
  /** Makes changes to the user's own memory directly too; by default those wait for approval. */
  applyUserScope?: boolean;
  signal?: AbortSignal;
  now?: number;
}

export interface DreamResult {
  /** Changes waiting for approval. */
  proposed: number;
  /** Changes made directly. */
  applied: number;
  /** Entries checked against their source thread. */
  checked: number;
  usage: Pick<MemoryUsage, 'inputTokens' | 'outputTokens'>;
}

/** How long one dreaming call may take, and how much it may write. */
const DREAM_TIMEOUT_MS = 90_000;
const DREAM_MAX_OUTPUT_TOKENS = 4000;
/** At most this many changes per scope and run wait for the user; the rest come up again next time. */
const MAX_DREAM_PROPOSALS = 10;

/** Topics every scope may use; others only once 3 entries share them. */
const MEMORY_TOPICS = [
  'architecture',
  'build',
  'testing',
  'git-workflow',
  'releases',
  'pr-process',
  'ui-design',
  'writing',
  'answers',
  'workflow',
  'tools',
  'performance',
  'security',
  'models',
  'debugging',
] as const;

/** Entries a topic outside `MEMORY_TOPICS` needs before it's kept. */
const TOPIC_MIN_ENTRIES = 3;

const TRANSCRIPT_CHARS = 10_000;
const RECENT_CHARS = 4000;
const FILE_CHARS = 5000;
const RECHECK_MS = 30 * DAY;

/**
 * How long an entry goes between checks: what came from outside or from code changes under it, so it's checked
 * sooner than what the user said.
 */
export function recheckAfter(
  e: Pick<MemoryEntry, 'evidence' | 'origin'>,
  base = RECHECK_MS,
): number {
  const from = e.evidence?.from;
  if (e.origin === 'tool' || isOutsideSource(from))
    return Math.min(base, 7 * DAY);
  const kind = memorySourceKind(from);
  if (
    kind === 'file' ||
    kind === 'command' ||
    e.evidence?.kind === 'file-read' ||
    e.evidence?.kind === 'command-passed'
  )
    return Math.min(base, 14 * DAY);

  return base;
}

/** How urgently an entry wants checking: how overdue it is, more for what gets read. 0 when not due. */
export function checkPriority(
  e: MemoryEntry,
  now: number,
  reads = 0,
  base = RECHECK_MS,
): number {
  const period = recheckAfter(e, base);
  const since = now - (e.checkedAt ?? e.createdAt);
  if (e.checkedAt && since <= period) return 0;
  // Never checked counts as overdue from the start.
  const overdue = e.checkedAt ? since / period : 1 + since / period;

  return overdue * (1 + Math.log1p(reads));
}

/** The part of a transcript around one turn, marked `[turn N]` by the host; the end when there's no turn. */
export function aroundTurn(
  text: string,
  turn: number | undefined,
  n = TRANSCRIPT_CHARS,
): string {
  if (!turn) return tail(text, n);
  const start = text.indexOf(`[turn ${Math.max(1, turn - 1)}]`);
  const at = start >= 0 ? start : text.indexOf(`[turn ${turn}]`);
  if (at < 0) return tail(text, n);
  const s = text.slice(at, at + n);

  return `${at > 0 ? '…' : ''}${s}${at + n < text.length ? '…' : ''}`;
}

/** The thread an entry came from, when it came from one. */
const sourceThread = (e: Pick<MemoryEntry, 'source'>) =>
  e.source.startsWith('thread:') ? e.source.slice(7) : undefined;

/** Proposes the tidy-ups; skips scopes with fewer than two entries, where there's nothing to merge. */
export async function dream(input: DreamInput): Promise<DreamResult> {
  const {store, scope} = input;
  const entries = await store.find({
    scopes: [scope],
    limit: input.maxEntries ?? 300,
  });

  const now = input.now ?? Date.now();
  const empty = {
    proposed: 0,
    applied: 0,
    checked: 0,
    usage: {inputTokens: 0, outputTokens: 0},
  };

  if (!entries.length) return empty;

  const reads = await Promise.resolve()
    .then(() => store.reads())
    .catch(() => ({}) as Awaited<ReturnType<MemoryStore['reads']>>);

  const readsOf = (id: string) => reads[id]?.count ?? 0;
  const seen: Record<string, number> = await Promise.resolve()
    .then(() => input.seen?.() ?? {})
    .catch(() => ({}));

  const gone: Record<string, string[]> = await Promise.resolve()
    .then(() => input.gone?.(scope, entries) ?? {})
    .catch(() => ({}));

  // The most urgent first: overdue for its kind of source, weighted by how often it's read.
  const fileOf = (e: MemoryEntry) =>
    memorySourceKind(e.evidence?.from) === 'file'
      ? e.evidence!.from!
      : undefined;

  const due = entries
    .filter(
      e =>
        (input.transcript && sourceThread(e)) ||
        (input.readSource && fileOf(e)),
    )
    .map(e => ({e, p: checkPriority(e, now, readsOf(e.id), input.recheckMs)}))
    .filter(x => x.p > 0)
    .sort((a, b) => b.p - a.p)
    .slice(0, input.maxChecks ?? 8)
    .map(x => x.e);

  const sections: string[] = [];
  const checking = new Set<string>();

  // Code facts against the file as it is now.
  if (input.readSource) {
    const files = new Map<string, MemoryEntry[]>();

    for (const e of due) {
      const f = fileOf(e);
      if (f) files.set(f, [...(files.get(f) ?? []), e]);
    }

    for (const [from, list] of files) {
      const text = await input.readSource(scope, from).catch(() => undefined);
      if (text === undefined) continue;
      for (const e of list) checking.add(e.id);
      sections.push(
        `## File ${from.slice(5)} (for ${list.map(e => e.id).join(', ')})\n${text.slice(0, FILE_CHARS)}${text.length > FILE_CHARS ? '\n…' : ''}`,
      );
    }
  }

  // The rest against their thread, around the turn each came from; one transcript can check several.
  const sources = new Map<string, MemoryEntry[]>();

  if (input.transcript)
    for (const e of due) {
      const t = sourceThread(e);
      if (t && !checking.has(e.id))
        sources.set(t, [...(sources.get(t) ?? []), e]);
    }

  const shown = new Set<string>();

  for (const [threadId, list] of sources) {
    const text = await input.transcript!(threadId).catch(() => undefined);
    if (!text) continue;
    shown.add(threadId);
    for (const e of list) checking.add(e.id);
    const turns = [...new Set(list.map(e => e.evidence?.turn))];
    const body =
      turns.length === 1
        ? aroundTurn(text, turns[0])
        : turns
            .map(t =>
              aroundTurn(
                text,
                t,
                Math.floor(TRANSCRIPT_CHARS / Math.min(turns.length, 3)),
              ),
            )
            .slice(0, 3)
            .join('\n\n');

    sections.push(
      `## Source ${threadId} (for ${list.map(e => e.id).join(', ')})\n${body}`,
    );
  }

  // Recent conversations, for patterns no single entry states.
  const recent = new Set<string>();

  if (input.transcript && input.recentThreads) {
    const ids = (await input.recentThreads().catch(() => []))
      .filter(t => !shown.has(t))
      .slice(0, 3);

    for (const t of ids) {
      const text = await input.transcript(t).catch(() => undefined);
      if (!text) continue;
      recent.add(t);
      sections.push(`## Recent ${t}\n${tail(text, RECENT_CHARS)}`);
    }
  }

  if (entries.length < 2 && !checking.size && !recent.size) return empty;

  const topics = allowedTopics(entries);

  const result = await trackedCall(input.model, 'dream', () =>
    generateText({
      model: input.model.model,
      providerOptions: input.model.providerOptions,
      system: dreamSystem(scope.kind),
      messages: [
        {
          role: ROLE.user,
          content: [
            `scope: ${scope.kind}`,
            // A named project's memory is one flat list: no topics to choose from.
            ...(scope.kind === 'group'
              ? []
              : [`topics: ${[...topics].join(', ')}`]),
            entries
              .map(e => {
                const from = e.evidence?.from
                  ? ` [from ${e.evidence.from}]`
                  : '';

                const read = readsOf(e.id) ? ` [read ${readsOf(e.id)}x]` : '';
                const often =
                  (seen[e.id] ?? 0) > 1
                    ? ` [seen in ${seen[e.id]} conversations]`
                    : '';

                const cues = e.cues?.length
                  ? ` [cues: ${e.cues.join(', ')}]`
                  : '';

                const when = e.when?.length
                  ? ` [when: ${e.when.join(', ')}]`
                  : '';

                const missing = gone[e.id]?.length
                  ? ` [gone from the code: ${gone[e.id]!.join(', ')}]`
                  : '';

                const pinned =
                  scope.kind === 'group' && e.pinned
                    ? ' [pinned by the user]'
                    : '';

                return `${memoryEntryLine(e, unpiped(e.text))}${pinned}${from}${read}${often}${cues}${when}${missing}`;
              })
              .join('\n'),
            ...sections,
          ].join('\n\n'),
        },
      ],
      temperature: 0.2,
      maxOutputTokens: DREAM_MAX_OUTPUT_TOKENS,
      abortSignal: withTimeout(input.signal, DREAM_TIMEOUT_MS),
    }),
  );

  const pending = await store.proposals([scope]);
  const busy = new Set(
    pending.flatMap(p => ('entryId' in p.change ? [p.change.entryId] : [])),
  );

  const proposals = parseDream(
    result.text,
    entries,
    scope,
    `dream:${input.runId}`,
    {checking, now, recent: new Set([...recent, ...shown]), topics, busy},
  )
    // One pending change per entry at a time, so approving one never makes another meaningless.
    .filter(p => !('entryId' in p.change) || !busy.has(p.change.entryId));

  const actor = `dream:${input.runId}` as const;
  let proposed = 0;
  let applied = 0;

  // What the user pinned in a named project's memory is theirs to change: anything but bookkeeping waits for them.
  const pinned = new Set(
    scope.kind === 'group' ? entries.filter(e => e.pinned).map(e => e.id) : [],
  );

  for (const p of proposals) {
    // A change touching the user's own memory waits for them, wherever it's going; elsewhere only what keeps an
    // entry's meaning is made directly.
    const direct =
      input.applyUserScope === true ||
      (p.scope.kind !== 'user' &&
        scope.kind !== 'user' &&
        keepsMeaning(p, entries) &&
        !('entryId' in p.change && pinned.has(p.change.entryId)));

    try {
      // Bookkeeping (checked, core, links, cues, the topic an entry is filed under) never needs asking, nor does
      // the profile, which only sums up what the user's entries already say.
      if (direct || isBookkeeping(p) || p.reason === PROFILE_REASON) {
        await store.apply(p.scope, p.change, actor, p.reason);
        applied++;
      } else if (proposed < MAX_DREAM_PROPOSALS) {
        await store.propose(p);
        proposed++;
      }
    } catch {
      // e.g. text that looked like a secret: skip it.
    }
  }

  return {
    proposed,
    applied,
    checked: checking.size,
    usage: {
      inputTokens: result.totalUsage.inputTokens ?? 0,
      outputTokens: result.totalUsage.outputTokens ?? 0,
    },
  };
}

const tail = (s: string, n: number) =>
  s.length <= n ? s : `…${s.slice(s.length - n)}`;

/** An entry's text on one line, without the `|` that separates the fields of the model's lines. */
const unpiped = (s: string) => s.replace(/\s+/g, ' ').replace(/\|/g, '/');

/** The topics a scope may file under: the fixed ones, and its own that enough entries share. */
function allowedTopics(entries: readonly MemoryEntry[]): Set<string> {
  const count = new Map<string, number>();
  for (const e of entries) count.set(e.topic, (count.get(e.topic) ?? 0) + 1);

  return new Set([
    ...MEMORY_TOPICS,
    PROFILE_TOPIC,
    ...[...count].flatMap(([t, n]) => (n >= TOPIC_MIN_ENTRIES ? [t] : [])),
  ]);
}

/** A rewording keeps what an entry says when it keeps most of its words and brings few of its own. */
const KEEP_WORDS_SHARE = 0.6;
const NEW_WORDS_SHARE = 0.4;

function sameMeaning(before: string, after: string): boolean {
  const a = new Set(searchWords(before));
  const b = new Set(searchWords(after));
  if (!a.size || !b.size) return false;
  const kept = [...a].filter(w => b.has(w)).length;
  const added = [...b].filter(w => !a.has(w)).length;

  return kept / a.size >= KEEP_WORDS_SHARE && added / b.size <= NEW_WORDS_SHARE;
}

/**
 * Whether a change leaves what memory says as it was: filing, checks, an entry moved to an outside system's memory,
 * or a rewording that keeps its words. Removing, marking out of date and changing what an entry says don't.
 */
function keepsMeaning(
  p: MemoryProposalInput,
  entries: readonly MemoryEntry[],
): boolean {
  const c = p.change;
  if (c.kind === 'add') return true;
  // A move takes the entry out here and adds it to the system's memory in the same run.
  if (c.kind === 'remove') return !!p.reason?.startsWith('Moved to ');
  if (c.status) return false;
  if (c.fields.text === undefined) return true;
  const was = entries.find(e => e.id === c.entryId);

  return (
    !!was &&
    !p.reason?.startsWith('Merges ') &&
    sameMeaning(was.text, c.fields.text)
  );
}

const BOOKKEEPING = new Set([
  'checkedAt',
  'evidence',
  'core',
  'links',
  'cues',
  'when',
  'topic',
]);

/** Changes that only record a check, the core set or where an entry is filed, never what it says. */
const isBookkeeping = (p: MemoryProposalInput) =>
  p.change.kind === 'update' &&
  !p.change.status &&
  Object.keys(p.change.fields).every(k => BOOKKEEPING.has(k));

/** The model's lines as proposals; anything malformed or naming unknown entries is dropped. */
export function parseDream(
  text: string,
  entries: readonly MemoryEntry[],
  scope: MemoryScope,
  source: string,
  opts: {
    checking?: ReadonlySet<string>;
    now?: number;
    recent?: ReadonlySet<string>;
    /** Topics it may file under (see `allowedTopics`); others need 3 entries this run. Any when absent. */
    topics?: ReadonlySet<string>;
    /** Entries with a pending proposal: a line that changes one is dropped whole, not just its part for that entry. */
    busy?: ReadonlySet<string>;
  } = {},
): MemoryProposalInput[] {
  const p = newDreamParse(entries, scope, source, opts);
  const {out, base, profile} = p;
  const flat = scope.kind === 'group';

  for (const raw of fullIds(text, entries).split('\n')) {
    const line = raw.replace(/^\s*[-*]\s*/, '').trim();
    const m = DREAM_LINE.exec(line);

    if (!m || (flat && NOT_FOR_GROUP.has(m[1]!))) continue;
    const split = m[2]!.split('|').map(s => s.trim());
    // Free text is the last field (ADD's the one before the threads); a `|` inside it is part of the text.
    const parts =
      split.length <= 3
        ? split
        : m[1] === 'ADD'
          ? [split[0]!, split.slice(1, -1).join(' / '), split.at(-1)!]
          : [split[0]!, split[1]!, split.slice(2).join(' / ')];

    DREAM_VERBS[m[1] as DreamVerb](p, parts, m[2]!);
  }

  if (flat) dropTopics(out);
  else if (opts.topics) fileUnder(out, entries, opts.topics);

  // The core set: only when the model named one, and only what changes.
  const {core} = p;

  if (core) {
    const want = new Set(core);
    // The profile always leads, whatever the model listed.
    if (profile) want.add(profile.id);
    // Not for entries this run removes or marks stale.
    const gone = new Set(
      out.flatMap(p =>
        p.change.kind === 'remove' ||
        (p.change.kind === 'update' && p.change.status === 'stale')
          ? [p.change.entryId]
          : [],
      ),
    );

    for (const e of entries) {
      const is = want.has(e.id);
      if (Boolean(e.core) === is || gone.has(e.id)) continue;
      out.push({
        ...base,
        change: {kind: 'update', entryId: e.id, fields: {core: is}},
        reason: is ? 'Shown first in every session.' : 'No longer shown first.',
      });
    }
  }

  return out;
}

/**
 * Verbs a named project's memory ignores: it has no topics and no profile, and a tidy-up neither adds entries to it
 * nor moves them out to a system's.
 */
const NOT_FOR_GROUP: ReadonlySet<string> = new Set([
  'RETOPIC',
  'PROFILE',
  'MOVE',
  'ADD',
]);

/** Takes the topic out of every change, for a memory that has none; the rest of each change stays. */
function dropTopics(out: MemoryProposalInput[]): void {
  for (const p of out) {
    if (p.change.kind === 'remove' || !('topic' in p.change.fields)) continue;
    const {topic: _, ...fields} = p.change.fields;
    p.change = {...p.change, fields} as typeof p.change;
  }
}

/** The shortest start of an id the model may abbreviate an entry to, after `m_`. */
const MIN_ID_PREFIX = 6;

/**
 * The model's text with abbreviated ids (`m_f7b230b2` for `m_f7b230b2-67ee-…`) spelled out, when exactly one entry
 * starts that way. Models shorten long ids; without this, every line naming one is dropped as unknown.
 */
function fullIds(text: string, entries: readonly MemoryEntry[]): string {
  const ids = entries.map(e => e.id);
  const known = new Set(ids);

  return text.replace(/\bm_[0-9a-f][0-9a-f-]*\b/gi, token => {
    if (known.has(token) || token.length < 2 + MIN_ID_PREFIX) return token;
    const matches = ids.filter(id => id.startsWith(token));

    return matches.length === 1 ? matches[0]! : token;
  });
}

/**
 * Keeps topics to the allowed ones: a new topic stays only when at least 3 entries end up under it after this run;
 * otherwise a change keeps the entry's topic (and a RETOPIC to it is dropped).
 */
function fileUnder(
  out: MemoryProposalInput[],
  entries: readonly MemoryEntry[],
  allowed: ReadonlySet<string>,
): void {
  const topicOf = (p: MemoryProposalInput) =>
    p.change.kind !== 'remove' && typeof p.change.fields.topic === 'string'
      ? p.change.fields.topic
      : undefined;

  const moved = new Map<string, string>();
  for (const p of out)
    if (p.change.kind === 'update' && topicOf(p))
      moved.set(p.change.entryId, topicOf(p)!);

  const count = new Map<string, number>();

  for (const e of entries) {
    const t = moved.get(e.id) ?? e.topic;
    count.set(t, (count.get(t) ?? 0) + 1);
  }

  for (const p of out)
    if (p.change.kind === 'add' && topicOf(p))
      count.set(topicOf(p)!, (count.get(topicOf(p)!) ?? 0) + 1);

  for (let i = out.length - 1; i >= 0; i--) {
    const p = out[i]!;
    const t = topicOf(p);
    if (!t || allowed.has(t) || (count.get(t) ?? 0) >= TOPIC_MIN_ENTRIES)
      continue;
    if (p.change.kind === 'remove') continue;
    const {topic: _, ...rest} = p.change.fields;

    if (
      p.change.kind === 'update' &&
      !Object.keys(rest).length &&
      !p.change.status
    )
      out.splice(i, 1);
    else if (p.change.kind === 'add')
      p.change = {
        ...p.change,
        fields: {...rest, topic: 'workflow'},
      } as typeof p.change;
    else p.change = {...p.change, fields: rest} as typeof p.change;
  }
}
