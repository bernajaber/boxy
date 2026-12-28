import {
  HOME_PLACEHOLDER,
  PROJECT_PLACEHOLDER,
  REDACTED_SECRET,
} from '@n8n-werk/protocol/host-api/thread-bundle';

import {EMAIL, findPersonalData} from '../pii-scan';
import {redactSecrets} from '../secret-scan';
import type {Pace} from './pace';

/** Where the thread's own files (attachments, canvases) live in the bundle's text, wherever the host keeps them. */
const THREAD_PLACEHOLDER = '$thread';

/** At most this many personal-data hits are listed; the rest are counted in the last one's place. */
const MAX_PERSONAL = 50;

export interface PersonalHit {
  kind: string;
  where: string;
  /** What was found: the email address, or a card number with all but its last 4 digits hidden. */
  value: string;
  snippet: string;
}

/** A folder, what it's written as in the bundle, and the pattern that finds it as a whole folder (see `folderPattern`). */
type PathSwap = [from: string, to: string, pattern: RegExp];

/** What cleaning a piece of text gave: the text, how many secrets it had, and the kinds of personal data in it. */
interface Cleaned {
  text: string;
  secrets: number;
  personal: string[];
}

/**
 * Cleans text on its way into a bundle: the exporter's folders become placeholders, secrets are replaced, and personal
 * data is noted (not removed) for the user to review. Folders are matched longest first, so a project inside the home
 * folder becomes `$project`, not `~/…`.
 */
export class Scrubber {
  secrets = 0;
  readonly personal: PersonalHit[] = [];
  private personalCount = 0;
  private readonly swaps: PathSwap[];

  /**
   * Text already cleaned, by what it was. A thread repeats a lot of text (each message's context, and the Context page
   * holds the conversation again), and scanning it for secrets is most of an export's time. Cleared by `forget`.
   */
  private cleaned = new Map<string, Cleaned>();

  constructor(
    folders: {home: string; projects: readonly string[]; thread: string},
    private readonly known: readonly string[],
  ) {
    const swaps: [from: string, to: string][] = [
      [folders.thread, THREAD_PLACEHOLDER],
      ...folders.projects.map((p, i): [string, string] => [
        p,
        projectPlaceholder(i),
      ]),
      [folders.home, HOME_PLACEHOLDER],
    ];

    // Compiled once here rather than for every string an export cleans.
    this.swaps = swaps
      .filter(([from]) => from.length > 1)
      .toSorted((a, b) => b[0].length - a[0].length)
      .map(([from, to]): PathSwap => [from, to, folderPattern(from)]);
  }

  /** One piece of text, with `where` naming it for the review list. */
  text(value: string, where: string): string {
    let cleaned = this.cleaned.get(value);

    if (!cleaned) {
      cleaned = this.clean(value);
      this.cleaned.set(value, cleaned);
    }

    // Counted and listed each time it appears, as if it had been scanned again.
    this.secrets += cleaned.secrets;
    this.notePersonal(cleaned.text, cleaned.personal, where);

    return cleaned.text;
  }

  /** Every string in a JSON value, cleaned one by one so the result is still valid JSON. Keys are left alone. */
  json<T>(value: T, where: string): T {
    return mapStrings(value, s => this.text(s, where)) as T;
  }

  /** `json` for a big value, letting other work run between strings so the main process isn't held. */
  async jsonPaced<T>(value: T, where: string, pace: Pace): Promise<T> {
    return (await mapStringsPaced(value, s => this.text(s, where), pace)) as T;
  }

  /** Drops the text kept by `text`, which can be as big as the thread, once the bulk of it has been cleaned. */
  forget(): void {
    this.cleaned = new Map();
  }

  /** Personal-data hits beyond the listed ones. */
  get morePersonal(): number {
    return this.personalCount - this.personal.length;
  }

  private clean(value: string): Cleaned {
    let out = value;
    for (const [from, to, pattern] of this.swaps)
      if (out.includes(from)) out = out.replace(pattern, to);
    const redacted = redactSecrets(out, this.known, REDACTED_SECRET);

    return {
      text: redacted.text,
      secrets: redacted.count,
      personal: findPersonalData(redacted.text),
    };
  }

  private notePersonal(
    text: string,
    kinds: readonly string[],
    where: string,
  ): void {
    for (const kind of kinds) {
      this.personalCount++;
      if (this.personal.length >= MAX_PERSONAL) continue;
      this.personal.push({kind, where, ...snippetOf(text, kind)});
    }
  }
}

/** `$project` for a project's first folder, `$project2`, `$project3`… for the rest. */
function projectPlaceholder(index: number): string {
  return index === 0
    ? PROJECT_PLACEHOLDER
    : `${PROJECT_PLACEHOLDER}${index + 1}`;
}

/**
 * The bundle's placeholders swapped for folders on this computer. `projects` are the project's folders, in order; a
 * placeholder for a folder it doesn't have falls back to its first. Only `~/` is a home folder, since a lone `~` is
 * ordinary text.
 */
export function restorePaths(
  text: string,
  folders: {home: string; projects: readonly string[]; thread: string},
): string {
  const first = folders.projects[0];

  return text
    .replace(/\$thread(?![\w.-])/g, () => folders.thread)
    .replace(/\$project(\d*)(?![\w.-])/g, (match, n: string) => {
      const index = n ? Number(n) - 1 : 0;

      return folders.projects[index] ?? first ?? match;
    })
    .replace(
      /(^|[\s"'`(=:[])~(?=\/)/g,
      (_, pre: string) => `${pre}${folders.home}`,
    );
}

/** Every string in a JSON value mapped by `fn`. */
export function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map(v => mapStrings(v, fn));
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]),
  );
}

/** An array or object being mapped: its keys (none for an array), its values, and those mapped so far. */
interface Open {
  keys: string[] | null;
  values: readonly unknown[];
  out: unknown[];
  next: number;
}

/** Above this length, a string can take a while to map, so the clock is checked after each one. */
const LONG_TEXT = 4096;

/**
 * `mapStrings`, with the same result and strings mapped in the same order, but walked with a stack of its own rather
 * than by recursion, so it can stop anywhere to let other work run.
 */
export async function mapStringsPaced(
  value: unknown,
  fn: (s: string) => string,
  pace: Pace,
): Promise<unknown> {
  const isOpen = (v: unknown): v is object =>
    v !== null && typeof v === 'object';

  const open = (v: object): Open => {
    if (Array.isArray(v)) return {keys: null, values: v, out: [], next: 0};
    const entries = Object.entries(v);

    return {
      keys: entries.map(([k]) => k),
      values: entries.map(([, x]) => x),
      out: [],
      next: 0,
    };
  };

  const close = ({keys, out}: Open): unknown =>
    keys ? Object.fromEntries(keys.map((k, i) => [k, out[i]])) : out;

  if (!isOpen(value)) return typeof value === 'string' ? fn(value) : value;
  const stack = [open(value)];
  let result: unknown;

  for (let top = stack.at(-1); top; top = stack.at(-1)) {
    if (top.next === top.values.length) {
      stack.pop();
      const done = close(top);
      const parent = stack.at(-1);
      if (parent) parent.out.push(done);
      else result = done;
      continue;
    }

    const v = top.values[top.next++];

    if (isOpen(v)) {
      stack.push(open(v));
      continue;
    }

    if (typeof v !== 'string') {
      top.out.push(v);
      continue;
    }

    top.out.push(fn(v));
    const wait = v.length > LONG_TEXT ? pace.due() : pace.step();
    if (wait) await wait;
  }

  return result;
}

/** Finds `from` wherever it's a whole folder: followed by a separator, the end, or something that isn't a name. */
function folderPattern(from: string): RegExp {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  return new RegExp(`${escaped}(?![\\w.-])`, 'g');
}

const CARD = /\b\d(?:[ -]?\d){12,18}\b/;

/** A few words around the hit, so the user can tell what it is without opening the file. */
function snippetOf(
  text: string,
  kind: string,
): {value: string; snippet: string} {
  const email = kind === 'email address';
  const match = (email ? EMAIL : CARD).exec(text);
  if (!match) return {value: '', snippet: ''};
  const start = Math.max(0, match.index - 30);
  const end = Math.min(text.length, match.index + match[0].length + 30);
  const value = email
    ? match[0]
    : `•••• ${match[0].replace(/\D/g, '').slice(-4)}`;

  return {
    value,
    snippet: `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`,
  };
}
