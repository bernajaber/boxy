import {z} from 'zod';

import {
  BOXY_SCHEME_PREFIX,
  LOOP_SCHEME_PREFIX,
  WERK_SCHEME_PREFIX,
} from './constants/index.ts';

/** Maximum allowed TTL for scratchpad pads and entries: 7 days in milliseconds. */
export const MAX_SCRATCHPAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Maximum allowed character length for an entry's markdown/text content. */
export const MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS = 16_000;

/** Maximum allowed character length for an entry's serialized JSON `data` payload. */
export const MAX_SCRATCHPAD_ENTRY_DATA_CHARS = 16_000;

/** Default number of entries returned by a `scratchpad` tool `read` call. */
export const DEFAULT_SCRATCHPAD_READ_LIMIT = 20;

/** Maximum number of entries returned by a single scratchpad `read` query. */
export const MAX_SCRATCHPAD_READ_LIMIT = 100;

/** Default number of keys returned by a `scratchpad` tool `list_keys` call. */
export const DEFAULT_SCRATCHPAD_LIST_KEYS_LIMIT = 50;

/** Hard character budget for a single `scratchpad` tool `read` response. */
export const MAX_SCRATCHPAD_READ_OUTPUT_CHARS = 16_000;

/** Built-in pad namespaces with tailored UI rendering, plus general-purpose ad-hoc pads. */
export const ScratchpadPadKind = z.enum([
  'status-ledger',
  'trace-audit',
  'general',
]);
export type ScratchpadPadKind = z.infer<typeof ScratchpadPadKind>;

/**
 * Valid pad identifier: lowercase slug (letters, digits, dots, underscores, hyphens), 1-80 chars.
 * Examples: `status-ledger`, `trace-audit`, `release-notes`.
 */
export const ScratchpadPadId = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(
    /^[a-z0-9][a-z0-9._-]*$/,
    'Pad id must start with a lowercase letter or digit and use only a-z, 0-9, ., _, or -.',
  );

/** Entry key within a pad (e.g. `2026-11-28:eng` or an auto-generated append key). */
export const ScratchpadEntryKey = z.string().trim().min(1).max(200);

/** Valid TTL in milliseconds: strictly positive and at most 7 days. */
export const ScratchpadTtlMs = z
  .number()
  .int()
  .positive('Scratchpad TTL must be greater than 0 ms.')
  .max(
    MAX_SCRATCHPAD_TTL_MS,
    `Scratchpad TTL cannot exceed 7 days (${MAX_SCRATCHPAD_TTL_MS} ms).`,
  );

/** Structured JSON payload stored alongside or instead of markdown content. */
export const ScratchpadData = z.record(z.string(), z.unknown());
export type ScratchpadData = z.infer<typeof ScratchpadData>;

/** Entry content bounded to `MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS` characters. */
export const ScratchpadEntryContent = z
  .string()
  .max(
    MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS,
    `Entry content cannot exceed ${MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS.toLocaleString('en-US')} characters.`,
  )
  .refine(text => !text.includes('\0'), 'Entry content cannot contain NUL.');

/** Structured JSON payload bounded to `MAX_SCRATCHPAD_ENTRY_DATA_CHARS` serialized characters. */
export const ScratchpadBoundedData = ScratchpadData.refine(
  data => JSON.stringify(data).length <= MAX_SCRATCHPAD_ENTRY_DATA_CHARS,
  {
    message: `Entry structured data JSON cannot exceed ${MAX_SCRATCHPAD_ENTRY_DATA_CHARS.toLocaleString('en-US')} characters.`,
  },
);

/** A namespaced shared scratchpad / ledger container. */
export const ScratchpadPad = z.object({
  id: ScratchpadPadId,
  title: z.string().min(1).max(160),
  description: z.string().max(1000),
  kind: ScratchpadPadKind,
  ttlMs: ScratchpadTtlMs,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  entryCount: z.number().int().nonnegative(),
});
export type ScratchpadPad = z.infer<typeof ScratchpadPad>;

/** One versioned entry inside a pad. */
export const ScratchpadEntry = z.object({
  id: z.string().min(1).max(120),
  padId: ScratchpadPadId,
  key: ScratchpadEntryKey,
  content: z.string(),
  data: ScratchpadData.nullable(),
  version: z.number().int().positive(),
  createdBy: z.string().min(1).max(120),
  updatedBy: z.string().min(1).max(120),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});
export type ScratchpadEntry = z.infer<typeof ScratchpadEntry>;

export const ScratchpadUpsertPadInput = z.object({
  id: ScratchpadPadId,
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(1000).optional(),
  kind: ScratchpadPadKind.optional(),
  ttlMs: ScratchpadTtlMs.optional(),
});
export type ScratchpadUpsertPadInput = z.infer<typeof ScratchpadUpsertPadInput>;

export const ScratchpadReadQuery = z.object({
  padId: ScratchpadPadId,
  /** Exact entry key to read. */
  key: ScratchpadEntryKey.optional(),
  /** Only entries whose key starts with this prefix. */
  prefix: z.string().max(200).optional(),
  /** Only entries updated at or after this epoch ms timestamp. */
  since: z.number().int().nonnegative().optional(),
  /** Case-insensitive substring filter across key, content, data, and author. */
  search: z.string().max(500).optional(),
  /** Max entries to return (newest updated first). */
  limit: z.number().int().positive().max(MAX_SCRATCHPAD_READ_LIMIT).optional(),
});
export type ScratchpadReadQuery = z.infer<typeof ScratchpadReadQuery>;

export const ScratchpadUpsertEntryInput = z.object({
  padId: ScratchpadPadId,
  key: ScratchpadEntryKey,
  content: ScratchpadEntryContent.optional(),
  data: ScratchpadBoundedData.nullable().optional(),
  /**
   * Optimistic concurrency check:
   * - omit to upsert unconditionally (still atomic inside a DB transaction);
   * - pass `0` to require that the entry does not yet exist;
   * - pass `>= 1` to require the existing entry's `version` matches.
   */
  expectedVersion: z.number().int().nonnegative().optional(),
  actor: z.string().trim().min(1).max(120).optional(),
  /** Optional per-entry TTL override in milliseconds (capped at 7 days). Defaults to the pad's TTL. */
  ttlMs: ScratchpadTtlMs.optional(),
  padTitle: z.string().trim().min(1).max(160).optional(),
  padDescription: z.string().max(1000).optional(),
  padKind: ScratchpadPadKind.optional(),
  /** Optional pad TTL in milliseconds when creating or updating the pad (capped at 7 days). */
  padTtlMs: ScratchpadTtlMs.optional(),
});
export type ScratchpadUpsertEntryInput = z.infer<
  typeof ScratchpadUpsertEntryInput
>;

export const ScratchpadAppendEntryInput = ScratchpadUpsertEntryInput.omit({
  key: true,
  expectedVersion: true,
}).extend({
  /** Optional prefix for the generated timestamped key (e.g. `2026-11-28:audit`). */
  keyPrefix: z.string().trim().max(120).optional(),
});
export type ScratchpadAppendEntryInput = z.infer<
  typeof ScratchpadAppendEntryInput
>;

export const ScratchpadChangedEvent = z.object({
  padId: ScratchpadPadId.optional(),
});
export type ScratchpadChangedEvent = z.infer<typeof ScratchpadChangedEvent>;

/** Default metadata for well-known shared namespaces. */
export const WELL_KNOWN_PADS: Record<
  string,
  {title: string; description: string; kind: ScratchpadPadKind}
> = {
  'status-ledger': {
    title: 'Status Ledger',
    description:
      'Shared daily team status entries (shipped, at risk, blocked, decisions needed) replacing multi-hop bot relays.',
    kind: 'status-ledger',
  },
  'trace-audit': {
    title: 'Trace Audit',
    description:
      'Shared trace-audit summaries so auditing bots share a single pass without reading logs twice.',
    kind: 'trace-audit',
  },
};

/** Infers a pad's kind from its id when not explicitly provided. */
export function defaultPadKind(id: string): ScratchpadPadKind {
  return WELL_KNOWN_PADS[id]?.kind ?? 'general';
}

/** Formats a pad id into a human-readable default title. */
export function defaultPadTitle(id: string): string {
  const known = WELL_KNOWN_PADS[id];
  if (known?.title) return known.title;

  return id
    .split(/[-_.]+/)
    .filter(Boolean)
    .map(part => part[0]!.toUpperCase() + part.slice(1))
    .join(' ');
}

/** A parsed `boxy://`, `werk://`, or `loop://` scratchpad deep link target (`<scheme>://scratchpad/<padId>[/<key>]`). */
export interface ScratchpadLinkTarget {
  padId: string;
  key?: string;
}

const SCRATCHPAD_LINK_PREFIXES = [
  `${BOXY_SCHEME_PREFIX}scratchpad/`,
  `${WERK_SCHEME_PREFIX}scratchpad/`,
  `${LOOP_SCHEME_PREFIX}scratchpad/`,
] as const;

function extractRawQueryKey(
  rawSearch: string,
):
  | {present: false}
  | {present: true; valid: false}
  | {present: true; valid: true; value: string} {
  if (!rawSearch.startsWith('?')) return {present: false};
  const pairs = rawSearch.slice(1).split('&');

  for (const pair of pairs) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawName = eq === -1 ? pair : pair.slice(0, eq);

    let name: string;

    try {
      name = decodeURIComponent(rawName.replace(/\+/g, '%20'));
    } catch {
      continue;
    }

    if (name !== 'key') continue;
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);

    try {
      return {
        present: true,
        valid: true,
        value: decodeURIComponent(rawValue.replace(/\+/g, '%20')),
      };
    } catch {
      return {present: true, valid: false};
    }
  }

  return {present: false};
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }

  return false;
}

/**
 * Builds a `werk://scratchpad/<padId>` or `werk://scratchpad/<padId>/<encodedKey>` deep link.
 * Dot-segment keys (`.` / `..`) are encoded in a `?key=` query parameter so URL parsers do not
 * collapse them. Returns `null` when the pad id or key cannot be represented in a valid URL
 * (for example, keys containing lone UTF-16 surrogates or control characters).
 */
export function scratchpadDeepLink(padId: string, key?: string): string | null {
  if (!ScratchpadPadId.safeParse(padId).success) return null;

  let encodedPad: string;

  try {
    encodedPad = encodeURIComponent(padId);
  } catch {
    return null;
  }

  const base = `${WERK_SCHEME_PREFIX}scratchpad/${encodedPad}`;
  if (key === undefined || key.length === 0) return base;

  if (hasControlChar(key) || !ScratchpadEntryKey.safeParse(key).success) {
    return null;
  }

  let encodedKey: string;

  try {
    encodedKey = encodeURIComponent(key);
  } catch {
    return null;
  }

  if (key === '.' || key === '..') {
    return `${base}?key=${encodedKey}`;
  }

  return `${base}/${encodedKey}`;
}

/**
 * Parses and validates a `boxy://scratchpad/<padId>`, `werk://scratchpad/<padId>`,
 * `werk://scratchpad/<padId>/<key>`, or `werk://scratchpad/<padId>?key=<key>` (or legacy
 * `loop://scratchpad/...`) deep link. Invalid or malformed URLs return `null`.
 */
export function parseScratchpadDeepLink(
  link: string | undefined,
): ScratchpadLinkTarget | null {
  const trimmed = link?.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;

  const lower = trimmed.toLowerCase();
  const matchedPrefix = SCRATCHPAD_LINK_PREFIXES.find(prefix =>
    lower.startsWith(prefix),
  );

  if (!matchedPrefix) return null;

  // Validate every raw path segment (including percent-encoded dot segments) before URL normalization.
  const afterPrefix = trimmed.slice(matchedPrefix.length);
  const queryOrHashIdx = afterPrefix.search(/[?#]/);
  const rawAfterPrefix =
    queryOrHashIdx === -1 ? afterPrefix : afterPrefix.slice(0, queryOrHashIdx);

  for (const segment of rawAfterPrefix.split('/')) {
    if (!segment) continue;

    let decodedSegment: string;

    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      return null;
    }

    if (decodedSegment === '.' || decodedSegment === '..') return null;
  }

  let parsed: URL;

  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.hostname.toLowerCase() !== 'scratchpad') return null;

  const rawPath = rawAfterPrefix.replace(/^\/+/, '');
  if (!rawPath) return null;

  const slashIdx = rawPath.indexOf('/');
  const rawPadId = slashIdx === -1 ? rawPath : rawPath.slice(0, slashIdx);
  const rawPathKey = slashIdx === -1 ? '' : rawPath.slice(slashIdx + 1);

  let padId: string;

  try {
    padId = decodeURIComponent(rawPadId);
  } catch {
    return null;
  }

  const validPad = ScratchpadPadId.safeParse(padId);
  if (!validPad.success) return null;

  let key: string | null = null;

  if (rawPathKey) {
    try {
      key = decodeURIComponent(rawPathKey);
    } catch {
      return null;
    }
  } else {
    const queryKey = extractRawQueryKey(parsed.search);

    if (queryKey.present) {
      if (!queryKey.valid) return null;
      key = queryKey.value;
    }
  }

  if (key === null) return {padId: validPad.data};
  if (hasControlChar(key)) return null;

  const validKey = ScratchpadEntryKey.safeParse(key);
  if (!validKey.success) return null;

  return {padId: validPad.data, key: validKey.data};
}
