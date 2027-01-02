import {execFile, spawn} from 'node:child_process';

import type {PostPrReviewInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  BranchPr,
  PostPrReviewResult,
  PullRequestChoice,
} from '@n8n-werk/protocol/host-api/types';
import {commandEnv} from '@n8n-werk/sandbox';

import {git} from './git';

/** `gh` asks GitHub, so a slow network mustn't hold the panel. */
const GH_TIMEOUT_MS = 10_000;

/** The panel asks again after every commit and push; GitHub is asked at most this often per branch. */
const CACHE_MS = 60_000;

/** A lookup's answer: the pull request, null when there is none, undefined when it couldn't be told. */
type Lookup = Promise<BranchPr | null | undefined>;

const cache = new Map<string, {at: number; pr: Lookup}>();

const orNull = (lookup: Lookup): Promise<BranchPr | null> =>
  lookup.then(pr => pr ?? null);

/** The last answer GitHub gave per branch, kept through failed lookups so a dropped connection doesn't lose the PR. */
const told = new Map<string, BranchPr | null>();

const orLastTold = async (
  key: string,
  lookup: Lookup,
): Promise<BranchPr | null> => {
  const pr = await lookup;
  if (pr === undefined) return told.get(key) ?? null;
  told.set(key, pr);

  return pr;
};

/**
 * The pull request opened from `branch` in the repository at `root`, the newest when there were several, as the GitHub
 * CLI finds it. Null when there is none. When it can't be told (offline, no `gh`, not signed in, not a GitHub remote),
 * the last answer GitHub did give, else null.
 */
export function branchPr(
  root: string,
  branch: string,
): Promise<BranchPr | null> {
  return orLastTold(localKey(root, branch), lookUpBranchPr(root, branch));
}

/**
 * Like `branchPr`, but undefined when `gh` couldn't tell (offline, timed out, rate limited, not set up), so a reader
 * that showed a PR before can keep it rather than take the failure for "no PR".
 */
export function lookUpBranchPr(root: string, branch: string): Lookup {
  const key = localKey(root, branch);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.pr;

  const pr = ghPr(root, branch);
  cache.set(key, {at: Date.now(), pr});

  return pr;
}

const localKey = (root: string, branch: string) => `${root}\0${branch}`;

const gitHubKey = (slug: string, branch: string) => `gh:${slug}\0${branch}`;

/**
 * The pull request last looked up for `branch` (with `branchPr`), however long ago, without asking GitHub again;
 * undefined when it never was. For readers that ride along on the sidebar's lookups rather than adding their own.
 */
export function cachedBranchPr(
  root: string,
  branch: string,
): Promise<BranchPr | null> | undefined {
  const hit = cache.get(localKey(root, branch));

  return hit && orNull(hit.pr);
}

/** Like `cachedBranchPr`, for lookups made with `branchPrFromGitHub`. */
export function cachedBranchPrFromGitHub(
  slug: string,
  branch: string,
): Promise<BranchPr | null> | undefined {
  const hit = cache.get(gitHubKey(slug, branch));

  return hit && orNull(hit.pr);
}

const BASE_GH_FIELDS =
  'number,title,body,url,state,isDraft,author,baseRefName,headRefOid,createdAt,mergedAt,closedAt';

const FULL_GH_FIELDS = `${BASE_GH_FIELDS},reviewDecision,statusCheckRollup`;

/** Test hook allowing portable `gh` command interception across POSIX and Windows without shell wrappers. */
export const ghExec = {run: execFile};

function runGhPr(
  root: string,
  ref: string,
  fields: string,
  repo?: string,
): Promise<{pr: BranchPr | null; stderr: string; failed: boolean}> {
  const args = [
    'pr',
    'view',
    ref,
    ...(repo ? ['-R', repo] : []),
    '--json',
    fields,
  ];

  return new Promise(done =>
    ghExec.run(
      'gh',
      args,
      {cwd: root, timeout: GH_TIMEOUT_MS, env: commandEnv(process.env)},
      (error, stdout, stderr) =>
        done(
          error
            ? {pr: null, stderr: stderr ?? '', failed: true}
            : {pr: parsePr(stdout), stderr: '', failed: false},
        ),
    ),
  );
}

/** What `gh pr view` says, and exits with an error, when the branch has no pull request. */
const NO_PR = /no (open )?pull requests? found/i;

/** A failed `gh` run's answer: none when it said there's no PR, otherwise it couldn't tell. */
export const failedAnswer = (stderr: string) =>
  NO_PR.test(stderr) ? null : undefined;

async function ghPr(root: string, ref: string, repo?: string): Lookup {
  const full = await runGhPr(root, ref, FULL_GH_FIELDS, repo);
  if (!full.failed) return full.pr;

  // Restricted tokens or older GitHub servers can reject optional review/check fields; keep the PR itself.
  if (/statusCheckRollup|reviewDecision|not accessible/i.test(full.stderr)) {
    const base = await runGhPr(root, ref, BASE_GH_FIELDS, repo);

    return base.failed ? failedAnswer(base.stderr) : base.pr;
  }

  return failedAnswer(full.stderr);
}

/** Fresh, uncached lookup of a specific pull request number via `gh pr view <number> -R <host/owner/repo>` (for destructive cleanup verification). */
export function lookUpPullRequestFresh(
  root: string,
  prNumber: number,
  repo: string,
): Lookup {
  return ghPr(root, String(prNumber), repo);
}

/**
 * The newest pull request opened from `branch` in a `owner/repo` on GitHub, looked up via the REST API with the
 * account's GitHub token (used for cloud threads where `gh` isn't signed in on the host).
 */
export function branchPrFromGitHub(
  slug: string,
  branch: string,
  token: string,
): Promise<BranchPr | null> {
  return orLastTold(
    gitHubKey(slug, branch),
    lookUpBranchPrFromGitHub(slug, branch, token),
  );
}

/** Like `branchPrFromGitHub`, but undefined when GitHub couldn't be asked, as `lookUpBranchPr` is. */
export function lookUpBranchPrFromGitHub(
  slug: string,
  branch: string,
  token: string,
): Lookup {
  const key = gitHubKey(slug, branch);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.pr;

  const pr = fetchGitHubPr(slug, branch, token).then(result => {
    if (result.failed) cache.delete(key);

    return result.failed ? undefined : result.pr;
  });

  cache.set(key, {at: Date.now(), pr});

  return pr;
}

/** Fresh, uncached lookup of a specific pull request number on GitHub via REST API (for Cloud destructive cleanup verification). */
export async function lookUpPullRequestFromGitHubFresh(
  slug: string,
  prNumber: number,
  token: string,
): Lookup {
  const [owner, repo] = slug.split('/');
  if (!owner || !repo) return null;

  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`;

  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'n8n-werk',
      },
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
    });

    if (res.status === 404) return null;
    if (!res.ok) return undefined;

    const raw = (await res.json()) as {
      number?: unknown;
      title?: unknown;
      body?: unknown;
      html_url?: unknown;
      state?: unknown;
      draft?: unknown;
      head?: {sha?: unknown};
      base?: {ref?: unknown};
    };

    if (
      typeof raw.number !== 'number' ||
      typeof raw.title !== 'string' ||
      typeof raw.html_url !== 'string' ||
      !raw.html_url.startsWith('https://')
    )
      return null;

    let state: BranchPr['state'] = raw.draft ? 'draft' : 'open';
    if (raw.state === 'closed') state = 'closed';

    if (
      (raw as {merged?: unknown; merged_at?: unknown}).merged === true ||
      (raw as {merged_at?: unknown}).merged_at
    ) {
      state = 'merged';
    }

    const headSha =
      typeof raw.head?.sha === 'string' && raw.head.sha
        ? raw.head.sha
        : undefined;

    const baseRefName =
      typeof raw.base?.ref === 'string' && raw.base.ref
        ? raw.base.ref
        : undefined;

    return {
      number: raw.number,
      title: raw.title,
      url: raw.html_url,
      state,
      ...(headSha && {headSha}),
      ...(baseRefName && {baseRefName}),
      ...(typeof raw.body === 'string' && raw.body.trim() && {body: raw.body}),
    };
  } catch {
    return undefined;
  }
}

async function fetchGitHubPr(
  slug: string,
  branch: string,
  token: string,
): Promise<{pr: BranchPr | null; failed: boolean}> {
  const [owner, repo] = slug.split('/');
  if (!owner || !repo) return {pr: null, failed: false};
  const url =
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls` +
    `?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=10&sort=updated&direction=desc`;

  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'n8n-werk',
      },
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
    });

    if (!res.ok) return {pr: null, failed: true};
    const list = (await res.json()) as {
      number?: unknown;
      title?: unknown;
      body?: unknown;
      html_url?: unknown;
      state?: unknown;
      draft?: unknown;
      created_at?: unknown;
      merged_at?: unknown;
      closed_at?: unknown;
      head?: {sha?: unknown};
    }[];

    // Prefer an open PR over a recently commented-on closed/merged PR, matching `gh pr view`.
    const first = Array.isArray(list)
      ? (list.find(p => p.state === 'open') ?? list[0])
      : undefined;

    if (
      !first ||
      typeof first.number !== 'number' ||
      typeof first.title !== 'string' ||
      typeof first.html_url !== 'string' ||
      !first.html_url.startsWith('https://')
    )
      return {pr: null, failed: false};

    let state: BranchPr['state'] = first.draft ? 'draft' : 'open';
    if (first.merged_at) state = 'merged';
    else if (first.state === 'closed') state = 'closed';

    const headSha =
      typeof first.head?.sha === 'string' && first.head.sha
        ? first.head.sha
        : undefined;

    const closedAt =
      state === 'merged' || state === 'closed'
        ? parseTimestamp(first.merged_at ?? first.closed_at)
        : undefined;

    return {
      pr: {
        ...(state === 'open' || state === 'draft'
          ? await cloudSignals(owner, repo, first.number, token)
          : {}),
        number: first.number,
        title: first.title,
        url: first.html_url,
        state,
        ...(headSha && {headSha}),
        ...(closedAt != null && {closedAt}),
        ...prCreatedAt(first.created_at),
        ...prBody(first.body),
      },
      failed: false,
    };
  } catch {
    return {pr: null, failed: true};
  }
}

/** The REST list omits review and check decisions. Keep the PR if the token can't read them. */
async function cloudSignals(
  owner: string,
  repo: string,
  number: number,
  token: string,
) {
  try {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'n8n-werk',
      },
      signal: AbortSignal.timeout(GH_TIMEOUT_MS),
      body: JSON.stringify({
        query: `query($owner:String!, $repo:String!, $number:Int!) {
          repository(owner:$owner, name:$repo) { pullRequest(number:$number) {
            reviewDecision commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
          } }
        }`,
        variables: {owner, repo, number},
      }),
    });

    if (!res.ok) return {};

    interface Signals {
      reviewDecision?: string | null;
      commits?: {nodes?: {commit?: {statusCheckRollup?: {state: string}}}[]};
    }

    const {data} = (await res.json()) as {
      data?: {repository?: {pullRequest?: Signals}};
    };

    const pr = data?.repository?.pullRequest;
    const rollup = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup;

    return {
      review: reviewState(pr?.reviewDecision),
      checks: rollup ? checkState([rollup]) : undefined,
    };
  } catch {
    return {};
  }
}

function reviewState(decision: unknown): BranchPr['review'] {
  if (decision === 'APPROVED') return 'approved';
  if (decision === 'CHANGES_REQUESTED') return 'changes';
  if (decision === 'REVIEW_REQUIRED') return 'awaiting';

  return undefined;
}

interface RollupEntry {
  name?: unknown;
  workflowName?: unknown;
  context?: unknown;
  state?: unknown;
  conclusion?: unknown;
  status?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  createdAt?: unknown;
}

function checkKey(check: RollupEntry): string | null {
  if (typeof check.name === 'string' && check.name) {
    const workflow =
      typeof check.workflowName === 'string' ? check.workflowName : '';

    return `run:${workflow}\0${check.name}`;
  }

  if (typeof check.context === 'string' && check.context)
    return `status:${check.context}`;

  return null;
}

function checkTime(check: RollupEntry): number | undefined {
  let latest: number | undefined;

  for (const raw of [check.completedAt, check.startedAt, check.createdAt]) {
    const ts = parseTimestamp(raw);
    if (ts != null && ts > 0 && (latest == null || ts > latest)) latest = ts;
  }

  return latest;
}

/**
 * `gh pr view --json statusCheckRollup` lists every check run on the head commit, including replaced attempts after a
 * re-run. Keep only the latest entry per check name/context, matching `gh pr checks`.
 */
function latestChecks(checks: RollupEntry[]): RollupEntry[] {
  const byKey = new Map<
    string,
    {check: RollupEntry; time: number | undefined}
  >();

  const unnamed: RollupEntry[] = [];

  for (const check of checks) {
    if (!check || typeof check !== 'object') continue;
    const key = checkKey(check);

    if (!key) {
      unnamed.push(check);
      continue;
    }

    const time = checkTime(check);
    const prev = byKey.get(key);
    if (!prev || prev.time == null || time == null || time >= prev.time)
      byKey.set(key, {check, time});
  }

  return [...unnamed, ...Array.from(byKey.values(), entry => entry.check)];
}

const FAILED = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'CANCELLED',
  'STARTUP_FAILURE',
]);

const SKIPPED = new Set(['SKIPPED', 'NEUTRAL', 'STALE']);

/** How many failed checks a PR names in its tooltip. */
const FAILED_NAMES = 3;

/** The overall CI state, how the latest run of each check ended, and the first failed checks' names. */
function checkSummary(
  checks: unknown,
): Pick<BranchPr, 'checks' | 'checkCounts' | 'failedChecks'> {
  if (!Array.isArray(checks) || !checks.length) return {};
  const counts = {failed: 0, pending: 0, passed: 0, skipped: 0};
  const failedChecks: string[] = [];

  for (const check of latestChecks(checks as RollupEntry[])) {
    const state = String(check.state || check.conclusion || check.status || '');

    if (FAILED.has(state)) {
      counts.failed++;
      const name = checkName(check);
      if (name && failedChecks.length < FAILED_NAMES) failedChecks.push(name);
    } else if (state === 'SUCCESS') counts.passed++;
    else if (SKIPPED.has(state)) counts.skipped++;
    else counts.pending++;
  }

  let state: BranchPr['checks'] = 'success';
  if (counts.failed) state = 'failure';
  else if (counts.pending) state = 'pending';

  return {
    checks: state,
    checkCounts: counts,
    ...(failedChecks.length && {failedChecks}),
  };
}

function checkName(check: RollupEntry): string | null {
  if (typeof check.name === 'string' && check.name) return check.name;
  if (typeof check.context === 'string' && check.context) return check.context;

  return null;
}

// gh pr view expands the rollup into individual CheckRuns and legacy StatusContexts.
function checkState(checks: unknown): BranchPr['checks'] {
  return checkSummary(checks).checks;
}

export function parsePr(json: string): BranchPr | null {
  try {
    const raw = JSON.parse(json) as {
      number?: unknown;
      title?: unknown;
      body?: unknown;
      url?: unknown;
      state?: unknown;
      isDraft?: unknown;
      reviewDecision?: unknown;
      statusCheckRollup?: unknown;
      author?: {login?: unknown};
      baseRefName?: unknown;
      headRefOid?: unknown;
      createdAt?: unknown;
      mergedAt?: unknown;
      closedAt?: unknown;
    };

    if (
      typeof raw.number !== 'number' ||
      typeof raw.title !== 'string' ||
      typeof raw.url !== 'string' ||
      !raw.url.startsWith('https://')
    )
      return null;

    let state: BranchPr['state'] = raw.isDraft ? 'draft' : 'open';
    if (raw.state === 'MERGED') state = 'merged';
    else if (raw.state === 'CLOSED') state = 'closed';

    const headSha =
      typeof raw.headRefOid === 'string' && raw.headRefOid
        ? raw.headRefOid
        : undefined;

    const closedAt =
      state === 'merged' || state === 'closed'
        ? parseTimestamp(raw.mergedAt ?? raw.closedAt)
        : undefined;

    const active = state === 'open' || state === 'draft';
    const review = active ? reviewState(raw.reviewDecision) : undefined;
    const checks = active ? checkSummary(raw.statusCheckRollup) : {};

    const author =
      typeof raw.author?.login === 'string' && raw.author.login
        ? raw.author.login
        : undefined;

    const baseRefName =
      typeof raw.baseRefName === 'string' && raw.baseRefName
        ? raw.baseRefName
        : undefined;

    return {
      ...(review && {review}),
      ...checks,
      number: raw.number,
      title: raw.title,
      url: raw.url,
      state,
      ...(author && {author}),
      ...(baseRefName && {baseRefName}),
      ...(headSha && {headSha}),
      ...(closedAt != null && {closedAt}),
      ...prCreatedAt(raw.createdAt),
      ...prBody(raw.body),
    };
  } catch {
    return null;
  }
}

function prCreatedAt(value: unknown): {createdAt?: number} {
  const createdAt = parseTimestamp(value);

  return createdAt === undefined ? {} : {createdAt};
}

/** The PR's description as a field to spread in; nothing when it has none, as GitHub gives empty or null then. */
function prBody(body: unknown): {body?: string} {
  return typeof body === 'string' && body.trim() ? {body} : {};
}

function runGh(
  root: string,
  args: string[],
  stdin?: string,
): Promise<{ok: boolean; stdout: string; stderr: string}> {
  return new Promise(done => {
    const child = spawn('gh', args, {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: commandEnv(process.env),
    });

    let stdout = '';
    let stderr = '';
    let finished = false;

    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done({ok, stdout, stderr});
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(false);
    }, GH_TIMEOUT_MS);

    child.stdout.on('data', chunk => {
      stdout += String(chunk);
    });

    child.stderr.on('data', chunk => {
      stderr += String(chunk);
    });

    child.on('error', err => {
      stderr += err.message;
      finish(false);
    });

    child.on('close', code => finish(code === 0));

    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

let cachedViewer: Promise<string | null> | null = null;

function ghViewer(root: string): Promise<string | null> {
  if (!cachedViewer) {
    cachedViewer = runGh(root, ['api', 'user', '--jq', '.login']).then(r =>
      r.ok ? r.stdout.trim() || null : null,
    );
  }

  return cachedViewer;
}

const PR_LIST_FIELDS =
  'number,title,url,author,headRefName,baseRefName,additions,deletions,updatedAt,isDraft,reviewRequests';

const prListCache = new Map<
  string,
  {at: number; list: Promise<PullRequestChoice[]>}
>();

interface RawPrListItem {
  number?: unknown;
  title?: unknown;
  url?: unknown;
  author?: {login?: unknown};
  headRefName?: unknown;
  baseRefName?: unknown;
  additions?: unknown;
  deletions?: unknown;
  updatedAt?: unknown;
  isDraft?: unknown;
  reviewRequests?: unknown;
}

function parsePrList(
  json: string,
  viewer: string | null,
  forceReviewRequested = false,
): PullRequestChoice[] {
  try {
    const arr = JSON.parse(json) as RawPrListItem[];
    if (!Array.isArray(arr)) return [];
    const out: PullRequestChoice[] = [];

    for (const item of arr) {
      if (
        typeof item.number !== 'number' ||
        typeof item.title !== 'string' ||
        typeof item.url !== 'string' ||
        typeof item.headRefName !== 'string' ||
        typeof item.baseRefName !== 'string'
      )
        continue;
      const author =
        typeof item.author?.login === 'string' ? item.author.login : '';

      const reqs = Array.isArray(item.reviewRequests)
        ? item.reviewRequests
        : [];

      const requestedByLogin =
        Boolean(viewer) &&
        reqs.some(
          (r: unknown) =>
            r &&
            typeof r === 'object' &&
            'login' in r &&
            (r as {login?: unknown}).login === viewer,
        );

      out.push({
        number: item.number,
        title: item.title,
        url: item.url,
        author,
        branch: item.headRefName,
        base: item.baseRefName,
        additions: typeof item.additions === 'number' ? item.additions : 0,
        deletions: typeof item.deletions === 'number' ? item.deletions : 0,
        updatedAt: parseTimestamp(item.updatedAt) ?? 0,
        isDraft: Boolean(item.isDraft),
        reviewRequested: forceReviewRequested || requestedByLogin,
        authoredByMe: Boolean(viewer && author === viewer),
      });
    }

    return out;
  } catch {
    return [];
  }
}

/**
 * Lists open pull requests for `root` using `gh`, prioritizing review-requested PRs first, then the user's own PRs,
 * then recently updated open PRs. Returns empty when `gh` isn't available or the repository isn't on GitHub.
 */
export function listPullRequests(root: string): Promise<PullRequestChoice[]> {
  const hit = prListCache.get(root);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.list;

  const list = (async () => {
    const [viewer, rrRes, openRes] = await Promise.all([
      ghViewer(root),
      runGh(root, [
        'pr',
        'list',
        '--state',
        'open',
        '--search',
        'review-requested:@me',
        '--limit',
        '25',
        '--json',
        PR_LIST_FIELDS,
      ]),
      runGh(root, [
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        '50',
        '--json',
        PR_LIST_FIELDS,
      ]),
    ]);

    const byNum = new Map<number, PullRequestChoice>();

    if (openRes.ok) {
      for (const pr of parsePrList(openRes.stdout, viewer, false))
        byNum.set(pr.number, pr);
    }

    if (rrRes.ok) {
      for (const pr of parsePrList(rrRes.stdout, viewer, true)) {
        const existing = byNum.get(pr.number);
        byNum.set(
          pr.number,
          existing ? {...existing, reviewRequested: true} : pr,
        );
      }
    }

    const rank = (p: PullRequestChoice) =>
      p.reviewRequested ? 0 : p.authoredByMe ? 1 : 2;

    return [...byNum.values()].sort(
      (a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt,
    );
  })();

  prListCache.set(root, {at: Date.now(), list});

  return list;
}

/** Reads minimal PR metadata needed to create a worktree for `prNumber`. */
export async function inspectPullRequest(
  root: string,
  prNumber: number,
): Promise<{headRefName: string; baseRefName: string; title: string} | null> {
  const res = await runGh(root, [
    'pr',
    'view',
    String(prNumber),
    '--json',
    'headRefName,baseRefName,title',
  ]);

  if (!res.ok) return null;

  try {
    const raw = JSON.parse(res.stdout) as {
      headRefName?: unknown;
      baseRefName?: unknown;
      title?: unknown;
    };

    if (typeof raw.headRefName !== 'string' || !raw.headRefName) return null;

    return {
      headRefName: raw.headRefName,
      baseRefName:
        typeof raw.baseRefName === 'string' && raw.baseRefName
          ? raw.baseRefName
          : '',
      title: typeof raw.title === 'string' ? raw.title : `PR #${prNumber}`,
    };
  } catch {
    return null;
  }
}

const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const shortSha = (sha: string) => sha.slice(0, 7);

const gitSays = (root: string, args: string[]) =>
  git(root, args).then(
    () => true,
    () => false,
  );

const hasCommit = (root: string, sha: string) =>
  gitSays(root, ['cat-file', '-e', `${sha}^{commit}`]);

/** The remote that holds `slug` on GitHub, `origin` when none names it outright. */
async function remoteFor(root: string, slug: string): Promise<string> {
  const remotes = await git(root, ['remote', '-v']).catch(() => '');
  const wanted = slug.toLowerCase();
  const named = remotes
    .split('\n')
    .map(line => line.split(/\s+/))
    .find(([, url = '']) => {
      const path = url
        .toLowerCase()
        .replace(/\/$/, '')
        .replace(/\.git$/, '');

      return (
        path.endsWith(`github.com/${wanted}`) ||
        path.endsWith(`github.com:${wanted}`)
      );
    });

  return named?.[0] ?? 'origin';
}

/**
 * Why a review written for `reviewed` can't go on a PR whose head is now `live`: the checkout has commits that weren't
 * pushed, the PR has commits that weren't reviewed, or both. GitHub's head is fetched when this checkout doesn't have it.
 */
async function headsApart(
  root: string,
  slug: string,
  prNumber: number,
  reviewed: string,
  live: string,
): Promise<string> {
  const was = shortSha(reviewed);
  const now = shortSha(live);

  if (!(await hasCommit(root, live))) {
    const remote = await remoteFor(root, slug);
    await git(root, [
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--quiet',
      remote,
      `refs/pull/${prNumber}/head`,
    ]).catch(() => '');
  }

  const comparable =
    (await hasCommit(root, live)) && (await hasCommit(root, reviewed));

  if (!comparable) {
    return (
      `The PR is at ${now}, not the reviewed ${was}, and the two couldn't be compared here. ` +
      'Nothing was posted; make sure your checkout matches the PR, then post.'
    );
  }

  const isAncestor = (a: string, b: string) =>
    gitSays(root, ['merge-base', '--is-ancestor', a, b]);

  if (await isAncestor(live, reviewed)) {
    const count = await git(root, [
      'rev-list',
      '--count',
      `${live}..${reviewed}`,
    ])
      .then(out => Number(out.trim()))
      .catch(() => 0);

    return count === 1
      ? "Your checkout has 1 commit that isn't on the PR yet. Push it, then post."
      : `Your checkout has ${count || 'some'} commits that aren't on the PR yet. Push them, then post.`;
  }

  if (await isAncestor(reviewed, live)) {
    return (
      `This PR moved since the review: reviewed ${was}, now ${now}. ` +
      'Nothing was posted; update the checkout and review the new commits first.'
    );
  }

  return (
    `Your checkout and the PR have both changed: reviewed ${was}, the PR is at ${now}, and neither has the other's ` +
    'commits. Nothing was posted; pull and push so they match before posting.'
  );
}

/**
 * Posts a GitHub pull request review (summary + inline comments) using `gh api`, against the commit it was written
 * for: when the PR's head is anywhere else, nothing is posted, and the error says which side has commits the other
 * lacks.
 */
export async function postPullRequestReview(
  root: string,
  input: PostPrReviewInput,
): Promise<PostPrReviewResult> {
  const slugRes = await runGh(root, [
    'repo',
    'view',
    '--json',
    'nameWithOwner',
    '--jq',
    '.nameWithOwner',
  ]);

  if (!slugRes.ok || !slugRes.stdout.trim()) {
    throw new Error(
      'Could not determine the GitHub repository. Make sure `gh` is installed and signed in.',
    );
  }

  const slug = slugRes.stdout.trim();
  // Asked now rather than taken from the lookup cache: a push since the diff was read would otherwise be approved too.
  const headRes = await runGh(root, [
    'api',
    '-H',
    'Accept: application/vnd.github+json',
    `repos/${slug}/pulls/${input.prNumber}`,
    '--jq',
    '.head.sha',
  ]);

  const liveHead = headRes.stdout.trim().toLowerCase();

  if (!headRes.ok || !COMMIT_SHA.test(liveHead)) {
    const detail = headRes.stderr.trim() || 'gh api failed.';
    throw new Error(
      `Could not read PR #${input.prNumber}'s current head from GitHub, so nothing was posted: ${detail}`,
    );
  }

  // GitHub anchors the review to commit_id, so anything but the PR's own head would put it on code it didn't see.
  if (liveHead !== input.headSha) {
    throw new Error(
      await headsApart(root, slug, input.prNumber, input.headSha, liveHead),
    );
  }

  // The PR is at the reviewed head now, so its files are the diff the comments were written on.
  const outside =
    input.comments.length > 0
      ? await commentsOutsideDiff(root, slug, input)
      : null;

  if (outside) throw new Error(outside);

  const payload = {
    commit_id: input.headSha,
    event: input.event,
    ...(input.body.trim() && {body: input.body}),
    ...(input.comments.length > 0 && {
      comments: input.comments.map(c => ({
        path: c.path,
        ...(c.startLine !== undefined && {
          start_line: c.startLine,
          start_side: c.side,
        }),
        line: c.line,
        side: c.side,
        body: c.body,
      })),
    }),
  };

  const res = await runGh(
    root,
    [
      'api',
      '--method',
      'POST',
      '-H',
      'Accept: application/vnd.github+json',
      `repos/${slug}/pulls/${input.prNumber}/reviews`,
      '--input',
      '-',
    ],
    JSON.stringify(payload),
  );

  if (!res.ok) {
    const detail = res.stderr.trim() || res.stdout.trim() || 'gh api failed.';
    throw new Error(`Could not post review to GitHub: ${detail}`);
  }

  try {
    const parsed = JSON.parse(res.stdout) as {html_url?: unknown};

    return {
      ...(typeof parsed.html_url === 'string' && {url: parsed.html_url}),
    };
  } catch {
    return {};
  }
}

/** The lines of a file's PR patch on each side: the only lines GitHub takes a review comment on. */
function patchLines(patch: string): Record<'LEFT' | 'RIGHT', Set<number>> {
  const lines = {LEFT: new Set<number>(), RIGHT: new Set<number>()};
  let left = 0;
  let right = 0;

  for (const row of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);

    if (hunk) {
      left = Number(hunk[1]);
      right = Number(hunk[2]);
    } else if (row.startsWith('+')) lines.RIGHT.add(right++);
    else if (row.startsWith('-')) lines.LEFT.add(left++);
    else if (row.startsWith(' ')) {
      lines.LEFT.add(left++);
      lines.RIGHT.add(right++);
    }
  }

  return lines;
}

/**
 * Why some of the review's comments can't go on the PR, naming each by file and line: they're on lines outside its
 * diff, e.g. written on uncommitted changes. Null when every comment is on a line of the diff.
 */
async function commentsOutsideDiff(
  root: string,
  slug: string,
  input: PostPrReviewInput,
): Promise<string | null> {
  const res = await runGh(root, [
    'api',
    '--paginate',
    '-H',
    'Accept: application/vnd.github+json',
    `repos/${slug}/pulls/${input.prNumber}/files?per_page=100`,
    '--jq',
    '.[] | [.filename, .patch, .changes // 0] | @json',
  ]);

  if (!res.ok) {
    const detail = res.stderr.trim() || 'gh api failed.';
    throw new Error(
      `Could not read PR #${input.prNumber}'s changed files from GitHub, so nothing was posted: ${detail}`,
    );
  }

  // Only index patches for files that actually have comments; null means GitHub omitted a large file's patch.
  const wanted = new Set(input.comments.map(c => c.path));
  const files = new Map<string, Record<'LEFT' | 'RIGHT', Set<number>> | null>();

  for (const row of res.stdout.split('\n')) {
    if (!row) continue;
    const [name, patch, changes] = JSON.parse(row) as [
      string,
      string | null,
      number | undefined,
    ];

    if (!wanted.has(name)) continue;
    files.set(
      name,
      patch === null && (changes ?? 0) > 0 ? null : patchLines(patch ?? ''),
    );
  }

  const outside = input.comments.flatMap(c => {
    const file = files.get(c.path);
    // GitHub truncated this file's patch because it was too large; let GitHub validate its lines on POST.
    if (file === null) return [];
    const lines = file?.[c.side] ?? new Set<number>();
    const first = c.startLine ?? c.line;
    // Every line from first to last must be in the diff; a span longer than all of them can't be.
    let inDiff = c.line - first < lines.size;
    for (let n = first; inDiff && n <= c.line; n++) inDiff = lines.has(n);

    return inDiff
      ? []
      : [`${c.path}:${c.startLine ? `${c.startLine}-` : ''}${c.line}`];
  });

  if (outside.length === 0) return null;
  const named =
    outside.length > 3
      ? `${outside.slice(0, 3).join(', ')} and ${outside.length - 3} more`
      : outside.join(', ');

  return (
    `${named} ${outside.length === 1 ? "isn't" : "aren't"} in PR #${input.prNumber}'s diff, so GitHub can't take ` +
    `${outside.length === 1 ? 'that comment' : 'those comments'}. Nothing was posted.`
  );
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const ms = Date.parse(value);

  return Number.isFinite(ms) ? ms : undefined;
}

export interface PrCheckoutContext {
  /** Current HEAD commit SHA of the branch, when readable. */
  headSha?: string | null;
  /** Committer timestamp of HEAD in Unix ms, when readable. */
  headCommitAt?: number | null;
  /** Unix ms when the worktree was created, if this is a worktree. */
  worktreeCreatedAt?: number | null;
}

/**
 * Whether a pull request looked up by branch name actually belongs to this checkout, rather than an older merged or
 * closed PR from a previously deleted branch of the same name, or a PR that ended before new commits were made here.
 */
export function prMatchesCheckout(
  pr: BranchPr,
  ctx: PrCheckoutContext,
): boolean {
  if (pr.state === 'open' || pr.state === 'draft') return true;

  const endedAt = pr.closedAt;

  if (
    endedAt != null &&
    ctx.worktreeCreatedAt != null &&
    endedAt < ctx.worktreeCreatedAt
  ) {
    return false;
  }

  if (pr.headSha && ctx.headSha && ctx.headSha === pr.headSha) return true;

  if (
    endedAt != null &&
    ctx.headCommitAt != null &&
    ctx.headCommitAt > endedAt
  ) {
    return false;
  }

  return true;
}
