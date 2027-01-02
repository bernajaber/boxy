import {randomUUID} from 'node:crypto';

import type {MessageIntent} from '@n8n-werk/protocol';
import {
  type ApproveBoardCardInput,
  type BoardPresetBot,
  type BoardStage,
  DEFAULT_BOARD_BOTS,
  DEFAULT_BOARD_STAGES,
  type DeleteBoardInput,
  type DeleteBoardResult,
  type EnableBoardInput,
  type EnableBoardResult,
  isRecommendedBoardModel,
  type MoveBoardCardInput,
  type MoveBoardCardResult,
  type WorkspaceBoard,
  workspaceBoardStages,
  RECOMMENDED_BOARD_EFFORT,
  type RemoveFromBoardInput,
  type SendToBoardInput,
  type SendToBoardResult,
  type ThreadBoardState,
  type UpdateBoardConfigInput,
} from '@n8n-werk/protocol/host-api/board';
import type {Bot, BotInput} from '@n8n-werk/protocol/host-api/bots';
import {
  type TriggerEvent,
  triggerMatches,
} from '@n8n-werk/protocol/host-api/triggers';

import type {AppContext} from '../app-context';
import type {StoredWorktree} from '../sources';
import type {StoredWorkspace, ThreadMeta} from '../stores/workspace-store';
import {threadOwnSettings} from '../threads/thread-defaults';
import {
  beginWorktreeSetup,
  worktreePlaces,
  worktreeService,
} from '../worktrees/worktree-service';
import * as wt from '../worktrees/worktrees';

const STOP_WORDS = new Set([
  'add',
  'fix',
  'update',
  'implement',
  'create',
  'make',
  'for',
  'the',
  'and',
  'with',
  'into',
  'from',
  'when',
  'that',
  'this',
  'to',
  'a',
  'an',
  'of',
  'in',
  'on',
]);

/** Clean short branch slug from a task title, deduplicated against existing worktree and git branches. */
async function makeBranchName(
  title: string,
  existingBranches: Set<string>,
  roots: readonly string[],
  branchExists: (root: string, name: string) => Promise<boolean>,
): Promise<string> {
  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 0 && !STOP_WORDS.has(w));

  const fallback = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);

  const slug = (words.slice(0, 3).join('-') || fallback || 'board-task').slice(
    0,
    32,
  );

  const taken = async (name: string) => {
    if (existingBranches.has(name)) return true;

    for (const root of roots) {
      if (await branchExists(root, name)) return true;
    }

    return false;
  };

  let branch = `feat/${slug}`;

  for (let i = 2; await taken(branch); i++) {
    branch = `feat/${slug}-${i}`;
  }

  return branch;
}

/** Finds a stage by id or case-insensitive name. */
export function resolveStage(
  stages: readonly BoardStage[],
  query?: string,
): BoardStage {
  if (!query) return stages[0]!;
  const q = query.trim().toLowerCase();
  const exact = stages.find(
    s => s.id.toLowerCase() === q || s.name.toLowerCase() === q,
  );

  if (exact) return exact;
  throw new Error(
    `Unknown board stage "${query}". Stages are: ${stages.map(s => s.name).join(', ')}.`,
  );
}

function branchOfWorktree(w: StoredWorktree | undefined): string | null {
  return w?.repos[0]?.branch ?? w?.name ?? null;
}

type BoardMessageIntent = Extract<MessageIntent, {kind: 'board'}>;
type BoardStateSnapshot = NonNullable<BoardMessageIntent['boardState']>;

function buildBoardStateSnapshot(
  ctx: AppContext,
  workspaceId: string,
  stages: readonly BoardStage[],
  currentStageId: string,
  status: string,
): BoardStateSnapshot {
  return {
    currentStageId,
    status,
    stages: stages.map(s => ({
      id: s.id,
      name: s.name,
      bots: stageBotsFor(ctx, workspaceId, s.id).map(b => b.name),
    })),
  };
}

function formatBoardStateBlock(snapshot: BoardStateSnapshot): string {
  const currentStage = snapshot.stages.find(
    s => s.id === snapshot.currentStageId,
  );

  return [
    '[Board state]',
    `Current: ${currentStage?.name ?? snapshot.currentStageId} (${snapshot.status})`,
    'Stages:',
    ...snapshot.stages.map(s => {
      const marker = s.id === snapshot.currentStageId ? ' [current]' : '';
      const bots = s.bots.length > 0 ? s.bots.join(', ') : 'none';

      return `- ${s.name}${marker} (bots: ${bots})`;
    }),
    '[/Board state]',
  ].join('\n');
}

function stageTurnMessage(
  stage: BoardStage,
  opts: {
    userPrompt?: string;
    sentBackFrom?: string;
    reason?: string;
    hasStageBots?: boolean;
    boardState?: BoardStateSnapshot;
  } = {},
): string | null {
  const parts: string[] = [];

  if (opts.userPrompt?.trim()) {
    parts.push(opts.userPrompt.trim());
  }

  if (opts.sentBackFrom) {
    parts.push(
      `[Board: sent back from ${opts.sentBackFrom} to ${stage.name}]${opts.reason ? `\nReason: ${opts.reason}` : ''}`,
    );
  } else if (!opts.userPrompt) {
    parts.push(`[Board: moved to ${stage.name}]`);
  }

  if (opts.boardState) {
    parts.push(formatBoardStateBlock(opts.boardState));
  }

  if (stage.prompt.trim()) {
    parts.push(stage.prompt.trim());
  }

  if (opts.hasStageBots) {
    parts.push(
      `When you finish your work for ${stage.name}, end your turn without calling werk_board move yet so the stage bots can review it. After all stage bots check in, you will receive their feedback (if any) and can move to the next stage.`,
    );
  }

  const text = parts.join('\n\n').trim();

  return text || null;
}

/** Extracts thread ids referenced via `loop://thread/<id>` in a bot's most recent turn prompt(s). */
function reviewedCardIdsFromLastTurn(
  ctx: AppContext,
  botThreadId: string,
): Set<string> {
  const events = ctx.threads.cachedEvents?.(botThreadId) ?? [];
  let start = -1;

  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'turn.started') {
      start = i;
      break;
    }
  }

  const ids = new Set<string>();
  if (start < 0) return ids;

  const pattern = /(?:werk|loop):\/\/thread\/([^\s)\]]+)/g;

  for (let i = start; i < events.length; i++) {
    const ev = events[i];

    if (!ev || (ev.type !== 'turn.started' && ev.type !== 'turn.steered')) {
      continue;
    }

    for (const match of ev.text.matchAll(pattern)) {
      if (match[1]) ids.add(match[1]);
    }
  }

  return ids;
}

/** Enabled bots configured to review completed work in a project's stage. */
function stageBotsFor(
  ctx: AppContext,
  workspaceId: string,
  stageId: string,
): {id: string; name: string}[] {
  if (!ctx.bots) return [];

  const probe: TriggerEvent = {
    source: 'loop',
    type: 'board.stage.finished',
    at: 0,
    fields: {stage: stageId, workspace: workspaceId},
    summary: '',
    details: [],
  };

  return ctx.bots
    .all()
    .filter(bot =>
      (bot.triggers ?? []).some(
        t => t.enabled && triggerMatches(t.when, probe),
      ),
    )
    .map(b => ({id: b.id, name: b.name}));
}

/** Creates a board-managed worktree when the project has git repositories; returns null for non-git projects. */
async function createBoardWorktree(
  ctx: AppContext,
  project: StoredWorkspace,
  title: string,
  placement: 'local' | 'cloud',
  opts?: {allowCreation?: boolean},
): Promise<StoredWorktree | null> {
  if (placement === 'cloud' && opts?.allowCreation === false) {
    throw new Error(
      'Creating a git worktree requires fresh user confirmation because the workspace repository state changed.',
    );
  }

  const {machineFor, exclusive} = worktreePlaces(ctx);

  const created = await exclusive(
    project.id,
    placement,
    async () => {
      const m = machineFor(project.id, placement);
      const roots = await m.roots();
      if (roots.length === 0) return null;

      if (opts?.allowCreation === false) {
        throw new Error(
          'Creating a git worktree requires fresh user confirmation because the workspace repository state changed.',
        );
      }

      const liveProject = ctx.store.workspace(project.id) ?? project;
      const existing = new Set<string>(
        (liveProject.worktrees ?? []).flatMap(w => w.repos.map(r => r.branch)),
      );

      const branch = await makeBranchName(
        title,
        existing,
        roots,
        (root, name) => m.g.branchExists(root, name),
      );

      const id = randomUUID();
      await wt.fetchDefaultBranches(roots, m.g);
      const repos = await wt.createWorktrees(
        roots,
        m.placeFor(id, branch),
        branch,
        undefined,
        m.g,
        m.copy,
        {preferRemoteDefault: true},
      );

      const next: StoredWorktree = {
        id,
        createdAt: Date.now(),
        repos,
        boardManaged: true,
        ...(placement === 'cloud' && {placement: 'cloud' as const}),
      };

      ctx.store.addWorktree(project.id, next, 'board');

      const setup = beginWorktreeSetup(ctx, {
        workspaceId: project.id,
        worktreeId: next.id,
        placement,
      });

      return {stored: next, setup};
    },
    true,
  );

  if (!created) return null;
  await created.setup.run();

  return created.stored;
}

function queueStagePrompt(
  ctx: AppContext,
  threadId: string,
  text: string | null,
  intent?: MessageIntent,
  isNewThread = false,
): void {
  if (!text) return;
  const explicitSource = intent ? undefined : ('board' as const);
  const queuedId = ctx.queue.add(
    threadId,
    {
      text,
      attachments: [],
      ...(intent && {intent}),
      ...(explicitSource && {telemetrySource: explicitSource}),
      ...(isNewThread && {telemetryIsNewThread: true}),
    },
    {hold: ctx.threads.lastTurnStatus(threadId) === 'context-full'},
  );

  if (queuedId) {
    ctx.trackMessageSent?.(threadId, {
      delivery: 'queue',
      intent,
      explicitSource,
      isNewThread,
    });
  }
}

const MAX_BOT_NAME_LENGTH = 60;
const MAX_BOT_FOLDERS = 20;

function botToInput(bot: Bot, overrides?: Partial<BotInput>): BotInput {
  return {
    name: bot.name,
    job: bot.job,
    icon: bot.icon,
    face: bot.face,
    shape: bot.shape,
    mcpServers: bot.mcpServers,
    access: bot.access,
    rules: bot.rules,
    folders: bot.folders,
    ...(bot.workspaces?.length && {workspaces: bot.workspaces}),
    policy: bot.policy,
    model: bot.model,
    ...(bot.canCreateBots !== undefined && {
      canCreateBots: bot.canCreateBots,
    }),
    ...(bot.muted !== undefined && {muted: bot.muted}),
    routines: bot.routines.map(r => ({
      id: r.id,
      prompt: r.prompt,
      schedule: r.schedule,
      enabled: r.enabled,
    })),
    triggers: (bot.triggers ?? []).map(t => ({
      id: t.id,
      when: t.when,
      prompt: t.prompt,
      enabled: t.enabled,
      ...(t.gather !== undefined && {gather: t.gather}),
    })),
    ...overrides,
  };
}

/** Finds an existing preset bot for a stage that can be reused across projects instead of creating a duplicate. */
function findReusablePresetBot(
  bots: readonly Bot[],
  preset: BoardPresetBot,
): Bot | undefined {
  const presetLower = preset.name.toLowerCase();
  const hasStageTrigger = (bot: Bot) =>
    (bot.triggers ?? []).some(
      t =>
        t.enabled &&
        t.when.source === 'loop' &&
        t.when.event === 'board.stage.finished' &&
        Boolean(t.when.match?.stage?.includes(preset.stageId)),
    );

  // Prefer the canonical preset name over a legacy project-suffixed copy.
  return (
    bots.find(
      bot => bot.name.toLowerCase() === presetLower && hasStageTrigger(bot),
    ) ??
    bots.find(
      bot =>
        (bot.name.toLowerCase().startsWith(`${presetLower} (`) ||
          bot.job === preset.job) &&
        hasStageTrigger(bot),
    )
  );
}

/**
 * Picks a unique bot name <= 60 chars, keeping the preset name intact by
 * truncating the project suffix and appending `#2`, `#3`, ... on collisions.
 */
function uniqueBoardBotName(
  baseName: string,
  projectName: string,
  takenNames: Set<string>,
): string {
  const base = baseName.trim().slice(0, MAX_BOT_NAME_LENGTH);

  if (!takenNames.has(base.toLowerCase())) {
    takenNames.add(base.toLowerCase());

    return base;
  }

  const trimmedProject = projectName.trim();

  const buildCandidate = (num?: number): string => {
    const numSuffix = num === undefined ? '' : ` #${num}`;
    const availableForProject =
      MAX_BOT_NAME_LENGTH - base.length - numSuffix.length - 3; // " (" + ")"

    if (trimmedProject && availableForProject >= 1) {
      let proj = trimmedProject;

      if (trimmedProject.length > availableForProject) {
        proj =
          availableForProject === 1
            ? trimmedProject.slice(0, 1)
            : `${trimmedProject.slice(0, availableForProject - 1)}…`;
      }

      return `${base} (${proj})${numSuffix}`;
    }

    const headLen = Math.max(1, MAX_BOT_NAME_LENGTH - numSuffix.length);

    return `${base.slice(0, headLen)}${numSuffix}`;
  };

  let candidate = buildCandidate();

  for (let n = 2; takenNames.has(candidate.toLowerCase()); n++) {
    candidate = buildCandidate(n);
  }

  takenNames.add(candidate.toLowerCase());

  return candidate;
}

/**
 * Links a newly started task or ticket thread onto the workspace's Board first stage when Board is enabled.
 * Leaves the caller's contextual task prompt as the single initial turn instead of queueing a duplicate stage prompt.
 */
export function attachThreadToBoard(
  ctx: Pick<AppContext, 'store' | 'settings'> &
    Partial<Pick<AppContext, 'bots' | 'loopEvents'>>,
  workspaceId: string,
  threadId: string,
  worktreeId?: string | null,
): BoardStage | undefined {
  if (!ctx.settings?.featureFlag?.('board')) return undefined;
  if (ctx.bots?.ofWorkspace?.(workspaceId)) return undefined;
  const project = ctx.store.workspace(workspaceId);
  if (!project) return undefined;
  const stages = workspaceBoardStages(project.board);
  const firstStage = stages[0];
  if (!firstStage) return undefined;

  if (worktreeId && typeof ctx.store.markWorktreeBoardManaged === 'function') {
    ctx.store.markWorktreeBoardManaged(workspaceId, worktreeId);
  }

  const boardState: ThreadBoardState = {
    stageId: firstStage.id,
    status: 'working',
    updatedAt: Date.now(),
  };

  if (typeof ctx.store.setThreadBoard === 'function') {
    ctx.store.setThreadBoard(threadId, boardState);
  }

  const worktree = worktreeId
    ? project.worktrees?.find(w => w.id === worktreeId)
    : undefined;

  const branch = branchOfWorktree(worktree);

  ctx.loopEvents?.boardStageEntered?.({
    threadId,
    stageId: firstStage.id,
    stageName: firstStage.name,
    branch,
  });

  return firstStage;
}

export function boardService(ctx: AppContext) {
  const {store} = ctx;

  function requireProject(workspaceId: string): StoredWorkspace {
    const p = store.workspace(workspaceId);
    if (!p) throw new Error('Workspace not found.');

    return p;
  }

  function requireThread(threadId: string): ThreadMeta {
    const t = store.thread(threadId);
    if (!t) throw new Error('Thread not found.');

    return t;
  }

  function requireBoardEnabled() {
    if (!ctx.settings.featureFlag('board')) {
      throw new Error(
        'Board is disabled. Turn on the Board feature flag in Settings → Feature flags.',
      );
    }
  }

  function resolveNewCardPlacement(
    project: StoredWorkspace,
    requested?: 'local' | 'cloud',
  ): 'local' | 'cloud' {
    const placements = ctx.placements();
    const preferred =
      requested ??
      (project.defaultPlacement === 'cloud' && placements.includes('cloud')
        ? 'cloud'
        : placements.includes('local')
          ? 'local'
          : 'cloud');

    return ctx.effectivePlacement(preferred);
  }

  /**
   * Predicts whether `sendToBoard` will create a git worktree without waking or provisioning Cloud sandboxes.
   * For Local, checks live git roots via `machineFor().roots()`; for Cloud, treats any unchecked checkout
   * with sources as potentially creating a worktree so mandatory confirmation runs before any Cloud startup
   * or clone, while leaving operations that reuse a known worktree alone.
   */
  async function willCreateWorktree(
    project: StoredWorkspace,
    placement: 'local' | 'cloud',
    existingWorktreeId?: string | null,
  ): Promise<boolean> {
    if (
      existingWorktreeId &&
      project.worktrees?.some(w => w.id === existingWorktreeId)
    ) {
      return false;
    }

    if (placement === 'cloud') {
      return project.sources.length > 0;
    }

    const {machineFor} = worktreePlaces(ctx);
    const roots = await machineFor(project.id, placement).roots();

    return roots.length > 0;
  }

  function preservedDoneDetails(
    board: ThreadBoardState,
  ): Pick<
    ThreadBoardState,
    'originThreadId' | 'lastBotFeedback' | 'botReview'
  > {
    const failedReview =
      board.botReview &&
      (board.botReview.phase === 'failed' ||
        (board.botReview.failedBotIds?.length ?? 0) > 0)
        ? {
            phase: 'failed' as const,
            pendingBotIds: [] as string[],
            feedbackBotIds: [...board.botReview.feedbackBotIds],
            ...(board.botReview.failedBotIds?.length && {
              failedBotIds: [...board.botReview.failedBotIds],
            }),
          }
        : undefined;

    return {
      ...(board.originThreadId && {originThreadId: board.originThreadId}),
      ...(board.lastBotFeedback && {lastBotFeedback: board.lastBotFeedback}),
      ...(failedReview && {botReview: failedReview}),
    };
  }

  const inFlightBoardSends = new Map<string, Promise<SendToBoardResult>>();

  async function sendToBoard(
    input: SendToBoardInput,
    opts?: {
      enforceBotReview?: boolean;
      allowWorktreeCreation?: boolean;
      expectedPlacement?: 'local' | 'cloud';
    },
  ): Promise<SendToBoardResult> {
    if ('threadId' in input) {
      const key = `${input.threadId}::${input.stageId ?? ''}::${Boolean(opts?.enforceBotReview)}::${opts?.allowWorktreeCreation ?? ''}::${opts?.expectedPlacement ?? ''}`;
      const inflight = inFlightBoardSends.get(key);
      if (inflight) return inflight;

      const pending = sendToBoardInner(input, opts).finally(() => {
        if (inFlightBoardSends.get(key) === pending) {
          inFlightBoardSends.delete(key);
        }
      });

      inFlightBoardSends.set(key, pending);

      return pending;
    }

    return sendToBoardInner(input, opts);
  }

  async function sendToBoardInner(
    input: SendToBoardInput,
    opts?: {
      enforceBotReview?: boolean;
      allowWorktreeCreation?: boolean;
      expectedPlacement?: 'local' | 'cloud';
    },
  ): Promise<SendToBoardResult> {
    requireBoardEnabled();

    if ('threadId' in input) {
      const thread = requireThread(input.threadId);

      if (thread.archivedAt) {
        throw new Error('Archived threads cannot be sent to the board.');
      }

      if (thread.reviewOf) {
        throw new Error('Review threads cannot be sent to the board.');
      }

      if (thread.privateTo) {
        throw new Error('Private threads cannot be sent to the board.');
      }

      if (ctx.bots?.ofThread(thread.id)) {
        throw new Error('Bot threads cannot be sent to the board.');
      }

      const project = requireProject(thread.workspaceId);

      if (ctx.bots?.ofWorkspace(project.id)) {
        throw new Error('Bot workspaces cannot use the board.');
      }

      const stages = workspaceBoardStages(project.board);
      const stage = resolveStage(stages, input.stageId);
      const initialStagePrompt = stage.prompt;

      // If already on the board, delegate to moveBoardCard so leave/enter events stay consistent.
      if (thread.board) {
        const worktree = thread.worktreeId
          ? project.worktrees?.find(w => w.id === thread.worktreeId)
          : undefined;

        const branch = branchOfWorktree(worktree);

        if (thread.board.stageId === stage.id) {
          return {
            threadId: thread.id,
            worktreeId: thread.worktreeId,
            stageId: stage.id,
            branch,
          };
        }

        const moved = await moveBoardCard(
          {
            threadId: thread.id,
            toStageId: stage.id,
            force: !opts?.enforceBotReview,
          },
          {enforceBotReview: opts?.enforceBotReview},
        );

        return {
          threadId: moved.threadId,
          worktreeId: thread.worktreeId,
          stageId: moved.stageId,
          branch,
        };
      }

      const placement = ctx.effectivePlacement(thread.placement);

      if (opts?.expectedPlacement && placement !== opts.expectedPlacement) {
        throw new Error(
          'Board placement changed since approval; fresh confirmation is required.',
        );
      }

      let worktreeId = thread.worktreeId;
      let worktree: StoredWorktree | undefined = worktreeId
        ? project.worktrees?.find(w => w.id === worktreeId)
        : undefined;

      let createdWorktree = false;

      let activeStages = stages;
      let activeStage = stage;
      let activeProject = project;

      if (worktree) {
        store.markWorktreeBoardManaged(project.id, worktree.id);
      } else {
        if (ctx.threads.running?.(thread.id)) {
          throw new Error(
            'Wait for this thread to finish its current turn before moving it into a board worktree.',
          );
        }

        const created = await createBoardWorktree(
          ctx,
          project,
          thread.title,
          placement,
          {allowCreation: opts?.allowWorktreeCreation},
        );

        if (created) {
          // Revalidate live thread, workspace, project, placement, stage (including prompt), and running state after setup.
          const unmakeCreated = async () => {
            try {
              await worktreeService(ctx).removeIfUnused(project.id, created.id);
            } catch {}
          };

          const liveThread = store.thread(thread.id);
          const liveProject = liveThread
            ? store.workspace(liveThread.workspaceId)
            : undefined;

          const liveStages = liveProject
            ? workspaceBoardStages(liveProject.board)
            : [];

          let liveStage: BoardStage | undefined;

          try {
            liveStage = liveProject
              ? resolveStage(liveStages, input.stageId)
              : undefined;
          } catch {
            liveStage = undefined;
          }

          if (
            !liveThread ||
            !liveProject ||
            !liveStage ||
            liveThread.workspaceId !== project.id ||
            liveThread.archivedAt ||
            liveThread.board ||
            liveThread.worktreeId ||
            ctx.effectivePlacement(liveThread.placement) !== placement ||
            ctx.threads.running?.(liveThread.id) ||
            liveStage.id !== stage.id ||
            liveStage.prompt !== initialStagePrompt
          ) {
            await unmakeCreated();
            throw new Error(
              'This thread or board stage changed while setting up its worktree. Try again.',
            );
          }

          activeProject = liveProject;
          activeStages = liveStages;
          activeStage = liveStage;
          createdWorktree = true;
          worktree = created;
          worktreeId = created.id;
          store.setThreadsWorktree([liveThread.id], created.id);
          ctx.threads.invalidate(liveThread.id);
        }
      }

      const nextState: ThreadBoardState = {
        stageId: activeStage.id,
        status: 'working',
        ...(createdWorktree &&
          input.originThreadId && {originThreadId: input.originThreadId}),
        updatedAt: Date.now(),
      };

      store.setThreadBoard(thread.id, nextState);
      ctx.broadcastWorkspace();

      const branch = branchOfWorktree(worktree);
      ctx.loopEvents.boardStageEntered({
        threadId: thread.id,
        stageId: activeStage.id,
        stageName: activeStage.name,
        branch,
      });

      const boardStateSnapshot = buildBoardStateSnapshot(
        ctx,
        activeProject.id,
        activeStages,
        activeStage.id,
        nextState.status,
      );

      const prompt = stageTurnMessage(activeStage, {
        hasStageBots:
          stageBotsFor(ctx, activeProject.id, activeStage.id).length > 0,
        boardState: boardStateSnapshot,
      });

      queueStagePrompt(ctx, thread.id, prompt, {
        kind: 'board',
        stageId: activeStage.id,
        stageName: activeStage.name,
        boardState: boardStateSnapshot,
      });

      return {threadId: thread.id, worktreeId, stageId: activeStage.id, branch};
    }

    // New item on the board: create a worktree + thread and kick off the first stage.
    const project = requireProject(input.workspaceId);

    if (ctx.bots?.ofWorkspace(project.id)) {
      throw new Error('Bot workspaces cannot use the board.');
    }

    const stages = workspaceBoardStages(project.board);
    const stage = resolveStage(stages, input.stageId);
    const initialStagePrompt = stage.prompt;
    const placement = resolveNewCardPlacement(project, input.placement);

    if (opts?.expectedPlacement && placement !== opts.expectedPlacement) {
      throw new Error(
        'Board placement changed since approval; fresh confirmation is required.',
      );
    }

    const worktree = await createBoardWorktree(
      ctx,
      project,
      input.title,
      placement,
      {allowCreation: opts?.allowWorktreeCreation},
    );

    // Revalidate project, placement, and stage (including prompt) after async worktree creation & setup.
    const liveProject = store.workspace(project.id);
    const liveStages = liveProject
      ? workspaceBoardStages(liveProject.board)
      : [];

    let liveStage: BoardStage | undefined;

    try {
      liveStage = liveProject
        ? resolveStage(liveStages, input.stageId)
        : undefined;
    } catch {
      liveStage = undefined;
    }

    if (
      !liveProject ||
      !liveStage ||
      liveStage.id !== stage.id ||
      liveStage.prompt !== initialStagePrompt ||
      resolveNewCardPlacement(liveProject, input.placement) !== placement
    ) {
      if (worktree) {
        try {
          await worktreeService(ctx).removeIfUnused(project.id, worktree.id);
        } catch {}
      }

      throw new Error(
        'The board project or stage changed while setting up the worktree. Try again.',
      );
    }

    const boardModel = liveProject.board?.model
      ? ctx.settings.model(liveProject.board.model)
      : undefined;

    const model = boardModel ?? ctx.settings.modelFor(null);
    const own = threadOwnSettings(ctx.settings, model?.id);
    const boardEffort =
      boardModel &&
      liveProject.board?.effort &&
      boardModel.reasoning?.levels?.includes(liveProject.board.effort)
        ? liveProject.board.effort
        : undefined;

    const boardState: ThreadBoardState = {
      stageId: liveStage.id,
      status: 'working',
      ...(input.originThreadId && {originThreadId: input.originThreadId}),
      updatedAt: Date.now(),
    };

    const matchedGroup = input.workspaceGroupId
      ? liveProject.groups?.find(g => g.id === input.workspaceGroupId)
      : undefined;

    if (worktree && matchedGroup) {
      store.moveWorktreesToGroup(liveProject.id, matchedGroup.id, [
        worktree.id,
      ]);
    }

    const thread = store.createThread(
      liveProject.id,
      input.title,
      model?.id,
      worktree?.id,
      placement,
      {
        ...own,
        ...(boardEffort && {effort: boardEffort}),
        ...(input.originThreadId && {startedBy: input.originThreadId}),
        ...(!worktree &&
          matchedGroup &&
          matchedGroup.id !== 'default' && {workspaceGroupId: matchedGroup.id}),
        board: boardState,
        source: 'board',
      },
    );

    ctx.broadcastWorkspace();

    const branch = branchOfWorktree(worktree ?? undefined);
    ctx.loopEvents.boardStageEntered({
      threadId: thread.id,
      stageId: liveStage.id,
      stageName: liveStage.name,
      branch,
    });

    const userPrompt = input.prompt?.trim()
      ? `${input.title}\n\n${input.prompt.trim()}`
      : input.title;

    const boardStateSnapshot = buildBoardStateSnapshot(
      ctx,
      liveProject.id,
      liveStages,
      liveStage.id,
      boardState.status,
    );

    const text = stageTurnMessage(liveStage, {
      userPrompt,
      hasStageBots: stageBotsFor(ctx, liveProject.id, liveStage.id).length > 0,
      boardState: boardStateSnapshot,
    });

    queueStagePrompt(
      ctx,
      thread.id,
      text,
      {
        kind: 'board',
        stageId: liveStage.id,
        stageName: liveStage.name,
        userPrompt,
        boardState: boardStateSnapshot,
      },
      true,
    );

    return {
      threadId: thread.id,
      worktreeId: worktree?.id ?? null,
      stageId: liveStage.id,
      branch,
    };
  }

  async function moveBoardCard(
    input: MoveBoardCardInput,
    opts?: {
      enforceBotReview?: boolean;
      allowWorktreeCreation?: boolean;
      expectedPlacement?: 'local' | 'cloud';
    },
  ): Promise<MoveBoardCardResult> {
    requireBoardEnabled();
    const thread = requireThread(input.threadId);

    if (thread.archivedAt) {
      throw new Error('Archived threads cannot be moved on the board.');
    }

    const project = requireProject(thread.workspaceId);
    const stages = workspaceBoardStages(project.board);
    const target = resolveStage(stages, input.toStageId);

    if (!thread.board) {
      const sent = await sendToBoard(
        {
          threadId: thread.id,
          stageId: target.id,
          ...(input.originThreadId && {originThreadId: input.originThreadId}),
        },
        {
          allowWorktreeCreation: opts?.allowWorktreeCreation,
          expectedPlacement: opts?.expectedPlacement,
        },
      );

      return {
        threadId: sent.threadId,
        stageId: sent.stageId,
        status: 'working',
      };
    }

    const currentIdx = stages.findIndex(s => s.id === thread.board!.stageId);
    const targetIdx = stages.findIndex(s => s.id === target.id);
    const currentStage = currentIdx >= 0 ? stages[currentIdx]! : stages[0]!;

    const isForwardOrFinalStage =
      targetIdx > currentIdx ||
      (targetIdx === currentIdx && currentIdx === stages.length - 1);

    if (opts?.enforceBotReview && isForwardOrFinalStage && !input.force) {
      const stageBots = stageBotsFor(ctx, project.id, currentStage.id);
      const reviewPhase = thread.board.botReview?.phase;

      if (
        stageBots.length > 0 &&
        reviewPhase !== 'checked' &&
        reviewPhase !== 'failed'
      ) {
        if (reviewPhase === 'waiting') {
          const activeBotIds = new Set(stageBots.map(b => b.id));
          const stillPending = thread.board.botReview!.pendingBotIds.filter(
            id => activeBotIds.has(id),
          );

          if (stillPending.length > 0) {
            throw new Error(
              `Stage bots are still checking in for "${currentStage.name}". Wait for them to finish before moving on.`,
            );
          }
        } else {
          throw new Error(
            `Stage bots have not checked in for "${currentStage.name}" yet. End your turn first so they can review your work before moving on.`,
          );
        }
      }
    }

    const originLink = thread.board.originThreadId
      ? {originThreadId: thread.board.originThreadId}
      : {};

    if (currentIdx >= 0 && targetIdx === currentIdx) {
      if (currentIdx === stages.length - 1 && thread.board.status !== 'done') {
        const done: ThreadBoardState = {
          stageId: currentStage.id,
          status: 'done',
          ...preservedDoneDetails(thread.board),
          updatedAt: Date.now(),
        };

        store.setThreadBoard(thread.id, done);
        ctx.broadcastWorkspace();

        return {
          threadId: thread.id,
          stageId: currentStage.id,
          status: 'done',
        };
      }

      throw new Error(`Thread is already in stage "${currentStage.name}".`);
    }

    const isForward = targetIdx > currentIdx;
    const isSendBack = targetIdx < currentIdx;

    if (isForward && currentStage.gate === 'you' && !input.force) {
      const waiting: ThreadBoardState = {
        ...thread.board,
        status: 'waiting',
        pendingStageId: target.id,
        updatedAt: Date.now(),
      };

      store.setThreadBoard(thread.id, waiting);
      ctx.broadcastWorkspace();

      return {
        threadId: thread.id,
        stageId: currentStage.id,
        status: 'waiting',
        pausedForGate: true,
        pendingStageId: target.id,
      };
    }

    const isLast = targetIdx === stages.length - 1;
    const nextStatus = isSendBack
      ? 'sent-back'
      : isLast && !target.prompt.trim()
        ? 'done'
        : 'working';

    const nextState: ThreadBoardState = {
      stageId: target.id,
      status: nextStatus,
      ...originLink,
      ...(isSendBack && input.reason ? {sentBackReason: input.reason} : {}),
      ...(isSendBack ? {sentBackFrom: currentStage.id} : {}),
      updatedAt: Date.now(),
    };

    store.setThreadBoard(thread.id, nextState);
    ctx.broadcastWorkspace();

    const worktree = thread.worktreeId
      ? project.worktrees?.find(w => w.id === thread.worktreeId)
      : undefined;

    const branch = branchOfWorktree(worktree);

    ctx.loopEvents.boardStageLeft({
      threadId: thread.id,
      stageId: currentStage.id,
      stageName: currentStage.name,
      toStageName: target.name,
      branch,
    });

    if (isSendBack) {
      ctx.loopEvents.boardSentBack({
        threadId: thread.id,
        stageId: target.id,
        stageName: target.name,
        fromStageName: currentStage.name,
        reason: input.reason,
        branch,
      });
    }

    ctx.loopEvents.boardStageEntered({
      threadId: thread.id,
      stageId: target.id,
      stageName: target.name,
      fromStageName: currentStage.name,
      branch,
    });

    const boardStateSnapshot = buildBoardStateSnapshot(
      ctx,
      project.id,
      stages,
      target.id,
      nextStatus,
    );

    const prompt = stageTurnMessage(target, {
      ...(isSendBack && {
        sentBackFrom: currentStage.name,
        reason: input.reason,
      }),
      hasStageBots: stageBotsFor(ctx, project.id, target.id).length > 0,
      boardState: boardStateSnapshot,
    });

    queueStagePrompt(ctx, thread.id, prompt, {
      kind: 'board',
      stageId: target.id,
      stageName: target.name,
      fromStageName: currentStage.name,
      ...(isSendBack && {sentBack: true}),
      ...(isSendBack && input.reason ? {reason: input.reason} : {}),
      boardState: boardStateSnapshot,
    });

    return {
      threadId: thread.id,
      stageId: target.id,
      status: nextStatus,
    };
  }

  async function approveBoardCard(
    input: ApproveBoardCardInput,
  ): Promise<MoveBoardCardResult> {
    requireBoardEnabled();
    const thread = requireThread(input.threadId);
    if (!thread.board) throw new Error('Thread is not on the board.');

    if (thread.board.status !== 'waiting') {
      throw new Error('Thread is not waiting for approval.');
    }

    const project = requireProject(thread.workspaceId);
    const stages = workspaceBoardStages(project.board);
    const currentIdx = stages.findIndex(s => s.id === thread.board!.stageId);
    const pendingValid =
      thread.board.pendingStageId &&
      stages.some(s => s.id === thread.board!.pendingStageId)
        ? thread.board.pendingStageId
        : undefined;

    const nextStageId =
      pendingValid ??
      stages[currentIdx >= 0 ? Math.min(currentIdx + 1, stages.length - 1) : 0]!
        .id;

    if (nextStageId === thread.board.stageId) {
      store.setThreadBoard(thread.id, {
        stageId: thread.board.stageId,
        status: 'done',
        ...preservedDoneDetails(thread.board),
        updatedAt: Date.now(),
      });

      ctx.broadcastWorkspace();

      return {
        threadId: thread.id,
        stageId: thread.board.stageId,
        status: 'done',
      };
    }

    return moveBoardCard({
      threadId: thread.id,
      toStageId: nextStageId,
      force: true,
    });
  }

  function removeFromBoard(input: RemoveFromBoardInput): void {
    requireBoardEnabled();
    const thread = requireThread(input.threadId);
    if (!thread.board) return;
    store.setThreadBoard(thread.id, undefined);
    ctx.broadcastWorkspace();
  }

  function updateBoardConfig(input: UpdateBoardConfigInput): void {
    requireBoardEnabled();
    const project = requireProject(input.workspaceId);
    const seen = new Set<string>();

    for (const s of input.board.stages) {
      const key = s.id.trim().toLowerCase();

      if (seen.has(key)) {
        throw new Error(`Duplicate board stage ID "${s.id}".`);
      }

      seen.add(key);
    }

    const nextBoard: WorkspaceBoard = {
      ...input.board,
      ...(input.board.model === undefined &&
        project.board?.model && {model: project.board.model}),
      ...(input.board.effort === undefined &&
        project.board?.effort && {effort: project.board.effort}),
    };

    store.updateBoard(input.workspaceId, nextBoard);

    if (input.applyModelToBots && ctx.bots && nextBoard.model) {
      const targetModel = ctx.settings.model(nextBoard.model);
      const targetEffort =
        targetModel &&
        nextBoard.effort &&
        targetModel.reasoning?.levels?.includes(nextBoard.effort)
          ? nextBoard.effort
          : undefined;

      for (const bot of ctx.bots.all()) {
        const isWorkspaceBoardBot = (bot.triggers ?? []).some(t => {
          if (t.when.source !== 'loop' || !t.when.event.startsWith('board.')) {
            return false;
          }

          const matched = t.when.match?.workspace ?? t.when.match?.project;

          return Boolean(matched?.includes(input.workspaceId));
        });

        if (!isWorkspaceBoardBot) continue;

        ctx.bots.save(bot.id, botToInput(bot, {model: nextBoard.model}));

        if (targetEffort) {
          store.updateThread(bot.threadId, {effort: targetEffort});
        }
      }
    }

    // Reconcile any cards pointing at stages that were removed.
    const validIds = new Set(input.board.stages.map(s => s.id));
    const fallbackStageId = input.board.stages[0]!.id;

    for (const t of store.threads ?? []) {
      if (t.workspaceId !== input.workspaceId || !t.board) continue;
      const stageMissing = !validIds.has(t.board.stageId);
      const pendingMissing = Boolean(
        t.board.pendingStageId && !validIds.has(t.board.pendingStageId),
      );

      if (!stageMissing && !pendingMissing) continue;

      const nextStageId = stageMissing ? fallbackStageId : t.board.stageId;
      const nextStatus =
        t.board.status === 'waiting' && (stageMissing || pendingMissing)
          ? 'working'
          : t.board.status;

      store.setThreadBoard(t.id, {
        ...t.board,
        stageId: nextStageId,
        status: nextStatus,
        ...(pendingMissing || stageMissing ? {pendingStageId: undefined} : {}),
        updatedAt: Date.now(),
      });
    }

    ctx.broadcastWorkspace();
  }

  function enableBoard(input: EnableBoardInput): EnableBoardResult {
    requireBoardEnabled();
    const project = requireProject(input.workspaceId);

    if (ctx.bots?.ofWorkspace(project.id)) {
      throw new Error('Bot workspaces cannot use the board.');
    }

    const defaultModel = ctx.settings.modelFor(null);
    const recommendedModel =
      defaultModel && isRecommendedBoardModel(defaultModel)
        ? defaultModel
        : ctx.settings.models.find(isRecommendedBoardModel);

    const usedRecommendedModel = Boolean(recommendedModel);
    const chosenModel = recommendedModel ?? defaultModel;
    const chosenEffort = usedRecommendedModel
      ? recommendedModel?.reasoning?.levels?.includes(RECOMMENDED_BOARD_EFFORT)
        ? RECOMMENDED_BOARD_EFFORT
        : (recommendedModel?.effort ?? undefined)
      : threadOwnSettings(ctx.settings, chosenModel?.id).effort;

    const existingPrompts = new Map(
      (project.board?.stages ?? []).map(s => [s.id, s.prompt]),
    );

    const board: WorkspaceBoard = {
      stages: DEFAULT_BOARD_STAGES.map(stage => ({
        ...stage,
        prompt: existingPrompts.get(stage.id) ?? stage.prompt,
      })),
      ...(usedRecommendedModel && chosenModel && {model: chosenModel.id}),
      ...(usedRecommendedModel && chosenEffort && {effort: chosenEffort}),
    };

    store.updateBoard(project.id, board);

    const createdBotIds: string[] = [];

    if (ctx.bots) {
      const existingBots = ctx.bots.all();
      const takenNames = new Set(existingBots.map(b => b.name.toLowerCase()));
      const folders = project.sources
        .filter(s => s.kind === 'folder')
        .map(s => s.path);

      for (const preset of DEFAULT_BOARD_BOTS) {
        const finishedProbe: TriggerEvent = {
          source: 'loop',
          type: 'board.stage.finished',
          at: 0,
          fields: {stage: preset.stageId, project: project.id},
          summary: '',
          details: [],
        };

        const enteredProbe: TriggerEvent = {
          ...finishedProbe,
          type: 'board.stage.entered',
        };

        const alreadyListening = existingBots.some(bot =>
          (bot.triggers ?? []).some(
            t =>
              t.enabled &&
              (triggerMatches(t.when, finishedProbe) ||
                triggerMatches(t.when, enteredProbe)),
          ),
        );

        if (alreadyListening) continue;

        const reusable = findReusablePresetBot(existingBots, preset);

        if (reusable) {
          const nextTriggers = (reusable.triggers ?? []).map(t => {
            const matched =
              t.when.source === 'loop'
                ? (t.when.match?.workspace ?? t.when.match?.project)
                : undefined;

            if (
              !t.enabled ||
              t.when.source !== 'loop' ||
              t.when.event !== 'board.stage.finished' ||
              !t.when.match?.stage?.includes(preset.stageId) ||
              !matched?.length
            ) {
              return {
                id: t.id,
                when: t.when,
                prompt: t.prompt,
                enabled: t.enabled,
                ...(t.gather !== undefined && {gather: t.gather}),
              };
            }

            const {project: _legacyProject, ...restMatch} = t.when.match;

            return {
              id: t.id,
              when: {
                ...t.when,
                match: {
                  ...restMatch,
                  workspace: [...new Set([...matched, project.id])],
                },
              },
              prompt: t.prompt,
              enabled: t.enabled,
              ...(t.gather !== undefined && {gather: t.gather}),
            };
          });

          const mergedFolders = [
            ...new Set([...(reusable.folders ?? []), ...folders]),
          ].slice(0, MAX_BOT_FOLDERS);

          ctx.bots.save(
            reusable.id,
            botToInput(reusable, {
              triggers: nextTriggers,
              ...(mergedFolders.length > 0 && {folders: mergedFolders}),
            }),
          );

          continue;
        }

        const botName = uniqueBoardBotName(
          preset.name,
          project.name,
          takenNames,
        );

        const created = ctx.bots.save(null, {
          name: botName,
          job: preset.job,
          face: preset.face,
          shape: preset.shape,
          mcpServers: [],
          ...(folders.length > 0 && {folders}),
          policy: ctx.settings.policy,
          ...(chosenModel && {model: chosenModel.id}),
          routines: [],
          triggers: [
            {
              when: {
                source: 'loop',
                event: 'board.stage.finished',
                match: {
                  workspace: [project.id],
                  stage: [preset.stageId],
                },
              },
              prompt: preset.triggerPrompt,
              enabled: true,
            },
          ],
        });

        if (chosenEffort) {
          store.updateThread(created.threadId, {effort: chosenEffort});
        }

        createdBotIds.push(created.id);
      }
    }

    ctx.broadcastWorkspace();

    return {
      board,
      createdBotIds,
      usedRecommendedModel,
      modelId: chosenModel?.id ?? null,
      effort: chosenEffort ?? null,
    };
  }

  function deleteBoard(input: DeleteBoardInput): DeleteBoardResult {
    requireBoardEnabled();
    const project = requireProject(input.workspaceId);

    store.updateBoard(project.id, undefined);

    const removedThreadIds: string[] = [];

    for (const t of store.threads ?? []) {
      if (t.workspaceId !== project.id || !t.board) continue;
      store.setThreadBoard(t.id, undefined);
      removedThreadIds.push(t.id);
    }

    const deletedBotIds: string[] = [];

    if (ctx.bots) {
      const projectFolders = new Set(
        project.sources.filter(s => s.kind === 'folder').map(s => s.path),
      );

      for (const bot of ctx.bots.all()) {
        const triggers = bot.triggers ?? [];
        const isBoardOnlyForProject =
          bot.routines.length === 0 &&
          triggers.length > 0 &&
          triggers.every(t => {
            if (
              t.when.source !== 'loop' ||
              !t.when.event.startsWith('board.')
            ) {
              return false;
            }

            const matched = t.when.match?.workspace ?? t.when.match?.project;

            return matched?.length === 1 && matched[0] === project.id;
          });

        if (isBoardOnlyForProject) {
          deletedBotIds.push(bot.id);
          continue;
        }

        const hasSharedProjectTrigger = triggers.some(t => {
          if (t.when.source !== 'loop' || !t.when.event.startsWith('board.')) {
            return false;
          }

          const matched = t.when.match?.workspace ?? t.when.match?.project;

          return (
            (matched?.length ?? 0) > 1 && Boolean(matched?.includes(project.id))
          );
        });

        if (!hasSharedProjectTrigger) continue;

        const nextTriggers = triggers.map(t => {
          const matched =
            t.when.source === 'loop'
              ? (t.when.match?.workspace ?? t.when.match?.project)
              : undefined;

          if (
            t.when.source !== 'loop' ||
            !t.when.event.startsWith('board.') ||
            (matched?.length ?? 0) <= 1 ||
            !matched?.includes(project.id)
          ) {
            return {
              id: t.id,
              when: t.when,
              prompt: t.prompt,
              enabled: t.enabled,
              ...(t.gather !== undefined && {gather: t.gather}),
            };
          }

          const {project: _legacyProject, ...restMatch} = t.when.match ?? {};

          return {
            id: t.id,
            when: {
              ...t.when,
              match: {
                ...restMatch,
                workspace: matched!.filter(id => id !== project.id),
              },
            },
            prompt: t.prompt,
            enabled: t.enabled,
            ...(t.gather !== undefined && {gather: t.gather}),
          };
        });

        const remainingFolders = new Set<string>();

        for (const t of nextTriggers) {
          if (t.when.source !== 'loop') continue;

          for (const pid of t.when.match?.workspace ??
            t.when.match?.project ??
            []) {
            const p = store.workspace(pid);
            if (!p) continue;

            for (const s of p.sources) {
              if (s.kind === 'folder') remainingFolders.add(s.path);
            }
          }
        }

        const nextFolders = bot.folders?.filter(
          f => !projectFolders.has(f) || remainingFolders.has(f),
        );

        ctx.bots.save(
          bot.id,
          botToInput(bot, {
            triggers: nextTriggers,
            folders: nextFolders?.length ? nextFolders : undefined,
          }),
        );
      }

      for (const botId of deletedBotIds) {
        ctx.bots.delete(botId);
      }
    }

    ctx.broadcastWorkspace();

    return {removedThreadIds, deletedBotIds};
  }

  /**
   * Coordinates stage bot check-ins when turns finish (or when a stage bot turn is stopped):
   * - When a board card completes its first turn in a stage with bots, marks the card as waiting
   *   on those bots and emits `board.stage.finished` once.
   * - When a stage bot finishes or stops, checks it off on any waiting card (recording non-completed
   *   bots in `failedBotIds`). Once no bots remain pending, either prompts the card with any held
   *   feedback (reporting failures without auto-advancing when any bot failed) or hands control back
   *   to move on.
   * - When a card completes a post-review turn in a gated stage without moving, pauses it at the gate.
   */
  async function onTurnFinished(threadId: string): Promise<void> {
    if (!ctx.settings.featureFlag('board')) return;
    const turnStatus = ctx.threads.lastTurnStatus(threadId);

    const bot = ctx.bots?.ofThread(threadId);

    if (bot) {
      const reviewedIds = reviewedCardIdsFromLastTurn(ctx, threadId);
      if (reviewedIds.size === 0) return;

      const botCompleted = turnStatus === 'completed';

      const waitingCards = store.threads.filter(
        t =>
          !t.archivedAt &&
          reviewedIds.has(t.id) &&
          t.board?.botReview?.phase === 'waiting' &&
          t.board.botReview.pendingBotIds.includes(bot.id),
      );

      for (const card of waitingCards) {
        const board = card.board!;
        const review = board.botReview!;
        const activeBotIds = new Set(
          stageBotsFor(ctx, card.workspaceId, board.stageId).map(b => b.id),
        );

        const remaining = review.pendingBotIds.filter(
          id => id !== bot.id && activeBotIds.has(id),
        );

        const queuedFromBot =
          botCompleted &&
          ctx.queue
            .list(card.id)
            .some(
              m =>
                m.botQueue &&
                m.intent?.kind === 'task' &&
                m.intent.fromId === bot.id,
            );

        const feedbackBotIds =
          queuedFromBot && !review.feedbackBotIds.includes(bot.id)
            ? [...review.feedbackBotIds, bot.id]
            : review.feedbackBotIds;

        const existingFailed = review.failedBotIds ?? [];
        const failedBotIds =
          !botCompleted && !existingFailed.includes(bot.id)
            ? [...existingFailed, bot.id]
            : existingFailed;

        if (remaining.length > 0) {
          store.setThreadBoard(card.id, {
            ...board,
            botReview: {
              phase: 'waiting',
              pendingBotIds: remaining,
              feedbackBotIds,
              ...(failedBotIds.length > 0 && {failedBotIds}),
            },
            updatedAt: Date.now(),
          });

          ctx.broadcastWorkspace();
          continue;
        }

        const reviewFailed = failedBotIds.length > 0;

        store.setThreadBoard(card.id, {
          ...board,
          botReview: {
            phase: reviewFailed ? 'failed' : 'checked',
            pendingBotIds: [],
            feedbackBotIds,
            ...(reviewFailed && {failedBotIds}),
          },
          updatedAt: Date.now(),
        });

        ctx.broadcastWorkspace();

        if (reviewFailed) {
          const heldFeedback =
            ctx.queue.takeBotMessages?.(card.id, activeBotIds) ?? [];

          if (heldFeedback.length > 0) {
            const project = store.workspace(card.workspaceId);
            if (!project) continue;
            const stages = workspaceBoardStages(project.board);
            const curIdx = stages.findIndex(s => s.id === board.stageId);
            if (curIdx < 0) continue;
            const currentStage = stages[curIdx]!;
            const failedNames = failedBotIds.map(
              id => ctx.bots?.all().find(b => b.id === id)?.name ?? id,
            );

            const boardStateSnapshot = buildBoardStateSnapshot(
              ctx,
              card.workspaceId,
              stages,
              currentStage.id,
              'bot review failed',
            );

            const parts: string[] = [
              `[Board: stage bot review finished with failures for ${currentStage.name}]`,
              `Failed or stopped stage bots: ${failedNames.join(', ')}.`,
              formatBoardStateBlock(boardStateSnapshot),
            ];

            for (const msg of heldFeedback) {
              const fromName =
                msg.intent?.kind === 'task' ? msg.intent.fromName : 'Stage bot';

              parts.push(`[Feedback from ${fromName}]\n${msg.text.trim()}`);
            }

            parts.push(
              `Address any relevant feedback from the bots that completed, then decide whether to retry or move on from ${currentStage.name} without auto-advancing.`,
            );

            queueStagePrompt(ctx, card.id, parts.join('\n\n'), {
              kind: 'board',
              stageId: currentStage.id,
              stageName: currentStage.name,
              checkInFailed: true,
              boardState: boardStateSnapshot,
            });
          }

          continue;
        }

        const project = store.workspace(card.workspaceId);
        if (!project) continue;
        const stages = workspaceBoardStages(project.board);
        const curIdx = stages.findIndex(s => s.id === board.stageId);
        if (curIdx < 0) continue;
        const currentStage = stages[curIdx]!;
        const nextStage = stages[curIdx + 1];

        const nextStep = nextStage
          ? currentStage.gate === 'you'
            ? `call werk_board (action: "move") to request approval to advance to ${nextStage.name} and end your turn immediately`
            : `call werk_board (action: "move") to advance to ${nextStage.name} and end your turn immediately so the ${nextStage.name} turn can start`
          : `call werk_board (action: "move") to mark ${currentStage.name} done`;

        const heldFeedback =
          ctx.queue.takeBotMessages?.(card.id, activeBotIds) ?? [];

        const boardStateSnapshot = buildBoardStateSnapshot(
          ctx,
          card.workspaceId,
          stages,
          currentStage.id,
          'bots checked in',
        );

        const parts: string[] = [
          `[Board: all stage bots have checked in for ${currentStage.name}]`,
          formatBoardStateBlock(boardStateSnapshot),
        ];

        if (heldFeedback.length > 0) {
          for (const msg of heldFeedback) {
            const fromName =
              msg.intent?.kind === 'task' ? msg.intent.fromName : 'Stage bot';

            parts.push(`[Feedback from ${fromName}]\n${msg.text.trim()}`);
          }

          parts.push(
            `Stay within the scope of ${currentStage.name} while addressing relevant feedback (or skipping what is not), then ${nextStep}.`,
          );
        } else if (feedbackBotIds.length > 0) {
          parts.push(
            `Review the bot feedback above, stay within the scope of ${currentStage.name} while addressing what is relevant (or skipping what is not), and then ${nextStep}.`,
          );
        } else {
          parts.push(
            `No stage bots raised any gaps for ${currentStage.name}. ${nextStep.charAt(0).toUpperCase() + nextStep.slice(1)}.`,
          );
        }

        queueStagePrompt(ctx, card.id, parts.join('\n\n'), {
          kind: 'board',
          stageId: currentStage.id,
          stageName: currentStage.name,
          checkIn: true,
          boardState: boardStateSnapshot,
        });
      }

      return;
    }

    if (turnStatus !== 'completed') return;

    const thread = store.thread(threadId);

    if (!thread?.board || thread.archivedAt || thread.board.status === 'done') {
      return;
    }

    // Do not start stage bot review or pause at a stage gate while a non-bot message (such as a "[Board: moved to ...]"
    // entry prompt queued during this turn) is still waiting. The thread itself still counts as running here: the
    // session reports the end of a turn just before it stops.
    if (ctx.queue.list(threadId).some(m => !m.botQueue)) return;

    if (thread.board.botReview) {
      if (
        thread.board.botReview.phase === 'checked' &&
        (thread.board.status === 'working' ||
          thread.board.status === 'sent-back')
      ) {
        const project = store.workspace(thread.workspaceId);
        const stages = workspaceBoardStages(project?.board);
        const curIdx = stages.findIndex(s => s.id === thread.board!.stageId);
        const currentStage = curIdx >= 0 ? stages[curIdx] : undefined;
        const nextStage = curIdx >= 0 ? stages[curIdx + 1] : undefined;

        if (currentStage?.gate === 'you' && nextStage) {
          store.setThreadBoard(threadId, {
            ...thread.board,
            status: 'waiting',
            pendingStageId: nextStage.id,
            updatedAt: Date.now(),
          });

          ctx.broadcastWorkspace();
        }
      }

      return;
    }

    const stageBots = stageBotsFor(
      ctx,
      thread.workspaceId,
      thread.board.stageId,
    );

    if (stageBots.length === 0) return;

    store.setThreadBoard(threadId, {
      ...thread.board,
      botReview: {
        phase: 'waiting',
        pendingBotIds: stageBots.map(b => b.id),
        feedbackBotIds: [],
      },
    });

    ctx.broadcastWorkspace();
    ctx.loopEvents.boardStageFinished(threadId);
  }

  return {
    sendToBoard,
    moveBoardCard,
    approveBoardCard,
    removeFromBoard,
    updateBoardConfig,
    enableBoard,
    deleteBoard,
    onTurnFinished,
    resolveNewCardPlacement,
    willCreateWorktree,
  };
}
