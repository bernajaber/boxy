import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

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
): string[] {
  return [
    '-p',
    seatbeltProfile(mounts, network, readOnly),
    shell,
    '-c',
    command,
  ];
}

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

/**
 * Git directories a mount keeps outside itself. In a worktree (or a checkout made with
 * --separate-git-dir), `.git` is a file pointing at the real git dir, and a worktree's git dir
 * names the shared repository dir in `commondir`. Commits write to both, so without them git
 * can't even take `index.lock`. A regular checkout returns nothing: its `.git/` is in the mount.
 */
export function externalGitDirs(mountPath: string): string[] {
  const dotGit = path.join(mountPath, '.git');

  try {
    if (!statSync(dotGit).isFile()) return [];
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!match) return [];
    const gitDir = realpathSync(path.resolve(mountPath, match[1]!));
    const dirs = [gitDir];
    const commondirFile = path.join(gitDir, 'commondir');

    if (existsSync(commondirFile)) {
      const common = readFileSync(commondirFile, 'utf8').trim();
      if (common) dirs.push(realpathSync(path.resolve(gitDir, common)));
    }

    return dirs.filter(
      d => d !== mountPath && !d.startsWith(mountPath + path.sep),
    );
  } catch {
    return [];
  }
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

function seatbeltProfile(
  mounts: readonly Mount[],
  network: NetworkMode,
  readOnly: boolean,
): string {
  const workspace = mounts.flatMap(m => [m.path, ...externalGitDirs(m.path)]);

  const writable = new Set<string>([
    ...(readOnly ? [] : workspace),
    realpathSync(tmpdir()),
    '/private/tmp',
    '/private/var/folders',
  ]);

  const home = process.env.HOME;

  // Package managers and build tools write to these caches. Include them even when they don't exist yet on disk so a
  // tool's first run can create its cache directory instead of failing inside Seatbelt.
  if (home && !readOnly) {
    const dirs = [
      '.cache',
      '.npm',
      '.pnpm-store',
      '.local/share/pnpm',
      'Library/pnpm',
      'Library/Caches',
      'Library/Application Support/turborepo',
      '.yarn',
      '.bun/install/cache',
      '.cargo',
      '.rustup/tmp',
      '.gradle/caches',
      '.m2/repository',
      'go/pkg/mod',
      '.uv',
    ];

    for (const dir of dirs) writable.add(resolveRealPath(path.join(home, dir)));
  }

  const quote = (s: string) =>
    `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

  const subpaths = (dirs: Iterable<string>) =>
    [...dirs].map(p => `(subpath ${quote(p)})`).join(' ');

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${subpaths(writable)})`,
    ...(readOnly ? [`(deny file-write* ${subpaths(workspace)})`] : []),
    '(allow file-write* (regex #"^/dev/"))',
    ...networkRules(network),
  ].join('\n');
}
