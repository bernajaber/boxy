import {
  MAX_MEMORY_DETAILS,
  MEMORY_MOMENTS,
  type MemoryDetail,
  type MemoryEntry,
  type MemoryMoment,
  type MemoryProposalInput,
  type MemoryScope,
  PROFILE_TOPIC,
  systemName,
} from '@n8n-werk/protocol';

import {plural} from '../../shared/units.ts';
import {cueWords} from './classify.ts';

/**
 * The verbs a dreaming pass answers with, one handler each. `parseDream` (dreaming.ts) splits the model's text into
 * lines and hands each to its verb's handler with what the run has gathered so far.
 */

export const PROFILE_REASON = 'Sums up how the user works, from their entries.';
/** Fewer entries than this say too little about a user to sum up. */
const PROFILE_MIN_ENTRIES = 5;
/** The most entries kept in the core set. */
const MAX_CORE = 8;

const TOPIC = /^[a-z0-9][a-z0-9-]*$/;

/** What one `parseDream` run has: the entries it was shown, and the proposals it has made so far. */
export interface DreamParse {
  entries: readonly MemoryEntry[];
  scope: MemoryScope;
  byId: ReadonlyMap<string, MemoryEntry>;
  /** Entries with a change already, waiting for the user or from an earlier line; a line naming one is dropped. */
  used: Set<string>;
  out: MemoryProposalInput[];
  checking: ReadonlySet<string>;
  recent: ReadonlySet<string>;
  now: number;
  base: Pick<MemoryProposalInput, 'scope' | 'source' | 'origin'>;
  /** The user's profile entry; only PROFILE changes it, so a tidy-up never merges or drops it. */
  profile: MemoryEntry | undefined;
  /** ADD lines taken so far. */
  added: number;
  /** The core set the model named, when it did. */
  core?: string[];
}

export function newDreamParse(
  entries: readonly MemoryEntry[],
  scope: MemoryScope,
  source: string,
  opts: {
    checking?: ReadonlySet<string>;
    now?: number;
    recent?: ReadonlySet<string>;
    busy?: ReadonlySet<string>;
  },
): DreamParse {
  return {
    entries,
    scope,
    byId: new Map(entries.map(e => [e.id, e])),
    used: new Set(opts.busy),
    out: [],
    checking: opts.checking ?? new Set<string>(),
    recent: opts.recent ?? new Set<string>(),
    now: opts.now ?? Date.now(),
    base: {scope, source, origin: 'agent' as const},
    profile: entries.find(
      e => scope.kind === 'user' && e.topic === PROFILE_TOPIC,
    ),
    added: 0,
  };
}

const topicOf = (t: string | undefined) => {
  const v = t?.trim().toLowerCase();

  return v && TOPIC.test(v) && v.length <= 60 ? v : undefined;
};

/** Marks entries as changed by this line; false when one is unknown, already changed, or the profile. */
function claim(p: DreamParse, ids: string[]): boolean {
  if (
    !ids.length ||
    ids.some(id => !p.byId.has(id) || p.used.has(id) || id === p.profile?.id)
  )
    return false;
  for (const id of ids) p.used.add(id);

  return true;
}

/** A line's fields (`parts`, split on `|`) and everything after its verb (`rest`). */
type VerbHandler = (p: DreamParse, parts: string[], rest: string) => void;

function merge(p: DreamParse, parts: string[]): void {
  const ids = [
    ...new Set(
      parts[0]!
        .split(',')
        .map(s => s.trim())
        .filter(Boolean),
    ),
  ];

  const merged = parts[2]?.slice(0, 500);
  if (ids.length < 2 || !merged || !claim(p, ids)) return;
  const [keep, ...drop] = ids;
  const topic = topicOf(parts[1]);
  const reason = `Merges ${ids.length} entries that say the same thing.`;
  // The kept entry's details win on a shared key; the others' add to them.
  const byKey = new Map<string, MemoryDetail>();
  for (const id of ids)
    for (const d of p.byId.get(id)?.details ?? [])
      if (!byKey.has(d.key)) byKey.set(d.key, d);
  const details = [...byKey.values()].slice(0, MAX_MEMORY_DETAILS);
  p.out.push({
    ...p.base,
    change: {
      kind: 'update',
      entryId: keep!,
      fields: {
        text: merged,
        ...(details.length && {details}),
        ...(topic && {topic}),
      },
    },
    reason,
  });

  for (const id of drop)
    p.out.push({
      ...p.base,
      change: {kind: 'remove', entryId: id},
      reason: `Merged into: ${merged}`,
    });
}

function stale(p: DreamParse, parts: string[]): void {
  const id = parts[0]!;
  if (!claim(p, [id])) return;
  p.out.push({
    ...p.base,
    change: {kind: 'update', entryId: id, fields: {}, status: 'stale'},
    reason: parts[1] || 'Looks out of date.',
  });
}

function rewrite(p: DreamParse, parts: string[]): void {
  const id = parts[0]!;
  const text = parts[2]?.slice(0, 500);
  if (!text || text === p.byId.get(id)?.text || !claim(p, [id])) return;
  const topic = topicOf(parts[1]);
  p.out.push({
    ...p.base,
    change: {
      kind: 'update',
      entryId: id,
      fields: {text, ...(topic && {topic})},
    },
    reason: 'Clearer wording.',
  });
}

function retopic(p: DreamParse, parts: string[]): void {
  const id = parts[0]!;
  const topic = topicOf(parts[1]);
  if (!topic || topic === p.byId.get(id)?.topic || !claim(p, [id])) return;
  p.out.push({
    ...p.base,
    change: {kind: 'update', entryId: id, fields: {topic}},
    reason: `Files it under ${topic}.`,
  });
}

function link(p: DreamParse, parts: string[]): void {
  const ids = [
    ...new Set(
      parts[0]!
        .split(',')
        .map(s => s.trim())
        .filter(id => p.byId.has(id)),
    ),
  ];

  if (ids.length < 2) return;

  for (const id of ids) {
    const e = p.byId.get(id)!;
    const links = [
      ...new Set([...(e.links ?? []), ...ids.filter(o => o !== id)]),
    ].slice(0, 20);

    if (links.length === (e.links?.length ?? 0) || p.used.has(id)) continue;
    p.used.add(id);
    p.out.push({
      ...p.base,
      change: {kind: 'update', entryId: id, fields: {links}},
      reason: 'Links related entries.',
    });
  }
}

function move(p: DreamParse, parts: string[]): void {
  const id = parts[0]!;
  const target = /^system:(.+)$/.exec(parts[1] ?? '');
  const name = systemName(target?.[1]);
  const e = p.byId.get(id);
  if (
    !e ||
    !name ||
    (p.scope.kind === 'system' && p.scope.name === name) ||
    !claim(p, [id])
  )
    return;
  const {
    id: _id,
    scope: _s,
    source: _src,
    origin: _o,
    status: _st,
    createdAt: _c,
    updatedAt: _u,
    version: _v,
    core: _core,
    links: _l,
    ...fields
  } = e;

  p.out.push({
    scope: {kind: 'system', name},
    source: e.source,
    origin: e.origin,
    change: {kind: 'add', fields},
    reason: `Moved from another memory: it's about ${name}, not this one.`,
  });

  p.out.push({
    ...p.base,
    change: {kind: 'remove', entryId: id},
    reason: `Moved to ${name}'s shared memory.`,
  });
}

/** Patterns only from conversations that were actually shown. */
function add(p: DreamParse, parts: string[]): void {
  const topic = topicOf(parts[0]);
  const text = parts[1]?.slice(0, 500);
  const threads = (parts[2] ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(t => p.recent.has(t));

  if (!topic || !text || !threads.length || p.added >= 2) return;
  p.added++;
  p.out.push({
    ...p.base,
    source: `thread:${threads[0]}`,
    change: {
      kind: 'add',
      fields: {
        text,
        topic,
        confidence: 'inferred',
        checkedAt: p.now,
        evidence: {
          kind: 'transcript',
          note: `A pattern across ${plural(threads.length, 'conversation')}.`,
        },
      },
    },
    reason: `A pattern seen across: ${threads.join(', ')}.`,
  });
}

function cues(p: DreamParse, parts: string[]): void {
  const e = p.byId.get(parts[0]!);
  const words = cueWords((parts[1] ?? '').split(','));
  // Only fills them in: cues an entry already has were chosen when it was saved, or by the user.
  if (!e || e.cues?.length || words.length < 2) return;
  p.out.push({
    ...p.base,
    change: {kind: 'update', entryId: e.id, fields: {cues: words}},
    reason: 'Notes when it applies.',
  });
}

function when(p: DreamParse, parts: string[]): void {
  const e = p.byId.get(parts[0]!);
  const moments = [
    ...new Set(
      (parts[1] ?? '')
        .split(',')
        .map(w => w.trim().toLowerCase())
        .filter((w): w is MemoryMoment =>
          (MEMORY_MOMENTS as readonly string[]).includes(w),
        ),
    ),
  ];

  // Only fills it in, like cues: moments an entry has were chosen when it was saved, or by the user.
  if (!e || e.when?.length || !moments.length) return;
  p.out.push({
    ...p.base,
    change: {kind: 'update', entryId: e.id, fields: {when: moments}},
    reason: `Brought up at every ${moments.join(' and ')}, whatever words are used.`,
  });
}

function profile(p: DreamParse, _parts: string[], rest: string): void {
  const text = rest.trim().slice(0, 500);
  const others = p.entries.filter(e => e.id !== p.profile?.id).length;
  if (
    p.scope.kind !== 'user' ||
    others < PROFILE_MIN_ENTRIES ||
    text === p.profile?.text ||
    p.out.some(o => o.reason === PROFILE_REASON)
  )
    return;
  p.out.push(
    p.profile
      ? {
          ...p.base,
          change: {kind: 'update', entryId: p.profile.id, fields: {text}},
          reason: PROFILE_REASON,
        }
      : {
          ...p.base,
          change: {
            kind: 'add',
            fields: {
              text,
              topic: PROFILE_TOPIC,
              core: true,
              confidence: 'inferred',
              evidence: {
                kind: 'other',
                note: 'A summary of the entries about the user.',
              },
            },
          },
          reason: PROFILE_REASON,
        },
  );
}

function core(p: DreamParse, parts: string[]): void {
  const named = parts[0]!
    .split(',')
    .map(s => s.trim())
    .filter(id => p.byId.has(id))
    .slice(0, MAX_CORE);

  // A line naming no entry it was shown is garbled, not a request to empty the core set.
  if (named.length) p.core = named;
}

/** Checks only count for entries whose source was actually shown. */
function confirm(p: DreamParse, parts: string[]): void {
  const id = parts[0]!;
  if (!p.checking.has(id) || !claim(p, [id])) return;
  const e = p.byId.get(id)!;
  const note = parts[1]?.slice(0, 200);
  p.out.push({
    ...p.base,
    change: {
      kind: 'update',
      entryId: id,
      fields: {
        checkedAt: p.now,
        evidence: {
          ...e.evidence,
          kind: e.evidence?.kind ?? 'transcript',
          ...(note && {note}),
        },
      },
    },
    reason: `Checked against its thread: ${note || 'it holds.'}`,
  });
}

function fix(p: DreamParse, parts: string[]): void {
  const id = parts[0]!;
  const text = parts[2]?.slice(0, 500);
  if (!p.checking.has(id) || !text || !claim(p, [id])) return;
  const topic = topicOf(parts[1]);
  p.out.push({
    ...p.base,
    change: {
      kind: 'update',
      entryId: id,
      fields: {
        text,
        checkedAt: p.now,
        evidence: {
          kind: 'transcript',
          note: 'Corrected against its thread.',
        },
        ...(topic && {topic}),
      },
    },
    reason: 'Its thread shows it slightly differently.',
  });
}

function wrong(p: DreamParse, parts: string[]): void {
  const id = parts[0]!;
  if (!p.checking.has(id) || !claim(p, [id])) return;
  p.out.push({
    ...p.base,
    change: {
      kind: 'update',
      entryId: id,
      fields: {checkedAt: p.now},
      status: 'stale',
    },
    reason: `Its thread doesn't support it: ${parts[1] || 'no reason given.'}`,
  });
}

export const DREAM_VERBS = {
  MERGE: merge,
  STALE: stale,
  REWRITE: rewrite,
  RETOPIC: retopic,
  CORE: core,
  CONFIRM: confirm,
  FIX: fix,
  WRONG: wrong,
  LINK: link,
  MOVE: move,
  ADD: add,
  CUES: cues,
  WHEN: when,
  PROFILE: profile,
} satisfies Record<string, VerbHandler>;

export type DreamVerb = keyof typeof DREAM_VERBS;

/** A line of the model's answer: a verb, then its fields. */
export const DREAM_LINE = new RegExp(
  `^(${Object.keys(DREAM_VERBS).join('|')})\\s+(.+)$`,
);
