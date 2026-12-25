import {spawn} from 'node:child_process';
import {basename, isAbsolute, relative, resolve, sep} from 'node:path';

import {acquireWatch} from '../file-watch';
import {parseWslUncPath} from '../wsl/wsl';

/** Upper bound per root, matching workspace-fs.ts. */
export const MAX_FILES_LISTED = 200_000;
/** Default number of top file matches returned. */
export const MAX_FILE_MATCHES = 100;

/**
 * Memory, CPU, and handle budgets:
 * - At most 3 local roots and 3 cloud roots indexed at once (active checkout + recent worktrees).
 * - At most 150,000 total indexed file entries across all cached roots (~10–20 MB ceiling).
 * - Unused roots evict after 2 minutes, releasing both memory and their shared watcher handle.
 * - Tables above 50,000 files skip pre-lowercased duplicates to halve heap usage on large monorepos.
 */
const DEFAULT_MAX_CACHED_ROOTS = 3;
const DEFAULT_MAX_TOTAL_FILES = 150_000;
const DEFAULT_IDLE_TTL_MS = 2 * 60_000;
const DEFAULT_WATCHED_TTL_MS = 30_000;
const DEFAULT_UNWATCHED_TTL_MS = 15_000;
const DEFAULT_CLOUD_TTL_MS = 60_000;
const DEFAULT_REFRESH_WAIT_MS = 150;
const DEFAULT_LARGE_REPO_THRESHOLD = 20_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_PRE_LOWER_THRESHOLD = 50_000;
const MAX_PREFIX_CACHE_INDICES = 20_000;

/** Fast char-code word-boundary check matching `/[\s/._-]/`. */
function isWordSep(code: number): boolean {
  return (
    code === 47 || // /
    code === 46 || // .
    code === 95 || // _
    code === 45 || // -
    code === 32 || // space
    code === 9 || // tab
    code === 10 || // LF
    code === 13 // CR
  );
}

/** Normalizes a user file-search query once per search. */
export function normalizeFileQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, '');
}

/**
 * Zero-allocation subsequence match starting at `start` in `t`, scored identically to `fuzzy(q, t.slice(start))`:
 * prefix and word-start hits rank first; -1 for no match.
 */
function fuzzyFrom(q: string, t: string, start: number): number {
  const at = t.indexOf(q, start);
  if (at === start) return 1000;
  if (at > start)
    return (isWordSep(t.charCodeAt(at - 1)) ? 800 : 500) - (at - start);

  let i = 0;
  let s = 0;
  const qLen = q.length;
  const tLen = t.length;

  for (let j = start; j < tLen && i < qLen; j++) {
    if (t.charCodeAt(j) === q.charCodeAt(i)) {
      s += j === start || isWordSep(t.charCodeAt(j - 1)) ? 10 : 1;
      i++;
    }
  }

  return i === qLen ? s : -1;
}

/**
 * Scores a pre-lowercased path with its precomputed `nameOffset` (index after last `/`) against a normalized query.
 * Equivalent to `pathScore(query, path)` without per-file allocations or regexes.
 */
export function scoreIndexedPath(
  q: string,
  lowerPath: string,
  nameOffset: number,
  pathStart = 0,
): number {
  const nameLen = lowerPath.length - nameOffset;
  const inName = fuzzyFrom(q, lowerPath, nameOffset);
  if (inName >= 0) return 10_000 + inName - nameLen;
  const inPath = fuzzyFrom(q, lowerPath, pathStart);

  return inPath < 0 ? -1 : inPath - (lowerPath.length - pathStart) / 100;
}

function toLowerAscii(c: number): number {
  return c >= 65 && c <= 90 ? c + 32 : c;
}

/**
 * Zero-allocation ASCII case-insensitive variant of `fuzzyFrom`.
 * Returns `-2` if any non-ASCII code point is encountered so the caller can fall back to `toLowerCase()`.
 */
function fuzzyFromAsciiCI(q: string, t: string, start: number): number {
  const qLen = q.length;
  const tLen = t.length;
  if (qLen === 0) return 1000;

  const q0 = q.charCodeAt(0);
  const limit = tLen - qLen;
  let at = -1;

  for (let pos = start; pos <= limit; pos++) {
    const c = t.charCodeAt(pos);
    if (c > 127) return -2;
    if (toLowerAscii(c) !== q0) continue;

    let k = 1;

    for (; k < qLen; k++) {
      const ck = t.charCodeAt(pos + k);
      if (ck > 127) return -2;
      if (toLowerAscii(ck) !== q.charCodeAt(k)) break;
    }

    if (k === qLen) {
      at = pos;
      break;
    }
  }

  if (at === start) return 1000;

  if (at > start) {
    return (isWordSep(t.charCodeAt(at - 1)) ? 800 : 500) - (at - start);
  }

  let i = 0;
  let s = 0;

  for (let j = start; j < tLen && i < qLen; j++) {
    const c = t.charCodeAt(j);
    if (c > 127) return -2;

    if (toLowerAscii(c) === q.charCodeAt(i)) {
      s += j === start || isWordSep(t.charCodeAt(j - 1)) ? 10 : 1;
      i++;
    }
  }

  return i === qLen ? s : -1;
}

/**
 * Scores a raw (mixed-case) path without allocating `toLowerCase()` strings on ASCII paths; falls back to
 * `scoreIndexedPath(q, rawPath.toLowerCase(), ...)` for non-ASCII paths.
 */
export function scorePathCaseInsensitive(
  q: string,
  rawPath: string,
  nameOffset: number,
  pathStart = 0,
): number {
  const nameLen = rawPath.length - nameOffset;
  const inName = fuzzyFromAsciiCI(q, rawPath, nameOffset);

  if (inName === -2) {
    return scoreIndexedPath(q, rawPath.toLowerCase(), nameOffset, pathStart);
  }

  if (inName >= 0) return 10_000 + inName - nameLen;

  const inPath = fuzzyFromAsciiCI(q, rawPath, pathStart);

  if (inPath === -2) {
    return scoreIndexedPath(q, rawPath.toLowerCase(), nameOffset, pathStart);
  }

  return inPath < 0 ? -1 : inPath - (rawPath.length - pathStart) / 100;
}

function isIgnoreRulesFile(rel: string): boolean {
  const base = basename(rel);

  return base === '.gitignore' || base === '.ignore' || base === '.rgignore';
}

/** Bounded min-heap keeping only the highest-scoring `limit` paths. */
export class TopKMatches {
  private readonly paths: string[] = [];
  private readonly scores: number[] = [];

  constructor(private readonly limit: number = MAX_FILE_MATCHES) {}

  push(path: string, score: number): void {
    const n = this.scores.length;

    if (n < this.limit) {
      this.paths.push(path);
      this.scores.push(score);
      this.siftUp(n);

      return;
    }

    if (score <= this.scores[0]!) return;
    this.paths[0] = path;
    this.scores[0] = score;
    this.siftDown(0);
  }

  /** Returns winning paths sorted best-first. */
  toSortedPaths(): string[] {
    const pairs = this.paths.map((path, i) => ({
      path,
      score: this.scores[i]!,
    }));

    pairs.sort((a, b) => b.score - a.score);

    return pairs.map(p => p.path);
  }

  private siftUp(idx: number): void {
    let i = idx;

    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.scores[parent]! <= this.scores[i]!) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  private siftDown(idx: number): void {
    let i = idx;
    const n = this.scores.length;

    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;

      if (left < n && this.scores[left]! < this.scores[smallest]!)
        smallest = left;
      if (right < n && this.scores[right]! < this.scores[smallest]!)
        smallest = right;
      if (smallest === i) break;
      this.swap(i, smallest);
      i = smallest;
    }
  }

  private swap(a: number, b: number): void {
    const tmpP = this.paths[a]!;
    this.paths[a] = this.paths[b]!;
    this.paths[b] = tmpP;
    const tmpS = this.scores[a]!;
    this.scores[a] = this.scores[b]!;
    this.scores[b] = tmpS;
  }
}

/** Immutable flat table for one indexed root; replaced atomically on refresh. */
interface IndexedTable {
  readonly paths: readonly string[];
  /** Omitted on very large tables to halve heap memory. */
  readonly lowerPaths?: readonly string[];
  readonly nameOffsets: Int32Array;
  readonly count: number;
}

/** Cached matching indices from the previous query on a table, used for progressive prefix narrowing. */
interface PrefixCache {
  readonly query: string;
  readonly subPrefix: string;
  readonly indices: readonly number[];
}

function buildTable(
  files: string[],
  preLowerThreshold = DEFAULT_PRE_LOWER_THRESHOLD,
): IndexedTable {
  const count = files.length;
  const nameOffsets = new Int32Array(count);
  const preLower = count <= preLowerThreshold;
  const lowerPaths: string[] | undefined = preLower ? [] : undefined;

  for (let i = 0; i < count; i++) {
    const p = files[i]!;
    nameOffsets[i] = p.lastIndexOf('/') + 1;
    if (lowerPaths) lowerPaths.push(p.toLowerCase());
  }

  return {paths: files, lowerPaths, nameOffsets, count};
}

/**
 * Returns the POSIX-normalized relative path of `targetAbs` inside `rootAbs`, or `null` if outside.
 */
function relativeInside(rootAbs: string, targetAbs: string): string | null {
  const rel = relative(rootAbs, targetAbs);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return null;

  return rel.split('\\').join('/');
}

/** Runs `rg --files`; entries in `globs` are `-g` globs, except `--no-ignore`. */
function rgFiles(
  cwd: string,
  globs: string[],
  hidden = true,
  signal?: AbortSignal,
  forceLocal = false,
): Promise<string[]> {
  if (signal?.aborted) return Promise.resolve([]);

  const args = ['--files', ...(hidden ? ['--hidden'] : []), '--color=never'];

  for (const g of globs)
    if (g === '--no-ignore') args.push(g);
    else args.push('-g', g);

  const wsl =
    !forceLocal && process.platform === 'win32' ? parseWslUncPath(cwd) : null;

  const cmd = wsl ? 'wsl.exe' : 'rg';
  const argv = wsl
    ? ['-d', wsl.distro, '--cd', wsl.linuxPath, '--exec', 'rg', ...args, '.']
    : [...args, '.'];

  return new Promise((resolvePromise, reject) => {
    const rg = spawn(cmd, argv, {
      ...(wsl ? {} : {cwd}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const files: string[] = [];
    let rest = '';
    let stderr = '';
    let settled = false;

    const pushLine = (line: string) => {
      if (!line || files.length >= MAX_FILES_LISTED) return;
      files.push(
        line
          .replace(/^\.[\\/]/, '')
          .split('\\')
          .join('/'),
      );
    };

    const onAbort = () => {
      rg.kill();
    };

    signal?.addEventListener('abort', onAbort, {once: true});

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolvePromise(files);
    };

    rg.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (files.length >= MAX_FILES_LISTED) return;
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop() ?? '';

      for (const l of lines) {
        pushLine(l);

        if (files.length >= MAX_FILES_LISTED) {
          rg.kill();
          break;
        }
      }
    });

    rg.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    rg.on('error', err =>
      finish(
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? new Error('File search needs ripgrep (rg) installed.')
          : err,
      ),
    );

    // 0: files, 1: none, 2: some unreadable (still a list), a signal: we had enough or were aborted.
    rg.on('close', (code, closeSignal) => {
      if (signal?.aborted) return finish();

      if (
        wsl &&
        (code === 127 ||
          (code !== 0 && /execvp|no such file|not found/i.test(stderr)))
      ) {
        signal?.removeEventListener('abort', onAbort);

        if (!settled) {
          settled = true;
          void rgFiles(cwd, globs, hidden, signal, true).then(
            resolvePromise,
            reject,
          );
        }

        return;
      }

      if (rest) pushLine(rest);

      if (code === 0 || code === 1 || code === 2 || closeSignal) finish();
      else finish(new Error(stderr.trim() || `ripgrep exited with ${code}`));
    });
  });
}

/**
 * Every file in a local folder, as ripgrep sees them (honouring .gitignore, .git out). Git folders include hidden files
 * plus gitignored `.env*` files; gitless folders skip dotfiles/dotfolders so internal state like `.n8n-loop` stays hidden.
 */
export async function listLocalFiles(
  cwd: string,
  hidden = true,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!hidden) return rgFiles(cwd, ['!.git'], false, signal);

  const [files, env] = await Promise.all([
    rgFiles(cwd, ['!.git'], true, signal),
    rgFiles(
      cwd,
      [
        '--no-ignore',
        '.env*',
        '!**/.git',
        '!**/node_modules',
        '!**/dist',
        '!**/build',
        '!**/.turbo',
      ],
      true,
      signal,
    ).catch(() => [] as string[]),
  ]);

  if (signal?.aborted || env.length === 0) return files;

  const seen = new Set(files);

  for (const f of env) {
    if (files.length >= MAX_FILES_LISTED) break;

    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }

  return files;
}

interface LocalRootEntry {
  readonly key: string;
  readonly abs: string;
  readonly hidden: boolean;
  table: IndexedTable;
  lastSearch?: PrefixCache;
  lastUsedAt: number;
  scannedAt: number;
  watched: boolean;
  watchRelease?: () => void;
  dirty: boolean;
  /** Monotonic counter bumped on every watcher or UI mutation; detects changes arriving mid-scan. */
  changeSeq: number;
  /** Coalesced in-flight scan/refresh promise for this root. */
  refreshing?: Promise<void>;
}

interface CloudRootEntry {
  readonly key: string;
  table: IndexedTable;
  lastSearch?: PrefixCache;
  lastUsedAt: number;
  fetchedAt: number;
}

export interface WorkspaceFileIndexOptions {
  maxCachedRoots?: number;
  maxTotalFiles?: number;
  idleTtlMs?: number;
  /** Max age before a watched root refreshes lazily on warm/search (catches external changes in watcher-ignored dirs). */
  watchedTtlMs?: number;
  unwatchedTtlMs?: number;
  cloudTtlMs?: number;
  /** Max time a dirty search waits for an in-flight refresh before returning stale matches. */
  refreshWaitMs?: number;
  /** Above this file count, dirty searches return stale matches immediately (0ms wait) unless 0 matches are found. */
  largeRepoThreshold?: number;
  sweepIntervalMs?: number;
  preLowerThreshold?: number;
  /** Injectable scanner for tests. */
  listLocal?: (
    cwd: string,
    hidden: boolean,
    signal?: AbortSignal,
  ) => Promise<string[]>;
  /** Injectable watcher for tests. */
  watch?: typeof acquireWatch;
  /** Injectable clock for tests. */
  now?: () => number;
}

/**
 * Bounded, stale-while-revalidate in-memory filename index for Quick Open and `@` mentions.
 *
 * - Watches with the same `.git` exclusion as `rg --files`, marking dirty in O(1) without background rescans.
 * - Never rescans in the background while idle; marks dirty lazily and refreshes on warm/search.
 * - Awaits fast refreshes up to `refreshWaitMs` (and always awaits if stale search finds 0 matches) so recently
 *   introduced or renamed files are found reliably without blocking huge monorepos.
 * - Uses progressive prefix narrowing on immutable flat arrays so keystrokes after the 1st char run in <0.2ms.
 */
export class WorkspaceFileIndex {
  private readonly maxCachedRoots: number;
  private readonly maxTotalFiles: number;
  private readonly idleTtlMs: number;
  private readonly watchedTtlMs: number;
  private readonly unwatchedTtlMs: number;
  private readonly cloudTtlMs: number;
  private readonly refreshWaitMs: number;
  private readonly largeRepoThreshold: number;
  private readonly preLowerThreshold: number;
  private readonly listLocalFn: (
    cwd: string,
    hidden: boolean,
    signal?: AbortSignal,
  ) => Promise<string[]>;
  private readonly watchFn: typeof acquireWatch;
  private readonly now: () => number;

  private readonly local = new Map<string, LocalRootEntry>();
  private readonly localColdScans = new Map<
    string,
    {
      abs: string;
      promise: Promise<LocalRootEntry | undefined>;
      markDirty: () => void;
    }
  >();
  private readonly cloud = new Map<string, CloudRootEntry>();
  private readonly cloudInFlight = new Map<
    string,
    Promise<CloudRootEntry | undefined>
  >();
  private readonly cloudInvalidatedGen = new Map<string, number>();
  private totalFiles = 0;
  private disposed = false;
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(opts: WorkspaceFileIndexOptions = {}) {
    this.maxCachedRoots = opts.maxCachedRoots ?? DEFAULT_MAX_CACHED_ROOTS;
    this.maxTotalFiles = opts.maxTotalFiles ?? DEFAULT_MAX_TOTAL_FILES;
    this.idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.watchedTtlMs = opts.watchedTtlMs ?? DEFAULT_WATCHED_TTL_MS;
    this.unwatchedTtlMs = opts.unwatchedTtlMs ?? DEFAULT_UNWATCHED_TTL_MS;
    this.cloudTtlMs = opts.cloudTtlMs ?? DEFAULT_CLOUD_TTL_MS;
    this.refreshWaitMs = opts.refreshWaitMs ?? DEFAULT_REFRESH_WAIT_MS;
    this.largeRepoThreshold =
      opts.largeRepoThreshold ?? DEFAULT_LARGE_REPO_THRESHOLD;

    this.preLowerThreshold =
      opts.preLowerThreshold ?? DEFAULT_PRE_LOWER_THRESHOLD;

    this.listLocalFn = opts.listLocal ?? listLocalFiles;
    this.watchFn = opts.watch ?? acquireWatch;
    this.now = opts.now ?? Date.now;

    const sweepMs = opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;

    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => this.evictExpired(), sweepMs);
      this.sweepTimer.unref();
    }
  }

  /** Diagnostics for tests and telemetry. */
  stats(): {localRoots: number; cloudRoots: number; totalFiles: number} {
    return {
      localRoots: this.local.size,
      cloudRoots: this.cloud.size,
      totalFiles: this.totalFiles,
    };
  }

  /**
   * Warms the index for `absDir` in the background (fire-and-forget). Safe to call on modal open or `@` trigger.
   */
  warmLocal(absDir: string, hidden: boolean): void {
    if (this.disposed) return;
    const abs = resolve(absDir);
    const key = this.localKey(abs, hidden);
    const existing = this.local.get(key);

    if (existing) {
      existing.lastUsedAt = this.now();

      if (this.needsRefresh(existing)) {
        void this.refreshLocal(existing).catch(() => {});
      }

      return;
    }

    if (this.localColdScans.has(key)) return;
    void this.coldScanLocal(abs, hidden).catch(() => {});
  }

  /**
   * Searches one local directory and pushes winning matches (prefixed with `mountName/`) into `topK`.
   */
  async searchLocalDir(
    absDir: string,
    mountName: string,
    hidden: boolean,
    normalizedQuery: string,
    topK: TopKMatches,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal?.aborted) return;
    const abs = resolve(absDir);

    // If a parent mount root is already indexed, reuse it directly instead of scanning the subdir separately.
    const parentMatch = this.findIndexedAncestor(abs, hidden);

    if (parentMatch) {
      const {entry, subPrefix} = parentMatch;
      await this.searchLocalEntry(
        entry,
        mountName,
        normalizedQuery,
        topK,
        subPrefix,
        signal,
      );

      return;
    }

    const key = this.localKey(abs, hidden);
    let entry = this.local.get(key);

    if (!entry) {
      entry = await this.coldScanLocal(abs, hidden, signal);
      if (!entry || signal?.aborted) return;
    }

    await this.searchLocalEntry(
      entry,
      mountName,
      normalizedQuery,
      topK,
      '',
      signal,
    );
  }

  /** Searches one cloud workspace directory using a TTL-cached, coalesced file list. */
  async searchCloudDir(
    cacheKey: string,
    listFiles: () => Promise<string[]>,
    mountName: string,
    normalizedQuery: string,
    topK: TopKMatches,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.disposed || signal?.aborted) return;
    const entry = await this.ensureCloud(cacheKey, listFiles);
    if (!entry || signal?.aborted) return;
    this.scoreEntry(entry, mountName, normalizedQuery, topK, '');
  }

  /**
   * Marks every cached local root containing `absPath` dirty so the next search picks up UI-driven mutations.
   */
  notifyLocalChange(absPath: string): void {
    const resolved = resolve(absPath);

    for (const entry of this.local.values()) {
      if (
        resolved === entry.abs ||
        relativeInside(entry.abs, resolved) !== null
      ) {
        this.markDirty(entry);
      }
    }

    for (const scan of this.localColdScans.values()) {
      if (
        resolved === scan.abs ||
        relativeInside(scan.abs, resolved) !== null
      ) {
        scan.markDirty();
      }
    }
  }

  /** Marks every cached local root containing either side of a rename dirty. */
  notifyLocalRename(oldAbs: string, newAbs: string): void {
    this.notifyLocalChange(oldAbs);
    this.notifyLocalChange(newAbs);
  }

  /** Invalidates cached cloud listings matching `prefix` (e.g. `cloud:<projectId>:<threadId>`). */
  invalidateCloud(prefix: string): void {
    for (const key of this.cloud.keys()) {
      if (key === prefix || key.startsWith(`${prefix}:`)) this.evictCloud(key);
    }

    for (const key of this.cloudInFlight.keys()) {
      if (key === prefix || key.startsWith(`${prefix}:`)) {
        this.cloudInvalidatedGen.set(
          key,
          (this.cloudInvalidatedGen.get(key) ?? 0) + 1,
        );
      }
    }
  }

  /** Releases all watchers, timers, and cached entries. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;

    for (const entry of this.local.values()) this.teardownLocalEntry(entry);
    this.local.clear();
    this.localColdScans.clear();
    this.cloud.clear();
    this.cloudInFlight.clear();
    this.cloudInvalidatedGen.clear();
    this.totalFiles = 0;
  }

  private localKey(abs: string, hidden: boolean): string {
    return `${hidden ? '1' : '0'}:${abs}`;
  }

  private needsRefresh(entry: LocalRootEntry): boolean {
    if (entry.dirty) return true;
    const ttl = entry.watched ? this.watchedTtlMs : this.unwatchedTtlMs;

    return this.now() - entry.scannedAt >= ttl;
  }

  private findIndexedAncestor(
    abs: string,
    hidden: boolean,
  ): {entry: LocalRootEntry; subPrefix: string} | undefined {
    let best: {entry: LocalRootEntry; subPrefix: string} | undefined;

    for (const entry of this.local.values()) {
      if (entry.hidden !== hidden) continue;
      const rel = relativeInside(entry.abs, abs);
      if (rel === null) continue;
      const subPrefix = `${rel}/`;

      if (!best || entry.abs.length > best.entry.abs.length) {
        best = {entry, subPrefix};
      }
    }

    return best;
  }

  private async searchLocalEntry(
    entry: LocalRootEntry,
    mountName: string,
    normalizedQuery: string,
    topK: TopKMatches,
    subPrefix: string,
    signal?: AbortSignal,
  ): Promise<void> {
    entry.lastUsedAt = this.now();

    if (!this.needsRefresh(entry)) {
      this.scoreEntry(entry, mountName, normalizedQuery, topK, subPrefix);

      return;
    }

    // Stale-while-revalidate: kick off (or join) one coalesced refresh, wait up to refreshWaitMs so fast repos
    // return fresh results immediately, and fall back to stale results only if the scan is slow.
    let refreshFailed = false;
    const refreshPromise = this.refreshLocal(entry).catch(() => {
      refreshFailed = true;
    });

    const waitMs =
      entry.table.count > this.largeRepoThreshold ? 0 : this.refreshWaitMs;

    const settled = await this.waitUpTo(refreshPromise, waitMs, signal);

    if (signal?.aborted) return;

    let matched = this.scoreEntry(
      entry,
      mountName,
      normalizedQuery,
      topK,
      subPrefix,
    );

    // If the stale snapshot had 0 matches while a refresh was still running, wait for it and re-score.
    if (matched === 0 && !refreshFailed && !settled) {
      await this.awaitWithAbort(refreshPromise, signal);
      if (signal?.aborted) return;
      matched = this.scoreEntry(
        entry,
        mountName,
        normalizedQuery,
        topK,
        subPrefix,
      );
    }

    // If another change arrived while that refresh was scanning and we still have 0 matches, run one follow-up
    // refresh so a file created mid-refresh is found immediately.
    if (matched === 0 && entry.dirty && !refreshFailed) {
      const followUp = this.refreshLocal(entry).catch(() => {});
      await this.awaitWithAbort(followUp, signal);
      if (signal?.aborted) return;
      this.scoreEntry(entry, mountName, normalizedQuery, topK, subPrefix);
    }
  }

  private async coldScanLocal(
    abs: string,
    hidden: boolean,
    signal?: AbortSignal,
  ): Promise<LocalRootEntry | undefined> {
    const key = this.localKey(abs, hidden);
    let inFlight = this.localColdScans.get(key);

    if (!inFlight) {
      let dirtyFlag = false;

      const markDirty = () => {
        dirtyFlag = true;
      };

      const slot = {
        abs,
        markDirty,
        promise: undefined as unknown as Promise<LocalRootEntry | undefined>,
      };

      slot.promise = this.runColdScan(abs, hidden, () => dirtyFlag).finally(
        () => {
          if (this.localColdScans.get(key) === slot) {
            this.localColdScans.delete(key);
          }
        },
      );

      inFlight = slot;
      this.localColdScans.set(key, slot);
    }

    return this.awaitWithAbort(inFlight.promise, signal);
  }

  private async runColdScan(
    abs: string,
    hidden: boolean,
    wasNotifiedDirty: () => boolean,
  ): Promise<LocalRootEntry | undefined> {
    const key = this.localKey(abs, hidden);

    // Attach the shared watcher BEFORE scanning so changes arriving mid-scan flip changeSeq and trigger a refresh.
    let midScanChanged = false;
    const entryRef: {current?: LocalRootEntry} = {};
    let watched = false;
    let watchRelease: (() => void) | undefined;

    try {
      watchRelease = this.watchFn(abs, true, ['.git'], {
        onEvent: (rel, eventType) => {
          if (rel && rel.split(/[\\/]/).includes('.git')) return;

          // Content-only edits ('change') don't add or remove filenames unless an ignore-rules file was edited.
          if (eventType === 'change' && rel && !isIgnoreRulesFile(rel)) return;

          if (entryRef.current) this.markDirty(entryRef.current);
          else midScanChanged = true;
        },
        onError: () => {
          watched = false;
          watchRelease = undefined;

          if (entryRef.current) {
            entryRef.current.watched = false;
            entryRef.current.watchRelease = undefined;
          }
        },
      });

      watched = true;
    } catch {
      watched = false;
    }

    let files: string[];

    try {
      files = await this.listLocalFn(abs, hidden);
    } catch (err) {
      watchRelease?.();
      throw err;
    }

    if (this.disposed) {
      watchRelease?.();

      return undefined;
    }

    const now = this.now();
    const table = buildTable(files, this.preLowerThreshold);

    const entry: LocalRootEntry = {
      key,
      abs,
      hidden,
      table,
      lastUsedAt: now,
      scannedAt: now,
      watched,
      watchRelease,
      dirty: midScanChanged || wasNotifiedDirty(),
      changeSeq: midScanChanged || wasNotifiedDirty() ? 1 : 0,
    };

    entryRef.current = entry;

    const existing = this.local.get(key);
    if (existing) this.teardownLocalEntry(existing);

    this.local.set(key, entry);
    this.totalFiles += table.count;
    this.enforceBudgets(key);

    return entry;
  }

  private refreshLocal(entry: LocalRootEntry): Promise<void> {
    if (entry.refreshing) return entry.refreshing;

    const startedSeq = entry.changeSeq;
    const run = (async () => {
      const files = await this.listLocalFn(entry.abs, entry.hidden);
      if (this.disposed || this.local.get(entry.key) !== entry) return;

      const table = buildTable(files, this.preLowerThreshold);
      this.totalFiles += table.count - entry.table.count;
      entry.table = table;
      entry.lastSearch = undefined;
      entry.scannedAt = this.now();
      entry.dirty = entry.changeSeq !== startedSeq;
      this.enforceBudgets(entry.key);
    })().finally(() => {
      if (entry.refreshing === run) entry.refreshing = undefined;
    });

    entry.refreshing = run;

    return run;
  }

  private markDirty(entry: LocalRootEntry): void {
    entry.changeSeq++;
    entry.dirty = true;
  }

  private async ensureCloud(
    cacheKey: string,
    listFiles: () => Promise<string[]>,
  ): Promise<CloudRootEntry | undefined> {
    const existing = this.cloud.get(cacheKey);
    const now = this.now();

    if (existing && now - existing.fetchedAt < this.cloudTtlMs) {
      existing.lastUsedAt = now;

      return existing;
    }

    const inFlight = this.cloudInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const startGen = this.cloudInvalidatedGen.get(cacheKey) ?? 0;

    const promise = (async (): Promise<CloudRootEntry | undefined> => {
      const files = await listFiles();
      if (this.disposed) return undefined;

      const table = buildTable(files, this.preLowerThreshold);
      const t = this.now();
      const entry: CloudRootEntry = {
        key: cacheKey,
        table,
        lastUsedAt: t,
        fetchedAt: t,
      };

      // If invalidateCloud ran while this fetch was in flight, return the result without caching stale data.
      if ((this.cloudInvalidatedGen.get(cacheKey) ?? 0) !== startGen) {
        return entry;
      }

      const prev = this.cloud.get(cacheKey);
      if (prev) this.totalFiles -= prev.table.count;
      this.cloud.set(cacheKey, entry);
      this.totalFiles += table.count;
      this.enforceBudgets(cacheKey);

      return entry;
    })().finally(() => {
      if (this.cloudInFlight.get(cacheKey) === promise) {
        this.cloudInFlight.delete(cacheKey);
      }
    });

    this.cloudInFlight.set(cacheKey, promise);

    return promise;
  }

  /**
   * Scores `entry.table` into `topK`, using progressive prefix narrowing when the query extends the previous query
   * on the same immutable table. Returns the number of matching files found.
   */
  private scoreEntry(
    entry: {table: IndexedTable; lastSearch?: PrefixCache},
    mountName: string,
    normalizedQuery: string,
    topK: TopKMatches,
    subPrefix: string,
  ): number {
    const {paths, lowerPaths, nameOffsets, count} = entry.table;
    const prefix = `${mountName}/`;
    const subLen = subPrefix.length;
    const prev = entry.lastSearch;
    const canNarrow =
      prev !== undefined &&
      prev.subPrefix === subPrefix &&
      normalizedQuery.length >= prev.query.length &&
      normalizedQuery.startsWith(prev.query);

    const matchedIndices: number[] = [];
    let trackIndices = normalizedQuery.length > 0;
    let matchedCount = 0;

    const visit = (i: number) => {
      const raw = paths[i]!;

      if (subLen > 0 && !raw.startsWith(subPrefix)) return;
      const s = lowerPaths
        ? scoreIndexedPath(
            normalizedQuery,
            lowerPaths[i]!,
            nameOffsets[i]!,
            subLen,
          )
        : scorePathCaseInsensitive(
            normalizedQuery,
            raw,
            nameOffsets[i]!,
            subLen,
          );

      if (s < 0) return;
      matchedCount++;

      if (trackIndices) {
        if (matchedIndices.length < MAX_PREFIX_CACHE_INDICES) {
          matchedIndices.push(i);
        } else {
          trackIndices = false;
        }
      }

      const displayPath = subLen > 0 ? raw.slice(subLen) : raw;
      topK.push(`${prefix}${displayPath}`, s);
    };

    if (canNarrow) {
      for (let k = 0; k < prev.indices.length; k++) visit(prev.indices[k]!);
    } else {
      for (let i = 0; i < count; i++) visit(i);
    }

    if (trackIndices) {
      entry.lastSearch = {
        query: normalizedQuery,
        subPrefix,
        indices: matchedIndices,
      };
    } else if (!canNarrow) {
      entry.lastSearch = undefined;
    }

    return matchedCount;
  }

  private waitUpTo(
    promise: Promise<void>,
    ms: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(false);

    return new Promise<boolean>(resolvePromise => {
      let done = false;

      const finish = (settled: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise(settled);
      };

      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), ms);
      timer.unref();
      signal?.addEventListener('abort', onAbort, {once: true});

      void promise.then(
        () => finish(true),
        () => finish(true),
      );
    });
  }

  private awaitWithAbort<T>(
    promise: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(undefined);

    return new Promise<T | undefined>((resolvePromise, reject) => {
      const onAbort = () => resolvePromise(undefined);
      signal.addEventListener('abort', onAbort, {once: true});

      promise.then(
        val => {
          signal.removeEventListener('abort', onAbort);
          resolvePromise(val);
        },
        err => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private enforceBudgets(keepKey: string): void {
    while (this.local.size > this.maxCachedRoots) {
      const victim = this.oldestKey(this.local, keepKey);
      if (!victim) break;
      this.evictLocal(victim);
    }

    while (this.cloud.size > this.maxCachedRoots) {
      const victim = this.oldestKey(this.cloud, keepKey);
      if (!victim) break;
      this.evictCloud(victim);
    }

    while (this.totalFiles > this.maxTotalFiles) {
      const oldestLocal = this.oldestKey(this.local, keepKey);
      const oldestCloud = this.oldestKey(this.cloud, keepKey);
      if (!oldestLocal && !oldestCloud) break;

      if (oldestLocal && oldestCloud) {
        const lTime = this.local.get(oldestLocal)!.lastUsedAt;
        const cTime = this.cloud.get(oldestCloud)!.lastUsedAt;
        if (lTime <= cTime) this.evictLocal(oldestLocal);
        else this.evictCloud(oldestCloud);
      } else if (oldestLocal) {
        this.evictLocal(oldestLocal);
      } else if (oldestCloud) {
        this.evictCloud(oldestCloud);
      }
    }
  }

  private oldestKey(
    map: Map<string, {lastUsedAt: number}>,
    keepKey: string,
  ): string | undefined {
    let victim: string | undefined;
    let oldest = Infinity;

    for (const [k, v] of map) {
      if (k === keepKey) continue;

      if (v.lastUsedAt < oldest) {
        oldest = v.lastUsedAt;
        victim = k;
      }
    }

    return victim;
  }

  private evictExpired(): void {
    if (this.disposed) return;
    const now = this.now();

    for (const [key, entry] of this.local) {
      if (now - entry.lastUsedAt >= this.idleTtlMs) this.evictLocal(key);
    }

    for (const [key, entry] of this.cloud) {
      if (
        now - entry.lastUsedAt >= this.idleTtlMs ||
        now - entry.fetchedAt >= this.cloudTtlMs
      ) {
        this.evictCloud(key);
      }
    }
  }

  private evictLocal(key: string): void {
    const entry = this.local.get(key);
    if (!entry) return;
    this.local.delete(key);
    this.teardownLocalEntry(entry);
  }

  private evictCloud(key: string): void {
    const entry = this.cloud.get(key);
    if (!entry) return;
    this.cloud.delete(key);
    this.totalFiles -= entry.table.count;
  }

  private teardownLocalEntry(entry: LocalRootEntry): void {
    entry.watchRelease?.();
    entry.watchRelease = undefined;
    entry.watched = false;
    this.totalFiles -= entry.table.count;
  }
}
