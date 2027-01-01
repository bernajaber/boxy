import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';

/** Base POSIX `strerror` strings that signal a sandbox-blocked write on macOS/Linux. */
const BASE_ERRNO_MSGIDS = [
  'Operation not permitted',
  'Read-only file system',
] as const;

/** Extra POSIX `strerror` strings checked under Linux Bubblewrap. */
const LINUX_ERRNO_MSGIDS = [
  'Permission denied',
  'Network is unreachable',
  'Device or resource busy',
] as const;

const ALL_ERRNO_MSGIDS = [...BASE_ERRNO_MSGIDS, ...LINUX_ERRNO_MSGIDS] as const;

const DEFAULT_LOCALE_DIRS = [
  '/usr/share/locale-langpack',
  '/usr/share/locale',
] as const;

const MO_MAGIC_LE = 0x950412de;
const MO_MAGIC_BE = 0xde120495;

export interface LocalizedErrnoMessages {
  readonly base: readonly string[];
  readonly linux: readonly string[];
}

const EMPTY: LocalizedErrnoMessages = {base: [], linux: []};
const cache = new Map<string, LocalizedErrnoMessages>();
const MAX_CACHE_ENTRIES = 32;

/**
 * Parses a GNU gettext `.mo` binary catalog and returns translations for the requested English `msgids`.
 * Returns an empty map on invalid or truncated buffers so a corrupt catalog never breaks sandbox execution.
 */
export function parseMoCatalog(
  buf: Buffer,
  msgids: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (buf.length < 28 || msgids.length === 0) return result;

  const magic = buf.readUInt32LE(0);
  let readU32: (offset: number) => number;

  if (magic === MO_MAGIC_LE) readU32 = off => buf.readUInt32LE(off);
  else if (magic === MO_MAGIC_BE) readU32 = off => buf.readUInt32BE(off);
  else return result;

  const count = readU32(8);
  const origTable = readU32(12);
  const transTable = readU32(16);

  if (
    count === 0 ||
    origTable + count * 8 > buf.length ||
    transTable + count * 8 > buf.length
  ) {
    return result;
  }

  const wanted = new Set(msgids);

  for (let i = 0; i < count && result.size < wanted.size; i++) {
    const origLen = readU32(origTable + i * 8);
    const origOff = readU32(origTable + i * 8 + 4);
    if (origOff + origLen > buf.length) continue;

    const orig = buf.subarray(origOff, origOff + origLen).toString('utf8');
    if (!wanted.has(orig)) continue;

    const transLen = readU32(transTable + i * 8);
    const transOff = readU32(transTable + i * 8 + 4);
    if (transLen === 0 || transOff + transLen > buf.length) continue;

    const raw = buf.subarray(transOff, transOff + transLen).toString('utf8');
    const nul = raw.indexOf('\0');
    const translated = (nul === -1 ? raw : raw.slice(0, nul)).trim();

    if (translated && translated.toLowerCase() !== orig.toLowerCase()) {
      result.set(orig, translated);
    }
  }

  return result;
}

/** Expands a POSIX locale tag like `pt_BR.UTF-8@euro` into GNU gettext lookup directories (`['pt_BR', 'pt']`). */
function expandLocale(raw: string): string[] {
  const cleaned = raw.trim().replace(/\..*$/, '').replace(/@.*$/, '');
  if (!cleaned || cleaned === 'C' || cleaned === 'POSIX') return [];
  if (cleaned === 'en' || cleaned.startsWith('en_')) return [];

  const sep = cleaned.indexOf('_');

  return sep > 0 ? [cleaned, cleaned.slice(0, sep)] : [cleaned];
}

/**
 * Returns non-English locale directory names in GNU gettext precedence order (`LANGUAGE`, then `LC_ALL` /
 * `LC_MESSAGES` / `LANG`). Returns empty when the active locale is `C`, `POSIX`, or English.
 */
export function localeCandidates(env: NodeJS.ProcessEnv): string[] {
  const lcAll = env.LC_ALL?.trim();
  if (lcAll === 'C' || lcAll === 'POSIX') return [];

  const effective = lcAll || env.LC_MESSAGES?.trim() || env.LANG?.trim() || '';
  if (effective === 'C' || effective === 'POSIX') return [];

  const out: string[] = [];
  const seen = new Set<string>();

  const add = (tag: string) => {
    for (const candidate of expandLocale(tag)) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
    }
  };

  if (env.LANGUAGE) {
    for (const part of env.LANGUAGE.split(':')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed === 'C' || trimmed === 'POSIX') break;
      add(trimmed);
    }
  }

  if (effective) add(effective);

  return out;
}

/**
 * Looks up localized libc `strerror` messages for the sandbox's active locale from system `libc.mo` catalogs.
 * Cached by locale environment variables; returns empty arrays immediately under C/POSIX/English locales.
 */
export function localizedErrnoMessages(
  env: NodeJS.ProcessEnv,
  localeDirs: readonly string[] = DEFAULT_LOCALE_DIRS,
): LocalizedErrnoMessages {
  const useDefaultCache = localeDirs === DEFAULT_LOCALE_DIRS;
  const cacheKey = useDefaultCache
    ? `${env.LANGUAGE ?? ''}\0${env.LC_ALL ?? ''}\0${env.LC_MESSAGES ?? ''}\0${env.LANG ?? ''}`
    : '';

  if (useDefaultCache) {
    const cached = cache.get(cacheKey);
    if (cached) return cached;
  }

  const candidates = localeCandidates(env);

  if (candidates.length === 0) {
    if (useDefaultCache) remember(cacheKey, EMPTY);

    return EMPTY;
  }

  const translations = new Map<string, string>();

  for (const locale of candidates) {
    for (const dir of localeDirs) {
      const moPath = path.join(dir, locale, 'LC_MESSAGES', 'libc.mo');
      if (!existsSync(moPath)) continue;

      try {
        const parsed = parseMoCatalog(readFileSync(moPath), ALL_ERRNO_MSGIDS);

        for (const [k, v] of parsed) {
          if (!translations.has(k)) translations.set(k, v);
        }
      } catch {
        // Ignore unreadable locale catalogs.
      }

      if (translations.size === ALL_ERRNO_MSGIDS.length) break;
    }

    if (translations.size === ALL_ERRNO_MSGIDS.length) break;
  }

  const base = BASE_ERRNO_MSGIDS.map(m => translations.get(m)).filter(
    (s): s is string => Boolean(s),
  );

  const linux = LINUX_ERRNO_MSGIDS.map(m => translations.get(m)).filter(
    (s): s is string => Boolean(s),
  );

  const result: LocalizedErrnoMessages =
    base.length === 0 && linux.length === 0 ? EMPTY : {base, linux};

  if (useDefaultCache) remember(cacheKey, result);

  return result;
}

function remember(key: string, value: LocalizedErrnoMessages): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }

  cache.set(key, value);
}
