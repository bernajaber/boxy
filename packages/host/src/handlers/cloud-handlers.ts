import {randomUUID} from 'node:crypto';
import {readdir, readFile} from 'node:fs/promises';
import {join, posix, relative} from 'node:path';

import type {
  SecretFileChoice,
  WorktreeRepo,
} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {CloudOffError, CloudSetupError} from '../cloud/cloud';
import {
  type Carried,
  fetchCheckout,
  lgit,
  machineHas,
  sendCheckout,
  sharedBase,
} from '../cloud/cloud-move';
import type {Handlers} from '../dispatcher';
import {localRepos} from '../git/git';
import type {StoredProject} from '../stores/workspace-store';
import {threadOwnSettings} from '../threads/thread-defaults';
import * as wt from '../worktrees/worktrees';

type CloudHandlers = Pick<
  Handlers,
  | 'cloudSecretCandidates'
  | 'setupCloud'
  | 'setCloudSecretFiles'
  | 'resetCloud'
  | 'sendWorktreeToCloud'
  | 'openCloudWorktreeLocally'
  | 'cloudPreviewUrl'
>;

/** What the setup thread is asked to do: the machine is its sandbox, already cloned, secrets copied. */
const SETUP_PROMPT = `Get this project's cloud machine ready to work on, the way a new developer would set up their computer.

1. Read the README and any contributing or setup docs.
2. Install what the project needs (system packages, language runtimes, dependencies).
3. Run the project's typecheck or build, and its tests, to check the setup works.
4. If something is missing that only I can give (an account, a secret that isn't in the copied files), say what and stop.

Don't change or commit the project's files. End with a short summary of what you installed and how the checks went.`;

const SECRET_NAME =
  /^(\.env(\.[\w.-]+)?|\.envrc|\.dev\.vars|secrets?\.(json|ya?ml|toml))$/;

const TEMPLATE = /\.(example|sample|template|dist|defaults?)$/;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'vendor',
  '.venv',
  'target',
]);

const LIVE =
  /(sk_live_|rk_live_|pk_live_|AKIA[0-9A-Z]{16}|prod(uction)?[_-]?(key|secret|token))/i;

export function cloudHandlers(ctx: AppContext): CloudHandlers {
  const {store} = ctx;

  function project(id: string): StoredProject {
    const p = store.project(id);
    if (!p) throw new Error('Project not found.');

    return p;
  }

  const folderOf = (p: StoredProject) =>
    p.sources.find(s => s.kind === 'folder')?.path;

  /** Repos of a worktree paired with their main checkout's folder name, which the machine's checkouts are named by. */
  const repoName = (r: WorktreeRepo) =>
    posix.basename(r.repoRoot.replaceAll('\\', '/'));

  return {
    async cloudSecretCandidates(projectId) {
      if (ctx.env.cloudOnly) return [];
      const folder = folderOf(project(projectId));
      if (!folder) return [];
      const found: string[] = [];

      async function walk(dir: string, depth: number) {
        const entries = await readdir(dir, {withFileTypes: true}).catch(
          () => [],
        );

        for (const e of entries) {
          if (e.isDirectory()) {
            if (depth < 3 && !SKIP_DIRS.has(e.name))
              await walk(join(dir, e.name), depth + 1);
          } else if (SECRET_NAME.test(e.name) && !TEMPLATE.test(e.name))
            found.push(
              relative(folder!, join(dir, e.name)).split('\\').join('/'),
            );
          if (found.length >= 50) return;
        }
      }

      await walk(folder, 0);
      const out: SecretFileChoice[] = [];

      for (const path of found) {
        const text = await readFile(join(folder, path), 'utf8').catch(() => '');
        const count = text
          .split('\n')
          .filter(l =>
            /^\s*(export\s+)?[A-Za-z_][\w.-]*\s*[=:]/.test(l),
          ).length;

        const ignored = await localRepos
          .git(folder, ['check-ignore', '-q', path])
          .then(
            () => true,
            () => false,
          );

        out.push({path, count, live: LIVE.test(text), ignored});
      }

      // The ones the clone won't have, with the most in them, are the likeliest to be needed.
      return out.sort(
        (a, b) => Number(b.ignored) - Number(a.ignored) || b.count - a.count,
      );
    },

    setupCloud(projectId, secretFiles) {
      const p = project(projectId);
      if (!ctx.cloud.enabled) throw new CloudOffError();
      const problem = ctx.cloud.setupProblem();
      if (problem) throw new CloudSetupError(problem);
      if (
        !folderOf(p) &&
        !p.sources.some(s => s.kind === 'repo' || Boolean(s.repo?.remote))
      )
        throw new Error('Cloud needs a git repository with a remote.');
      store.updateCloud(projectId, {state: 'setting-up', secretFiles});
      const modelId = ctx.settings.modelFor(null)?.id;
      const thread = store.createThread(
        projectId,
        'Set up cloud',
        modelId,
        undefined,
        'cloud',
        threadOwnSettings(ctx.settings, modelId),
      );

      store.updateCloud(projectId, {setupThreadId: thread.id});
      ctx.activate(projectId, thread.id);
      void ctx
        .startTurn(thread.id, {text: SETUP_PROMPT, attachments: []})
        .catch(err => console.error('Cloud setup turn failed:', err));
    },

    setCloudSecretFiles(projectId, secretFiles) {
      if (ctx.env.cloudOnly)
        throw new Error(
          'Secret files are only copied from a desktop computer.',
        );
      if (!project(projectId).cloud)
        throw new Error("This project's Cloud isn't set up yet.");
      store.updateCloud(projectId, {secretFiles});
      ctx.broadcastWorkspace();
    },

    async resetCloud(projectId) {
      const p = project(projectId);
      const running = store.threads.find(
        t =>
          t.projectId === projectId &&
          t.placement === 'cloud' &&
          ctx.threads.status(t.id) !== 'idle',
      );

      if (running)
        throw new Error(`"${running.title}" is still working. Stop it first.`);
      const boxId = p.cloud?.boxId;

      for (const w of p.worktrees ?? [])
        if (w.placement === 'cloud') store.removeWorktree(projectId, w.id);
      store.updateCloud(projectId, null);
      ctx.broadcastWorkspace();
      ctx.broadcastSession();
      await ctx.cloud.destroyMachine(projectId, boxId);
    },

    async sendWorktreeToCloud(projectId, worktreeId) {
      if (ctx.env.cloudOnly)
        throw new Error('This host only runs in the cloud.');
      const p = project(projectId);
      if (p.cloud?.state !== 'ready')
        throw new Error("Set up this project's Cloud first.");
      const w = p.worktrees?.find(x => x.id === worktreeId);
      if (!w) throw new Error('Worktree not found.');
      if (w.placement === 'cloud')
        throw new Error('That worktree is in the cloud already.');
      const machine = ctx.cloud.machine(projectId);
      const {g, roots, worktreesDir} = ctx.cloud.git(projectId);
      await machine.ready();
      const id = randomUUID();
      const branch = w.repos[0]?.branch;
      if (!branch) throw new Error('The worktree is on no branch.');
      // The branch name may be taken on the machine (Cloud is on it, or it was sent before).
      const taken = roots.length && (await g.branchExists(roots[0]!, branch));
      const cloudBranch = taken ? `${branch}-cloud-${id.slice(0, 4)}` : branch;
      const repos: WorktreeRepo[] = [];
      const total: Carried = {commits: 0, changed: 0, skipped: []};

      for (const r of w.repos) {
        const root = roots.find(x => posix.basename(x) === repoName(r));
        if (!root) continue;
        await g.git(root, ['fetch', '-q', 'origin']);
        const def = (await g.defaultBranch(root)) ?? 'main';
        const baseRef = r.baseBranch ?? def;
        const base = await sharedBase(r.path, [
          `origin/${r.branch}`,
          baseRef.startsWith('origin/') ? baseRef : `origin/${baseRef}`,
          `origin/${def}`,
        ]);

        const dir = posix.join(worktreesDir, id, repoName(r));
        await g.host.mkdir(posix.dirname(dir));
        await g.git(root, [
          'worktree',
          'add',
          '-q',
          '-b',
          cloudBranch,
          dir,
          base,
        ]);

        const baseCommit = (
          await g.git(dir, ['rev-parse', 'HEAD']).catch(() => '')
        ).trim();

        const carried = await sendCheckout(machine, r.path, dir, base);
        total.commits += carried.commits;
        total.changed += carried.changed;
        total.skipped.push(...carried.skipped);
        repos.push({
          repoRoot: root,
          path: dir,
          branch: cloudBranch,
          baseBranch: r.baseBranch,
          ...(baseCommit && {baseCommit}),
        });
      }

      if (repos.length === 0)
        throw new Error(
          "The machine has none of this worktree's repositories.",
        );
      store.addWorktree(projectId, {
        id,
        name: w.name ?? branch,
        createdAt: Date.now(),
        repos,
        placement: 'cloud',
      });

      ctx.activate(projectId, null, id, 'cloud');
      const parts = [
        total.commits &&
          `${total.commits} unpushed commit${total.commits === 1 ? '' : 's'}`,
        total.changed &&
          `${total.changed} changed file${total.changed === 1 ? '' : 's'}`,
      ].filter(Boolean);

      return {
        message: `Sent ${w.name ?? branch} to the cloud${parts.length ? ` with ${parts.join(' and ')}` : ''}.`,
        warnings: total.skipped.length
          ? [
              `Left behind (binary or too big): ${total.skipped.slice(0, 5).join(', ')}${total.skipped.length > 5 ? '…' : ''}`,
            ]
          : [],
        conflicts: [],
        worktreeId: id,
        blocked: null,
      };
    },

    async openCloudWorktreeLocally(projectId, worktreeId) {
      if (ctx.env.cloudOnly)
        throw new Error('Opening a worktree locally needs the desktop app.');
      const p = project(projectId);
      const w = p.worktrees?.find(x => x.id === worktreeId);
      if (!w || w.placement !== 'cloud')
        throw new Error('Cloud worktree not found.');
      const machine = ctx.cloud.machine(projectId);
      const branch = w.repos[0]?.branch;
      if (!branch) throw new Error('The cloud worktree is on no branch.');
      // A local worktree on the same branch takes the commits; else a new one is made.
      let local = p.worktrees?.find(
        x => x.placement !== 'cloud' && x.repos[0]?.branch === branch,
      );

      const localRoots = p.sources.flatMap(s =>
        s.kind === 'folder' ? [s.path] : [],
      );

      let made = false;

      if (!local) {
        const id = randomUUID();
        const repos: WorktreeRepo[] = [];

        for (const r of w.repos) {
          const root = localRoots.find(
            x => posix.basename(x.replaceAll('\\', '/')) === repoName(r),
          );

          if (!root) continue;
          await localRepos.git(root, ['fetch', '-q', 'origin']).catch(() => '');
          const def = (await localRepos.defaultBranch(root)) ?? 'main';
          const baseRef = r.baseBranch ?? def;
          const base = await machine.git.git(r.path, [
            'merge-base',
            'HEAD',
            baseRef.startsWith('origin/') ? baseRef : `origin/${baseRef}`,
          ]);

          const dir = join(
            ctx.env.dataDir,
            'worktrees',
            projectId,
            id,
            repoName(r),
          );

          const exists = await localRepos.branchExists(root, branch);
          await localRepos.git(
            root,
            exists
              ? ['worktree', 'add', dir, branch]
              : ['worktree', 'add', '-b', branch, dir, base],
          );

          const baseCommit = (
            await localRepos.git(dir, ['rev-parse', 'HEAD']).catch(() => '')
          ).trim();

          repos.push({
            repoRoot: root,
            path: dir,
            branch,
            baseBranch: r.baseBranch,
            ...(baseCommit && {baseCommit}),
          });
        }

        if (repos.length === 0)
          throw new Error(
            "This computer has none of the worktree's repositories.",
          );
        store.addWorktree(projectId, {
          id,
          ...(w.name && {name: w.name}),
          createdAt: Date.now(),
          repos,
        });

        local = store.project(projectId)?.worktrees?.find(x => x.id === id);
        made = true;
      }

      let commits = 0;

      for (const r of w.repos) {
        const l = local!.repos.find(x => repoName(x) === repoName(r));
        if (!l) continue;
        const head = await lgit(l.path, ['rev-parse', 'HEAD']);
        const since = (await machineHas(machine, r.path, head))
          ? head
          : await machine.git.git(r.path, [
              'merge-base',
              'HEAD',
              r.baseBranch?.startsWith('origin/')
                ? r.baseBranch
                : `origin/${r.baseBranch ?? 'HEAD'}`,
            ]);

        commits += await ctx.gitLocks.repo(l.path, () =>
          fetchCheckout(machine, r.path, l.path, since),
        );
      }

      ctx.broadcastWorkspace();
      const dirty = (await wt.branchStatus(w.repos, ctx.cloud.git(projectId).g))
        .dirty;

      return {
        message: `${commits ? `Brought ${commits} commit${commits === 1 ? '' : 's'}` : 'Nothing new to bring'} into ${made ? 'a new local worktree' : (local!.name ?? branch)}.`,
        warnings: dirty
          ? [
              `${dirty} uncommitted file${dirty === 1 ? '' : 's'} stayed in the cloud; commit them there to bring them over.`,
            ]
          : [],
        conflicts: [],
        worktreeId: local!.id,
        blocked: null,
      };
    },

    cloudPreviewUrl(projectId, port) {
      project(projectId);

      return ctx.cloud.previewUrl(projectId, port);
    },
  };
}
