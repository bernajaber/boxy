import {constants} from 'node:fs';
import {access, open, readdir, realpath} from 'node:fs/promises';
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

/** Git config lock refusal template that omits `strerror` in non-English locales (e.g. `git branch -m`). */
const GIT_CONFIG_LOCK_MSGIDS = ['could not lock config file %s'] as const;

const STATIC_LOCALE_DIRS = [
  '/usr/share/locale-langpack',
  '/usr/share/locale',
  '/opt/homebrew/share/locale',
  '/usr/local/share/locale',
  '/opt/local/share/locale',
  '/home/linuxbrew/.linuxbrew/share/locale',
  '/Library/Developer/CommandLineTools/usr/share/locale',
] as const;

const MO_MAGIC_LE = 0x950412de;
const MO_MAGIC_BE = 0xde120495;
/** Upper bound on a single `.mo` catalog read (real `git.mo`/`libc.mo` files are ~100-800 KB). */
export const MAX_MO_BYTES = 4 * 1024 * 1024;
/** Upper bound on catalog entries to prevent pathological loops on malformed files. */
export const MAX_MO_ENTRIES = 65_536;
/** Upper bound on locale directories scanned per root. */
export const MAX_LOCALE_ENTRIES_PER_DIR = 256;
/** Upper bound on total `.mo` files opened during one catalog scan. */
export const MAX_TOTAL_MO_FILES = 512;
/** Default max time `LocalSandbox.exec` waits for async catalog loading before falling back cleanly. */
export const CATALOG_LOAD_TIMEOUT_MS = 250;

/** Protected `.git` config paths where an errno-less lock refusal indicates a sandbox block. */
const PROTECTED_GIT_CONFIG_PATH =
  /(?:^|[/\\])\.git[/\\](?:config(?:\.worktree)?|worktrees[/\\][^/\\]+[/\\]config\.worktree)$/i;

export interface FormatTemplate {
  readonly prefix: string;
  readonly suffix: string;
}

export interface LocalizedDenialCatalog {
  readonly base: readonly string[];
  readonly linux: readonly string[];
  readonly gitConfigLock: readonly FormatTemplate[];
}

export interface CatalogDiscoveryOptions {
  /** Override `PATH` (e.g. from an inline shell assignment) when resolving the active `git` binary. */
  readonly pathEnv?: string;
  /** Override `GIT_TEXTDOMAINDIR` (e.g. from an inline shell assignment or child env). */
  readonly textdomainDir?: string;
  /** Explicit catalog roots (for unit tests); bypasses discovery and caching. */
  readonly localeDirs?: readonly string[];
}

export const EMPTY_LOCALIZED_CATALOG: LocalizedDenialCatalog = {
  base: [],
  linux: [],
  gitConfigLock: [],
};

const MAX_CACHE_ENTRIES = 8;
const catalogCache = new Map<string, Promise<LocalizedDenialCatalog>>();

/**
 * Parses a GNU gettext `.mo` binary catalog and returns translations for the requested English `msgids`.
 * Returns an empty map on invalid, oversized, or truncated buffers so a corrupt catalog never breaks execution.
 */
export function parseMoCatalog(
  buf: Buffer,
  msgids: readonly string[],
): Map<string, string> {
  const result = new Map<string, string>();

  if (buf.length < 28 || buf.length > MAX_MO_BYTES || msgids.length === 0) {
    return result;
  }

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
    count > MAX_MO_ENTRIES ||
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
  if (!prefix.trim() && !suffix.trim()) return undefined;

  return {prefix, suffix};
}

/**
 * Checks whether `lowerOutput` contains a line matching a localized `"could not lock config file %s"` template
 * whose `%s` argument is a sandbox-protected `.git/config*` path with NO trailing `: <reason>` (so lock
 * contention like `: File exists` / `: Arquivo existe` is not misclassified as a sandbox denial).
 */
export function matchesProtectedGitConfigLock(
  lowerOutput: string,
  templates: readonly FormatTemplate[],
): boolean {
  if (templates.length === 0) return false;

  for (const line of lowerOutput.split(/\r?\n/)) {
    if (!line) continue;

    for (const {prefix, suffix} of templates) {
      if (prefix && !line.includes(prefix)) continue;

      const start = prefix ? line.indexOf(prefix) + prefix.length : 0;
      let captured: string;

      if (!suffix) {
        captured = line.slice(start).trim();
      } else {
        const end = line.indexOf(suffix, start);
        if (end <= start) continue;
        // Reject trailing `: <reason>` after suffix (e.g. lock contention with an explicit non-denial errno).
        if (line.slice(end + suffix.length).trim().length > 0) continue;
        captured = line.slice(start, end).trim();
      }

      // Do not strip `: <reason>` — explicit errno reasons are handled by DENIED / libc.mo.
      const cleaned = captured.replace(/^['"`]+|['"`]+$/g, '').trim();

      if (PROTECTED_GIT_CONFIG_PATH.test(cleaned)) return true;
    }
  }

  return false;
}

/**
 * Opens a regular `.mo` file non-blockingly without following symlinks and verifies type + size on the open
 * descriptor so FIFOs, devices, symlinks, and oversized files can never stall or escape bounds.
 */
async function readBoundedRegularMo(filePath: string): Promise<Buffer | null> {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);

  let fh;

  try {
    fh = await open(filePath, flags);
  } catch {
    return null;
  }

  try {
    const fdStat = await fh.stat();

    if (!fdStat.isFile() || fdStat.size < 28 || fdStat.size > MAX_MO_BYTES) {
      return null;
    }

    const buf = Buffer.allocUnsafe(fdStat.size);
    const {bytesRead} = await fh.read(buf, 0, fdStat.size, 0);

    return bytesRead === fdStat.size ? buf : buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Extracts inline `PATH=...` and `GIT_TEXTDOMAINDIR=...` overrides from a shell command string when present. */
export function extractInlineLocaleDiscovery(command: string): {
  pathEnv?: string;
  textdomainDir?: string;
} {
  const readVar = (name: string): string | undefined => {
    const match = new RegExp(
      `(?:^|[\\s;&|])${name}=(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|([^\\s;&|]+))`,
    ).exec(command);

    return match?.[1] ?? match?.[2] ?? match?.[3];
  };

  const pathEnv = readVar('PATH');
  const textdomainDir = readVar('GIT_TEXTDOMAINDIR');

  return {
    ...(pathEnv && {pathEnv}),
    ...(textdomainDir && {textdomainDir}),
  };
}

/** Discovers locale roots for the active `git` binary, `GIT_TEXTDOMAINDIR`, and standard OS prefixes. */
async function discoverLocaleDirs(
  opts: CatalogDiscoveryOptions = {},
): Promise<string[]> {
  const dirs = new Set<string>();

  for (const rawDir of [opts.textdomainDir, process.env.GIT_TEXTDOMAINDIR]) {
    const trimmed = rawDir?.trim();
    if (trimmed && path.isAbsolute(trimmed)) dirs.add(trimmed);
  }

  const combinedPath = [opts.pathEnv, process.env.PATH]
    .filter(Boolean)
    .join(path.delimiter);

  for (const entry of combinedPath.split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    const candidate = path.join(entry, 'git');

    try {
      await access(candidate, constants.X_OK);
      const resolved = await realpath(candidate);
      dirs.add(path.resolve(path.dirname(resolved), '..', 'share', 'locale'));
      break;
    } catch {
      // Not executable here; continue scanning PATH.
    }
  }

  for (const dir of STATIC_LOCALE_DIRS) dirs.add(dir);

  return [...dirs];
}

async function scanLocaleDirs(
  dirs: readonly string[],
): Promise<LocalizedDenialCatalog> {
  const baseSet = new Set<string>();
  const linuxSet = new Set<string>();
  const templateMap = new Map<string, FormatTemplate>();
  let filesOpened = 0;

  for (const dir of dirs) {
    if (filesOpened >= MAX_TOTAL_MO_FILES) break;
    let locales: string[];

    try {
      locales = await readdir(dir);
    } catch {
      continue;
    }

    const boundedLocales = locales.slice(0, MAX_LOCALE_ENTRIES_PER_DIR);

    for (const locale of boundedLocales) {
      if (filesOpened >= MAX_TOTAL_MO_FILES) break;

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
      filesOpened += 2;

      const [libcBuf, gitBuf] = await Promise.all([
        readBoundedRegularMo(path.join(messagesDir, 'libc.mo')),
        readBoundedRegularMo(path.join(messagesDir, 'git.mo')),
      ]);

      if (libcBuf) {
        const parsed = parseMoCatalog(libcBuf, ALL_ERRNO_MSGIDS);

        for (const id of BASE_ERRNO_MSGIDS) {
          const tr = parsed.get(id);
          if (tr) baseSet.add(tr.toLowerCase());
        }

        for (const id of LINUX_ERRNO_MSGIDS) {
          const tr = parsed.get(id);
          if (tr) linuxSet.add(tr.toLowerCase());
        }
      }

      if (gitBuf) {
        const parsed = parseMoCatalog(gitBuf, GIT_CONFIG_LOCK_MSGIDS);

        for (const id of GIT_CONFIG_LOCK_MSGIDS) {
          const tr = parsed.get(id);
          if (!tr) continue;
          const tpl = splitFormatTemplate(tr);
          if (tpl) templateMap.set(`${tpl.prefix}\0${tpl.suffix}`, tpl);
        }
      }
    }
  }

  return baseSet.size === 0 && linuxSet.size === 0 && templateMap.size === 0
    ? EMPTY_LOCALIZED_CATALOG
    : {
        base: [...baseSet],
        linux: [...linuxSet],
        gitConfigLock: [...templateMap.values()],
      };
}

/**
 * Asynchronously loads localized `libc.mo` (`strerror`) and `git.mo` (config lock refusal) catalogs across
 * installed locales using bounded non-blocking regular-file reads so child-selected locales are recognized
 * without blocking the host event loop.
 */
export function loadLocalizedDenialCatalog(
  opts: CatalogDiscoveryOptions = {},
): Promise<LocalizedDenialCatalog> {
  if (opts.localeDirs) return scanLocaleDirs(opts.localeDirs);

  const key = `${opts.pathEnv ?? ''}\0${opts.textdomainDir ?? ''}\0${process.env.PATH ?? ''}\0${process.env.GIT_TEXTDOMAINDIR ?? ''}`;
  let pending = catalogCache.get(key);

  if (!pending) {
    if (catalogCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = catalogCache.keys().next().value;
      if (oldest !== undefined) catalogCache.delete(oldest);
    }

    pending = discoverLocaleDirs(opts).then(scanLocaleDirs);
    catalogCache.set(key, pending);
  }

  return pending;
}

/**
 * Races `load` against `timeoutMs` (unref'd timer) so a slow filesystem never stalls command completion;
 * falls back cleanly to `EMPTY_LOCALIZED_CATALOG` on timeout without altering command output.
 */
export async function loadLocalizedDenialCatalogBounded(
  timeoutMs = CATALOG_LOAD_TIMEOUT_MS,
  opts: CatalogDiscoveryOptions = {},
  loader: (
    o: CatalogDiscoveryOptions,
  ) => Promise<LocalizedDenialCatalog> = loadLocalizedDenialCatalog,
): Promise<LocalizedDenialCatalog> {
  if (timeoutMs <= 0) return EMPTY_LOCALIZED_CATALOG;

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      loader(opts),
      new Promise<LocalizedDenialCatalog>(resolve => {
        timer = setTimeout(() => resolve(EMPTY_LOCALIZED_CATALOG), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return EMPTY_LOCALIZED_CATALOG;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
