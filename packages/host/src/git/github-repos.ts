import {execFile} from 'node:child_process';
import {existsSync, mkdirSync, readdirSync, statSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';

import type {
  GitHubReposResult,
  GitHubRepoSummary,
} from '@n8n-werk/protocol/host-api/types';
import {commandEnv} from '@n8n-werk/sandbox';

const runFile = promisify(execFile);

const GH_LIST_TIMEOUT_MS = 10_000;
const SAFE_GIT_URL_RE = /^(https?:\/\/|ssh:\/\/|git@)[^\s]+$/;

export function defaultCloneDir(dataDir: string): string {
  return path.join(dataDir, 'repos');
}

export function defaultWorkspaceDir(dataDir: string): string {
  return path.join(dataDir, 'workspaces');
}

/**
 * Turns a user-provided folder or repository name into a safe single directory segment.
 * Returns an empty string when nothing usable remains.
 */
export function sanitizeFolderName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/[^a-zA-Z0-9._ -]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') return '';

  return cleaned;
}

/** Derives a safe local directory name from a git repository URL. */
export function repoNameFromUrl(rawUrl: string): string {
  const trimmed = rawUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');

  const segment = trimmed.split(/[/:]/).filter(Boolean).at(-1) ?? '';

  return sanitizeFolderName(segment);
}

export function resolveChildDir(baseDir: string, folderName: string): string {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, folderName);

  if (target === base || path.dirname(target) !== base) {
    throw new Error('Folder name must stay inside the selected directory.');
  }

  return target;
}

interface RawGhRepo {
  full_name?: unknown;
  name?: unknown;
  owner?: {login?: unknown};
  clone_url?: unknown;
  html_url?: unknown;
  private?: unknown;
  pushed_at?: unknown;
  updated_at?: unknown;
}

/** Parses the JSON output of `gh api user/repos?...` into typed repository summaries. */
export function parseGitHubReposJson(raw: string): GitHubRepoSummary[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];

  const out: GitHubRepoSummary[] = [];

  for (const item of parsed as RawGhRepo[]) {
    if (!item || typeof item !== 'object') continue;
    const fullName = typeof item.full_name === 'string' ? item.full_name : '';
    const name = typeof item.name === 'string' ? item.name : '';
    const owner =
      typeof item.owner?.login === 'string'
        ? item.owner.login
        : (fullName.split('/')[0] ?? '');

    let url = '';
    if (typeof item.clone_url === 'string') url = item.clone_url;
    else if (typeof item.html_url === 'string') url = `${item.html_url}.git`;

    if (!fullName || !name || !url) continue;

    let updatedAt = '';
    if (typeof item.pushed_at === 'string') updatedAt = item.pushed_at;
    else if (typeof item.updated_at === 'string') updatedAt = item.updated_at;

    out.push({
      fullName,
      owner,
      name,
      url,
      isPrivate: Boolean(item.private),
      updatedAt,
    });
  }

  return out;
}

export type ExecRunner = (
  cmd: string,
  args: readonly string[],
  opts: {env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number},
) => Promise<{stdout: string; stderr: string}>;

const defaultExec: ExecRunner = (cmd, args, opts) =>
  runFile(cmd, [...args], {
    encoding: 'utf8',
    ...opts,
  });

/**
 * Lists recent GitHub repositories accessible to the authenticated `gh` user (personal + orgs),
 * along with the host's default App data paths for cloned repos and new blank folders.
 */
export async function listGitHubRepos(
  dataDir: string,
  exec: ExecRunner = defaultExec,
): Promise<GitHubReposResult> {
  const baseResult = {
    defaultCloneDir: defaultCloneDir(dataDir),
    defaultWorkspaceDir: defaultWorkspaceDir(dataDir),
  };

  try {
    const {stdout} = await exec(
      'gh',
      [
        'api',
        'user/repos?sort=pushed&per_page=40&affiliation=owner,collaborator,organization_member',
      ],
      {
        timeout: GH_LIST_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: {...commandEnv(process.env), GH_PROMPT_DISABLED: '1'},
      },
    );

    return {
      ...baseResult,
      status: 'connected',
      repos: parseGitHubReposJson(stdout),
    };
  } catch (err) {
    const e = err as {code?: unknown; stderr?: unknown; message?: unknown};
    const code = e.code;
    const stderr = typeof e.stderr === 'string' ? e.stderr : '';
    const message = typeof e.message === 'string' ? e.message : '';
    const combined = `${stderr} ${message}`.toLowerCase();

    if (code === 'ENOENT') {
      return {...baseResult, status: 'missing', repos: []};
    }

    if (
      code === 4 ||
      combined.includes('not logged into') ||
      combined.includes('gh auth login') ||
      combined.includes('authentication') ||
      combined.includes('http 401') ||
      combined.includes('no oauth token')
    ) {
      return {...baseResult, status: 'unauthenticated', repos: []};
    }

    return {
      ...baseResult,
      status: 'error',
      repos: [],
      error: (stderr || message || 'Could not reach GitHub.')
        .trim()
        .slice(0, 240),
    };
  }
}

/**
 * Creates a new empty workspace folder inside App data (or a chosen parent directory)
 * and returns its absolute path.
 */
export function createWorkspaceFolder(
  dataDir: string,
  input: {name: string; parentDir?: string | null},
): string {
  const safeName = sanitizeFolderName(input.name);
  if (!safeName) throw new Error('Enter a valid folder name.');

  const base = input.parentDir?.trim()
    ? path.resolve(input.parentDir.trim())
    : defaultWorkspaceDir(dataDir);

  const target = resolveChildDir(base, safeName);

  mkdirSync(base, {recursive: true});

  try {
    mkdirSync(target);
  } catch (err) {
    if ((err as {code?: unknown}).code === 'EEXIST') {
      throw new Error(
        `A folder or file named "${safeName}" already exists in ${base}. Open it directly or choose a different name.`,
      );
    }

    throw err;
  }

  return target;
}

/**
 * Clones a Git repository into App data (or a chosen parent directory) and returns its absolute path.
 */
export async function cloneGitHubRepo(
  dataDir: string,
  input: {url: string; githubRepo?: string | null; parentDir?: string | null},
  exec: ExecRunner = defaultExec,
): Promise<string> {
  const url = input.url.trim();
  const githubRepo = input.githubRepo?.trim() || null;

  if (githubRepo && !/^[\w.-]+\/[\w.-]+$/.test(githubRepo)) {
    throw new Error('Invalid GitHub repository name.');
  }

  if (!githubRepo && (!SAFE_GIT_URL_RE.test(url) || url.startsWith('-'))) {
    throw new Error('Enter a valid Git repository URL (HTTPS or SSH).');
  }

  const repoName = githubRepo
    ? sanitizeFolderName(githubRepo.split('/')[1] ?? '')
    : repoNameFromUrl(url);

  if (!repoName) {
    throw new Error(
      'Could not determine a folder name from that repository URL.',
    );
  }

  const base = input.parentDir?.trim()
    ? path.resolve(input.parentDir.trim())
    : defaultCloneDir(dataDir);

  const target = resolveChildDir(base, repoName);

  if (existsSync(target)) {
    const isDir = statSync(target).isDirectory();

    if (!isDir || readdirSync(target).length > 0) {
      throw new Error(
        `A folder named "${repoName}" already exists in ${base}. Open it directly or choose a different location.`,
      );
    }
  }

  mkdirSync(base, {recursive: true});

  try {
    if (githubRepo) {
      await exec('gh', ['repo', 'clone', githubRepo, target], {
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...commandEnv(process.env),
          GH_PROMPT_DISABLED: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      });
    } else {
      await exec('git', ['clone', '--', url, target], {
        maxBuffer: 10 * 1024 * 1024,
        env: {...commandEnv(process.env), GIT_TERMINAL_PROMPT: '0'},
      });
    }
  } catch (err) {
    const e = err as {stderr?: unknown; message?: unknown};
    const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
    const detail = stderr
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .at(-1);

    throw new Error(
      detail ||
        (typeof e.message === 'string' ? e.message : 'Git clone failed.'),
    );
  }

  return target;
}
