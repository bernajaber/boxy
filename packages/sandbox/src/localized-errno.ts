import {existsSync, readdirSync, readFileSync} from 'node:fs';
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

/** Git config lock/write refusal templates that may omit `strerror` in non-English locales. */
const GIT_CONFIG_REFUSAL_MSGIDS = [
  'could not lock config file %s',
  'could not write config file %s',
] as const;

const DEFAULT_LOCALE_DIRS = [
  '/usr/share/locale-langpack',
  '/usr/share/locale',
  '/opt/homebrew/share/locale',
  '/usr/local/share/locale',
  '/Library/Developer/CommandLineTools/usr/share/locale',
] as const;

const MO_MAGIC_LE = 0x950412de;
const MO_MAGIC_BE = 0xde120495;

export interface FormatTemplate {
  readonly prefix: string;
  readonly suffix: string;
}

export interface LocalizedDenialCatalog {
  readonly base: readonly string[];
  readonly linux: readonly string[];
  readonly gitConfigRefusal: readonly FormatTemplate[];
}

const EMPTY: LocalizedDenialCatalog = {
  base: [],
  linux: [],
  gitConfigRefusal: [],
};

let defaultCatalog: LocalizedDenialCatalog | undefined;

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

function splitFormatTemplate(translated: string): FormatTemplate | undefined {
  const idx = translated.indexOf('%s');
  if (idx === -1) return undefined;
  const prefix = translated.slice(0, idx).toLowerCase();
  const suffix = translated.slice(idx + 2).toLowerCase();
  // Require at least some literal translated text so a degenerate `%s`-only entry can't match arbitrary lines.
  if (!prefix.trim() && !suffix.trim()) return undefined;

  return {prefix, suffix};
}

/**
 * Checks whether `lowerOutput` contains a line matching a localized `%s` format template (e.g. Git's
 * `"could not lock config file %s"` in any installed locale) with a non-empty argument in place of `%s`.
 */
export function matchesLocalizedTemplate(
  lowerOutput: string,
  templates: readonly FormatTemplate[],
): boolean {
  if (templates.length === 0) return false;

  for (const line of lowerOutput.split(/\r?\n/)) {
    if (!line) continue;

    for (const {prefix, suffix} of templates) {
      if (prefix && !line.includes(prefix)) continue;

      if (!suffix) {
        const at = line.indexOf(prefix) + prefix.length;
        if (line.slice(at).trim().length > 0) return true;
        continue;
      }

      const start = prefix ? line.indexOf(prefix) + prefix.length : 0;
      const end = line.indexOf(suffix, start);
      if (end > start && line.slice(start, end).trim().length > 0) return true;
    }
  }

  return false;
}

/**
 * Loads localized `libc.mo` (`strerror`) and `git.mo` (config lock/write refusal) translations across all
 * installed locales in `localeDirs`. Scanning all installed locales rather than only `process.env` ensures
 * denials are recognized even when a sandboxed child command selects a different locale than the host app.
 *
 * Called lazily only on non-zero exits that did not already match English denial patterns, and cached once
 * per process for the default system locale directories.
 */
export function localizedDenialCatalog(
  localeDirs: readonly string[] = DEFAULT_LOCALE_DIRS,
): LocalizedDenialCatalog {
  const useDefault = localeDirs === DEFAULT_LOCALE_DIRS;
  if (useDefault && defaultCatalog) return defaultCatalog;

  const baseSet = new Set<string>();
  const linuxSet = new Set<string>();
  const templateMap = new Map<string, FormatTemplate>();

  for (const dir of localeDirs) {
    if (!existsSync(dir)) continue;

    let locales: string[];

    try {
      locales = readdirSync(dir);
    } catch {
      continue;
    }

    for (const locale of locales) {
      if (
        !locale ||
        locale === 'C' ||
        locale === 'POSIX' ||
        locale === 'en' ||
        locale.startsWith('en_')
      ) {
        continue;
      }

      const messagesDir = path.join(dir, locale, 'LC_MESSAGES');
      const libcMo = path.join(messagesDir, 'libc.mo');

      if (existsSync(libcMo)) {
        try {
          const parsed = parseMoCatalog(readFileSync(libcMo), ALL_ERRNO_MSGIDS);

          for (const id of BASE_ERRNO_MSGIDS) {
            const tr = parsed.get(id);
            if (tr) baseSet.add(tr.toLowerCase());
          }

          for (const id of LINUX_ERRNO_MSGIDS) {
            const tr = parsed.get(id);
            if (tr) linuxSet.add(tr.toLowerCase());
          }
        } catch {
          // Ignore unreadable locale catalogs.
        }
      }

      const gitMo = path.join(messagesDir, 'git.mo');

      if (existsSync(gitMo)) {
        try {
          const parsed = parseMoCatalog(
            readFileSync(gitMo),
            GIT_CONFIG_REFUSAL_MSGIDS,
          );

          for (const id of GIT_CONFIG_REFUSAL_MSGIDS) {
            const tr = parsed.get(id);
            if (!tr) continue;
            const tpl = splitFormatTemplate(tr);
            if (tpl) templateMap.set(`${tpl.prefix}\0${tpl.suffix}`, tpl);
          }
        } catch {
          // Ignore unreadable locale catalogs.
        }
      }
    }
  }

  const catalog: LocalizedDenialCatalog =
    baseSet.size === 0 && linuxSet.size === 0 && templateMap.size === 0
      ? EMPTY
      : {
          base: [...baseSet],
          linux: [...linuxSet],
          gitConfigRefusal: [...templateMap.values()],
        };

  if (useDefault) defaultCatalog = catalog;

  return catalog;
}
