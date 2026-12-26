import type {WorkspaceView} from '../../execution/sandbox.ts';

const GIT_TIMEOUT_MS = 3_000;

export interface GitStatusEntry {
  code: string;
  /** Path relative to the repository's top level. */
  file: string;
  /** Original path for renames and copies (`R` / `C`), relative to the repository's top level. */
  origFile?: string;
}

export interface GitStatusScan {
  toplevel: string;
  branch: string;
  entries: GitStatusEntry[];
}

const inFlight = new WeakMap<
  WorkspaceView,
  Map<string, Promise<GitStatusScan | undefined>>
>();

const untrackedCacheOk = new WeakMap<WorkspaceView, Promise<boolean>>();

/**
 * Runs a single `git status --porcelain=v1 -z --branch` scan (with untracked files expanded) for `dir`, deduplicating
 * concurrent in-flight scans on the same `(sandbox, dir)` so turn-1 context building and workspace watching share one
 * git invocation. Returns `undefined` when `dir` is not in a git repository or git fails.
 */
export function scanGitStatus(
  sandbox: WorkspaceView,
  dir: string,
): Promise<GitStatusScan | undefined> {
  let byDir = inFlight.get(sandbox);

  if (!byDir) {
    byDir = new Map();
    inFlight.set(sandbox, byDir);
  }

  const existing = byDir.get(dir);
  if (existing) return existing;

  const map = byDir;
  const promise = runScan(sandbox, dir).finally(() => {
    if (map.get(dir) === promise) map.delete(dir);
  });

  map.set(dir, promise);

  return promise;
}

async function runScan(
  sandbox: WorkspaceView,
  dir: string,
): Promise<GitStatusScan | undefined> {
  const git = async (args: string[]) => {
    const r = await sandbox.run(
      'git',
      // As in the host's own git calls: a command can make a folder look like a bare repository.
      ['--no-optional-locks', '-c', 'safe.bareRepository=explicit', ...args],
      {cwd: dir, timeoutMs: GIT_TIMEOUT_MS, maxBuffer: 8 << 20},
    );

    if (r.exitCode !== 0)
      throw new Error(r.stderr.trim() || `git exited with code ${r.exitCode}`);

    return r;
  };

  try {
    const [[toplevel, prefix = ''], cached] = await Promise.all([
      git(['rev-parse', '--show-toplevel', '--show-prefix']).then(r =>
        r.stdout.split('\n'),
      ),
      cachesUntracked(sandbox, git),
    ]);

    const top = (toplevel ?? '').trim();
    // git's untracked cache saves opening every folder in a large repository (~450ms to ~90ms on n8n), but it's used
    // only with the untracked mode set in config and no pathspec, so the folder is named only below the top, where
    // status walks just that folder anyway. With --no-optional-locks the cache is read, never saved; the app's own
    // status calls keep it up to date.
    const stdout = (
      await git([
        ...(cached
          ? [
              '-c',
              'core.untrackedCache=true',
              '-c',
              'status.showUntrackedFiles=all',
              'status',
            ]
          : ['status', '--untracked-files=all']),
        // Git would run what the config of a repository in here names, which a command can write.
        '--ignore-submodules=dirty',
        '--porcelain=v1',
        '-z',
        '--branch',
        ...(cached && !prefix.trim() ? [] : ['--', '.']),
      ])
    ).stdout;

    const {branch, entries} = parsePorcelainZ(stdout);

    return {toplevel: top, branch, entries};
  } catch {
    return undefined;
  }
}

/**
 * Whether the sandbox's git is 2.37 or later: the first that uses the untracked cache when every untracked file is
 * listed, and well past 2.31's fix to how the cache was sized in memory. Asked once per sandbox.
 */
function cachesUntracked(
  sandbox: WorkspaceView,
  git: (args: string[]) => Promise<{stdout: string}>,
): Promise<boolean> {
  let ok = untrackedCacheOk.get(sandbox);

  if (!ok) {
    ok = git(['--version']).then(
      r => {
        const m = /(\d+)\.(\d+)/.exec(r.stdout);

        return (
          !!m &&
          (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 37))
        );
      },
      () => false,
    );

    untrackedCacheOk.set(sandbox, ok);
  }

  return ok;
}

/** Parses `git status --porcelain=v1 -z --branch` output into its branch header and entries. */
export function parsePorcelainZ(stdout: string): {
  branch: string;
  entries: GitStatusEntry[];
} {
  const fields = stdout.split('\0');
  let i = 0;
  let branch = '';

  if (fields[0]?.startsWith('## ')) {
    branch = fields[0];
    i = 1;
  }

  const entries: GitStatusEntry[] = [];

  for (; i < fields.length; i++) {
    const field = fields[i];
    if (!field || field.length < 4) continue;
    const code = field.slice(0, 2);
    const file = field.slice(3);

    // In porcelain v1 -z, a rename or copy is followed by the path it came from.
    if (code[0] === 'R' || code[0] === 'C') {
      const origFile = fields[++i];
      entries.push({code, file, ...(origFile ? {origFile} : {})});
    } else {
      entries.push({code, file});
    }
  }

  return {branch, entries};
}

/**
 * Formats porcelain-v1 entries for the context snapshot, collapsing directories that hold only untracked files (no
 * tracked changes under them, and not in `committedDirs`) into a single `?? dir/` line to match
 * `git status --untracked-files=normal`.
 */
export function collapseUntrackedDirs(
  entries: readonly GitStatusEntry[],
  committedDirs: readonly string[] = [],
): string[] {
  const trackedDirs = new Set(committedDirs);

  const addParents = (p: string) => {
    let idx = p.indexOf('/');

    while (idx !== -1) {
      trackedDirs.add(p.slice(0, idx));
      idx = p.indexOf('/', idx + 1);
    }
  };

  for (const e of entries) {
    if (e.code === '??') continue;
    addParents(e.file);
    if (e.origFile) addParents(e.origFile);
  }

  const out: string[] = [];
  const seenDirs = new Set<string>();

  for (const e of entries) {
    if (e.code !== '??') {
      out.push(
        e.origFile
          ? `${e.code} ${e.origFile} -> ${e.file}`
          : `${e.code} ${e.file}`,
      );

      continue;
    }

    const parts = e.file.split('/');
    let collapsed: string | undefined;

    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');

      if (!trackedDirs.has(dir)) {
        collapsed = `${dir}/`;
        break;
      }
    }

    if (collapsed) {
      if (seenDirs.has(collapsed)) continue;
      seenDirs.add(collapsed);
      out.push(`?? ${collapsed}`);
    } else {
      out.push(`?? ${e.file}`);
    }
  }

  return out;
}

/** Formats a `GitStatusScan` into the branch + changes block shown in the turn-1 context snapshot. */
export function formatGitStatusSnapshot(
  scan: GitStatusScan,
  maxLines: number,
  committedDirs?: readonly string[],
): string {
  const head = scan.branch.replace(/^## /, 'Branch: ');
  const changes = collapseUntrackedDirs(scan.entries, committedDirs);
  if (changes.length === 0) return `${head}\nNo uncommitted changes.`;
  const shown = changes.slice(0, maxLines);
  const more = changes.length - shown.length;

  return [head, ...shown, ...(more > 0 ? [`… and ${more} more`] : [])].join(
    '\n',
  );
}
