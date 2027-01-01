import type {AppProposal} from '@n8n-werk/protocol';
import {z} from 'zod';

import {errorMessage} from '../../../shared/errors.ts';
import {appActionTool} from '../tools/action-tool.ts';
import {fail, ok} from '../tools/define-tool.ts';

type Proposal = Extract<AppProposal, {domain: 'worktree'}>;

/** What a move would be, worked out by the host before the user is asked. */
export type WorktreePlan =
  | Omit<Extract<Proposal, {action: 'move_to_project'}>, 'domain' | 'reason'>
  | Omit<
      Exclude<Proposal, {action: 'move_to_project'}>,
      'domain' | 'carry' | 'reason'
    >;

/** Where the host keeps worktrees; the tool reads and moves the thread only through it. */
export interface WorktreeHost {
  /** Where this thread works, its branch, and the project's other places, as text for the agent. */
  show(): Promise<string>;
  /** The move a call would make; throws, saying why, when it can't be made. */
  plan(
    input:
      | {
          action: 'create';
          branch?: string;
          from?: string;
          existing?: boolean;
          /** A project of this workspace by name or id, or 'default'; the one this thread is in when absent. */
          project?: string;
        }
      | {action: 'switch'; to: string}
      | {action: 'move_to_project'; worktree?: string; to: string},
  ): Promise<WorktreePlan>;
  /** Makes the move the user approved and, for create/switch, moves this thread mid-turn; returns what the agent should know after. */
  apply(proposal: Proposal): Promise<string>;
}

const Input = z.object({
  action: z.enum(['show', 'create', 'switch', 'move_to_project']),
  branch: z
    .string()
    .optional()
    .describe(
      "create: the new branch's name. Pick one from what you know, e.g. a ticket id and a few words: 'fix/login-screen'. With existing, a branch that already exists.",
    ),
  from: z
    .string()
    .optional()
    .describe(
      'create: the branch to start from; the current branch when absent.',
    ),
  existing: z
    .boolean()
    .optional()
    .describe(
      'create: open branch as it is (local or remote) instead of cutting a new one.',
    ),
  project: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "create: the project of this workspace the new worktree goes in, by name or id, or 'default' for No project. Omit to keep it in the project this thread is in. show lists projects and ids.",
    ),
  worktree: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'move_to_project: worktree name, branch or id. Omit for this thread’s current worktree.',
    ),
  to: z
    .string()
    .optional()
    .describe(
      "switch: a worktree by name or branch, or 'main' for the main checkout. move_to_project: destination project name or id in this workspace, or 'default'.",
    ),
  reason: z
    .string()
    .max(500)
    .optional()
    .describe(
      "one sentence for the user on why, e.g. 'To work on AST-1974 without touching your checkout.'",
    ),
});

/** What the tool takes while workspace projects are off: moves of this thread only. */
const InputWithoutProjects = Input.omit({
  worktree: true,
  project: true,
}).extend({
  action: Input.shape.action.exclude(['move_to_project']),
  to: z
    .string()
    .optional()
    .describe(
      "switch: a worktree by name or branch, or 'main' for the main checkout.",
    ),
  reason: z
    .string()
    .max(500)
    .optional()
    .describe(
      "create, switch: one sentence for the user on why, e.g. 'To work on WER-1974 without touching your checkout.'",
    ),
}) as unknown as typeof Input;

const DESCRIPTION = `Moves this thread into a git worktree, so its work happens on its own branch in its own folder and the user's checkout stays as it is. Never run git worktree add yourself: the app doesn't know about worktrees made that way, and the sandbox blocks them.
- show: where this thread works now, its branch, and the workspace's worktrees. Runs right away.
- create: makes a worktree on a new branch (or an existing one with existing) and moves this thread into it.
- switch: moves this thread to another worktree, or back to the main checkout with to: 'main'.
create and switch are shown to the user as a card, unless they chose to allow moves without asking; you get the outcome once they answer. A card asks whether to bring uncommitted changes; without one they stay where they are, so tell the user. Only if they ask you to bring them, git stash them (with -u for new files) before the move and apply the stash after.
After a move, every path and command in this thread is in the new folder, right away and in later turns. Paths you used before the move into the old folder are refused; use the new ones the result gives.`;

const PROJECTS_DESCRIPTION = `Organizes worktrees into projects or moves this thread into a git worktree, so its work happens on its own branch in its own folder and the user's checkout stays as it is. Never run git worktree add yourself: the app doesn't know about worktrees made that way, and the sandbox blocks them.
- show: where this thread works now, its branch, and all workspace projects and worktrees with ids and memberships. Runs right away.
- move_to_project: move a whole worktree between projects in this workspace. Use show first; ask the user if ambiguous. Pass worktree and to. Only membership changes: no Git, file, or thread moves. Never use switch or werk_workspace for this.
- create: makes a worktree on a new branch (or an existing one with existing) and moves this thread into it. The new worktree stays in the project this thread is in; pass project to put it in another one, or 'default' for No project (show lists projects and ids). The result says which project it is in.
- switch: moves this thread to another worktree, or back to the main checkout with to: 'main'.
All changes are shown to the user as a card, unless they chose to allow moves without asking; you get the outcome once they answer. For create and switch, a card asks whether to bring uncommitted changes; without one they stay where they are, so tell the user. Only if they ask you to bring them, git stash them (with -u for new files) before the move and apply the stash after.
After create or switch, every path and command in this thread is in the new folder, right away and in later turns. Paths you used before the move into the old folder are refused; use the new ones the result gives.`;

export interface WorktreeToolOptions {
  /** Whether the user lets moves run without a card. Uncommitted changes then stay where they are. */
  autoApprove?: () => boolean;
  /** Require fresh user confirmation (ignoring saved allow rules and Full access) when creating a new worktree. */
  requireConfirmation?: () => boolean;
  /** Whether workspace projects are on. Off, the agent is offered no moves between them. */
  projects?: boolean;
}

export function worktreeAppTool(
  host: WorktreeHost,
  opts: WorktreeToolOptions = {},
) {
  const mustConfirmCreate = (p: {action: string}) =>
    p.action === 'create' && Boolean(opts.requireConfirmation?.());

  return appActionTool({
    domain: 'worktree',
    needs: {
      move_to_project: [
        {field: 'to', check: 'trim', as: 'to: a project name or id'},
      ],
      switch: [{field: 'to', as: "to: a worktree, or 'main'"}],
    },
    description: opts.projects ? PROJECTS_DESCRIPTION : DESCRIPTION,
    schema: opts.projects ? Input : InputWithoutProjects,
    autoApprove: p => !mustConfirmCreate(p) && Boolean(opts.autoApprove?.()),
    noRemember: mustConfirmCreate,
    needsUser: mustConfirmCreate,
    async propose(input) {
      if (input.action === 'show') return null;
      if (
        input.action === 'move_to_project' &&
        (input.branch !== undefined ||
          input.from !== undefined ||
          input.existing !== undefined)
      )
        throw new Error(
          'Use worktree to identify the worktree and to for the destination project.',
        );
      if (input.existing && !input.branch)
        throw new Error('existing needs the branch to open.');
      const plan = await host.plan(
        input.action === 'create'
          ? {
              action: 'create',
              ...(input.branch && {branch: input.branch}),
              ...(input.from && {from: input.from}),
              ...(input.existing && {existing: true}),
              ...(input.project && {project: input.project}),
            }
          : {
              action: input.action,
              to: input.to!,
              ...(input.action === 'move_to_project' && {
                worktree: input.worktree,
              }),
            },
      );

      const common = {
        domain: 'worktree' as const,
        ...(input.reason && {reason: input.reason}),
      };

      // Never carried unless the user ticks it on the card.
      return plan.action === 'move_to_project'
        ? {...common, ...plan}
        : {...common, ...plan, carry: false};
    },
    revise(proposed, revised) {
      if (
        proposed.action === 'move_to_project' ||
        revised.action === 'move_to_project'
      )
        return proposed;
      // The user may only choose whether to bring the changes along, and rename a new branch.
      const branch =
        proposed.action === 'create' && !proposed.existing
          ? revised.branch.trim() || proposed.branch
          : proposed.branch;

      return {
        ...proposed,
        branch,
        carry: proposed.changes.length > 0 && revised.carry,
      };
    },
    async run(input, approved) {
      if (!approved) return ok(await host.show(), 'Checked worktrees');

      try {
        const text = await host.apply(approved.proposal);
        const p = approved.proposal;
        if (p.action === 'move_to_project')
          return ok(text, `Moved ${p.worktreeName} to ${p.to}`);
        const renamed =
          approved.edited && p.branch !== input.branch && input.branch
            ? ` The user named the branch ${p.branch}.`
            : '';

        return ok(
          `${text}${renamed}`,
          p.action === 'create'
            ? `Moved to a worktree on ${p.branch}`
            : `Moved to ${p.to}`,
        );
      } catch (err) {
        return fail(errorMessage(err));
      }
    },
  });
}
