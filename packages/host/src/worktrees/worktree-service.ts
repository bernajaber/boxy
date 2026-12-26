import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {basename} from 'node:path';

import {cleanBranchSlug} from '@n8n-werk/core';
import type {
  BranchChoice,
  BranchPr,
  BranchStatus,
  GitJob,
  Placement,
  WorktreeRepo,
  WorktreeResult,
  WorktreeStatus,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {type Handlers, ProjectNotFoundError} from '../dispatcher';
import {requireDesktop} from '../env';
import {
  inspectPullRequest,
  listPullRequests,
  lookUpBranchPr,
  lookUpBranchPrFromGitHub,
  prMatchesCheckout,
} from '../git/branch-pr';
import {gitRoots, refreshWorktreeBranches} from '../git/branch-sync';
import * as conflicts from '../git/conflicts';
import {
  type Git,
  isRefLockError,
  localRepos,
  splitRemoteRef,
  unfinishedMessage,
} from '../git/git';
import {withGitPriority} from '../git/git-host';
import {GitLocks} from '../git/git-locks';
import type {GitPlace} from '../git/git-queue';
import {byRefs} from '../git/ref-cache';
import {canonicalRemote} from '../git/repo-identity';
import {mapLimit} from '../map-limit';
import {sandboxMounts, type StoredWorktree} from '../sources';
import type {StoredProject} from '../stores/workspace-store';
import {
  currentRepos,
  type PlaceMachine,
  placeMachine,
  requireRoots,
} from './place-machine';
import * as wt from './worktrees';

/** Worktrees whose status is read at once: enough to overlap git's waits, few enough not to swamp the disk. */
const STATUS_CONCURRENCY = 6;

const EMPTY: BranchStatus = {
  dirty: 0,
  ahead: 0,
  behind: 0,
  missing: false,
  conflicts: 0,
  unfinished: false,
};

export const placementOf = (w: StoredWorktree): Placement =>
  w.placement ?? 'local';

export const nameOf = (w: {name?: string; repos: WorktreeRepo[]}) =>
  w.name ?? w.repos[0]?.branch ?? 'the worktree';

const worktreeResult = (
  message: string,
  parts: Partial<WorktreeResult> & {
    warnings?: string[];
    conflicts?: string[];
  } = {},
): WorktreeResult => ({
  message,
  warnings: [],
  conflicts: [],
  worktreeId: null,
  blocked: null,
  ...parts,
});

/** Minimum free disk space (KiB) required on a cloud machine before creating a new worktree (512 MiB). */
const MIN_CLOUD_FREE_KIB = 512 * 1024;

const result = worktreeResult;

/** Classifies cloud git authentication failures into an actionable message. */
function classifyCloudGitError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);

  if (
    /authentication failed|could not read username|invalid username or password|returned error: (401|403)|repository not found/i.test(
      msg,
    )
  ) {
    return new Error(
      `GitHub authentication failed on the cloud machine. Re-sync your GitHub token in Settings → Cloud (or check org SSO access) and try again.\n\n${msg}`,
    );
  }

  return err instanceof Error ? err : new Error(msg);
}

/** Resolves a GitHub `owner/repo` slug from a project's sources, when present. */
export function projectGitHubSlug(p: StoredProject): string | null {
  for (const s of p.sources) {
    const remote = s.repo?.remote ?? (s.kind === 'repo' ? s.url : undefined);
    if (!remote) continue;
    const canonical = canonicalRemote(remote);
    if (canonical.startsWith('github.com/'))
      return canonical.slice('github.com/'.length);
  }

  return null;
}

/** A main checkout (`worktreeId` null, on the given placement) or one of a project's worktrees. */
interface Place {
  projectId: string;
  worktreeId: string | null;
  placement?: Placement;
}

/**
 * What every worktree operation stands on: finding a project's places and their threads, the per-machine git lock, the
 * git queue, and telling sessions and the UI that a place changed.
 */
export function worktreePlaces(ctx: AppContext) {
  const {store} = ctx;

  function project(id: string): StoredProject {
    const p = store.project(id);
    if (!p) throw new ProjectNotFoundError();

    return p;
  }

  function worktree(p: StoredProject, id: string) {
    const w = p.worktrees?.find(x => x.id === id);
    if (!w) throw new Error('Worktree not found.');

    return w;
  }

  const defaultPlacement = (): Placement =>
    ctx.env.cloudOnly ? 'cloud' : 'local';

  /** The machine for a placement in a project. Cloud's needs the project's Cloud set up. */
  const machineFor = (
    projectId: string,
    placement: Placement = defaultPlacement(),
  ): PlaceMachine => placeMachine(ctx, project(projectId), placement);

  /** The project's threads working in a worktree, or in a main checkout (Local or Cloud) with null. */
  function threadsIn(
    projectId: string,
    worktreeId: string | null,
    placement: Placement = defaultPlacement(),
  ) {
    return store.threads.filter(
      t =>
        t.projectId === projectId &&
        t.worktreeId === worktreeId &&
        (worktreeId !== null || t.placement === placement),
    );
  }

  /** Files change under a thread that is mid-turn, so nothing moves while one runs. */
  function assertIdle(
    projectId: string,
    worktreeIds: (string | null)[],
    placement: Placement = defaultPlacement(),
  ): void {
    for (const worktreeId of worktreeIds) {
      const [running] = ctx.busyIn({projectId, worktreeId, placement});

      if (running)
        throw new Error(
          `"${store.thread(running)?.title}" is still working. Wait for it to finish or stop it first.`,
        );
    }
  }

  /**
   * Runs a change to the files of places where no agent works, and starts none there until it's done: it would work in
   * files git is still moving. Messages sent meanwhile wait, and go out after it, wherever their thread is by then.
   * Goes around `exclusive`, not in it: a git change that waited for this one starts as this ends, and needs its lock.
   */
  async function whileIdle<T>(
    projectId: string,
    worktreeIds: (string | null)[],
    placement: Placement,
    change: () => Promise<T>,
  ): Promise<T> {
    assertIdle(projectId, worktreeIds, placement);
    const places = worktreeIds.map(worktreeId => ({
      projectId,
      worktreeId,
      placement,
    }));

    const release = ctx.gitQueue.hold(places);

    try {
      return await change();
    } finally {
      release();
    }
  }

  /**
   * Runs a git change now when its place(s) are quiet, or else puts it in the git queue to run once every thread there
   * has finished its turn: the result then says it's queued, and the real one arrives as `gitJobFinished`.
   */
  async function nowOrQueued(
    place: GitPlace,
    job: {
      kind: GitJob['kind'];
      /** Extra places in the same project/placement this job also touches and waits for. */
      also?: (string | null)[];
      /** Reuse an already-waiting job of the same kind in this place instead of stacking duplicates. */
      dedupe?: boolean;
      /** What it does; worked out only when it queues, as it may take git to name. */
      label: () => Promise<string>;
      /** Where it runs; worked out only when it queues when it takes git to name. */
      place: string | (() => Promise<string>);
      /**
       * Asks the remote for what it needs, before a change that runs at once: no file changes yet, so messages still go
       * out, however long it takes.
       */
      fetch?: () => Promise<unknown>;
    },
    /** `fetched` when `fetch` just ran. */
    run: (fetched: boolean) => Promise<WorktreeResult>,
  ): Promise<WorktreeResult> {
    const places: GitPlace[] = [
      place,
      ...(job.also ?? [])
        .filter(id => id !== place.worktreeId)
        .map(worktreeId => ({
          projectId: place.projectId,
          worktreeId,
          placement: place.placement,
        })),
    ];

    const busyNow = () => places.flatMap(p => ctx.busyIn(p)).length;
    const anyPending = () => places.some(p => ctx.gitQueue.pending(p));

    if (busyNow() === 0 && !anyPending()) {
      await job.fetch?.();
      if (busyNow() === 0 && !anyPending())
        return whileIdle(
          place.projectId,
          places.map(p => p.worktreeId),
          place.placement,
          () => run(true),
        );
    }

    const [label, placeName] = await Promise.all([
      job.label().catch(() => 'Git update'),
      typeof job.place === 'function'
        ? job.place().catch(() => project(place.projectId).name)
        : Promise.resolve(job.place),
    ]);

    // Naming it took a moment, in which the place may have gone quiet.
    const busy = busyNow();
    if (busy === 0 && !anyPending()) return nowOrQueued(place, job, run);

    const existing =
      job.dedupe && !job.also?.length
        ? ctx.gitQueue.findWaiting(place, job.kind)
        : undefined;

    if (existing) {
      return result(
        busy === 1
          ? `${existing.label} is already queued for ${existing.place} once its active thread finishes.`
          : busy > 1
            ? `${existing.label} is already queued for ${existing.place} once its ${busy} active threads finish.`
            : `${existing.label} is already queued for ${existing.place}.`,
        {queued: {jobId: existing.id, busy}},
      );
    }

    const queued = ctx.gitQueue.add(
      {
        ...place,
        ...(job.also?.length && {also: job.also}),
        kind: job.kind,
        label,
        place: placeName,
      },
      () => run(false),
    );

    return result(
      busy === 1
        ? `${label} queued. It will run on ${placeName} once its active thread finishes.`
        : busy > 1
          ? `${label} queued. It will run on ${placeName} once its ${busy} active threads finish.`
          : `${label} queued. It will run on ${placeName} after the queued git operations before it.`,
      {queued: {jobId: queued.id, busy}},
    );
  }

  /**
   * One git change at a time per machine of a project: Local's and Cloud's run independently. It also holds every
   * checkout of the project on that machine, so a commit there waits for it rather than racing it. Another one already
   * running refuses it, unless `wait`: making and removing worktrees line up behind each other instead, as starting
   * one while another is still being made or removed is ordinary, and neither depends on how the other turns out.
   */
  function exclusive<T>(
    projectId: string,
    placement: Placement,
    fn: () => Promise<T>,
    wait = false,
  ): Promise<T> {
    return ctx.gitLocks.exclusive(
      GitLocks.project(projectId, placement),
      async () => {
        const p = store.project(projectId);
        if (!p) return [];
        const worktrees = (p.worktrees ?? []).filter(
          w => placementOf(w) === placement,
        );

        const worktreeRoots = worktrees.flatMap(w => w.repos.map(r => r.path));

        if (placement === 'local')
          return [...(await gitRoots(p)), ...worktreeRoots].map(GitLocks.repo);
        // Asking for the machine's checkouts doesn't start it. When Cloud isn't set up, the operation fails on its own.
        let roots: readonly string[] = [];

        try {
          if (p.cloud || ctx.env.cloudOnly)
            roots = ctx.cloud.git(projectId).roots;
        } catch {}

        return [...roots, ...worktreeRoots].map(r =>
          GitLocks.cloudRepo(projectId, r),
        );
      },
      fn,
      wait,
    );
  }

  /** The placement of a place: its worktree's, or the given one for a main checkout. */
  function placeOf(place: Place): Placement {
    if (ctx.env.cloudOnly) return 'cloud';

    return place.worktreeId
      ? placementOf(worktree(project(place.projectId), place.worktreeId))
      : (place.placement ?? defaultPlacement());
  }

  /** The git checkouts a place works in: the machine's main checkouts, or the worktree's copies of them. */
  async function checkoutsOf(
    place: {projectId: string; worktreeId: string | null},
    m: PlaceMachine,
  ): Promise<string[]> {
    const p = project(place.projectId);

    return place.worktreeId
      ? worktree(p, place.worktreeId).repos.map(r => r.path)
      : m.roots();
  }

  /** Sessions rebuild so their sandbox points at the right folders; the sidebar and open thread follow. */
  function changed(threadIds: readonly string[]): void {
    for (const id of threadIds) ctx.threads.invalidate(id);
    ctx.broadcastWorkspace();
    ctx.broadcastSession();
  }

  return {
    project,
    worktree,
    machineFor,
    threadsIn,
    assertIdle,
    whileIdle,
    nowOrQueued,
    exclusive,
    placeOf,
    checkoutsOf,
    changed,
  };
}

/**
 * `read`'s answer from the refs of a main checkout, kept until they change when it's on this computer, whose git
 * folders can be looked at directly; a cloud machine's are read every time.
 */
const refsOf = <T>(
  m: PlaceMachine,
  root: string,
  what: string,
  read: () => Promise<T>,
): Promise<T> => (m.placement === 'local' ? byRefs(root, what, read) : read());

/** What an update from the base branch says, in the place named by `where`. */
function synced(
  report: Awaited<ReturnType<typeof wt.syncWorktrees>>,
  where: string,
  done: string,
): WorktreeResult {
  const {blocked, ...rest} = report;

  if (report.conflicts.length) {
    return result(
      `The update hit conflicts. Resolve them in ${where}, or ask the agent to.`,
      rest,
    );
  }

  if (blocked) {
    // Commit-first is the way through: then the update can stop on the conflicts and leave them to resolve.
    return result(
      report.updated
        ? 'Updated partly: your uncommitted changes got in the way in one place.'
        : "Can't update yet: your uncommitted changes clash with it.",
      {...rest, blocked: {commit: true, switchTo: null}},
    );
  }

  const message = report.updated ? done : 'Already up to date.';

  return result(
    report.warnings.length && !report.updated
      ? 'Nothing was updated.'
      : message,
    rest,
  );
}

/** Each worktree's pull request by id, leaving out those whose lookup couldn't tell, so readers keep what they had. */
function told(
  worktrees: readonly StoredWorktree[],
  found: readonly (BranchPr | null | undefined)[],
): Record<string, BranchPr | null> {
  return Object.fromEntries(
    worktrees.flatMap((w, i) =>
      found[i] === undefined ? [] : [[w.id, found[i] ?? null]],
    ),
  );
}

/** Picks `werk/<slug>` when free locally and on `origin`, else appends `-2`…`-9` or a short id suffix; falls back to `werk/<id>`. */
async function pickBranch(
  roots: readonly string[],
  g: Git,
  slug: string | null,
  id: string,
): Promise<string> {
  if (!slug) return `werk/${id.slice(0, 8)}`;

  const taken = async (branch: string) =>
    (
      await Promise.all(
        roots.map(
          async r =>
            (await g.branchExists(r, branch)) ||
            (await g.remoteBranchExists(r, `origin/${branch}`)),
        ),
      )
    ).some(Boolean);

  const base = `werk/${slug}`;
  if (!(await taken(base))) return base;

  for (let n = 2; n <= 9; n++) {
    const numbered = `${base}-${n}`;
    if (!(await taken(numbered))) return numbered;
  }

  return `${base}-${id.slice(0, 4)}`;
}

/** Where a pull request's commits are fetched to: beside the branches, one of which may have commits of its own. */
const prRef = (pr: number) => `refs/werk/pull/${pr}`;

/**
 * Points a branch at a fetched pull request: a new one, by the pull request's own name for it (`head`) when that's
 * free, or else `pr-<n>`, `pr-<n>-2` and so on. One of those from an earlier checkout is used again when nothing has it
 * checked out and it has no commits of its own to lose.
 */
async function branchForPr(
  g: Git,
  root: string,
  pr: number,
  head: string | undefined,
): Promise<string> {
  const open = new Set((await g.listWorktrees(root)).map(w => w.branch));
  let branch = head || `pr-${pr}`;

  for (let n = 1; await g.branchExists(root, branch); n++) {
    branch = n === 1 ? `pr-${pr}` : `pr-${pr}-${n}`;
    if (open.has(branch)) continue;
    const own = await g
      .git(root, ['rev-list', '-n1', `${prRef(pr)}..refs/heads/${branch}`])
      .catch(() => null);

    if (own?.trim() === '') break;
  }

  await g.git(root, ['update-ref', `refs/heads/${branch}`, prRef(pr)]);

  return branch;
}

/**
 * A project's threads work in places: a main checkout (Local on this computer, Cloud on the project's cloud machine,
 * `worktreeId` null) or one of its worktrees, each of which is on one of those two machines. Cloud mirrors Local: the
 * same calls with `cloud` placement run the same git on the machine. A thread stays in its place whatever branch the
 * place has checked out; only removing a worktree, or the swap that repairs an old layout, moves threads.
 */
export function worktreeService(ctx: AppContext) {
  const {store} = ctx;
  const places = worktreePlaces(ctx);
  const {
    project,
    worktree,
    machineFor,
    threadsIn,
    assertIdle,
    whileIdle,
    nowOrQueued,
    exclusive,
    placeOf,
    checkoutsOf,
    changed,
  } = places;

  /** Runs a change to a place's conflicts, then says where they stand and refreshes what shows git state. */
  function onConflicts(
    place: Place,
    fn: (checkouts: string[], g: Git) => Promise<void>,
  ) {
    const placement = placeOf(place);

    const change = async () => {
      const m = machineFor(place.projectId, placement);
      const checkouts = await checkoutsOf(place, m);

      try {
        await fn(checkouts, m.g);
      } finally {
        changed(
          threadsIn(place.projectId, place.worktreeId, placement).map(
            t => t.id,
          ),
        );
      }

      return conflicts.conflictState(checkouts, m.g);
    };

    return whileIdle(place.projectId, [place.worktreeId], placement, () =>
      exclusive(place.projectId, placement, change),
    );
  }

  /**
   * Removes a worktree and its branch (if merged), then settles its threads. Callers hold the machine's lock. With
   * `unused`, the branch stays, and so does the worktree when it's in use by the time the user's hooks have run.
   */
  async function closeWorktree(
    projectId: string,
    worktreeId: string,
    input: {
      threads: 'archive' | 'local';
      force: boolean;
      unused?: () => Promise<boolean>;
    },
  ): Promise<{warnings: string[]; conflicts: string[]}> {
    const p = project(projectId);
    const w = worktree(p, worktreeId);
    const m = machineFor(projectId, placementOf(w));
    assertIdle(projectId, [worktreeId]);

    if (m.placement === 'local' && !w.adopted) {
      await ctx.scripts.runHooksForTrigger(
        {projectId, worktreeId, placement: 'local'},
        'worktree:archive',
      );

      if (input.unused && !(await input.unused()))
        throw new Error('It is in use again.');

      ctx.scripts.stopPlace({projectId, worktreeId, placement: 'local'});
    }

    if (w.adopted)
      ctx.scripts.stopPlace({projectId, worktreeId, placement: 'local'});

    // One added from disk isn't n8n Werk's to delete: it only leaves the sidebar, its folder and branch stay.
    const removed = w.adopted
      ? {warnings: [], conflicts: []}
      : await wt.removeWorktrees(
          w.repos,
          {deleteBranch: !input.unused, force: input.force},
          m.g,
        );

    // Its folders are gone, so its tabs, and the shells working there, go too.
    if (m.placement === 'local')
      ctx.places?.closePlace({projectId, worktreeId});
    else ctx.terminals.closePlace({projectId, worktreeId});
    const threads = threadsIn(projectId, worktreeId);
    const activeThread = store.activeThreadId;

    if (input.threads === 'archive') {
      const now = Date.now();

      for (const t of threads) {
        ctx.queue.clear(t.id);
        store.updateThread(t.id, {archivedAt: now});
      }
    }

    await ctx.mcp?.closeWorktree?.(projectId, worktreeId);
    store.removeWorktree(projectId, worktreeId);

    if (
      input.threads === 'archive' &&
      threads.some(t => t.id === activeThread)
    ) {
      ctx.activate(projectId, null, null, m.placement);
    }

    changed(threads.map(t => t.id));

    return removed;
  }

  /** Merges a worktree's branch into the default branch, then closes the worktree. Callers hold the machine's lock. */
  async function land(
    projectId: string,
    worktreeId: string,
    input: {commit: boolean; switchMain: boolean},
  ): Promise<WorktreeResult> {
    const w = worktree(project(projectId), worktreeId);
    const m = machineFor(projectId, placementOf(w));
    assertIdle(projectId, [null, worktreeId], m.placement);
    let report: Awaited<ReturnType<typeof wt.mergeWorktrees>>;

    try {
      report = await wt.mergeWorktrees(w.repos, input, m.g);
    } catch (err) {
      // Not a failure: the user is asked, and agrees by running it again.
      if (err instanceof wt.MergeBlockedError) {
        return result(err.message, {
          blocked: {commit: err.commit, switchTo: err.switchTo},
        });
      }

      throw err;
    }

    changed(threadsIn(projectId, null, m.placement).map(t => t.id));

    if (report.conflicts.length) {
      return result(
        `The merge hit conflicts. Resolve them in ${m.label}, or ask the agent to.`,
        report,
      );
    }

    const target = report.target ?? 'the default branch';
    const message = report.merged
      ? `Merged into ${target}.`
      : `${target} already has everything.`;

    // Everything is in the target now, so the worktree is done: close it, and its threads carry on in the main checkout.
    const fireLandHook = () => {
      if (m.placement === 'local') {
        void ctx.scripts.runHooksForTrigger(
          {projectId, worktreeId: null, placement: 'local'},
          'worktree:land',
        );
      }
    };

    try {
      const removed = await closeWorktree(projectId, worktreeId, {
        threads: 'local',
        force: false,
      });

      fireLandHook();

      return result(
        `${message} Removed the worktree; its threads moved to ${m.label}.`,
        {
          warnings: [...report.warnings, ...removed.warnings],
          conflicts: [],
        },
      );
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);

      fireLandHook();

      return result(message, {
        ...report,
        warnings: [...report.warnings, `The worktree was left open: ${why}`],
      });
    }
  }

  const readStatus = async (
    projectId: string,
    placement: Placement,
  ): Promise<WorktreeStatus> => {
    const p = project(projectId);

    if (placement === 'cloud') {
      // Nothing to read until the machine exists; reading it would start one.
      const own = (p.worktrees ?? []).filter(w => w.placement === 'cloud');

      if (!p.cloud?.boxId) {
        // What the machine will check out once it's made: a repository's chosen branch, else its default. A project
        // added by URL has no folder here, so its git is the repository's, not a checkout's on this computer.
        const repos = p.sources.filter(s => s.kind === 'repo');
        const identity = p.sources.find(s => s.repo?.defaultBranch)?.repo;
        const hasRemote = p.sources.some(s => Boolean(s.repo?.remote));
        const first = repos[0];

        return {
          git:
            repos.length > 0 ||
            hasRemote ||
            (!ctx.env.cloudOnly && (await gitRoots(p)).length > 0),
          branch: first
            ? (first.branch ?? first.repo?.defaultBranch ?? null)
            : (identity?.defaultBranch ?? null),
          defaultBranch: identity?.defaultBranch ?? null,
          current: EMPTY,
          worktrees: Object.fromEntries(own.map(w => [w.id, EMPTY])),
        };
      }
    }

    const m = machineFor(projectId, placement);
    // The worktrees' branches are noted while the main checkouts are found: neither waits for the other.
    const [, roots] = await Promise.all([
      refreshWorktreeBranches(ctx, projectId, m.g, placement),
      m.roots(),
    ]);

    // Read after the refresh, so each worktree is measured on the branch it has now. A few at a time rather than one
    // after another: each runs git status, which takes about half a second in a large repository, and a project can
    // have dozens of worktrees.
    const own = (p.worktrees ?? []).filter(w => placementOf(w) === placement);
    const [main, statuses] = await Promise.all([
      wt.currentStatus(roots, m.g),
      mapLimit(own, STATUS_CONCURRENCY, w => wt.branchStatus(w.repos, m.g)),
    ]);

    const worktrees: WorktreeStatus['worktrees'] = Object.fromEntries(
      own.map((w, i) => [w.id, statuses[i] ?? EMPTY]),
    );

    return {git: roots.length > 0, ...main, worktrees};
  };

  /** In-flight status reads, by project, placement and cloud boxId, so concurrent callers share one git sweep. */
  const inFlightStatus = new Map<
    string,
    {locks: number; result: Promise<WorktreeStatus>}
  >();

  /**
   * The sidebar, title bar and composer each ask for a project's status at the same time, and in a large repository
   * each read is several `git status` runs that slow each other down. Concurrent callers share the in-flight read as
   * long as no host git operation has started or finished since, and the entry is removed as soon as it settles so
   * later refreshes always see external file or git changes.
   */
  const status: Handlers['getWorktreeStatus'] = (projectId, placement) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
    const boxId =
      effective === 'cloud'
        ? (store.project(projectId)?.cloud?.boxId ?? '')
        : '';

    const key = `${effective}:${projectId}:${boxId}`;
    const existing = inFlightStatus.get(key);

    if (
      existing &&
      existing.locks === ctx.gitLocks.version &&
      !ctx.gitLocks.anyBusy()
    ) {
      return existing.result;
    }

    const locks = ctx.gitLocks.version;
    const result = readStatus(projectId, effective);
    const entry = {locks, result};

    if (!ctx.gitLocks.anyBusy()) {
      inFlightStatus.set(key, entry);

      const cleanup = () => {
        if (inFlightStatus.get(key) === entry) inFlightStatus.delete(key);
      };

      result.then(cleanup, cleanup);
    }

    return result;
  };

  const localBranches: Handlers['listLocalBranches'] = async (
    projectId,
    placement,
    repo,
  ) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
    const p = project(projectId);
    const m = machineFor(projectId, effective);
    const roots = await m.roots();
    const root = repo ? roots.find(r => basename(r) === repo) : roots[0];
    if (!root) return [];
    // git lists the main checkout first; a branch another checkout has can't be checked out in the main one too.
    const held = new Map<string, string>();
    const [checkouts, fallback, branchNames] = await refsOf(
      m,
      root,
      'local-branches',
      () =>
        Promise.all([
          m.g.listWorktrees(root),
          m.g.defaultBranch(root),
          m.g.localBranches(root, 500),
        ]),
    );

    const worktreesByPath = new Map<string, StoredWorktree>();

    await Promise.all(
      (p.worktrees ?? []).flatMap(w =>
        w.repos.map(async r => {
          if (!r.path) return;
          worktreesByPath.set(r.path, w);
          const real = await m.g.host.realpath(r.path).catch(() => r.path);
          worktreesByPath.set(real, w);
        }),
      ),
    );

    for (const c of checkouts.slice(1)) {
      if (!c.branch) continue;
      const ours = worktreesByPath.get(c.path);

      held.set(c.branch, ours ? nameOf(ours) : basename(c.path));
    }

    const names = branchNames.filter(b => b !== fallback);

    const all = fallback ? [fallback, ...names] : names;

    return all.map(name => ({
      name,
      isDefault: name === fallback,
      heldBy: held.get(name) ?? null,
    }));
  };

  const checkout: Handlers['checkoutLocal'] = (
    projectId,
    branch,
    placement,
    repo,
    create,
  ) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');

    const change = async () => {
      const m = machineFor(projectId, effective);
      const all = await requireRoots(m);
      const roots = repo ? all.filter(r => basename(r) === repo) : all;
      if (!roots.length)
        throw new Error(`This project has no repository called ${repo}.`);
      const warnings: string[] = [];
      const switching: string[] = [];

      if (create) {
        for (const root of roots)
          if (
            (await m.g.branchExists(root, branch)) ||
            (await m.g.remoteBranchExists(root, `origin/${branch}`))
          )
            throw new Error(`There's already a branch called ${branch}.`);

        try {
          await wt.checkoutLocal(roots, branch, m.g, true);
        } finally {
          changed(threadsIn(projectId, null, effective).map(t => t.id));
        }

        return result(
          repo
            ? `${repo} is on the new branch ${branch}.`
            : `${m.label} is on the new branch ${branch}.`,
          {warnings},
        );
      }

      for (const root of roots) {
        // On the machine a branch may only be on origin yet: `checkout` makes the tracking branch from it.
        if (
          (await m.g.branchExists(root, branch)) ||
          (await m.g.remoteBranchExists(root, `origin/${branch}`))
        )
          switching.push(root);
        else
          warnings.push(
            `${basename(root)} has no ${branch} branch, so it stayed where it was.`,
          );
      }

      // Any repository having it is enough; the others stay where they are.
      if (!switching.length)
        throw new Error(`There's no branch called ${branch}.`);

      try {
        await wt.checkoutLocal(switching, branch, m.g);
      } finally {
        // The main checkout's threads stay; their sessions pick up the files as they are now.
        changed(threadsIn(projectId, null, effective).map(t => t.id));
      }

      return result(
        repo
          ? `${repo} is on ${branch} now.`
          : `${m.label} is on ${branch} now.`,
        {warnings},
      );
    };

    return whileIdle(projectId, [null], effective, () =>
      exclusive(projectId, effective, change),
    );
  };

  const rename: Handlers['renameWorktree'] = (projectId, worktreeId, name) => {
    const w = worktree(project(projectId), worktreeId);
    store.renameWorktree(
      projectId,
      worktreeId,
      name === w.repos[0]?.branch ? '' : name,
    );

    ctx.broadcastWorkspace();
  };

  const reorder: Handlers['reorderWorktrees'] = (projectId, worktreeIds) => {
    project(projectId);
    store.reorderWorktrees(projectId, worktreeIds);
    ctx.broadcastWorkspace();
  };

  const swap: Handlers['swapWithLocal'] = (projectId, worktreeId) => {
    const w = worktree(project(projectId), worktreeId);
    const placement = placementOf(w);

    const change = async () => {
      const m = machineFor(projectId, placement);
      const toMain = w.repos.map(r => r.branch).join(', ');
      const swapped = await wt.swapWorktrees(w.repos, m.g);
      store.updateWorktreeRepos(projectId, worktreeId, swapped.repos);
      // Each branch's threads go with it, so their work stays where they left it.
      const fromMain = threadsIn(projectId, null, placement).map(t => t.id);
      const fromWorktree = threadsIn(projectId, worktreeId).map(t => t.id);
      store.setThreadsWorktree(fromMain, worktreeId);
      store.setThreadsWorktree(fromWorktree, null);
      changed([...fromMain, ...fromWorktree]);
      const toWorktree = swapped.repos.map(r => r.branch).join(', ');

      return result(
        `${m.label} is on ${toMain} now, and ${nameOf(w)} is on ${toWorktree}. Their threads moved with them.`,
        {warnings: swapped.warnings},
      );
    };

    return whileIdle(projectId, [null, worktreeId], placement, () =>
      exclusive(projectId, placement, change),
    );
  };

  const open: Handlers['openPlace'] = async place => {
    const p = project(place.projectId);
    const w = place.worktreeId ? worktree(p, place.worktreeId) : undefined;
    if (placeOf(place) === 'cloud')
      throw new Error("A cloud place's folders are on its machine.");
    const dir = sandboxMounts(p.sources, w)[0]?.path;
    if (!dir || !existsSync(dir))
      throw new Error("That folder doesn't exist any more.");
    const error = await requireDesktop(ctx.env).openPath(dir);
    if (error) throw new Error(error);
  };

  const checkCloudDiskSpace = async (projectId: string) => {
    try {
      const box = ctx.cloud.machine(projectId);
      const out = await box.exec('df -Pk . | tail -n 1', {timeoutMs: 10_000});
      if (out.exitCode !== 0) return;
      const parts = out.output.trim().split(/\s+/);
      const availKiB = Number.parseInt(parts[3] ?? '', 10);

      if (!Number.isNaN(availKiB) && availKiB < MIN_CLOUD_FREE_KIB) {
        const freeMb = Math.max(0, Math.round(availKiB / 1024));
        throw new Error(
          `The cloud machine only has ${freeMb} MiB of free disk space left. Remove an unused cloud worktree or increase the machine size in Settings → Cloud before creating another worktree.`,
        );
      }
    } catch (err) {
      // Re-throw our own low-disk error; ignore best-effort df failures (e.g. non-POSIX test boxes).
      if (
        err instanceof Error &&
        err.message.includes('free disk space left')
      ) {
        throw err;
      }
    }
  };

  /** The real paths of the checkouts the project's worktrees on this computer have, to tell its own from others. */
  async function trackedPaths(
    projectId: string,
    m: PlaceMachine,
  ): Promise<Set<string>> {
    const paths = (project(projectId).worktrees ?? [])
      .filter(w => placementOf(w) === 'local')
      .flatMap(w => w.repos.map(r => r.path));

    return new Set(
      await Promise.all(
        paths.map(path => m.g.host.realpath(path).catch(() => path)),
      ),
    );
  }

  /**
   * A worktree made outside n8n Werk, as one to track: the checkout git lists at `path`, on the branch it has. Not the
   * main checkout, which is Local, and not one the sidebar has already.
   */
  async function adoptCheckout(
    projectId: string,
    roots: string[],
    path: string,
    m: PlaceMachine,
  ): Promise<WorktreeRepo[]> {
    if (roots.length > 1)
      throw new Error(
        'Adding a worktree from disk only works in workspaces with one git repository.',
      );
    const root = roots[0]!;
    const real = await m.g.host.realpath(path).catch(() => path);
    const checkouts = await m.g.listWorktrees(root);
    const at = checkouts.findIndex(c => c.path === real);
    if (at < 0) throw new Error(`${path} isn't a worktree of this repository.`);
    if (at === 0) throw new Error(`That's the main checkout, which is Local.`);
    const branch = checkouts[at]!.branch;
    if (!branch)
      throw new Error(
        'That worktree has no branch checked out. Check one out first.',
      );
    if ((await trackedPaths(projectId, m)).has(real))
      throw new Error('That worktree is in the sidebar already.');
    const main = await m.g.defaultBranch(root);

    return [
      {
        repoRoot: root,
        path: real,
        branch,
        baseBranch: main && main !== branch ? main : null,
      },
    ];
  }

  const create = async (
    projectId: string,
    input: Parameters<Handlers['createWorktree']>[1],
    activate = true,
  ) => {
    const placement =
      input.placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');

    const m = machineFor(projectId, placement);
    const {pr} = input;
    let fetched = true;
    let prHead: string | undefined;

    // The network can take long, so it's asked before the lock that other git work in the project waits for.
    if (pr && !input.adopt) {
      if (placement !== 'local')
        throw new Error(
          'Checking out a pull request is only supported for local worktrees.',
        );
      const [root] = await requireRoots(m);
      prHead = (await inspectPullRequest(root!, pr))?.headRefName;
      await m.g.git(
        root!,
        ['fetch', '-f', 'origin', `pull/${pr}/head:${prRef(pr)}`],
        {GIT_TERMINAL_PROMPT: '0'},
      );
    } else if (!input.adopt && !input.existing && !input.from) {
      fetched = await wt.fetchForNewWorktree(await requireRoots(m), m.g);
    }

    return exclusive(
      projectId,
      placement,
      async () => {
        if (placement === 'cloud') await checkCloudDiskSpace(projectId);
        const roots = await requireRoots(m);
        const id = randomUUID();
        const branch = input.branch ?? `werk/${id.slice(0, 8)}`;
        let repos: WorktreeRepo[] | undefined;

        try {
          let prBranch: string | undefined;

          if (input.adopt) {
            if (placement !== 'local')
              throw new Error(
                'Only worktrees on this computer can be added from disk.',
              );
            repos = await adoptCheckout(projectId, roots, input.adopt, m);
          } else if (pr) {
            prBranch = await branchForPr(m.g, roots[0]!, pr, prHead);
          }

          const existingRef = prBranch ?? input.existing;
          repos ??= existingRef
            ? await wt.existingBranchWorktrees(
                roots,
                m.placeFor(id, existingRef.replace(/^origin\//, '')),
                existingRef,
                m.g,
                m.copy,
              )
            : await wt.createWorktrees(
                roots,
                m.placeFor(id, branch),
                branch,
                input.from,
                m.g,
                m.copy,
                {preferRemoteDefault: true},
              );
        } catch (err) {
          throw placement === 'cloud' ? classifyCloudGitError(err) : err;
        }

        const on = repos[0]?.branch ?? branch;
        const name = input.name && input.name !== on ? input.name : undefined;
        store.addWorktree(
          projectId,
          {
            id,
            ...(name && {name}),
            createdAt: Date.now(),
            repos,
            ...(placement === 'cloud' && {placement: 'cloud' as const}),
            ...(input.adopt && {adopted: true}),
          },
          input.adopt ? 'import' : 'user',
        );

        if (activate) ctx.activate(projectId, null, id, placement);

        // Its setup is whoever made it's business: the hooks are for worktrees n8n Werk makes.
        if (placement === 'local' && !input.adopt) {
          void ctx.scripts.runHooksForTrigger(
            {projectId, worktreeId: id, placement: 'local'},
            'worktree:create',
          );
        }

        const tracking =
          input.existing && on !== input.existing
            ? `, tracking ${input.existing}`
            : '';

        if (input.adopt)
          return result(`Added ${name ?? on} from ${repos[0]?.path}.`, {
            worktreeId: id,
          });

        if (input.pr)
          return result(`Checked out PR #${input.pr} on ${on}.`, {
            worktreeId: id,
          });

        return result(`Created ${name ?? 'a worktree'} on ${on}${tracking}.`, {
          worktreeId: id,
          ...(!fetched && {
            warnings: [
              "origin didn't answer in time, so it starts from what was last fetched.",
            ],
          }),
        });
      },
      true,
    );
  };

  /**
   * Worktrees of the project's one repository on this computer that the sidebar doesn't have, ones whose folder is gone
   * and ones with no branch checked out left out. None for a workspace of several repositories, which can't add them.
   */
  const outside: Handlers['listOutsideWorktrees'] = async projectId => {
    if (ctx.env.cloudOnly) return [];
    const m = machineFor(projectId, 'local');
    const roots = await m.roots();
    if (roots.length !== 1) return [];
    const [checkouts, tracked] = await Promise.all([
      m.g.listWorktrees(roots[0]!),
      trackedPaths(projectId, m),
    ]);

    return checkouts
      .slice(1)
      .filter(w => w.branch && !tracked.has(w.path) && existsSync(w.path))
      .map(w => ({branch: w.branch!, path: w.path}));
  };

  /** Adds several worktrees from disk at once, without opening any: each one that can't be added says why. */
  const importMany: Handlers['importWorktrees'] = (projectId, paths) =>
    exclusive(
      projectId,
      'local',
      async () => {
        const m = machineFor(projectId, 'local');
        const roots = await requireRoots(m);
        const failed: string[] = [];
        let added = 0;

        for (const path of paths) {
          try {
            const repos = await adoptCheckout(projectId, roots, path, m);
            store.addWorktree(
              projectId,
              {
                id: randomUUID(),
                createdAt: Date.now(),
                repos,
                adopted: true,
              },
              'import',
            );

            added++;
          } catch (err) {
            failed.push(
              `${basename(path)}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        // Nothing opens, so nothing else tells the sidebar they're there.
        if (added) ctx.broadcastWorkspace();

        return result(
          `Added ${added} ${added === 1 ? 'worktree' : 'worktrees'} from disk.`,
          {warnings: failed},
        );
      },
      true,
    );

  /**
   * Deletes worktrees made outside n8n Werk, folder and all, and their branches when merged. Only ones still outside
   * the sidebar qualify, so a path from the renderer can never reach the main checkout or one of ours; one with
   * uncommitted changes is kept and says so.
   */
  const deleteOutside: Handlers['deleteOutsideWorktrees'] = (
    projectId,
    paths,
  ) =>
    exclusive(
      projectId,
      'local',
      async () => {
        const m = machineFor(projectId, 'local');
        const roots = await requireRoots(m);
        const found = new Map(
          (await outside(projectId)).map(w => [w.path, w.branch]),
        );

        const warnings: string[] = [];
        let deleted = 0;

        for (const path of paths) {
          const branch = found.get(path);

          if (!branch) {
            warnings.push(
              `${basename(path)}: It isn't a worktree outside Boxy any more.`,
            );

            continue;
          }

          try {
            if ((await m.g.changedFiles(path)).length) {
              warnings.push(
                `${basename(path)}: It has uncommitted changes, so it was kept.`,
              );

              continue;
            }

            const report = await wt.removeWorktrees(
              [{repoRoot: roots[0]!, path, branch, baseBranch: null}],
              {deleteBranch: true, force: false},
              m.g,
            );

            warnings.push(...report.warnings);
            deleted++;
          } catch (err) {
            warnings.push(
              `${basename(path)}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        return result(
          `Deleted ${deleted} ${deleted === 1 ? 'worktree' : 'worktrees'} from disk.`,
          {warnings},
        );
      },
      true,
    );

  /**
   * Makes a new worktree for a thread that is about to start from a blank main-checkout draft, without changing what's
   * open on the host. Returns the new worktree's id, or null when the workspace has no git repositories or `stop` aborts.
   */
  const createForNewThread = async (
    projectId: string,
    placement: Placement,
    text: string,
    /** A name for the branch a model wrote (or a callback that fetches it once repos are confirmed); falls back to the first words of `text`. */
    suggestedSlug?: string | null | (() => Promise<string | null>),
    stop?: AbortSignal,
  ): Promise<string | null> => {
    const m = machineFor(projectId, placement);
    if ((await m.roots()).length === 0) return null;

    // Fetch the model-written name outside the git lock so other git work isn't held up.
    const suggested =
      typeof suggestedSlug === 'function'
        ? await suggestedSlug()
        : suggestedSlug;

    if (stop?.aborted) return null;

    return withGitPriority('high', () =>
      exclusive(
        projectId,
        placement,
        async () => {
          const roots = await m.roots();
          const first = roots[0];
          if (!first || stop?.aborted) return null;
          if (placement === 'cloud') await checkCloudDiskSpace(projectId);

          const id = randomUUID();
          // Refresh remote-tracking refs in the background at normal priority so creating a new worktree doesn't block on network git fetch.
          void withGitPriority('normal', () =>
            wt.fetchDefaultBranches(roots, m.g),
          ).catch(() => {});

          const slug =
            (suggested ? cleanBranchSlug(suggested) : null) ??
            cleanBranchSlug(text);

          const branch = await pickBranch(roots, m.g, slug, id);

          let repos: WorktreeRepo[];

          try {
            repos = await wt.createWorktrees(
              roots,
              m.placeFor(id, branch),
              branch,
              undefined,
              m.g,
              m.copy,
              {preferRemoteDefault: true, stop},
            );
          } catch (err) {
            if (stop?.aborted) return null;
            throw placement === 'cloud' ? classifyCloudGitError(err) : err;
          }

          store.addWorktree(projectId, {
            id,
            createdAt: Date.now(),
            repos,
            ...(placement === 'cloud' && {placement: 'cloud' as const}),
          });

          if (placement === 'local') {
            void ctx.scripts.runHooksForTrigger(
              {projectId, worktreeId: id, placement: 'local'},
              'worktree:create',
            );
          }

          return id;
        },
        true,
      ),
    );
  };

  const fetch: Handlers['fetchBranches'] = async (projectId, placement) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
    const m = machineFor(projectId, effective);
    const root = (await m.roots())[0];
    if (!root) return false;

    // No prompt for a sign-in: nobody can answer it, and it would hold the fetch up.
    // Pruned, so a branch deleted on the remote is no longer listed or picked as a base.
    return m.g
      .git(root, ['fetch', '-q', '--all', '--prune'], {
        GIT_TERMINAL_PROMPT: '0',
      })
      .then(
        () => true,
        () => false,
      );
  };

  const branches: Handlers['listBranches'] = async (
    projectId,
    query,
    placement,
  ) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
    const m = machineFor(projectId, effective);
    const root = (await m.roots())[0];
    if (!root) return [];
    // Side by side: each is its own git process.
    const [checkouts, main, all, remotes] = await refsOf(
      m,
      root,
      'all-branches',
      () =>
        Promise.all([
          m.g.listWorktrees(root),
          m.g.defaultBranch(root),
          m.g.allBranches(root),
          m.g.remoteNames(root),
        ]),
    );

    // git lists the main checkout first: its branch is the main checkout's, the others are in worktrees.
    const where = new Map(
      checkouts.map((w, i) => [
        w.branch,
        i === 0 ? `in ${m.label}` : 'has a worktree',
      ]),
    );

    // Worktrees on this computer that n8n Werk didn't make (or no longer tracks) can be added as they are.
    const outside = new Map<string, string>();

    if (effective === 'local') {
      const tracked = await trackedPaths(projectId, m);

      checkouts.forEach((w, i) => {
        if (i > 0 && w.branch && !tracked.has(w.path))
          outside.set(w.branch, w.path);
      });
    }

    const locals = new Set(
      all.filter(b => b.kind === 'local').map(b => b.name),
    );

    const q = query.trim().toLowerCase();
    const out: BranchChoice[] = [];

    // All of them: the dialog reads the list once and filters it as the user types.
    for (const b of all) {
      if (q && !b.name.toLowerCase().includes(q)) continue;
      let taken: string | null = null;

      const worktreePath = b.kind === 'local' ? outside.get(b.name) : undefined;

      if (b.kind === 'local')
        taken = worktreePath ? null : (where.get(b.name) ?? null);
      else {
        const local = splitRemoteRef(remotes, b.name)?.branch;
        if (local && locals.has(local))
          taken =
            effective === 'cloud'
              ? 'the machine has it'
              : 'you have it locally';
      }

      out.push({
        ...b,
        taken,
        isDefault: b.kind === 'local' && b.name === main,
        ...(worktreePath && {worktreePath}),
      });
    }

    // The default branch leads the local ones, as the usual place to start from.
    return out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  };

  /** Names the main checkout by its checked-out branch when all repos share one, else the project name. */
  async function mainPlace(
    projectId: string,
    effective: Placement,
  ): Promise<string> {
    const p = project(projectId);
    const fallback = effective === 'cloud' ? `${p.name} (Cloud)` : p.name;

    try {
      const m = machineFor(projectId, effective);
      const roots = await requireRoots(m);
      const branches = new Set(
        (await Promise.all(roots.map(r => m.g.currentBranch(r)))).filter(
          (b): b is string => Boolean(b),
        ),
      );

      const [branch] = branches.size === 1 ? branches : [];
      if (!branch) return fallback;

      return effective === 'cloud' ? `${branch} (Cloud)` : branch;
    } catch {
      return fallback;
    }
  }

  const sync: Handlers['syncWorktree'] = (projectId, worktreeId, input) => {
    const w = worktree(project(projectId), worktreeId);
    const placement = placementOf(w);
    const base = w.repos.find(r => r.baseBranch)?.baseBranch;
    const fetch = () =>
      wt.fetchRemoteBranches(
        w.repos.flatMap(({repoRoot: root, baseBranch: branch}) =>
          branch?.startsWith('origin/') ? [{root, branch}] : [],
        ),
        machineFor(projectId, placement).g,
      );

    const job = {
      kind: 'update' as const,
      label: async () =>
        base ? `Git update from ${base}` : 'Git update from the base branch',
      place: nameOf(w),
      fetch,
    };

    return nowOrQueued({projectId, worktreeId, placement}, job, fetched =>
      exclusive(projectId, placement, async () => {
        const m = machineFor(projectId, placement);
        assertIdle(projectId, [worktreeId]);
        if (!fetched) await fetch();
        // Read again: it may have been removed while the remote was asked.
        const stored = worktree(project(projectId), worktreeId).repos;
        const repos = stored.map(r => ({...r}));
        const report = await wt.syncWorktrees(
          repos,
          input.strategy,
          {commit: input.commit},
          m.g,
        );

        if (repos.some((r, i) => r.baseCommit !== stored[i]?.baseCommit)) {
          store.updateWorktreeRepos(projectId, worktreeId, repos);
        }

        return synced(report, nameOf(w), 'Brought the base branch in.');
      }),
    );
  };

  const syncMain: Handlers['syncCurrent'] = (projectId, input, placement) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
    const job = {
      kind: 'update' as const,
      label: async () => {
        const m = machineFor(projectId, effective);
        const [root] = await requireRoots(m);
        const base = root && (await m.g.defaultBranch(root));

        return base
          ? `Git update from ${base}`
          : 'Git update from the default branch';
      },
      place: () => mainPlace(projectId, effective),
    };

    return nowOrQueued(
      {projectId, worktreeId: null, placement: effective},
      job,
      () =>
        exclusive(projectId, effective, async () => {
          const m = machineFor(projectId, effective);
          const repos = await currentRepos(await requireRoots(m), m.g);
          assertIdle(projectId, [null], effective);
          const report = await wt.syncWorktrees(
            repos,
            input.strategy,
            {commit: input.commit},
            m.g,
          );

          return synced(report, m.label, 'Brought the default branch in.');
        }),
    );
  };

  const pullMain: Handlers['pullCurrent'] = (projectId, placement) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
    const job = {
      kind: 'pull' as const,
      dedupe: true,
      label: async () => 'Git pull',
      place: () => mainPlace(projectId, effective),
      fetch: async () => {
        const m = machineFor(projectId, effective);
        await Promise.all(
          (await requireRoots(m)).map(
            async root =>
              (await m.g.hasUpstream(root)) &&
              m.g
                .git(root, ['fetch', '-q'], {GIT_TERMINAL_PROMPT: '0'})
                .catch(() => {}),
          ),
        );
      },
    };

    return nowOrQueued(
      {projectId, worktreeId: null, placement: effective},
      job,
      () =>
        exclusive(projectId, effective, async () => {
          const m = machineFor(projectId, effective);
          const roots = await requireRoots(m);
          assertIdle(projectId, [null], effective);
          const warnings: string[] = [];
          const conflicts: string[] = [];
          let pulled = 0;
          let tried = 0;
          let gitFailed = false;

          try {
            for (const root of roots) {
              const name = basename(root);

              if (!(await m.g.currentBranch(root))) {
                if (roots.length > 1)
                  warnings.push(
                    `${name} isn't on a branch, so it wasn't pulled.`,
                  );
                continue;
              }

              if (!(await m.g.hasUpstream(root))) {
                warnings.push(
                  `${name}'s branch doesn't track a remote branch, so there's nothing to pull.`,
                );

                continue;
              }

              // A merge or rebase still waiting to be finished: pulling now would fail on git's own terms, or pile new
              // conflicts on the open ones.
              const inProgress = await m.g.operationInProgress(root);

              if (inProgress) {
                warnings.push(unfinishedMessage(name, inProgress));

                continue;
              }

              tried++;
              const before = await m.g.headCommit(root);
              let sha: string | null = null;

              const putBack = async () => {
                if (!sha) return;
                if (await m.g.stashApply(root, sha))
                  return m.g.stashDrop(root, sha);
                const clashing = await m.g.unmergedFiles(root);
                conflicts.push(...clashing.map(f => `${name}/${f}`));
                warnings.push(
                  clashing.length
                    ? `Your uncommitted changes in ${name} clash with what was pulled. A copy from before the pull is in the stash list (git stash list).`
                    : `Your uncommitted changes in ${name} couldn't be put back, so they were kept in the stash list (git stash list).`,
                );
              };

              try {
                sha = await m.g.stash(root, `Boxy: pulling ${name}`, false);
                // Unpushed local commits are replayed on top of the remote's, so a diverged branch never needs a merge
                // commit; uncommitted changes are stashed for the pull and put back after.
                await m.g.git(root, ['pull', '--rebase']);
              } catch (err) {
                // A rebase that stopped on conflicts is left in progress, for them to be resolved like a sync's.
                const files = await m.g.unmergedFiles(root);

                if (files.length) {
                  conflicts.push(...files.map(f => `${name}/${f}`));
                  if (sha)
                    warnings.push(
                      `Your uncommitted work in ${name} is in the stash list (git stash list) until the conflicts are resolved.`,
                    );
                  pulled++;
                  continue;
                }

                await putBack();
                const message =
                  err instanceof Error ? err.message : String(err);

                // Still locked after the retries: say what happened rather than show git's own wording.
                const locked = isRefLockError(message);
                gitFailed ||= !locked;
                warnings.push(
                  locked
                    ? `Another git process was updating ${name}, so it wasn't pulled. Try again in a moment.`
                    : `${name}: ${message}`,
                );

                continue;
              }

              if ((await m.g.headCommit(root)) !== before) pulled++;
              await putBack();
            }
          } finally {
            changed(threadsIn(projectId, null, effective).map(t => t.id));
          }

          if (tried === 0) throw new Error(warnings[0] ?? 'Nothing to pull.');

          if (conflicts.length) {
            return result(
              `The pull hit conflicts. Resolve them in ${m.label}, or ask the agent to.`,
              {warnings, conflicts},
            );
          }

          const message = pulled
            ? 'Pulled the latest changes.'
            : warnings.length
              ? 'Nothing was pulled.'
              : 'Already up to date.';

          return result(message, {warnings, gitFailed});
        }),
    );
  };

  const DEFAULT_CHECK_COOLDOWN_MS = 5 * 60_000;
  const lastDefaultCheck = new Map<string, number>();

  const checkDefaultBranch: Handlers['checkDefaultBranch'] = async (
    projectId,
    placement,
    force,
  ) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
    const p = store.project(projectId);
    if (!p) return {fetched: false, pulled: false};

    if (effective === 'cloud' && !p.cloud?.boxId) {
      return {fetched: false, pulled: false};
    }

    const key = `${effective}:${projectId}`;
    const now = Date.now();
    const last = lastDefaultCheck.get(key) ?? 0;

    if (!force && now - last < DEFAULT_CHECK_COOLDOWN_MS) {
      return {fetched: false, pulled: false};
    }

    lastDefaultCheck.set(key, now);

    const m = machineFor(projectId, effective);
    const roots = await m.roots();
    if (!roots.length) return {fetched: false, pulled: false};

    // After a pull or other git work already running there, instead of racing it for the same refs, but not under the
    // lock: `origin` may not answer, and what comes meanwhile tries again when it finds a ref locked.
    await ctx.gitLocks.run(
      roots.map(r =>
        effective === 'local'
          ? GitLocks.repo(r)
          : GitLocks.cloudRepo(projectId, r),
      ),
      async () => {},
    );

    await wt.fetchDefaultBranches(roots, m.g);

    let pulled = false;

    if (
      ctx.settings.autoPullDefaultBranch &&
      !ctx.gitLocks.busy(GitLocks.project(projectId, effective)) &&
      !ctx.busyIn({projectId, worktreeId: null, placement: effective}).length
    ) {
      try {
        const change = async () => {
          for (const root of roots) {
            const [branch, def, summary, unfinished] = await Promise.all([
              m.g.currentBranch(root),
              m.g.defaultBranch(root),
              m.g.statusSummary(root),
              m.g.integrationInProgress(root),
            ]);

            if (!branch || !def || branch !== def) continue;
            if (summary.changed > 0 || summary.unmerged > 0 || unfinished)
              continue;

            const behind =
              summary.upstreamBehind ??
              (await m.g
                .git(root, ['rev-list', '--count', `HEAD..origin/${def}`])
                .then(out => Number.parseInt(out.trim(), 10))
                .catch(() => 0));

            if (!behind || Number.isNaN(behind)) continue;

            const before = await m.g.headCommit(root);

            try {
              await m.g.git(root, ['merge', '--ff-only', `origin/${def}`]);
            } catch {
              // Diverged or no matching remote ref: leave the checkout untouched.
              continue;
            }

            if ((await m.g.headCommit(root)) !== before) pulled = true;
          }

          if (pulled) {
            changed(threadsIn(projectId, null, effective).map(t => t.id));
          }
        };

        await whileIdle(projectId, [null], effective, () =>
          exclusive(projectId, effective, change),
        );
      } catch {
        // Best-effort: if another git op grabbed the lock or an agent works there, skip silently.
      }
    }

    return {fetched: true, pulled};
  };

  const merge: Handlers['mergeWorktree'] = (projectId, worktreeId, input) => {
    const w = worktree(project(projectId), worktreeId);
    const placement = placementOf(w);
    const job = {
      kind: 'merge' as const,
      also: [null] as (string | null)[],
      label: async () => {
        const m = machineFor(projectId, placement);
        const repo = w.repos[0];
        const base = repo?.baseBranch;
        const local = base && !base.startsWith('origin/') ? base : null;
        const target =
          local ??
          (repo ? await m.g.defaultBranch(repo.repoRoot) : null) ??
          'the default branch';

        return `Merge into ${target}`;
      },
      place: nameOf(w),
    };

    return nowOrQueued({projectId, worktreeId, placement}, job, () =>
      exclusive(projectId, placement, () => land(projectId, worktreeId, input)),
    );
  };

  const mergeMain: Handlers['mergeCurrent'] = (projectId, input, placement) => {
    const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
    const job = {
      kind: 'merge' as const,
      label: async () => {
        const m = machineFor(projectId, effective);
        const [root] = await requireRoots(m);
        const target =
          (root && (await m.g.defaultBranch(root))) || 'the default branch';

        return `Merge into ${target}`;
      },
      place: () => mainPlace(projectId, effective),
    };

    return nowOrQueued(
      {projectId, worktreeId: null, placement: effective},
      job,
      () =>
        exclusive(projectId, effective, async () => {
          const m = machineFor(projectId, effective);
          const roots = await requireRoots(m);
          assertIdle(projectId, [null], effective);
          let report: Awaited<ReturnType<typeof wt.mergeCurrent>>;

          try {
            report = await wt.mergeCurrent(roots, input, m.g);
          } catch (err) {
            if (err instanceof wt.MergeBlockedError) {
              return result(err.message, {
                blocked: {commit: err.commit, switchTo: err.switchTo},
              });
            }

            throw err;
          }

          changed(threadsIn(projectId, null, effective).map(t => t.id));

          if (report.conflicts.length) {
            return result(
              `The merge hit conflicts. Resolve them in ${m.label}, or ask the agent to.`,
              report,
            );
          }

          const target = report.target ?? 'the default branch';
          const message = report.merged
            ? `Merged ${report.branch} into ${target}. ${m.label} is on ${target} now.`
            : `${target} already has everything.`;

          return result(message, report);
        }),
    );
  };

  const conflictState: Handlers['getConflicts'] = async place => {
    const m = machineFor(place.projectId, placeOf(place));

    return conflicts.conflictState(await checkoutsOf(place, m), m.g);
  };

  const remove: Handlers['removeWorktree'] = (projectId, worktreeId, input) => {
    const w = worktree(project(projectId), worktreeId);
    const placement = placementOf(w);

    const change = async () => {
      const removed = await closeWorktree(projectId, worktreeId, input);
      const main = placement === 'cloud' ? 'Cloud' : 'Local';
      const done = w.adopted
        ? 'Removed the worktree from Boxy'
        : 'Removed the worktree';

      return result(
        input.threads === 'local'
          ? `${done}; its threads moved to ${main}.`
          : input.threads === 'archive'
            ? `${done} and archived its threads.`
            : `${done}.`,
        removed,
      );
    };

    return whileIdle(projectId, [worktreeId], placement, () =>
      exclusive(projectId, placement, change, true),
    );
  };

  /** Removes a worktree on this computer when it's `unused` once other git work is done. Its branch stays. */
  const release = (
    projectId: string,
    worktreeId: string,
    unused: () => Promise<boolean>,
  ): Promise<boolean> =>
    exclusive(
      projectId,
      'local',
      async () => {
        if (!(await unused())) return false;
        await closeWorktree(projectId, worktreeId, {
          threads: 'local',
          force: false,
          unused,
        });

        return true;
      },
      true,
    );

  const resolveConflict: Handlers['resolveConflict'] = (place, input) =>
    onConflicts(place, (checkouts, g) =>
      conflicts.resolveConflict(checkouts, input, g),
    );

  const finishConflicts: Handlers['finishConflicts'] = place =>
    onConflicts(place, conflicts.finishConflicts);

  const abortConflicts: Handlers['abortConflicts'] = place =>
    onConflicts(place, conflicts.abortConflicts);

  /**
   * Pull requests for a project's worktree branches, by worktree id. Asked separately from `getWorktreeStatus` so `gh`'s
   * network waits never hold up the sidebar's local git state.
   */
  const prs: Handlers['getWorktreePrs'] = async (
    projectId,
    placement = 'local',
    worktreeIds,
  ) => {
    const p = project(projectId);
    const requested = worktreeIds && new Set(worktreeIds);
    const own = (p.worktrees ?? []).filter(
      w => placementOf(w) === placement && (!requested || requested.has(w.id)),
    );

    if (!own.length) return {};

    if (placement === 'cloud') {
      const token = ctx.cloud.gitToken;
      const slug = projectGitHubSlug(p);
      if (!token || !slug) return {};

      const found = await mapLimit(own, STATUS_CONCURRENCY, async w => {
        const repo = w.repos[0];
        if (!repo?.branch || repo.branch === repo.baseBranch) return null;

        const pr = await lookUpBranchPrFromGitHub(
          slug,
          repo.branch,
          token,
        ).catch(() => undefined);

        if (pr === undefined) return undefined;

        return pr && prMatchesCheckout(pr, {worktreeCreatedAt: w.createdAt})
          ? pr
          : null;
      });

      return told(own, found);
    }

    const found = await mapLimit(own, STATUS_CONCURRENCY, async w => {
      const repo = w.repos[0];
      if (!repo?.branch || repo.branch === repo.baseBranch) return null;

      const pr = await lookUpBranchPr(repo.repoRoot, repo.branch);
      if (pr === undefined) return undefined;
      if (!pr) return null;
      const head =
        pr.state === 'open' || pr.state === 'draft'
          ? null
          : await localRepos.headInfo(repo.path);

      return prMatchesCheckout(pr, {
        headSha: head?.sha,
        headCommitAt: head?.commitAt,
        worktreeCreatedAt: w.createdAt,
      })
        ? pr
        : null;
    });

    return told(own, found);
  };

  return {
    status,
    prs,
    localBranches,
    checkout,
    rename,
    reorder,
    swap,
    open,
    create,
    createForNewThread,
    fetch,
    branches,
    pullRequests: (async (projectId, placement) => {
      const effective = placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');
      if (effective !== 'local') return [];
      const m = machineFor(projectId, effective);
      const root = (await m.roots())[0];
      if (!root) return [];
      const list = await listPullRequests(root);
      const proj = store.projects.find(p => p.id === projectId);
      const byBranch = new Map<string, string>();

      for (const w of proj?.worktrees ?? []) {
        if (placementOf(w) !== effective) continue;
        const b = w.repos[0]?.branch;
        if (b) byBranch.set(b, w.id);
      }

      return list.map(pr => ({
        ...pr,
        worktreeId: byBranch.get(pr.branch) ?? null,
      }));
    }) satisfies Handlers['listPullRequests'],
    outside,
    importMany,
    deleteOutside,
    sync,
    syncMain,
    pullMain,
    checkDefaultBranch,
    merge,
    mergeMain,
    conflicts: conflictState,
    resolveConflict,
    finishConflicts,
    abortConflicts,
    remove,
    release,
  };
}

export type WorktreeService = ReturnType<typeof worktreeService>;
