import {randomUUID} from 'node:crypto';
import {existsSync, realpathSync} from 'node:fs';
import {basename, isAbsolute, join, relative, resolve} from 'node:path';

import type {SourceInput} from '@n8n-werk/protocol/host-api/inputs';
import type {Source, Worktree} from '@n8n-werk/protocol/host-api/types';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** An source as saved; `problem` is worked out when it's read. */
export type StoredSource = DistributiveOmit<Source, 'problem'>;

/**
 * Turns inputs into stored sources. Duplicates are dropped, existing sources keep their id
 * and name, and new ones get a name that's unique across every kind in the project.
 */
export function normalizeSources(
  inputs: SourceInput[],
  existing: readonly StoredSource[],
): StoredSource[] {
  const keyOf = (a: SourceInput | StoredSource): string | null =>
    a.kind === 'folder'
      ? a.path
        ? `folder:${resolve(a.path)}`
        : null
      : `repo:${normalizeRepoUrl(a.url)}`;

  const byId = new Map(existing.map(a => [a.id, a]));
  const byKey = new Map<string, StoredSource>();
  const unboundFoldersByName = new Map<string, StoredSource>();

  for (const a of existing) {
    const key = keyOf(a);
    if (key) byKey.set(key, a);
    else if (a.kind === 'folder' && !unboundFoldersByName.has(a.name))
      unboundFoldersByName.set(a.name, a);
  }

  const seen = new Set<string>();
  const claimedIds = new Set<string>();
  const kept: (StoredSource | null)[] = [];
  const fresh: {index: number; input: SourceInput}[] = [];

  for (const input of inputs) {
    const key = keyOf(input);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const byNameUnbound =
      input.kind === 'folder'
        ? unboundFoldersByName.get(defaultName(input))
        : undefined;

    const match =
      (input.id && byId.get(input.id)?.kind === input.kind
        ? byId.get(input.id)
        : undefined) ??
      (key ? byKey.get(key) : undefined) ??
      (byNameUnbound && !claimedIds.has(byNameUnbound.id)
        ? byNameUnbound
        : undefined);

    if (match) claimedIds.add(match.id);

    if (match) {
      kept.push(refresh(match, input));
    } else {
      fresh.push({index: kept.length, input});
      kept.push(null);
    }
  }

  const used = new Set(kept.flatMap(a => (a ? [a.name] : [])));

  for (const {index, input} of fresh) {
    const base = defaultName(input);
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base}-${i}`;
    used.add(name);
    kept[index] =
      input.kind === 'folder'
        ? {id: randomUUID(), kind: 'folder', name, path: resolve(input.path)}
        : {
            id: randomUUID(),
            kind: 'repo',
            name,
            url: input.url.trim(),
            branch: input.branch?.trim() || null,
          };
  }

  return kept as StoredSource[];
}

/** An existing source with what the input changes about it. */
function refresh(match: StoredSource, input: SourceInput): StoredSource {
  if (match.kind === 'folder' && input.kind === 'folder')
    return {...match, path: resolve(input.path)};
  if (match.kind === 'repo' && input.kind === 'repo')
    return {
      ...match,
      url: input.url.trim(),
      branch:
        input.branch === undefined
          ? match.branch
          : input.branch?.trim() || null,
    };

  return match;
}

/** Strips trailing slashes and `.git` while keeping the URL's original casing. */
function stripRepoUrlSuffix(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
}

/** A repository URL compared loosely: no trailing `.git` or slash, any case. */
function normalizeRepoUrl(url: string): string {
  return stripRepoUrlSuffix(url).toLowerCase();
}

function defaultName(input: SourceInput): string {
  switch (input.kind) {
    case 'folder':
      return basename(resolve(input.path)).replace(/[\\/]/g, '') || 'folder';
    case 'repo':
      return (
        stripRepoUrlSuffix(input.url)
          .split(/[/:]/)
          .pop()
          ?.replace(/[^\w.-]/g, '') || 'repo'
      );
  }
}

const PATH_CACHE_TTL_MS = 5_000;
const PATH_CACHE_MAX = 50_000;
const existsCache = new Map<string, {ok: boolean; at: number}>();
const realCache = new Map<string, {value: string; at: number}>();

function cachedExists(p: string): boolean {
  const now = Date.now();
  const hit = existsCache.get(p);
  if (hit && now - hit.at < PATH_CACHE_TTL_MS) return hit.ok;
  if (existsCache.size >= PATH_CACHE_MAX) existsCache.clear();
  const ok = existsSync(p);
  existsCache.set(p, {ok, at: now});

  return ok;
}

/** Clears cached source/worktree existence and realpath checks (used by tests or after FS mutations). */
export function clearSourcePathCache(): void {
  existsCache.clear();
  realCache.clear();
}

export function sourceProblem(a: StoredSource): string | null {
  switch (a.kind) {
    case 'folder':
      if (!a.path) return null;

      return cachedExists(a.path) ? null : `Folder not found: ${a.path}`;
    case 'repo':
      return null;
  }
}

export function toPublicSource(a: StoredSource): Source {
  return {...a, problem: sourceProblem(a)};
}

/** A worktree as saved; `problem` is worked out when it's read, and `name` defaults to its branch. */
export type StoredWorktree = Omit<
  Worktree,
  'problem' | 'name' | 'placement'
> & {
  name?: string;
  /** Absent for worktrees on this computer; `cloud` ones are on the project's cloud machine, paths inside it. */
  placement?: 'cloud';
  /** Pull request ref fetched specifically for this checkout, used to scope safe ref cleanup on removal. */
  prRef?: {repoRoot: string; pr: number; oid: string};
  /** Persisted reason when `worktree:create` setup failed/cancelled so restarts do not silently admit turns. */
  setupError?: string;
};

const realOrSelf = (p: string) => {
  const now = Date.now();
  const hit = realCache.get(p);
  if (hit && now - hit.at < PATH_CACHE_TTL_MS) return hit.value;
  if (realCache.size >= PATH_CACHE_MAX) realCache.clear();
  let value: string;

  try {
    value = realpathSync(p);
  } catch {
    value = resolve(p);
  }

  realCache.set(p, {value, at: now});

  return value;
};

/** Where a project folder is inside a worktree, or null when the folder isn't in a repository the worktree covers. */
function worktreePath(folder: string, worktree: StoredWorktree): string | null {
  if (!folder) return null;
  const real = realOrSelf(folder);

  for (const repo of worktree.repos) {
    if (!repo.repoRoot || !repo.path) continue;
    const rel = relative(repo.repoRoot, real);
    if (!rel.startsWith('..') && !isAbsolute(rel)) return join(repo.path, rel);
  }

  return null;
}

/** The sandbox folders a project's sources provide; with a worktree, its git folders are the worktree's copies. */
export function sandboxMounts(
  sources: readonly StoredSource[],
  worktree?: StoredWorktree,
): {name: string; path: string}[] {
  const seen = new Set<string>();

  return sources.flatMap(a => {
    switch (a.kind) {
      case 'folder':
        if (!a.path || seen.has(a.name)) return [];
        seen.add(a.name);

        return [
          {
            name: a.name,
            path: (worktree && worktreePath(a.path, worktree)) || a.path,
          },
        ];
      default:
        return [];
    }
  });
}

/** Why threads can't work in the worktree, or null. */
export function worktreeProblem(
  worktree: StoredWorktree,
  sources: readonly StoredSource[],
): string | null {
  for (const repo of worktree.repos) {
    if (!repo.path)
      return 'This worktree is on another computer and has no folder here';
    if (!cachedExists(repo.path))
      return `Worktree folder not found: ${repo.path}`;
  }

  for (const a of sources) {
    if (a.kind !== 'folder') continue;
    const mounted = worktreePath(a.path, worktree);
    if (mounted && !cachedExists(mounted))
      return `"${a.name}" doesn't exist on branch ${worktree.repos[0]?.branch}`;
  }

  return null;
}

/**
 * A project's sources from older saves: version 2 called them `artifacts`, and version 1 listed `folders`. Null when
 * the project already has `sources`.
 */
export function migrateLegacySources(project: {
  folders?: {name: string; path: string}[];
  artifacts?: StoredSource[];
  sources?: StoredSource[];
}): StoredSource[] | null {
  if (project.sources) return null;
  if (project.artifacts) return project.artifacts;

  return (project.folders ?? []).map(f => ({
    id: randomUUID(),
    kind: 'folder',
    name: f.name,
    path: f.path,
  }));
}
