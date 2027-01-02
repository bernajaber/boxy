import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';

import type {WorktreeHost} from '@n8n-werk/core';
import type {Mount} from '@n8n-werk/sandbox';

import type {AppContext} from '../app-context';
import {isBotWork} from '../full-access-gate';
import {type Git} from '../git/git';
import {projectsEnabled, requireProjects} from '../issues/projects-flag';
import {sandboxMounts, type StoredWorktree} from '../sources';
import type {StoredWorkspace} from '../stores/workspace-store';
import {type PlaceMachine, requireRoots} from './place-machine';
import {
  beginWorktreeSetup,
  nameOf,
  placementOf,
  worktreePlaces,
  type WorktreeSetupHandle,
} from './worktree-service';
import * as wt from './worktrees';

/** A place's git checkouts, each with the repository it is a copy of. */
async function placeCheckouts(
  m: PlaceMachine,
  w: StoredWorktree | undefined,
): Promise<{repoRoot: string; path: string}[]> {
  if (w) return w.repos.map(r => ({repoRoot: r.repoRoot, path: r.path}));

  return (await m.roots()).map(r => ({repoRoot: r, path: r}));
}

/** Uncommitted files in a place, prefixed with their repository's name when there are several. */
async function placeChanges(
  g: Git,
  checkouts: {repoRoot: string; path: string}[],
): Promise<string[]> {
  const out: string[] = [];

  for (const c of checkouts) {
    const lines = await g.changedFiles(c.path).catch(() => []);

    for (const l of lines) {
      const file = l.slice(3).replace(/^.* -> /, '');
      out.push(checkouts.length > 1 ? `${basename(c.repoRoot)}/${file}` : file);
    }
  }

  return out;
}

const worktreesFor = (p: StoredWorkspace, placement: 'local' | 'cloud') =>
  (p.worktrees ?? []).filter(w => placementOf(w) === placement);

const defaultGroup = {
  id: 'default',
  name: 'No project',
  worktreeIds: [] as string[],
};

export function groupsOf(p: StoredWorkspace) {
  const groups = p.groups ?? [];

  return [defaultGroup, ...groups.filter(g => g.id !== 'default')];
}

export function membership(groups: ReturnType<typeof groupsOf>, id: string) {
  const owners = groups.filter(g => g.worktreeIds.includes(id));
  if (owners.length > 1) throw new Error('Ambiguous project membership.');

  return owners[0] ?? groups.find(g => g.id === 'default') ?? defaultGroup;
}

function resolveOne<T extends {id: string; name?: string}>(
  items: T[],
  query: string,
  kind: string,
  aliases: (item: T) => string[] = () => [],
) {
  const key = query.trim().toLowerCase();
  const matches = items.filter(
    item =>
      item.id === query.trim() ||
      [item.name, ...aliases(item)].some(name => name?.toLowerCase() === key),
  );

  if (!key || !matches[0])
    throw new Error(
      `No ${kind} matches "${query}" in this workspace. Use show.`,
    );
  if (matches.length > 1)
    throw new Error(
      `Ambiguous ${kind} "${query}". Use show and specify an id.`,
    );

  return matches[0];
}

/** A project by name or id; No project also goes by 'default'. */
export const resolveGroup = (
  groups: ReturnType<typeof groupsOf>,
  query: string,
) =>
  resolveOne(groups, query, 'project', g =>
    g.id === 'default' ? ['default', 'Default project'] : [],
  );

/** The project a thread is in: its worktree's, else the one it is marked with. */
export function groupOfThread(
  p: StoredWorkspace,
  t: {worktreeId?: string | null; workspaceGroupId?: string},
) {
  const groups = groupsOf(p);

  return t.worktreeId
    ? membership(groups, t.worktreeId)
    : (groups.find(g => g.id === t.workspaceGroupId) ?? defaultGroup);
}

const branchesOf = (tree: StoredWorktree) => tree.repos.map(r => r.branch);

function mountsFor(
  ctx: AppContext,
  p: StoredWorkspace,
  placement: 'local' | 'cloud',
  w: StoredWorktree | undefined,
): readonly Mount[] {
  if (placement === 'local') return sandboxMounts(p.sources, w);

  return ctx.cloud.place(p.id, w?.id ?? null).mounts;
}

/**
 * Project membership moves only change the workspace store. For checkout moves, once approved, the host
 * makes the worktree, brings the changes along if they said so, and moves the thread and its live sandbox at once,
 * so the rest of the turn already works there.
 */
export function threadWorktreeHost(
  ctx: AppContext,
  threadId: string,
): WorktreeHost {
  const {store} = ctx;
  const {project, worktree, machineFor, exclusive, changed} =
    worktreePlaces(ctx);

  function here() {
    const t = store.thread(threadId);
    if (!t) throw new Error('Thread not found.');
    const placement = ctx.effectivePlacement(t.placement);
    const p = project(t.workspaceId);
    const w = t.worktreeId ? worktree(p, t.worktreeId) : undefined;
    const mainLabel =
      placement === 'cloud' ? 'your cloud checkout' : 'your main checkout';

    return {
      t,
      p,
      w,
      placement,
      mainLabel,
      label: w ? nameOf(w) : mainLabel,
    };
  }

  return {
    async show() {
      const {p, w, placement, label} = here();
      const m = machineFor(p.id, placement);
      const checkouts = await placeCheckouts(m, w);
      const branch = checkouts[0]
        ? await m.g.currentBranch(checkouts[0].path)
        : null;

      const changes = await placeChanges(m.g, checkouts);
      const mounts = mountsFor(ctx, p, placement, w);
      const showProjects = projectsEnabled(ctx);
      const groups = showProjects ? groupsOf(p) : [];
      const others = worktreesFor(p, placement).filter(x => x.id !== w?.id);

      return [
        `This thread works in ${label}${branch ? `, on ${branch}` : ''}: ${mounts
          .map(x => x.path)
          .join(', ')}.`,
        `${changes.length} uncommitted file${changes.length === 1 ? '' : 's'} there.`,
        ...(showProjects && w
          ? [
              `Use switch to main for the ${placement === 'cloud' ? 'cloud' : 'main'} checkout.`,
            ]
          : []),
        ...(showProjects
          ? [
              `Projects in workspace ${p.name}: ${groups.map(g => `${g.name} (id ${g.id})`).join(', ')}.`,
              ...(p.worktrees ?? []).map(tree => {
                const owner = membership(groups, tree.id);

                return `- ${nameOf(tree)} (id ${tree.id}, ${placementOf(tree)}, branches: ${branchesOf(tree).join(', ') || 'none'}${tree.id === w?.id ? ', current' : ''}) in ${owner.name} (id ${owner.id})`;
              }),
            ]
          : [
              others.length || w
                ? `Other places: ${[
                    ...(w
                      ? [
                          `main (${placement === 'cloud' ? 'the cloud checkout' : 'the main checkout'})`,
                        ]
                      : []),
                    ...others.map(o => `${nameOf(o)} (${o.repos[0]?.branch})`),
                  ].join(', ')}.`
                : 'The project has no other worktrees.',
            ]),
      ].join('\n');
    },

    async plan(input) {
      const {t, p, w, placement, mainLabel, label} = here();

      if (input.action === 'move_to_project') {
        requireProjects(ctx);
        const tree =
          input.worktree === undefined
            ? w
            : resolveOne(
                p.worktrees ?? [],
                input.worktree,
                'worktree',
                branchesOf,
              );

        if (!tree)
          throw new Error(
            'This thread is in the main checkout. Specify a worktree from show.',
          );
        const groups = groupsOf(p);
        const from = membership(groups, tree.id);
        const to = resolveGroup(groups, input.to);

        if (from.id === to.id)
          throw new Error('That worktree is already in this project.');

        return {
          action: input.action,
          workspaceId: p.id,
          worktreeId: tree.id,
          worktreeName: nameOf(tree),
          branches: branchesOf(tree),
          fromGroupId: from.id,
          groupId: to.id,
          from: from.name,
          to: to.name,
        };
      }

      const m = machineFor(p.id, placement);
      const checkouts = await placeCheckouts(m, w);
      if (checkouts.length === 0)
        throw new Error("None of this project's folders is a git repository.");
      const first = checkouts[0]!.path;
      const changes = await placeChanges(m.g, checkouts);

      if (input.action === 'create') {
        if (input.project !== undefined) requireProjects(ctx);
        // The project asked for, else the one this thread is in.
        const group =
          input.project !== undefined
            ? resolveGroup(groupsOf(p), input.project)
            : projectsEnabled(ctx)
              ? groupOfThread(p, t)
              : undefined;

        const named = group && group.id !== 'default' ? group : undefined;
        const g = m.g;
        const branch =
          input.branch?.trim() || `werk/${randomUUID().slice(0, 8)}`;

        if (input.existing) {
          const known =
            (await g.branchExists(first, branch)) ||
            (await g.remoteBranchExists(first, branch));

          if (!known) throw new Error(`There's no branch called ${branch}.`);
        } else if (await g.branchExists(first, branch)) {
          throw new Error(
            `There's a branch called ${branch} already. Pass existing: true to open it, or pick another name.`,
          );
        }

        if (
          input.from &&
          !(await g.branchExists(first, input.from)) &&
          !(await g.remoteBranchExists(first, input.from))
        )
          throw new Error(`There's no branch called ${input.from}.`);

        // New worktrees start from origin/<default> unless the caller asked for a specific base.
        let base: string | null = null;

        if (!input.existing) {
          if (input.from) {
            base = input.from;
          } else {
            const def = await g.defaultBranch(first);
            const remoteDef = def ? `origin/${def}` : null;
            base =
              remoteDef && (await g.remoteBranchExists(first, remoteDef))
                ? remoteDef
                : (def ?? (await g.currentBranch(first)));
          }
        }

        return {
          action: 'create',
          branch,
          base,
          ...(input.existing && {existing: true}),
          from: label,
          // The project goes in groupName, not here: `to` has no room for a long name after a long branch.
          to: `a new worktree on ${branch}`,
          ...(group && {groupId: group.id}),
          ...(named && {groupName: named.name.slice(0, 200)}),
          changes,
        };
      }

      const q = input.to.trim().toLowerCase();
      const toMain = ['main', 'local', 'cloud', 'main checkout'].includes(q);
      const candidates = worktreesFor(p, placement);
      const target = toMain
        ? undefined
        : candidates.find(
            x =>
              x.id === input.to ||
              x.name?.toLowerCase() === q ||
              x.repos.some(r => r.branch.toLowerCase() === q),
          );

      if (!toMain && !target) {
        const names = candidates.map(nameOf);
        throw new Error(
          `No worktree matches "${input.to}". ${names.length ? `There are: ${names.join(', ')}, and main.` : 'The project has none; use create.'}`,
        );
      }

      if ((target?.id ?? null) === (w?.id ?? null))
        throw new Error(`This thread already works in ${label}.`);
      const roots = await m.roots();
      const branch = target
        ? (target.repos[0]?.branch ?? '')
        : ((await m.g.currentBranch(roots[0] ?? first)) ?? 'detached HEAD');

      return {
        action: 'switch',
        branch,
        base: null,
        worktreeId: target?.id ?? null,
        from: label,
        to: target ? nameOf(target) : mainLabel,
        changes,
      };
    },

    async apply(proposal) {
      if (proposal.action === 'move_to_project') {
        requireProjects(ctx);
        await store.refresh();
        const {p} = here();
        if (p.id !== proposal.workspaceId)
          throw new Error('The thread changed workspaces. Use show again.');
        const tree = worktree(p, proposal.worktreeId);
        const groups = groupsOf(p);
        const from = membership(groups, tree.id);
        const to = groups.find(g => g.id === proposal.groupId);
        if (
          !to ||
          to.name !== proposal.to ||
          from.id !== proposal.fromGroupId ||
          from.name !== proposal.from ||
          nameOf(tree) !== proposal.worktreeName ||
          JSON.stringify(branchesOf(tree)) !== JSON.stringify(proposal.branches)
        )
          throw new Error(
            'The worktree or projects changed since approval was requested. Use show again.',
          );
        store.moveWorktreesToGroup(p.id, to.id, [tree.id]);
        ctx.broadcastWorkspace();

        return `Moved worktree ${nameOf(tree)} from ${from.name} to ${to.name}. Only project membership changed. All paths, checkouts and thread locations are unchanged.`;
      }

      const {t, placement: initialPlacement} = here();
      const expectedWorkspaceId = t.workspaceId;
      const expectedWorktreeId = t.worktreeId ?? null;

      const {message, setup} = await exclusive(
        t.workspaceId,
        t.placement,
        async () => {
          let setupHandle: WorktreeSetupHandle | null = null;
          const {
            t: currentThread,
            p: proj,
            w: fromW,
            placement,
            mainLabel,
            label,
          } = here();

          if (
            currentThread.workspaceId !== expectedWorkspaceId ||
            (currentThread.worktreeId ?? null) !== expectedWorktreeId ||
            placement !== initialPlacement
          ) {
            throw new Error(
              'This thread moved while waiting for another worktree operation. Use show again.',
            );
          }

          const m = machineFor(proj.id, placement);
          let target: StoredWorktree | undefined;
          let inProject: string | undefined;

          try {
            if (proposal.action === 'create') {
              const roots = await requireRoots(m);
              const id = randomUUID();

              if (
                !proposal.existing &&
                (!proposal.base || proposal.base.startsWith('origin/'))
              ) {
                await wt.fetchDefaultBranches(roots, m.g);
              }

              const repos = proposal.existing
                ? await wt.existingBranchWorktrees(
                    roots,
                    m.placeFor(id, proposal.branch),
                    proposal.branch,
                    m.g,
                    m.copy,
                  )
                : await wt.createWorktrees(
                    roots,
                    m.placeFor(id, proposal.branch),
                    proposal.branch,
                    proposal.base ?? undefined,
                    m.g,
                    m.copy,
                    {preferRemoteDefault: true},
                  );

              store.addWorktree(
                proj.id,
                {
                  id,
                  createdAt: Date.now(),
                  repos,
                  ...(placement === 'cloud' && {placement: 'cloud' as const}),
                },
                isBotWork(ctx, currentThread.id) ? 'bot' : 'agent',
              );

              setupHandle = beginWorktreeSetup(ctx, {
                workspaceId: proj.id,
                worktreeId: id,
                placement,
              });

              // The project approved for it, else the one this thread is in, so a worktree made from a named project
              // stays there. Read now, after Git: a project deleted since approval, or meanwhile, leaves it in No project.
              if (projectsEnabled(ctx)) {
                const now = project(proj.id);
                const owner =
                  proposal.groupId === undefined
                    ? groupOfThread(
                        now,
                        store.thread(threadId) ?? currentThread,
                      )
                    : groupsOf(now).find(x => x.id === proposal.groupId);

                if (owner && owner.id !== 'default')
                  store.moveWorktreesToGroup(proj.id, owner.id, [id]);
                inProject = !owner
                  ? `The project ${proposal.groupName ?? proposal.groupId} is gone, so the new worktree is in No project.`
                  : owner.id === 'default'
                    ? 'The new worktree is in No project.'
                    : `The new worktree is in the project ${owner.name}.`;
              }

              target = worktree(project(proj.id), id);
            } else if (proposal.worktreeId) {
              target = worktree(proj, proposal.worktreeId);
            }

            const where = target ? nameOf(target) : mainLabel;
            const notes: string[] = [];

            if (proposal.carry) {
              const from = await placeCheckouts(m, fromW);
              const to = await placeCheckouts(m, target);

              for (const c of from) {
                const dest = to.find(d => d.repoRoot === c.repoRoot);
                if (!dest) continue;
                const sha = await m.g.stash(
                  c.path,
                  `Boxy: brought to ${where}`,
                );

                if (!sha) continue;
                if (await m.g.stashApply(dest.path, sha))
                  await m.g.stashDrop(c.path, sha);
                else
                  notes.push(
                    `The uncommitted changes from ${basename(c.repoRoot)} conflicted there, so they are kept in the stash list (git stash list) and nothing was lost.`,
                  );
              }

              if (notes.length === 0)
                notes.push(
                  `The uncommitted changes came along; ${label} has none now.`,
                );
            } else if (proposal.changes.length) {
              notes.push(
                `${proposal.changes.length} uncommitted file${proposal.changes.length === 1 ? '' : 's'} stayed in ${label}; they are not in the new folder.`,
              );
            }

            const mounts = mountsFor(ctx, proj, placement, target);
            store.setThreadsWorktree([threadId], target?.id ?? null);

            try {
              ctx.threads.retarget(threadId, mounts);
            } catch (err) {
              store.setThreadsWorktree([threadId], fromW?.id ?? null);
              changed([threadId]);
              throw new Error(
                `Couldn't move this thread: ${(err as Error).message}${target && proposal.action === 'create' ? ` The worktree was made and kept at ${target.repos.map(r => r.path).join(', ')}.` : ''}`,
              );
            }

            changed([threadId]);
            const branch = target?.repos[0]?.branch ?? proposal.branch;

            return {
              setup: setupHandle,
              message: [
                `This thread now works in ${where}, on ${branch}${proposal.action === 'create' && proposal.base ? `, started from ${proposal.base}` : ''}. Its folders: ${mounts.map(x => `${x.name} → ${x.path}`).join(', ')}.`,
                ...(inProject ? [inProject] : []),
                ...notes,
                `Every path and command from here on is in this folder. Paths into ${label} are refused now; use the ones above. Background commands already running stay where they started.`,
              ].join('\n'),
            };
          } catch (err) {
            // Always settle the registered setup barrier if stash/carry/retarget throws before run() is reached.
            setupHandle?.abort(
              err instanceof Error ? err.message : String(err),
            );

            throw err;
          }
        },
        proposal.action === 'create',
      );

      if (setup) {
        await setup.run();
      }

      return message;
    },
  };
}
