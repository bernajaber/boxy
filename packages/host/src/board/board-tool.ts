import {appTool, type ToolProvider} from '@n8n-werk/core';
import type {AppProposal} from '@n8n-werk/protocol';
import {workspaceBoardStages} from '@n8n-werk/protocol/host-api/board';
import {z} from 'zod';

import type {AppContext} from '../app-context';
import {boardService, resolveStage} from './board-service';

type BoardProposal = Extract<AppProposal, {domain: 'board'}>;

const Input = z.object({
  action: z
    .enum(['status', 'send', 'move', 'send_back', 'remove'])
    .describe(
      'status: list board stages and cards for a workspace. send: place this thread (or thread_id, or a new worktree thread with title) onto the board. move: advance a board thread to another stage (respects stage gates). send_back: send a board thread back to an earlier stage with a reason. remove: remove a thread from the board.',
    ),
  workspace: z
    .string()
    .max(200)
    .optional()
    .describe("Workspace id or name (defaults to this thread's workspace)."),
  project: z
    .string()
    .max(200)
    .optional()
    .describe('Deprecated alias for workspace.'),
  thread_id: z
    .string()
    .max(200)
    .optional()
    .describe('Target thread id (defaults to this thread).'),
  title: z
    .string()
    .max(400)
    .optional()
    .describe(
      'send: title for a brand-new worktree + thread on the board. Omit to send an existing thread instead.',
    ),
  prompt: z
    .string()
    .max(20_000)
    .optional()
    .describe('send with title: extra details for the new thread.'),
  stage: z
    .string()
    .max(60)
    .optional()
    .describe(
      'Stage id or name (e.g. Prepare, Build, Proof, Prepare PR). Defaults to the first stage for send, or the next stage for move.',
    ),
  reason: z
    .string()
    .max(2000)
    .optional()
    .describe('send_back: why the thread is being sent back.'),
});

type BoardToolInput = z.infer<typeof Input>;

const ok = (output: string, summary: string) => ({ok: true, output, summary});
const fail = (error: string) => ({ok: false, output: error, summary: error});

export function boardToolProvider(
  ctx: AppContext,
  currentThreadId: string,
): ToolProvider {
  const svc = boardService(ctx);

  function resolveProject(query?: string) {
    if (!query) {
      const t = ctx.store.thread(currentThreadId);
      const p = t ? ctx.store.workspace(t.workspaceId) : undefined;
      if (p && !ctx.bots.ofWorkspace(p.id)) return p;
      const first = ctx.store.workspaces.find(
        pr => !ctx.bots.ofWorkspace(pr.id),
      );

      if (!first) throw new Error('No workspace found.');

      return first;
    }

    const q = query.trim().toLowerCase();
    const match = ctx.store.workspaces.find(
      p =>
        !ctx.bots?.ofWorkspace(p.id) &&
        (p.id === query || p.name.toLowerCase() === q),
    );

    if (!match) throw new Error(`No workspace matches "${query}".`);

    return match;
  }

  function requireManageableThread(tid: string) {
    const t = ctx.store.thread(tid);
    if (!t) throw new Error(`Thread not found: ${tid}`);
    if (t.privateTo)
      throw new Error('Private threads cannot be modified on the board.');
    if (t.reviewOf)
      throw new Error('Review threads cannot be modified on the board.');

    if (ctx.bots?.ofThread(t.id) || ctx.bots?.ofWorkspace(t.workspaceId)) {
      throw new Error('Bot threads cannot be modified on the board.');
    }

    return t;
  }

  function isBoardOrigin(): boolean {
    const self = ctx.store.thread(currentThreadId);

    return Boolean(
      self?.board &&
      !self.privateTo &&
      !self.reviewOf &&
      !ctx.bots?.ofThread(self.id) &&
      !ctx.bots?.ofWorkspace(self.workspaceId),
    );
  }

  function resolveWorkspaceById(id: string) {
    const match = ctx.store.workspace(id);

    if (!match || ctx.bots?.ofWorkspace(match.id)) {
      throw new Error(`Workspace not found: ${id}`);
    }

    return match;
  }

  function requiresBoardConfirmation(proposal: BoardProposal): boolean {
    return (
      isBoardOrigin() &&
      Boolean(proposal.createsCard || proposal.createsWorktree)
    );
  }

  async function propose(input: BoardToolInput): Promise<BoardProposal | null> {
    if (input.action === 'status') return null;

    if (input.action === 'send') {
      if (!input.thread_id && input.title) {
        const p = resolveProject(input.workspace ?? input.project);
        const placement = svc.resolveNewCardPlacement(p);
        const createsWorktree = await svc.willCreateWorktree(p, placement);

        return {
          domain: 'board',
          action: 'send',
          title: input.title,
          createsCard: true,
          workspaceId: p.id,
          workspaceName: p.name,
          placement,
          createsWorktree,
          ...(input.stage && {stage: input.stage}),
        };
      }

      const tid = input.thread_id ?? currentThreadId;
      const t = ctx.store.thread(tid);
      const p = t ? ctx.store.workspace(t.workspaceId) : undefined;
      const placement = t ? ctx.effectivePlacement(t.placement) : undefined;
      const createsWorktree = Boolean(
        t &&
        !t.board &&
        p &&
        placement &&
        (await svc.willCreateWorktree(p, placement, t.worktreeId)),
      );

      return {
        domain: 'board',
        action: 'send',
        title: t?.title ?? tid,
        ...(p && {workspaceId: p.id, workspaceName: p.name}),
        ...(placement && {placement}),
        ...(createsWorktree && {createsWorktree: true}),
        ...(input.stage && {stage: input.stage}),
      };
    }

    const tid = input.thread_id ?? currentThreadId;
    const t = ctx.store.thread(tid);
    const p = t ? ctx.store.workspace(t.workspaceId) : undefined;
    const placement = t ? ctx.effectivePlacement(t.placement) : undefined;
    const createsWorktree = Boolean(
      input.action === 'move' &&
      t &&
      !t.board &&
      p &&
      placement &&
      (await svc.willCreateWorktree(p, placement, t.worktreeId)),
    );

    return {
      domain: 'board',
      action: input.action,
      title: t?.title ?? tid,
      ...(p && {workspaceId: p.id, workspaceName: p.name}),
      ...(placement && {placement}),
      ...(createsWorktree && {createsWorktree: true}),
      ...(input.stage && {stage: input.stage}),
      ...(input.reason && {reason: input.reason.slice(0, 500)}),
    };
  }

  return {
    tools: {
      werk_board: appTool({
        domain: 'board',
        description:
          'Inspect and manage threads on a workspace board (Prepare -> Build -> Proof -> Prepare PR). Use action "status" to see stages and active board threads; "send" to place this thread (or a new worktree thread with title) onto the board; "move" to advance a thread to another stage (gated stages pause for user approval); "send_back" to return a thread to an earlier stage with a reason; "remove" to take a thread off the board.',
        schema: Input,
        propose,
        // Board stage gates pause for user approval on moves; creating a card or worktree from a board card requires fresh confirmation.
        autoApprove: proposal => !requiresBoardConfirmation(proposal),
        noRemember: proposal => requiresBoardConfirmation(proposal),
        needsUser: proposal => requiresBoardConfirmation(proposal),
        async run(input, approved) {
          if (!ctx.settings.featureFlag('board')) {
            return fail(
              'Board is disabled. Turn on the Board feature flag in Settings → Feature flags.',
            );
          }

          try {
            if (input.action === 'status') {
              const p = resolveProject(input.workspace ?? input.project);
              const stages = workspaceBoardStages(p.board);
              const cards = ctx.store.threads
                .filter(t => t.workspaceId === p.id && !t.archivedAt && t.board)
                .map(t => {
                  const wt = t.worktreeId
                    ? p.worktrees?.find(w => w.id === t.worktreeId)
                    : undefined;

                  return {
                    threadId: t.id,
                    title: t.title,
                    stageId: t.board!.stageId,
                    status: t.board!.status,
                    ...(t.board!.pendingStageId && {
                      pendingStageId: t.board!.pendingStageId,
                    }),
                    ...(t.board!.sentBackReason && {
                      sentBackReason: t.board!.sentBackReason,
                    }),
                    branch: wt?.repos[0]?.branch ?? wt?.name ?? null,
                  };
                });

              return ok(
                JSON.stringify(
                  {
                    workspace: {id: p.id, name: p.name},
                    stages: stages.map(s => ({
                      id: s.id,
                      name: s.name,
                      gate: s.gate,
                    })),
                    cards,
                  },
                  null,
                  2,
                ),
                `Board status for ${p.name}`,
              );
            }

            if (input.action === 'send') {
              if (!input.thread_id && input.title) {
                const boundWorkspaceId = approved?.proposal.workspaceId;
                const p = boundWorkspaceId
                  ? resolveWorkspaceById(boundWorkspaceId)
                  : resolveProject(input.workspace ?? input.project);

                const placement =
                  approved?.proposal.placement ??
                  svc.resolveNewCardPlacement(p);

                const res = await svc.sendToBoard(
                  {
                    workspaceId: p.id,
                    title: input.title,
                    placement,
                    ...(isBoardOrigin() && {originThreadId: currentThreadId}),
                    ...(input.prompt && {prompt: input.prompt}),
                    ...(input.stage && {stageId: input.stage}),
                  },
                  {
                    ...(isBoardOrigin() && {
                      allowWorktreeCreation: Boolean(
                        approved?.proposal.createsWorktree,
                      ),
                    }),
                    ...(approved?.proposal.placement && {
                      expectedPlacement: approved.proposal.placement,
                    }),
                  },
                );

                return ok(
                  JSON.stringify(res, null, 2),
                  `Sent "${input.title}" to board (${res.stageId})`,
                );
              }

              const tid = input.thread_id ?? currentThreadId;
              const thread = requireManageableThread(tid);
              const project = ctx.store.workspace(thread.workspaceId);

              if (
                isBoardOrigin() &&
                approved?.proposal.workspaceId &&
                project &&
                approved.proposal.workspaceId !== project.id
              ) {
                return fail(
                  'Destination workspace changed since approval; fresh confirmation is required.',
                );
              }

              const stampOrigin =
                isBoardOrigin() && tid !== currentThreadId && !thread.board;

              const res = await svc.sendToBoard(
                {
                  threadId: tid,
                  ...(input.stage && {stageId: input.stage}),
                  ...(stampOrigin && {originThreadId: currentThreadId}),
                },
                {
                  enforceBotReview: true,
                  ...(isBoardOrigin() &&
                    !thread.board && {
                      allowWorktreeCreation: Boolean(
                        approved?.proposal.createsWorktree,
                      ),
                    }),
                  ...(isBoardOrigin() &&
                    !thread.board &&
                    approved?.proposal.placement && {
                      expectedPlacement: approved.proposal.placement,
                    }),
                },
              );

              const stageName =
                (project
                  ? workspaceBoardStages(project.board).find(
                      s => s.id === res.stageId,
                    )?.name
                  : undefined) ?? res.stageId;

              const selfNote =
                tid === currentThreadId
                  ? `\n\nThe ${stageName} stage prompt is queued for your next turn. End your turn now without starting ${stageName} work.`
                  : '';

              return ok(
                `${JSON.stringify(res, null, 2)}${selfNote}`,
                `Sent thread to board (${res.stageId})`,
              );
            }

            if (input.action === 'remove') {
              const tid = input.thread_id ?? currentThreadId;
              requireManageableThread(tid);
              svc.removeFromBoard({threadId: tid});

              return ok(
                `Removed thread ${tid} from the board.`,
                'Removed from board',
              );
            }

            // move or send_back
            const tid = input.thread_id ?? currentThreadId;
            const thread = requireManageableThread(tid);
            const project = ctx.store.workspace(thread.workspaceId);
            if (!project) return fail('Workspace not found.');
            const stages = workspaceBoardStages(project.board);

            const curIdx = thread.board
              ? stages.findIndex(s => s.id === thread.board!.stageId)
              : -1;

            let targetStageId = input.stage;

            if (input.action === 'send_back') {
              if (!thread.board || curIdx < 0) {
                return fail('Thread is not on the board.');
              }

              if (!targetStageId) {
                if (curIdx === 0) {
                  return fail(
                    `Thread is already on the first stage ("${stages[0]!.name}").`,
                  );
                }

                targetStageId = stages[curIdx - 1]!.id;
              } else {
                const resolved = resolveStage(stages, targetStageId);
                const resolvedIdx = stages.findIndex(s => s.id === resolved.id);

                if (resolvedIdx >= curIdx) {
                  return fail(
                    `send_back must target an earlier stage than "${stages[curIdx]!.name}".`,
                  );
                }

                targetStageId = resolved.id;
              }
            } else if (!targetStageId) {
              if (curIdx >= stages.length - 1) {
                const current = stages[curIdx];

                if (!current) {
                  return fail('Thread is not on a valid stage.');
                }

                targetStageId = current.id;
              } else {
                targetStageId = stages[curIdx + 1]!.id;
              }
            } else {
              targetStageId = resolveStage(stages, targetStageId).id;
            }

            if (
              input.action === 'move' &&
              !thread.board &&
              isBoardOrigin() &&
              approved?.proposal.workspaceId &&
              approved.proposal.workspaceId !== project.id
            ) {
              return fail(
                'Destination workspace changed since approval; fresh confirmation is required.',
              );
            }

            const stampOrigin =
              input.action === 'move' &&
              isBoardOrigin() &&
              tid !== currentThreadId &&
              !thread.board;

            const res = await svc.moveBoardCard(
              {
                threadId: tid,
                toStageId: targetStageId,
                ...(input.reason && {reason: input.reason}),
                ...(stampOrigin && {originThreadId: currentThreadId}),
              },
              {
                enforceBotReview: input.action === 'move',
                ...(input.action === 'move' &&
                  !thread.board &&
                  isBoardOrigin() && {
                    allowWorktreeCreation: Boolean(
                      approved?.proposal.createsWorktree,
                    ),
                  }),
                ...(input.action === 'move' &&
                  !thread.board &&
                  isBoardOrigin() &&
                  approved?.proposal.placement && {
                    expectedPlacement: approved.proposal.placement,
                  }),
              },
            );

            if (res.pausedForGate) {
              const gateNote =
                tid === currentThreadId
                  ? ' End your turn now and wait for the user to approve before continuing.'
                  : '';

              return ok(
                `Stage "${res.stageId}" is gated and requires user approval before moving to "${res.pendingStageId}". The card is now marked as waiting for the user.${gateNote}`,
                `Waiting for approval at ${res.stageId}`,
              );
            }

            const targetStageName =
              stages.find(s => s.id === res.stageId)?.name ?? res.stageId;

            const selfNote =
              tid === currentThreadId && res.status !== 'done'
                ? `\n\nThe ${targetStageName} stage prompt is queued for your next turn. End your turn now without starting ${targetStageName} work.`
                : '';

            return ok(
              `${JSON.stringify(res, null, 2)}${selfNote}`,
              input.action === 'send_back'
                ? `Sent back to ${res.stageId}`
                : res.status === 'done'
                  ? `Completed ${res.stageId}`
                  : `Moved to ${res.stageId}`,
            );
          } catch (err) {
            return fail(err instanceof Error ? err.message : String(err));
          }
        },
      }),
    },
  };
}
