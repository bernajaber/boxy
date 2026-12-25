import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {worktreeMetadata} from './bubblewrap.ts';
import type {Mount} from './types.ts';

export const SEATBELT_BIN = '/usr/bin/sandbox-exec';

export function seatbeltAvailable(): boolean {
  return process.platform === 'darwin' && existsSync(SEATBELT_BIN);
}

/**
 * Arguments for `sandbox-exec` that run `shell -c command` under a write-limited profile. `readOnly` leaves only the
 * temp folders writable, and not the parts of them that are in a mount.
 */
export function seatbeltArgs(
  shell: string,
  command: string,
  mounts: readonly Mount[],
  network: NetworkMode,
  readOnly = false,
  privatePaths: readonly string[] = [],
): string[] {
  return [
    '-p',
    [
      seatbeltProfile(mounts, network, readOnly),
      ...privateRules(privatePaths),
    ].join('\n'),
    shell,
    '-c',
    command,
  ];
}

/**
 * A profile for running only the Node (or Electron) program at `node`. Unlike the profile for commands, it denies
 * whatever it doesn't allow: the program may read itself, its libraries and what the system's own `system.sb` lists.
 */
export function isolatedProfile(node: string): string {
  const app = /^.*?\.app(?=\/)/.exec(node)?.[0];
  // Where package managers keep the libraries a Node of theirs loads.
  const libraries = [
    '/opt/homebrew/opt',
    '/opt/homebrew/Cellar',
    '/usr/local/opt',
    '/usr/local/Cellar',
    '/opt/local/lib',
    '/nix/store',
  ];

  return [
    '(version 1)',
    '(deny default)',
    '(import "system.sb")',
    '(allow sysctl-read)',
    `(allow process-exec (literal ${quote(node)}))`,
    `(allow file-read-metadata (path-ancestors ${quote(node)}))`,
    `(allow file-read* ${[app ?? node, ...libraries].map(p => `(subpath ${quote(p)})`).join(' ')})`,
  ].join('\n');
}

const quote = (s: string) =>
  `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export type NetworkMode = 'off' | 'git' | 'full';

/** Seatbelt can't filter by hostname, so "git" limits outbound connections by port instead. */
const GIT_PORTS = [22, 80, 443, 9418];

function networkRules(network: NetworkMode): string[] {
  if (network === 'full') return [];
  const rules = [
    '(deny network*)',
    '(allow network* (local unix-socket))',
    '(allow network* (remote unix-socket))',
  ];

  if (network === 'git') {
    rules.push('(allow network-outbound (remote udp "*:53"))');
    for (const port of GIT_PORTS)
      rules.push(`(allow network-outbound (remote tcp "*:${port}"))`);
  }

  return rules;
}

export function resolveRealPath(p: string): string {
  const abs = path.resolve(p);
  let existing = abs;

  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }

  try {
    return path.join(realpathSync(existing), path.relative(existing, abs));
  } catch {
    return abs;
  }
}

/** The folder that a `.git` file names, as a submodule's does: it can be in another folder of the project. */
function namedGitFolder(dotGit: string): string | undefined {
  try {
    const name = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];

    return name && resolveRealPath(path.resolve(path.dirname(dotGit), name));
  } catch {
    // A folder, or nothing at all.
    return undefined;
  }
}

/**
 * Keeps commands from choosing what git runs in a folder. The app and the user run git there without the sandbox, and
 * git starts the programs that its `config` and `hooks` name. `commondir` names the folder that both are read from, and
 * `gitdir` where a worktree is. A lock file becomes the config when the app changes a setting.
 */
function gitRules(folder: string): string[] {
  const dotGit = path.join(folder, '.git');
  const dir = worktreeMetadata(folder) ?? namedGitFolder(dotGit) ?? dotGit;
  const worktrees = `^${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/worktrees`;

  const fixed = [
    dotGit,
    ...[
      'config',
      'config.lock',
      'config.worktree',
      'config.worktree.lock',
      'commondir',
    ].map(name => path.join(dir, name)),
  ];

  return [
    `(deny file-write* ${literals(fixed)})`,
    `(deny file-write* (subpath ${quote(path.join(dir, 'hooks'))}))`,
    `(deny file-write* (regex ${quote(`${worktrees}(/[^/]+(/(commondir|gitdir|config\\.worktree(\\.lock)?))?)?$`)}))`,
    `(deny file-write-unlink ${literals(above(fixed))})`,
  ];
}

/** The folders above these paths: moving one away would take what is in it out of reach of a rule about its path. */
function above(paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const p of paths)
    for (let d = path.dirname(p); d !== path.dirname(d); d = path.dirname(d))
      dirs.add(d);

  return [...dirs];
}

const literals = (paths: readonly string[]) =>
  paths.map(p => `(literal ${quote(p)})`).join(' ');

/** Closes what starts with one of these paths, to be read, changed, or connected to when it's a socket. */
export function privateRules(privatePaths: readonly string[]): string[] {
  if (!privatePaths.length) return [];
  const real = privatePaths.map(resolveRealPath);
  const starts = real.map(p => `(prefix ${quote(p)})`).join(' ');

  return [
    `(deny file-read-data file-write* network-outbound ${starts})`,
    `(deny file-write-unlink ${literals(above(real))})`,
  ];
}

function seatbeltProfile(
  mounts: readonly Mount[],
  network: NetworkMode,
  readOnly: boolean,
): string {
  // Commits in a linked worktree write to its repository's `.git`, outside the mount.
  const workspace = mounts.flatMap(m => [
    m.path,
    worktreeMetadata(m.path) ?? m.path,
  ]);

  const writable = new Set<string>([
    ...(readOnly ? [] : workspace),
    realpathSync(tmpdir()),
    '/private/tmp',
    '/private/var/folders',
  ]);

  const home = process.env.HOME;

  // Package managers and build tools write to these caches. Include them even when they don't exist yet on disk so a
  // tool's first run can create its cache directory instead of failing inside Seatbelt. Only caches, so a first run
  // that has to make the folder around one needs approval: the folders of Cargo, pnpm and Yarn also hold programs and
  // settings that the user's own shell runs.
  if (home && !readOnly) {
    const dirs = [
      '.cache',
      '.npm',
      '.pnpm-store',
      '.local/share/pnpm/store',
      'Library/pnpm/store',
      'Library/Caches',
      'Library/Application Support/turborepo',
      '.yarn/berry',
      '.bun/install/cache',
      '.cargo/registry',
      '.cargo/git',
      '.rustup/tmp',
      '.gradle/caches',
      '.m2/repository',
      'go/pkg/mod',
      '.uv',
    ];

    // Not followed when the folder itself is a link: a command can replace it with one to anywhere.
    for (const dir of dirs) {
      const abs = path.join(home, dir);
      writable.add(
        path.join(resolveRealPath(path.dirname(abs)), path.basename(abs)),
      );
    }
  }

  const subpaths = (dirs: Iterable<string>) =>
    [...dirs].map(p => `(subpath ${quote(p)})`).join(' ');

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${subpaths(writable)})`,
    ...(readOnly ? [`(deny file-write* ${subpaths(workspace)})`] : []),
    '(allow file-write* (regex #"^/dev/"))',
    ...mounts.flatMap(m => gitRules(m.path)),
    ...networkRules(network),
  ].join('\n');
}
