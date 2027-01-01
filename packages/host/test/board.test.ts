import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {threadAppTool, worktreeAppTool} from '@n8n-werk/core';
import {
  DEFAULT_BOARD_BOTS,
  DEFAULT_BOARD_STAGES,
  WorkspaceBoard,
  workspaceBoardStages,
} from '@n8n-werk/protocol/host-api/board';
import {BotInput} from '@n8n-werk/protocol/host-api/bots';
import {
  type TriggerEvent,
  triggerMatches,
} from '@n8n-werk/protocol/host-api/triggers';

import type {AppContext} from '../src/app-context.ts';
import {boardService} from '../src/board/board-service.ts';
import {boardToolProvider} from '../src/board/board-tool.ts';
import {botSettingsTools} from '../src/bots/bot-settings-tool.ts';
import {LoopTriggerSource} from '../src/triggers/loop-source.ts';

function makeFakeContext(opts?: {
  boardEnabled?: boolean;
  models?: {
    id: string;
    modelId?: string;
    name?: string;
    contextWindow: number;
    effort?: string;
    reasoning?: {levels: string[]};
  }[];
  defaultModelId?: string;
}) {
  const boardEnabled = opts?.boardEnabled ?? true;
  const models = opts?.models ?? [
    {
      id: 'model-1',
      name: 'Default Model',
      contextWindow: 128_000,
      effort: 'high',
    },
  ];

  const defaultModel =
    models.find(m => m.id === opts?.defaultModelId) ?? models[0]!;

  const savedBots: any[] = [];
  const projects = new Map<string, any>([
    [
      'p1',
      {
        id: 'p1',
        name: 'Relay',
        sources: [],
        worktrees: [],
        createdAt: 1000,
      },
    ],
  ]);

  const threads = new Map<string, any>();
  const queued: {threadId: string; text: string; intent?: unknown}[] = [];
  const pendingByThread = new Map<string, any[]>();
  const emitted: TriggerEvent[] = [];
  let nextId = 1;
  let nextBotId = 1;

  const loopEvents = new LoopTriggerSource({
    thread: id => {
      const t = threads.get(id);
      if (!t) return undefined;

      return {
        id: t.id,
        title: t.title,
        workspaceId: t.workspaceId,
        board: t.board,
      };
    },
    workspaceName: id => projects.get(id)?.name,
    ofBot: () => false,
    events: () => [
      {type: 'turn.started', text: 'work'} as any,
      {type: 'turn.finished', status: 'completed'} as any,
    ],
  });

  loopEvents.start(e => emitted.push(e));

  const runningIds = new Set<string>();
  const botThreadIds = new Set<string>();
  const cachedEventsByThread = new Map<string, any[]>();

  const ctx = {
    store: {
      get workspaces() {
        return [...projects.values()];
      },
      get threads() {
        return [...threads.values()];
      },
      workspace: (id: string) => projects.get(id),
      thread: (id: string) => threads.get(id),
      createThread: (
        workspaceId: string,
        title: string,
        modelId: string | undefined,
        worktreeId: string | undefined,
        placement: string,
        extra: any,
      ) => {
        const id = `t${nextId++}`;
        const t = {
          id,
          workspaceId,
          title,
          modelId,
          effort: extra?.effort,
          worktreeId: worktreeId ?? null,
          placement,
          startedBy: extra?.startedBy,
          board: extra?.board,
          updatedAt: Date.now(),
        };

        threads.set(id, t);

        return t;
      },
      updateThread: (threadId: string, patch: Record<string, unknown>) => {
        const t = threads.get(threadId);
        if (t) Object.assign(t, patch);
      },
      setThreadBoard: (threadId: string, board: any) => {
        const t = threads.get(threadId);
        if (t) t.board = board;
      },
      updateBoard: (workspaceId: string, board: any) => {
        const p = projects.get(workspaceId);
        if (!p) return;
        if (board) p.board = board;
        else delete p.board;
      },
      markWorktreeBoardManaged: () => {},
      setThreadsWorktree: (ids: readonly string[], wtId: string) => {
        for (const id of ids) {
          const t = threads.get(id);
          if (t) t.worktreeId = wtId;
        }
      },
      addWorktree: (workspaceId: string, wt: any) => {
        const p = projects.get(workspaceId);

        if (p) {
          p.worktrees = [...(p.worktrees ?? []), wt];
        }
      },
    },
    settings: {
      models,
      defaultModel: () => defaultModel,
      modelFor: (id?: string | null) =>
        (id ? models.find(m => m.id === id) : undefined) ?? defaultModel,
      model: (id?: string | null) =>
        id ? models.find(m => m.id === id) : undefined,
      policy: 'default',
      network: true,
      defaultApprovalPolicy: 'suggest',
      defaultInternetAccess: true,
      worktreeCopy: [],
      featureFlag: (id: string) => (id === 'board' ? boardEnabled : false),
    },
    effectivePlacement: () => 'local',
    placements: () => ['local'],
    broadcastWorkspace: () => {},
    loopEvents,
    queue: {
      add: (threadId: string, msg: {text: string; intent?: unknown}) => {
        queued.push({threadId, text: msg.text, intent: msg.intent});

        if (runningIds.has(threadId)) {
          const list = pendingByThread.get(threadId) ?? [];
          list.push({...msg, id: `q-${queued.length}`, steering: false});
          pendingByThread.set(threadId, list);
        }
      },
      list: (threadId: string) => pendingByThread.get(threadId) ?? [],
      takeBotMessages: (threadId: string, fromBotIds?: ReadonlySet<string>) => {
        const list = pendingByThread.get(threadId) ?? [];
        const taken: any[] = [];
        const kept: any[] = [];

        for (const msg of list) {
          const matchesBot =
            !fromBotIds ||
            (msg.intent?.kind === 'task' && fromBotIds.has(msg.intent.fromId));

          if (msg.botQueue && matchesBot) taken.push(msg);
          else kept.push(msg);
        }

        pendingByThread.set(threadId, kept);

        return taken;
      },
    },
    threads: {
      lastTurnStatus: () => 'completed',
      cachedEvents: (id: string) => cachedEventsByThread.get(id) ?? [],
      invalidate: () => {},
      running: (id: string) => runningIds.has(id),
    },
    git: {
      serialize: async (_id: string, fn: () => Promise<any>) => fn(),
    },
    gitLocks: {
      exclusive: async (_key: string, _ids: unknown, fn: () => Promise<any>) =>
        fn(),
    },
    env: {worktreesDir: '/tmp'},
    bots: {
      ofWorkspace: (id: string) =>
        id === 'bot-proj'
          ? {id: 'b1'}
          : savedBots.find(b => b.workspaceId === id),
      ofThread: (id: string) =>
        botThreadIds.has(id)
          ? {id: 'b1'}
          : savedBots.find(b => b.threadId === id),
      all: () => savedBots,
      delete: (id: string) => {
        const idx = savedBots.findIndex(b => b.id === id);
        if (idx >= 0) savedBots.splice(idx, 1);
      },
      save: (id: string | null, input: any) => {
        if (id) {
          const idx = savedBots.findIndex(b => b.id === id);
          if (idx < 0) throw new Error('Bot not found');
          const old = savedBots[idx]!;
          // Mirror real Bots.save(): rebuild StoredBot from input's fields so omitted fields are not silently preserved.
          const updated = {
            ...input,
            id: old.id,
            workspaceId: old.workspaceId,
            threadId: old.threadId,
            createdAt: old.createdAt,
            updatedAt: Date.now(),
          };

          savedBots[idx] = updated;
          const botThread = threads.get(old.threadId);
          if (botThread && input.model) botThread.modelId = input.model;

          return updated;
        }

        const newId = `bot-${nextBotId++}`;
        const threadId = `bt-${newId}`;
        threads.set(threadId, {
          id: threadId,
          workspaceId: `bp-${newId}`,
          title: input.name,
          modelId: input.model,
          effort: undefined,
        });

        const created = {
          ...input,
          id: newId,
          workspaceId: `bp-${newId}`,
          threadId,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };

        savedBots.push(created);

        return created;
      },
    },
  } as unknown as AppContext;

  return {
    ctx,
    projects,
    threads,
    queued,
    pendingByThread,
    emitted,
    runningIds,
    botThreadIds,
    savedBots,
    cachedEventsByThread,
  };
}

test('board trigger matching filters by stage and project', () => {
  const ev: TriggerEvent = {
    source: 'loop',
    type: 'board.stage.entered',
    at: 1000,
    fields: {project: 'p1', stage: 'review'},
    summary: '"Add HMAC" entered Review',
    details: [],
    threadId: 't1',
  };

  assert.equal(
    triggerMatches(
      {
        source: 'loop',
        event: 'board.stage.entered',
        match: {stage: ['review']},
      },
      ev,
    ),
    true,
  );

  assert.equal(
    triggerMatches(
      {source: 'loop', event: 'board.stage.entered', match: {stage: ['build']}},
      ev,
    ),
    false,
  );

  assert.equal(
    triggerMatches(
      {
        source: 'loop',
        event: 'board.stage.entered',
        match: {project: ['p1'], stage: ['review']},
      },
      ev,
    ),
    true,
  );
});

test('boardService end-to-end: send, move, gate pause, approve, send back, and events', async () => {
  const {ctx, threads, queued, emitted} = makeFakeContext();
  const svc = boardService(ctx);

  // 1. Send a new task to the board (starts in Prepare)
  const sent = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Add webhook signatures',
  });

  assert.equal(sent.stageId, 'prepare');
  assert.equal(threads.get(sent.threadId)?.board?.stageId, 'prepare');
  assert.equal(threads.get(sent.threadId)?.board?.status, 'working');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]!.type, 'board.stage.entered');
  assert.equal(emitted[0]!.fields.stage, 'prepare');
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0]!.intent, {
    kind: 'board',
    stageId: 'prepare',
    stageName: 'Prepare',
    userPrompt: 'Add webhook signatures',
    boardState: {
      currentStageId: 'prepare',
      status: 'working',
      stages: [
        {id: 'prepare', name: 'Prepare', bots: []},
        {id: 'build', name: 'Build', bots: []},
        {id: 'proof', name: 'Proof', bots: []},
        {id: 'prepare-pr', name: 'Prepare PR', bots: []},
      ],
    },
  });

  // 2. Move Prepare -> Build (Prepare has gate: 'auto', so moves immediately)
  const movedBuild = await svc.moveBoardCard({
    threadId: sent.threadId,
    toStageId: 'build',
  });

  assert.equal(movedBuild.pausedForGate, undefined);
  assert.equal(movedBuild.stageId, 'build');
  assert.equal(movedBuild.status, 'working');
  assert.equal(
    emitted.some(
      e => e.type === 'board.stage.left' && e.fields.stage === 'prepare',
    ),
    true,
  );

  assert.equal(
    emitted.some(
      e => e.type === 'board.stage.entered' && e.fields.stage === 'build',
    ),
    true,
  );

  // 3. Move Build -> Proof (Build is auto, so moves to Proof)
  const movedProof = await svc.moveBoardCard({
    threadId: sent.threadId,
    toStageId: 'proof',
  });

  assert.equal(movedProof.pausedForGate, undefined);
  assert.equal(movedProof.stageId, 'proof');

  // 4. Move Proof -> Prepare PR pauses at Proof's approval gate
  const pausedForPr = await svc.moveBoardCard({
    threadId: sent.threadId,
    toStageId: 'prepare-pr',
  });

  assert.equal(pausedForPr.pausedForGate, true);
  assert.equal(pausedForPr.stageId, 'proof');
  assert.equal(pausedForPr.status, 'waiting');
  assert.equal(pausedForPr.pendingStageId, 'prepare-pr');

  // 5. User approves -> moves to Prepare PR, then completing Prepare PR marks done
  const approvedPr = await svc.approveBoardCard({threadId: sent.threadId});
  assert.equal(approvedPr.stageId, 'prepare-pr');
  assert.equal(approvedPr.status, 'working');

  const completed = await svc.moveBoardCard({
    threadId: sent.threadId,
    toStageId: 'prepare-pr',
  });

  assert.equal(completed.pausedForGate, undefined);
  assert.equal(completed.stageId, 'prepare-pr');
  assert.equal(completed.status, 'done');
  assert.equal(threads.get(sent.threadId)?.board?.status, 'done');

  // 6. Send card back to Build with a reason
  const sentBack = await svc.moveBoardCard({
    threadId: sent.threadId,
    toStageId: 'build',
    reason: 'Missing constant-time signature check',
    force: true,
  });

  assert.equal(sentBack.pausedForGate, undefined);
  assert.equal(sentBack.stageId, 'build');
  assert.equal(sentBack.status, 'sent-back');
  assert.equal(
    threads.get(sent.threadId)?.board?.sentBackReason,
    'Missing constant-time signature check',
  );

  const backEvent = emitted.find(e => e.type === 'board.sent_back');
  assert.ok(backEvent);
  assert.equal(backEvent.fields.stage, 'build');
  assert.ok(
    queued.at(-1)?.text.includes('Missing constant-time signature check'),
  );

  // 7. Update board config
  const custom = DEFAULT_BOARD_STAGES.slice(0, 2);
  svc.updateBoardConfig({workspaceId: 'p1', board: {stages: custom}});
  assert.equal(
    workspaceBoardStages(ctx.store.workspace('p1')?.board).length,
    2,
  );

  // 8. Remove from board
  svc.removeFromBoard({threadId: sent.threadId});
  assert.equal(threads.get(sent.threadId)?.board, undefined);
});

test('board guards: duplicate stage IDs, self-moves, bot/review/private/archived threads, and mid-turn swap', async () => {
  // Duplicate stage IDs fail schema validation (case-insensitive)
  const dup = WorkspaceBoard.safeParse({
    stages: [
      {id: 'plan', name: 'Plan', prompt: '', gate: 'auto'},
      {id: 'Plan', name: 'Plan 2', prompt: '', gate: 'auto'},
    ],
  });

  assert.equal(dup.success, false);

  const {ctx, projects, threads, emitted, runningIds, botThreadIds} =
    makeFakeContext();

  projects.set('bot-proj', {
    id: 'bot-proj',
    name: 'Triage Bot',
    sources: [],
    worktrees: [],
    createdAt: 1000,
  });

  const svc = boardService(ctx);

  // Bot project rejected for new tasks
  await assert.rejects(
    () => svc.sendToBoard({workspaceId: 'bot-proj', title: 'Should fail'}),
    /Bot workspaces cannot use the board/,
  );

  // Review, private, bot, and running threads rejected
  threads.set('rev1', {
    id: 'rev1',
    workspaceId: 'p1',
    title: 'Review',
    worktreeId: null,
    placement: 'local',
    reviewOf: 't0',
  });

  await assert.rejects(
    () => svc.sendToBoard({threadId: 'rev1'}),
    /Review threads cannot be sent/,
  );

  threads.set('priv1', {
    id: 'priv1',
    workspaceId: 'p1',
    title: 'Private',
    worktreeId: null,
    placement: 'local',
    privateTo: 'bot-1',
  });

  await assert.rejects(
    () => svc.sendToBoard({threadId: 'priv1'}),
    /Private threads cannot be sent/,
  );

  threads.set('bot-t', {
    id: 'bot-t',
    workspaceId: 'p1',
    title: 'Bot thread',
    worktreeId: null,
    placement: 'local',
  });

  botThreadIds.add('bot-t');
  await assert.rejects(
    () => svc.sendToBoard({threadId: 'bot-t'}),
    /Bot threads cannot be sent/,
  );

  threads.set('run1', {
    id: 'run1',
    workspaceId: 'p1',
    title: 'Running thread',
    worktreeId: null,
    placement: 'local',
  });

  runningIds.add('run1');
  await assert.rejects(
    () => svc.sendToBoard({threadId: 'run1'}),
    /Wait for this thread to finish/,
  );

  // Normal thread: self-move rejected, sendToBoard on existing board card emits left+entered
  const sent = await svc.sendToBoard({workspaceId: 'p1', title: 'Normal task'});
  await assert.rejects(
    () => svc.moveBoardCard({threadId: sent.threadId, toStageId: 'prepare'}),
    /already in stage/,
  );

  await svc.sendToBoard({threadId: sent.threadId, stageId: 'build'});
  assert.equal(
    emitted.some(
      e => e.type === 'board.stage.left' && e.fields.stage === 'prepare',
    ),
    true,
  );

  // Archived thread rejected
  threads.get(sent.threadId).archivedAt = Date.now();
  await assert.rejects(
    () => svc.sendToBoard({threadId: sent.threadId, stageId: 'proof'}),
    /Archived threads cannot be sent to the board/,
  );

  await assert.rejects(
    () => svc.moveBoardCard({threadId: sent.threadId, toStageId: 'proof'}),
    /Archived threads cannot be moved on the board/,
  );
});

test('approveBoardCard guards and updateBoardConfig stage reconciliation', async () => {
  const {ctx, projects, threads} = makeFakeContext();
  const svc = boardService(ctx);

  // Saved final stage with gate: 'you' is normalized to 'auto' by workspaceBoardStages
  assert.equal(
    workspaceBoardStages({
      stages: [
        {id: 'prepare', name: 'Prepare', prompt: '', gate: 'auto'},
        {id: 'proof', name: 'Proof', prompt: '', gate: 'you'},
      ],
    }).at(-1)?.gate,
    'auto',
  );

  // Configure an intermediate gated stage to test gate pause + approve + reconciliation
  projects.get('p1').board = {
    stages: [
      {id: 'prepare', name: 'Prepare', prompt: '', gate: 'auto'},
      {id: 'build', name: 'Build', prompt: '', gate: 'you'},
      {id: 'proof', name: 'Proof', prompt: '', gate: 'auto'},
    ],
  };

  const sent = await svc.sendToBoard({workspaceId: 'p1', title: 'Gate test'});

  // Approving a non-waiting card fails
  await assert.rejects(
    () => svc.approveBoardCard({threadId: sent.threadId}),
    /not waiting for approval/,
  );

  // Move to Build, then try to advance to Proof -> pauses at Build's gate
  await svc.moveBoardCard({threadId: sent.threadId, toStageId: 'build'});
  const gated = await svc.moveBoardCard({
    threadId: sent.threadId,
    toStageId: 'proof',
  });

  assert.equal(gated.pausedForGate, true);
  assert.equal(gated.stageId, 'build');
  assert.equal(gated.status, 'waiting');
  assert.equal(threads.get(sent.threadId).board.pendingStageId, 'proof');

  // Duplicate stage IDs rejected in updateBoardConfig
  assert.throws(
    () =>
      svc.updateBoardConfig({
        workspaceId: 'p1',
        board: {
          stages: [
            {id: 'prepare', name: 'Prepare', prompt: '', gate: 'auto'},
            {id: 'PREPARE', name: 'Prepare 2', prompt: '', gate: 'auto'},
          ],
        },
      }),
    /Duplicate board stage ID/,
  );

  // Remove 'proof' while card is waiting to enter 'proof' -> reconciles cleanly
  svc.updateBoardConfig({
    workspaceId: 'p1',
    board: {stages: DEFAULT_BOARD_STAGES.slice(0, 2)},
  });

  assert.equal(threads.get(sent.threadId).board.pendingStageId, undefined);
  assert.equal(threads.get(sent.threadId).board.status, 'working');
  assert.equal(threads.get(sent.threadId).board.stageId, 'build');
});

test('boardToolProvider enforces project/thread boundaries and stage direction', async () => {
  const {ctx, projects, threads} = makeFakeContext();
  projects.set('bot-proj', {
    id: 'bot-proj',
    name: 'Triage Bot',
    sources: [],
    worktrees: [],
    createdAt: 1000,
  });

  const svc = boardService(ctx);
  const card = await svc.sendToBoard({workspaceId: 'p1', title: 'Tool test'});
  const provider = boardToolProvider(ctx, card.threadId);

  const runTool = async (input: Record<string, unknown>) => {
    const res = await (provider.tools!.werk_board as any).run(input, {
      toolCallId: 'tc1',
      emit: () => {},
      approved: {
        kind: 'app',
        proposal: {domain: 'board', action: input.action, title: 'test'},
      },
    });

    return typeof res === 'string' ? res : (res?.output ?? JSON.stringify(res));
  };

  // Bot project is excluded from resolveProject
  const botProjRes = await runTool({action: 'status', project: 'Triage Bot'});
  assert.match(String(botProjRes), /No workspace matches/);

  // Cannot mutate privateTo or reviewOf threads
  threads.set('priv-x', {
    id: 'priv-x',
    workspaceId: 'p1',
    title: 'Private',
    worktreeId: null,
    placement: 'local',
    privateTo: 'bot-1',
  });

  const privRes = await runTool({action: 'send', thread_id: 'priv-x'});
  assert.match(String(privRes), /Private threads cannot be modified/);

  // send_back on first stage fails; send_back forward fails
  const firstBack = await runTool({action: 'send_back'});
  assert.match(String(firstBack), /already on the first stage/);

  await svc.moveBoardCard({threadId: card.threadId, toStageId: 'build'});
  const fwdBack = await runTool({action: 'send_back', stage: 'proof'});
  assert.match(String(fwdBack), /must target an earlier stage/);

  // move from Proof pauses for approval before Prepare PR
  await svc.moveBoardCard({
    threadId: card.threadId,
    toStageId: 'proof',
    force: true,
  });

  const proofMove = await runTool({action: 'move'});
  assert.match(
    String(proofMove),
    /requires user approval before moving to "prepare-pr"/,
  );

  assert.equal(threads.get(card.threadId).board.status, 'waiting');

  // move on final stage (Prepare PR) marks the card done immediately
  await svc.moveBoardCard({
    threadId: card.threadId,
    toStageId: 'prepare-pr',
    force: true,
  });

  const lastMove = await runTool({action: 'move'});
  assert.match(String(lastMove), /"status": "done"/);
  assert.equal(threads.get(card.threadId).board.status, 'done');
});

test('enableBoard creates preset stages and bots with Gemini 4 Neon at medium effort when enabled', async () => {
  const {ctx, projects, threads, savedBots} = makeFakeContext({
    models: [
      {
        id: 'anthropic/claude-sonnet',
        modelId: 'claude-sonnet',
        name: 'Claude Sonnet',
        contextWindow: 200_000,
        effort: 'high',
        reasoning: {levels: ['low', 'medium', 'high']},
      },
      {
        id: 'google/gemini-4-neon',
        modelId: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        contextWindow: 1_048_576,
        effort: 'high',
        reasoning: {levels: ['low', 'medium', 'high', 'xhigh']},
      },
    ],
    defaultModelId: 'anthropic/claude-sonnet',
  });

  const svc = boardService(ctx);
  const res = svc.enableBoard({workspaceId: 'p1'});

  assert.equal(res.usedRecommendedModel, true);
  assert.equal(res.modelId, 'google/gemini-4-neon');
  assert.equal(res.effort, 'medium');
  assert.deepEqual(
    res.board.stages.map(s => s.id),
    ['prepare', 'build', 'proof', 'prepare-pr'],
  );

  assert.equal(res.board.stages.find(s => s.id === 'proof')?.gate, 'you');

  assert.equal(projects.get('p1').board.model, 'google/gemini-4-neon');
  assert.equal(projects.get('p1').board.effort, 'medium');
  assert.equal(savedBots.length, DEFAULT_BOARD_BOTS.length);

  for (const bot of savedBots) {
    assert.equal(bot.model, 'google/gemini-4-neon');
    assert.equal(threads.get(bot.threadId).effort, 'medium');
    assert.equal(bot.triggers[0].when.event, 'board.stage.finished');
    assert.deepEqual(bot.triggers[0].when.match.workspace, ['p1']);
  }

  // New board threads inherit Gemini 4 Neon at medium effort
  const sent = await svc.sendToBoard({workspaceId: 'p1', title: 'Fix crash'});
  assert.equal(threads.get(sent.threadId).modelId, 'google/gemini-4-neon');
  assert.equal(threads.get(sent.threadId).effort, 'medium');

  // Re-enabling is idempotent and does not duplicate bots
  const again = svc.enableBoard({workspaceId: 'p1'});
  assert.equal(again.createdBotIds.length, 0);
  assert.equal(savedBots.length, DEFAULT_BOARD_BOTS.length);
});

test('enableBoard falls back to thread defaults when Gemini 4 Neon is not enabled', async () => {
  const {ctx, projects, threads, savedBots} = makeFakeContext({
    models: [
      {
        id: 'anthropic/claude-sonnet',
        modelId: 'claude-sonnet',
        name: 'Claude Sonnet',
        contextWindow: 200_000,
        effort: 'high',
        reasoning: {levels: ['low', 'medium', 'high']},
      },
    ],
    defaultModelId: 'anthropic/claude-sonnet',
  });

  const svc = boardService(ctx);
  const res = svc.enableBoard({workspaceId: 'p1'});

  assert.equal(res.usedRecommendedModel, false);
  assert.equal(res.modelId, 'anthropic/claude-sonnet');
  assert.equal(res.effort, 'high');
  assert.equal(projects.get('p1').board.model, undefined);
  assert.equal(projects.get('p1').board.effort, undefined);
  assert.equal(savedBots.length, DEFAULT_BOARD_BOTS.length);

  for (const bot of savedBots) {
    assert.equal(bot.model, 'anthropic/claude-sonnet');
    assert.equal(threads.get(bot.threadId).effort, 'high');
  }

  const sent = await svc.sendToBoard({workspaceId: 'p1', title: 'New feature'});
  assert.equal(threads.get(sent.threadId).modelId, 'anthropic/claude-sonnet');
  assert.equal(threads.get(sent.threadId).effort, 'high');
});

test('enableBoard reuses existing preset bots across multiple projects instead of duplicating them', () => {
  const {ctx, projects, savedBots} = makeFakeContext();

  projects.get('p1').sources = [{kind: 'folder', path: '/repos/relay'}];
  projects.set('p2', {
    id: 'p2',
    name: 'Beacon',
    sources: [{kind: 'folder', path: '/repos/beacon'}],
    worktrees: [],
    createdAt: 1001,
  });

  projects.set('p3', {
    id: 'p3',
    name: 'Harbor',
    sources: [{kind: 'folder', path: '/repos/harbor'}],
    worktrees: [],
    createdAt: 1002,
  });

  const svc = boardService(ctx);
  const first = svc.enableBoard({workspaceId: 'p1'});
  const second = svc.enableBoard({workspaceId: 'p2'});
  const third = svc.enableBoard({workspaceId: 'p3'});

  assert.equal(first.createdBotIds.length, DEFAULT_BOARD_BOTS.length);
  assert.equal(second.createdBotIds.length, 0);
  assert.equal(third.createdBotIds.length, 0);
  assert.equal(savedBots.length, DEFAULT_BOARD_BOTS.length);

  for (const bot of savedBots) {
    assert.deepEqual(bot.triggers[0].when.match.workspace, ['p1', 'p2', 'p3']);
    assert.deepEqual(bot.folders, [
      '/repos/relay',
      '/repos/beacon',
      '/repos/harbor',
    ]);
  }
});

test('enableBoard keeps bot names <= 60 chars and unique when unrelated bots occupy preset names', () => {
  const {ctx, projects, savedBots} = makeFakeContext();

  // Unrelated bots occupying the preset names (no board triggers, so not reusable).
  for (const preset of DEFAULT_BOARD_BOTS) {
    ctx.bots!.save(null, {
      name: preset.name,
      job: 'Unrelated custom bot',
      mcpServers: [],
      policy: 'ask',
      routines: [],
      triggers: [],
    });
  }

  projects.set('p-long', {
    id: 'p-long',
    name: 'a'.repeat(70),
    sources: [],
    worktrees: [],
    createdAt: 1001,
  });

  const svc = boardService(ctx);
  const res = svc.enableBoard({workspaceId: 'p-long'});

  assert.equal(res.createdBotIds.length, DEFAULT_BOARD_BOTS.length);
  assert.equal(savedBots.length, DEFAULT_BOARD_BOTS.length * 2);

  const seenLower = new Set<string>();

  for (const bot of savedBots) {
    assert.ok(
      bot.name.length <= 60,
      `Bot name "${bot.name}" exceeded 60 chars (${bot.name.length})`,
    );

    assert.equal(
      BotInput.shape.name.safeParse(bot.name).success,
      true,
      `BotInput.name rejected "${bot.name}"`,
    );

    assert.equal(
      seenLower.has(bot.name.toLowerCase()),
      false,
      `Duplicate bot name "${bot.name}"`,
    );

    seenLower.add(bot.name.toLowerCase());
  }

  const longBots = savedBots.slice(DEFAULT_BOARD_BOTS.length);
  assert.ok(longBots[0].name.startsWith('Prepare Challenger ('));
  assert.ok(longBots[1].name.startsWith('Build Reviewer ('));
  assert.ok(longBots[2].name.startsWith('Proof Auditor ('));
});

test('sendToBoard does not force saved board.effort when saved board.model is unavailable', async () => {
  const {ctx, projects, threads} = makeFakeContext({
    models: [
      {
        id: 'anthropic/claude-sonnet',
        modelId: 'claude-sonnet',
        name: 'Claude Sonnet',
        contextWindow: 200_000,
        effort: 'high',
        reasoning: {levels: ['low', 'medium', 'high']},
      },
    ],
    defaultModelId: 'anthropic/claude-sonnet',
  });

  projects.get('p1').board = {
    stages: [...DEFAULT_BOARD_STAGES],
    model: 'google/gemini-4-neon',
    effort: 'medium',
  };

  const svc = boardService(ctx);
  const sent = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Fallback effort test',
  });

  assert.equal(threads.get(sent.threadId).modelId, 'anthropic/claude-sonnet');
  assert.equal(threads.get(sent.threadId).effort, 'high');
});

test('board.stage.finished emits only on completed turns of active board cards', () => {
  const emitted: TriggerEvent[] = [];
  const boardMap = new Map<string, {stageId: string; status: string}>([
    ['t1', {stageId: 'prepare', status: 'working'}],
    ['t2', {stageId: 'proof', status: 'done'}],
  ]);

  const eventsByThread = new Map<string, any[]>([
    [
      't1',
      [
        {type: 'turn.started', text: 'Repro bug'},
        {type: 'text.delta', text: 'Reproduced across 3 paths.'},
        {type: 'turn.finished', status: 'completed'},
      ],
    ],
    [
      't2',
      [
        {type: 'turn.started', text: 'Done card'},
        {type: 'turn.finished', status: 'completed'},
      ],
    ],
    [
      't3',
      [
        {type: 'turn.started', text: 'Failed turn'},
        {type: 'turn.finished', status: 'failed', error: 'boom'},
      ],
    ],
  ]);

  boardMap.set('t3', {stageId: 'build', status: 'working'});

  const src = new LoopTriggerSource({
    thread: id => ({
      title: `Thread ${id}`,
      workspaceId: 'p1',
      board: boardMap.get(id),
    }),
    workspaceName: () => 'Relay',
    stageName: (_pid, sid) =>
      sid === 'prepare' ? 'Prepare' : sid === 'build' ? 'Build' : 'Proof',
    ofBot: () => false,
    events: id => eventsByThread.get(id) ?? [],
    boardEnabled: () => true,
  });

  src.start(e => emitted.push(e));

  src.boardStageFinished('t1');
  src.boardStageFinished('t2');
  src.boardStageFinished('t3');

  const boardFinished = emitted.filter(e => e.type === 'board.stage.finished');
  assert.equal(boardFinished.length, 1);
  assert.equal(boardFinished[0]!.threadId, 't1');
  assert.deepEqual(boardFinished[0]!.fields, {
    stage: 'prepare',
    workspace: 'p1',
  });

  assert.match(boardFinished[0]!.summary, /finished a turn in Prepare/);
});

test('updateBoardConfig with applyModelToBots updates board and its stage bots', () => {
  const {ctx, projects, threads, savedBots} = makeFakeContext({
    models: [
      {
        id: 'anthropic/claude-sonnet',
        modelId: 'claude-sonnet',
        name: 'Claude Sonnet',
        contextWindow: 200_000,
        effort: 'high',
        reasoning: {levels: ['low', 'medium', 'high']},
      },
      {
        id: 'google/gemini-4-neon',
        modelId: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        contextWindow: 1_048_576,
        effort: 'high',
        reasoning: {levels: ['low', 'medium', 'high', 'xhigh']},
      },
    ],
    defaultModelId: 'anthropic/claude-sonnet',
  });

  const svc = boardService(ctx);
  svc.enableBoard({workspaceId: 'p1'});

  for (const bot of savedBots) {
    bot.model = 'anthropic/claude-sonnet';
    bot.canCreateBots = true;
    bot.muted = true;
    threads.get(bot.threadId).effort = 'high';
  }

  projects.get('p1').board.model = 'anthropic/claude-sonnet';
  projects.get('p1').board.effort = 'high';

  ctx.bots!.save(null, {
    name: 'Other Bot',
    job: 'Other project',
    mcpServers: [],
    policy: 'default' as any,
    model: 'anthropic/claude-sonnet',
    routines: [],
    triggers: [],
  });

  svc.updateBoardConfig({
    workspaceId: 'p1',
    board: {
      stages: [...DEFAULT_BOARD_STAGES],
      model: 'google/gemini-4-neon',
      effort: 'medium',
    },
    applyModelToBots: true,
  });

  assert.equal(projects.get('p1').board.model, 'google/gemini-4-neon');
  assert.equal(projects.get('p1').board.effort, 'medium');

  for (const bot of savedBots.slice(0, DEFAULT_BOARD_BOTS.length)) {
    assert.equal(bot.model, 'google/gemini-4-neon');
    assert.equal(bot.canCreateBots, true);
    assert.equal(bot.muted, true);
    assert.equal(threads.get(bot.threadId).effort, 'medium');
  }

  const otherBot = savedBots.at(-1);
  assert.equal(otherBot.model, 'anthropic/claude-sonnet');
});

test('stage bot check-in lifecycle: wait, feedback handoff, and thread-owned move when no feedback arrives', async () => {
  const {ctx, threads, savedBots, queued, emitted, cachedEventsByThread} =
    makeFakeContext();

  const svc = boardService(ctx);

  svc.enableBoard({workspaceId: 'p1'});
  const prepareBot = savedBots.find(b => b.name === 'Prepare Challenger');
  const buildBot = savedBots.find(b => b.name === 'Build Reviewer');
  assert.ok(prepareBot);
  assert.ok(buildBot);

  // 1. Thread enters Prepare; prompt includes board state and mentions waiting for stage bots.
  const sent = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Fix auth refresh race',
  });

  assert.match(queued.at(-1)!.text, /stage bots can review it/i);
  assert.match(queued.at(-1)!.text, /\[Board state\]/);
  assert.match(
    queued.at(-1)!.text,
    /- Prepare \[current\] \(bots: Prepare Challenger\)/,
  );

  // 2. Agent cannot skip bots before they check in.
  await assert.rejects(
    () =>
      svc.moveBoardCard(
        {threadId: sent.threadId, toStageId: 'build'},
        {enforceBotReview: true},
      ),
    /have not checked in/i,
  );

  // 3. Card finishes its Prepare turn -> enters waiting and emits board.stage.finished once.
  await svc.onTurnFinished(sent.threadId);
  const card = threads.get(sent.threadId);
  assert.equal(card.board.botReview.phase, 'waiting');
  assert.deepEqual(card.board.botReview.pendingBotIds, [prepareBot.id]);
  assert.equal(
    emitted.filter(e => e.type === 'board.stage.finished').length,
    1,
  );

  // Still cannot advance while bot is checking in.
  await assert.rejects(
    () =>
      svc.moveBoardCard(
        {threadId: sent.threadId, toStageId: 'build'},
        {enforceBotReview: true},
      ),
    /still checking in/i,
  );

  // 4. Prepare bot reviews this card, sends feedback, and finishes its turn -> card is checked and prompted to address/skip & move.
  cachedEventsByThread.set(prepareBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Fix auth refresh race](loop://thread/${sent.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  card.board.botReview.feedbackBotIds.push(prepareBot.id);
  await svc.onTurnFinished(prepareBot.threadId);
  assert.equal(card.board.botReview.phase, 'checked');
  assert.match(queued.at(-1)!.text, /all stage bots have checked in/i);
  assert.match(queued.at(-1)!.text, /\[Board state\]/);
  assert.equal(card.board.stageId, 'prepare');

  // 5. Agent addresses/skips feedback and moves to Build.
  const moved = await svc.moveBoardCard(
    {threadId: sent.threadId, toStageId: 'build'},
    {enforceBotReview: true},
  );

  assert.equal(moved.stageId, 'build');
  assert.equal(card.board.botReview, undefined);

  // 6. Card finishes Build turn -> Build bot reviews it with NO feedback -> hands control back to thread to move to Proof.
  await svc.onTurnFinished(sent.threadId);
  assert.equal(card.board.botReview.phase, 'waiting');
  cachedEventsByThread.set(buildBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Fix auth refresh race](loop://thread/${sent.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  await svc.onTurnFinished(buildBot.threadId);
  assert.equal(card.board.stageId, 'build');
  assert.equal(card.board.botReview.phase, 'checked');
  assert.match(queued.at(-1)!.text, /No stage bots raised any gaps for Build/i);

  const movedToProof = await svc.moveBoardCard(
    {threadId: sent.threadId, toStageId: 'proof'},
    {enforceBotReview: true},
  );

  assert.equal(movedToProof.stageId, 'proof');

  // 7. Card finishes Proof turn -> Proof bot reviews with NO feedback -> hands control back to thread to request approval for Prepare PR.
  const proofBot = savedBots.find(b => b.name === 'Proof Auditor');
  assert.ok(proofBot);
  await svc.onTurnFinished(sent.threadId);
  assert.equal(card.board.botReview.phase, 'waiting');
  cachedEventsByThread.set(proofBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Fix auth refresh race](loop://thread/${sent.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  await svc.onTurnFinished(proofBot.threadId);
  assert.equal(card.board.stageId, 'proof');
  assert.equal(card.board.status, 'working');
  assert.equal(card.board.botReview.phase, 'checked');
  assert.match(
    queued.at(-1)!.text,
    /request approval to advance to Prepare PR/i,
  );

  const pausedForPr = await svc.moveBoardCard(
    {threadId: sent.threadId, toStageId: 'prepare-pr'},
    {enforceBotReview: true},
  );

  assert.equal(pausedForPr.pausedForGate, true);
  assert.equal(pausedForPr.status, 'waiting');
  assert.equal(pausedForPr.pendingStageId, 'prepare-pr');

  const approvedPr = await svc.approveBoardCard({threadId: sent.threadId});
  assert.equal(approvedPr.stageId, 'prepare-pr');
  assert.equal(approvedPr.status, 'working');

  const markedDone = await svc.moveBoardCard(
    {threadId: sent.threadId, toStageId: 'prepare-pr'},
    {enforceBotReview: true},
  );

  assert.equal(markedDone.status, 'done');
  assert.equal(card.board.status, 'done');
});

test('stage bots are asked as soon as the turn reports its end, while the session is still stopping', async () => {
  const {ctx, threads, savedBots, emitted, runningIds} = makeFakeContext();
  const svc = boardService(ctx);
  svc.enableBoard({workspaceId: 'p1'});
  const prepareBot = savedBots.find(b => b.name === 'Prepare Challenger');
  assert.ok(prepareBot);

  const card = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Stalled card',
  });

  // The session reports the end of a turn just before it stops running, and reports it only once.
  runningIds.add(card.threadId);
  await svc.onTurnFinished(card.threadId);
  runningIds.delete(card.threadId);

  assert.deepEqual(threads.get(card.threadId).board.botReview, {
    phase: 'waiting',
    pendingBotIds: [prepareBot.id],
    feedbackBotIds: [],
  });

  assert.equal(
    emitted.filter(e => e.type === 'board.stage.finished').length,
    1,
  );
});

test('moving stages mid-turn does not trigger the next stage bots before the next stage runs', async () => {
  const {
    ctx,
    threads,
    savedBots,
    emitted,
    runningIds,
    pendingByThread,
    cachedEventsByThread,
  } = makeFakeContext();

  const svc = boardService(ctx);
  svc.enableBoard({workspaceId: 'p1'});
  const prepareBot = savedBots.find(b => b.name === 'Prepare Challenger');
  assert.ok(prepareBot);

  const card = await svc.sendToBoard({workspaceId: 'p1', title: 'Race card'});

  // Prepare turn finishes -> Prepare bot checks in.
  await svc.onTurnFinished(card.threadId);
  cachedEventsByThread.set(prepareBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Race card](loop://thread/${card.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  await svc.onTurnFinished(prepareBot.threadId);
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'checked');

  // Card starts its check-in turn and calls werk_board move to Build while still running.
  runningIds.add(card.threadId);
  await svc.moveBoardCard(
    {threadId: card.threadId, toStageId: 'build'},
    {enforceBotReview: true},
  );

  assert.equal(threads.get(card.threadId).board.stageId, 'build');
  assert.equal(pendingByThread.get(card.threadId)?.length, 1);

  // Check-in turn finishes while "[Board: moved to Build]" is still queued -> Build bots must NOT fire yet.
  await svc.onTurnFinished(card.threadId);
  runningIds.delete(card.threadId);
  assert.equal(threads.get(card.threadId).board.botReview, undefined);
  assert.equal(
    emitted.filter(
      e => e.type === 'board.stage.finished' && e.fields.stage === 'build',
    ).length,
    0,
  );

  // Once "[Board: moved to Build]" is dequeued and the Build turn finishes, Build bots fire normally.
  pendingByThread.set(card.threadId, []);
  await svc.onTurnFinished(card.threadId);
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'waiting');
  assert.equal(
    emitted.filter(
      e => e.type === 'board.stage.finished' && e.fields.stage === 'build',
    ).length,
    1,
  );
});

test('held stage-bot feedback is bundled into one check-in turn once all stage bots finish', async () => {
  const {
    ctx,
    threads,
    savedBots,
    queued,
    pendingByThread,
    cachedEventsByThread,
  } = makeFakeContext();

  const svc = boardService(ctx);
  svc.enableBoard({workspaceId: 'p1'});
  const prepareBot = savedBots.find(b => b.name === 'Prepare Challenger');
  assert.ok(prepareBot);

  const secondPrepareBot = ctx.bots!.save(null, {
    name: 'Prepare Security',
    job: 'Checks security assumptions in Prepare.',
    mcpServers: [],
    policy: 'default' as any,
    routines: [],
    triggers: [
      {
        when: {
          source: 'loop',
          event: 'board.stage.finished',
          match: {project: ['p1'], stage: ['prepare']},
        },
        prompt: 'Review Prepare security.',
        enabled: true,
      },
    ],
  });

  const card = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Multi-bot card',
  });

  await svc.onTurnFinished(card.threadId);
  assert.equal(
    threads.get(card.threadId).board.botReview.pendingBotIds.length,
    2,
  );

  // First bot queues feedback and finishes while second bot is still pending.
  pendingByThread.set(card.threadId, [
    {
      id: 'bmsg-1',
      botQueue: true,
      text: 'Missing repro script for edge case A.',
      intent: {
        kind: 'task',
        fromId: prepareBot.id,
        fromName: prepareBot.name,
      },
    },
  ]);

  cachedEventsByThread.set(prepareBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Multi-bot card](loop://thread/${card.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  const queuedBefore = queued.length;
  await svc.onTurnFinished(prepareBot.threadId);
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'waiting');
  assert.equal(queued.length, queuedBefore);

  // Second bot queues feedback and finishes -> both feedbacks are bundled into one check-in message.
  pendingByThread.get(card.threadId)!.push({
    id: 'bmsg-2',
    botQueue: true,
    text: 'Check auth token expiry handling.',
    intent: {
      kind: 'task',
      fromId: secondPrepareBot.id,
      fromName: secondPrepareBot.name,
    },
  });

  cachedEventsByThread.set(secondPrepareBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Multi-bot card](loop://thread/${card.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  await svc.onTurnFinished(secondPrepareBot.threadId);
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'checked');
  assert.equal(pendingByThread.get(card.threadId)?.length, 0);
  assert.equal(queued.length, queuedBefore + 1);
  assert.match(queued.at(-1)!.text, /\[Feedback from Prepare Challenger\]/);
  assert.match(queued.at(-1)!.text, /Missing repro script for edge case A\./);
  assert.match(queued.at(-1)!.text, /\[Feedback from Prepare Security\]/);
  assert.match(queued.at(-1)!.text, /Check auth token expiry handling\./);
  assert.match(queued.at(-1)!.text, /Stay within the scope of Prepare/);
});

test('unrelated bot turns do not check off other waiting cards, and deleted bots do not deadlock', async () => {
  const {ctx, threads, savedBots, cachedEventsByThread} = makeFakeContext();
  const svc = boardService(ctx);

  svc.enableBoard({workspaceId: 'p1'});
  const prepareBot = savedBots.find(b => b.name === 'Prepare Challenger');
  assert.ok(prepareBot);

  const cardA = await svc.sendToBoard({workspaceId: 'p1', title: 'Card A'});
  const cardB = await svc.sendToBoard({workspaceId: 'p1', title: 'Card B'});

  await svc.onTurnFinished(cardA.threadId);
  await svc.onTurnFinished(cardB.threadId);

  assert.equal(threads.get(cardA.threadId).board.botReview.phase, 'waiting');
  assert.equal(threads.get(cardB.threadId).board.botReview.phase, 'waiting');

  // Unrelated bot chat (no loop://thread/ link) must not check off either card.
  cachedEventsByThread.set(prepareBot.threadId, [
    {type: 'turn.started', text: 'Routine morning check'},
    {type: 'turn.finished', status: 'completed'},
  ]);

  await svc.onTurnFinished(prepareBot.threadId);
  assert.equal(threads.get(cardA.threadId).board.stageId, 'prepare');
  assert.equal(threads.get(cardB.threadId).board.stageId, 'prepare');

  // Bot reviews Card A only -> Card A is checked in (ready for thread to move), Card B stays waiting.
  cachedEventsByThread.set(prepareBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Card A](loop://thread/${cardA.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  await svc.onTurnFinished(prepareBot.threadId);
  assert.equal(threads.get(cardA.threadId).board.stageId, 'prepare');
  assert.equal(threads.get(cardA.threadId).board.botReview.phase, 'checked');
  assert.equal(threads.get(cardB.threadId).board.stageId, 'prepare');
  assert.equal(threads.get(cardB.threadId).board.botReview.phase, 'waiting');

  // If the waiting bot's trigger is disabled while Card B is waiting, Card B is no longer deadlocked.
  prepareBot.triggers[0].enabled = false;
  const movedB = await svc.moveBoardCard(
    {threadId: cardB.threadId, toStageId: 'build'},
    {enforceBotReview: true},
  );

  assert.equal(movedB.stageId, 'build');
});

test('failed or incomplete stage bot turns mark review failed without auto-advancing and unblock moveBoardCard', async () => {
  const {ctx, threads, savedBots, cachedEventsByThread} = makeFakeContext();
  const svc = boardService(ctx);

  svc.enableBoard({workspaceId: 'p1'});
  const prepareBot = savedBots.find(b => b.name === 'Prepare Challenger');
  assert.ok(prepareBot);

  const card = await svc.sendToBoard({workspaceId: 'p1', title: 'Card B'});
  await svc.onTurnFinished(card.threadId);
  assert.equal(threads.get(card.threadId).board.stageId, 'prepare');
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'waiting');

  cachedEventsByThread.set(prepareBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Card B](loop://thread/${card.threadId})`,
    },
    {type: 'turn.finished', status: 'failed'},
  ]);

  ctx.threads.lastTurnStatus = (id: string) =>
    id === prepareBot.threadId ? 'failed' : 'completed';

  await svc.onTurnFinished(prepareBot.threadId);
  assert.equal(threads.get(card.threadId).board.stageId, 'prepare');
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'failed');
  assert.deepEqual(
    threads.get(card.threadId).board.botReview.pendingBotIds,
    [],
  );

  assert.deepEqual(threads.get(card.threadId).board.botReview.failedBotIds, [
    prepareBot.id,
  ]);

  // Moving forward with enforceBotReview must no longer deadlock after a failed bot review.
  const moved = await svc.moveBoardCard(
    {threadId: card.threadId, toStageId: 'build'},
    {enforceBotReview: true},
  );

  assert.equal(moved.stageId, 'build');
});

test('wildcard stage bots are enforced and werk_board send cannot bypass bot check-in', async () => {
  const {ctx, threads} = makeFakeContext();
  const svc = boardService(ctx);

  // Bot listening to board.stage.finished across all projects/stages (omitted match filters).
  const wildcardBot = ctx.bots!.save(null, {
    name: 'Global Reviewer',
    job: 'Review all finished board stages.',
    mcpServers: [],
    policy: 'ask',
    routines: [],
    triggers: [
      {
        when: {source: 'loop', event: 'board.stage.finished'},
        prompt: 'Review this card.',
        enabled: true,
      },
    ],
  });

  const card = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Wildcard card',
  });

  const provider = boardToolProvider(ctx, card.threadId);
  const runTool = async (input: Record<string, unknown>) =>
    (provider.tools!.werk_board as any).run(input, {
      toolCallId: 'tc-send',
      emit: () => {},
      approved: {
        kind: 'app',
        proposal: {
          domain: 'board',
          action: input.action,
          title: 'Wildcard card',
        },
      },
    });

  // Calling werk_board send on an already-on-board thread must not bypass bot check-in.
  const sendRes = await runTool({action: 'send', stage: 'Build'});
  const sendOutput =
    typeof sendRes === 'string'
      ? sendRes
      : (sendRes?.output ?? JSON.stringify(sendRes));

  assert.match(String(sendOutput), /Stage bots have not checked in/);
  assert.equal(threads.get(card.threadId).board.stageId, 'prepare');

  // Finishing the card's turn picks up the wildcard bot.
  await svc.onTurnFinished(card.threadId);
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'waiting');
  assert.deepEqual(threads.get(card.threadId).board.botReview.pendingBotIds, [
    wildcardBot.id,
  ]);
});

test('board feature flag disables board service, tool, and board bot triggers', async () => {
  const {ctx, threads} = makeFakeContext({boardEnabled: false});
  const svc = boardService(ctx);

  threads.set('t-off', {
    id: 't-off',
    workspaceId: 'p1',
    title: 'Disabled card',
    worktreeId: null,
    placement: 'local',
    board: {stageId: 'plan', status: 'waiting', updatedAt: Date.now()},
  });

  await assert.rejects(
    () => svc.sendToBoard({workspaceId: 'p1', title: 'New task'}),
    /Board is disabled/,
  );

  await assert.rejects(
    () => svc.moveBoardCard({threadId: 't-off', toStageId: 'build'}),
    /Board is disabled/,
  );

  await assert.rejects(
    () => svc.approveBoardCard({threadId: 't-off'}),
    /Board is disabled/,
  );

  assert.throws(
    () => svc.removeFromBoard({threadId: 't-off'}),
    /Board is disabled/,
  );

  assert.throws(
    () =>
      svc.updateBoardConfig({
        workspaceId: 'p1',
        board: {
          stages: [{id: 'plan', name: 'Plan', prompt: 'p', gate: 'auto'}],
        },
      }),
    /Board is disabled/,
  );

  assert.throws(
    () => svc.deleteBoard({workspaceId: 'p1'}),
    /Board is disabled/,
  );

  const provider = boardToolProvider(ctx, 't-off');
  const toolRes = await (provider.tools!.werk_board as any).run(
    {action: 'status'},
    {
      threadId: 't-off',
      signal: new AbortController().signal,
      ask: async () => true,
    },
  );

  assert.match(JSON.stringify(toolRes), /Board is disabled/);

  const botTools = botSettingsTools({
    self: () => undefined,
    bots: () => [],
    events: () => [],
    save: () => {
      throw new Error('should not save');
    },
    apps: () => [],
    knownModel: () => true,
    rebuild: () => {},
    boardEnabled: false,
  });

  await assert.rejects(
    () =>
      (botTools.tools!.werk_bots as any).run(
        {
          action: 'create',
          name: 'Board Watcher',
          job: 'Watch board stages.',
          triggers: [
            {
              when: {source: 'loop', event: 'board.stage.entered'},
              prompt: 'Handle stage entry',
            },
          ],
        },
        {
          threadId: 't-off',
          signal: new AbortController().signal,
          ask: async () => true,
        },
      ),
    /Board triggers require the Board feature flag/,
  );
});

test('deleteBoard clears config, removes project cards, detaches shared bots, and deletes project-only board bots', async () => {
  const {ctx, projects, threads, savedBots} = makeFakeContext();
  projects.get('p1').sources = [{kind: 'folder', path: '/repos/p1'}];
  projects.set('p2', {
    id: 'p2',
    name: 'Other',
    sources: [{kind: 'folder', path: '/repos/p2'}],
    worktrees: [],
    createdAt: 2000,
  });

  const svc = boardService(ctx);
  svc.enableBoard({workspaceId: 'p1'});
  svc.enableBoard({workspaceId: 'p2'});

  // Both projects share the single set of preset bots.
  assert.equal(savedBots.length, DEFAULT_BOARD_BOTS.length);

  const card1 = await svc.sendToBoard({workspaceId: 'p1', title: 'Task on p1'});
  const card2 = await svc.sendToBoard({workspaceId: 'p2', title: 'Task on p2'});

  // Project-only custom board bot on p1: MUST be deleted.
  const p1OnlyBot = (ctx.bots as any).save(null, {
    name: 'P1 Security Check',
    job: 'Checks p1 only.',
    mcpServers: [],
    policy: 'default',
    routines: [],
    triggers: [
      {
        when: {
          source: 'loop',
          event: 'board.stage.finished',
          match: {project: ['p1'], stage: ['build']},
        },
        prompt: 'Review p1 build',
        enabled: true,
      },
    ],
  });

  // Bot that listens to p1 board AND has a routine: must NOT be deleted.
  const multiPurposeBot = (ctx.bots as any).save(null, {
    name: 'Routine Bot',
    job: 'Does other work too.',
    mcpServers: [],
    policy: 'default',
    routines: [
      {
        id: 'r1',
        prompt: 'Daily check',
        schedule: {kind: 'daily', hour: 9, minute: 0},
        enabled: true,
      },
    ],
    triggers: [
      {
        when: {
          source: 'loop',
          event: 'board.stage.finished',
          match: {project: ['p1'], stage: ['build']},
        },
        prompt: 'Review build',
        enabled: true,
      },
    ],
  });

  const res = svc.deleteBoard({workspaceId: 'p1'});

  assert.equal(projects.get('p1').board, undefined);
  assert.ok(projects.get('p2').board);

  assert.deepEqual(res.removedThreadIds, [card1.threadId]);
  assert.equal(threads.get(card1.threadId).board, undefined);
  assert.ok(threads.get(card2.threadId).board);

  // Only the p1-only board bot is deleted; shared preset bots are detached from p1 and stay for p2.
  assert.deepEqual(res.deletedBotIds, [p1OnlyBot.id]);
  assert.ok(savedBots.some(b => b.id === multiPurposeBot.id));

  const p2Bots = savedBots.filter(b =>
    (b.triggers ?? []).some(
      (t: any) =>
        t.when.match?.workspace?.length === 1 &&
        t.when.match.workspace[0] === 'p2',
    ),
  );

  assert.equal(p2Bots.length, DEFAULT_BOARD_BOTS.length);

  for (const bot of p2Bots) {
    assert.deepEqual(bot.folders, ['/repos/p2']);
  }

  // Deleting p2's board (the last project using those preset bots) now deletes them.
  const res2 = svc.deleteBoard({workspaceId: 'p2'});
  assert.equal(res2.deletedBotIds.length, DEFAULT_BOARD_BOTS.length);
  assert.ok(savedBots.some(b => b.id === multiPurposeBot.id));
});

test('werk_board instructs the current thread to end its turn when moving itself to another stage', async () => {
  const {ctx, projects, threads} = makeFakeContext();
  const svc = boardService(ctx);
  const card = await svc.sendToBoard({workspaceId: 'p1', title: 'Self move'});
  const other = await svc.sendToBoard({workspaceId: 'p1', title: 'Other card'});

  const provider = boardToolProvider(ctx, card.threadId);

  const runTool = async (input: Record<string, unknown>) => {
    const res = await (provider.tools!.werk_board as any).run(input, {
      toolCallId: 'tc-self',
      emit: () => {},
      approved: {
        kind: 'app',
        proposal: {domain: 'board', action: input.action, title: 'Self move'},
      },
    });

    return typeof res === 'string' ? res : (res?.output ?? JSON.stringify(res));
  };

  // Moving self to Build appends the end-turn instruction
  const selfMove = String(await runTool({action: 'move', stage: 'Build'}));
  assert.match(
    selfMove,
    /The Build stage prompt is queued for your next turn\. End your turn now without starting Build work\./,
  );

  // Moving a different thread does not append the self-turn instruction
  const otherMove = String(
    await runTool({action: 'move', thread_id: other.threadId, stage: 'Build'}),
  );

  assert.doesNotMatch(otherMove, /End your turn now/);

  // Pausing at a gate on self tells the thread to end its turn and wait for approval
  projects.get('p1').board = {
    stages: [
      {id: 'prepare', name: 'Prepare', prompt: 'p', gate: 'auto'},
      {id: 'build', name: 'Build', prompt: 'b', gate: 'you'},
      {id: 'proof', name: 'Proof', prompt: 'v', gate: 'auto'},
    ],
  };

  const gatedMove = String(await runTool({action: 'move', stage: 'Proof'}));
  assert.match(
    gatedMove,
    /End your turn now and wait for the user to approve before continuing\./,
  );

  // Marking the final stage done does not tell it a next stage prompt is queued
  threads.get(card.threadId).board = {
    stageId: 'proof',
    status: 'working',
    updatedAt: Date.now(),
  };

  const doneMove = String(await runTool({action: 'move'}));
  assert.match(doneMove, /"status": "done"/);
  assert.doesNotMatch(doneMove, /End your turn now/);
});

test('cancelled stage bot cleanup releases pendingBotIds and drains partial feedback with checkInFailed', async () => {
  const {
    ctx,
    threads,
    savedBots,
    queued,
    pendingByThread,
    cachedEventsByThread,
  } = makeFakeContext();

  const svc = boardService(ctx);
  svc.enableBoard({workspaceId: 'p1'});
  const prepareBot = savedBots.find(b => b.name === 'Prepare Challenger');
  assert.ok(prepareBot);

  const secondBot = ctx.bots!.save(null, {
    name: 'Prepare Security',
    job: 'Checks security in Prepare.',
    mcpServers: [],
    policy: 'default' as any,
    routines: [],
    triggers: [
      {
        when: {
          source: 'loop',
          event: 'board.stage.finished',
          match: {workspace: ['p1'], stage: ['prepare']},
        },
        prompt: 'Review security.',
        enabled: true,
      },
    ],
  });

  const card = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Validate webhook payload',
  });

  await svc.onTurnFinished(card.threadId);
  assert.equal(
    threads.get(card.threadId).board.botReview.pendingBotIds.length,
    2,
  );

  // Bot 1 completes and queues feedback.
  pendingByThread.set(card.threadId, [
    {
      id: 'bmsg-1',
      botQueue: true,
      text: 'Add malformed signature repro.',
      intent: {kind: 'task', fromId: prepareBot.id, fromName: prepareBot.name},
    },
  ]);

  cachedEventsByThread.set(prepareBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Validate webhook payload](loop://thread/${card.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  await svc.onTurnFinished(prepareBot.threadId);
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'waiting');

  // Bot 2 is manually stopped (cancelled): board cleanup releases pendingBotIds and drains partial feedback with checkInFailed.
  cachedEventsByThread.set(secondBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Validate webhook payload](loop://thread/${card.threadId})`,
    },
    {type: 'turn.finished', status: 'cancelled'},
  ]);

  ctx.threads.lastTurnStatus = (id: string) =>
    id === secondBot.threadId ? 'cancelled' : 'completed';

  await svc.onTurnFinished(secondBot.threadId);

  assert.equal(threads.get(card.threadId).board.stageId, 'prepare');
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'failed');
  assert.deepEqual(
    threads.get(card.threadId).board.botReview.pendingBotIds,
    [],
  );

  assert.deepEqual(threads.get(card.threadId).board.botReview.failedBotIds, [
    secondBot.id,
  ]);

  // Successful bot's held feedback must be drained into the current stage with checkInFailed (not checkIn).
  assert.equal(pendingByThread.get(card.threadId)?.length, 0);
  assert.match(queued.at(-1)!.text, /Add malformed signature repro\./);
  assert.match(queued.at(-1)!.text, /Prepare Security/);
  assert.equal((queued.at(-1)!.intent as any)?.checkInFailed, true);
  assert.equal((queued.at(-1)!.intent as any)?.checkIn, undefined);

  // Card is unblocked and can advance.
  const moved = await svc.moveBoardCard(
    {threadId: card.threadId, toStageId: 'build'},
    {enforceBotReview: true},
  );

  assert.equal(moved.stageId, 'build');
});

test('post-review turn finishing without move pauses both working and sent-back cards at gated stages', async () => {
  const {ctx, threads, savedBots, cachedEventsByThread} = makeFakeContext();
  const svc = boardService(ctx);

  svc.enableBoard({workspaceId: 'p1'});
  const proofBot = savedBots.find(b => b.name === 'Proof Auditor');
  assert.ok(proofBot);

  const card = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Rotate expired refresh tokens',
  });

  // 1. Working card in gated Proof stage: bot checks in -> post-review turn ends without move -> pauses at gate (waiting).
  await svc.moveBoardCard({
    threadId: card.threadId,
    toStageId: 'proof',
    force: true,
  });

  await svc.onTurnFinished(card.threadId);
  cachedEventsByThread.set(proofBot.threadId, [
    {
      type: 'turn.started',
      text: `Review [Rotate expired refresh tokens](loop://thread/${card.threadId})`,
    },
    {type: 'turn.finished', status: 'completed'},
  ]);

  await svc.onTurnFinished(proofBot.threadId);
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'checked');

  await svc.onTurnFinished(card.threadId);
  assert.equal(threads.get(card.threadId).board.status, 'waiting');
  assert.equal(threads.get(card.threadId).board.pendingStageId, 'prepare-pr');

  // 2. Sent-back card in gated Proof stage: finishes rework + bot review -> pauses at gate (waiting).
  await svc.moveBoardCard({
    threadId: card.threadId,
    toStageId: 'prepare-pr',
    force: true,
  });

  await svc.moveBoardCard({
    threadId: card.threadId,
    toStageId: 'proof',
    reason: 'Re-verify after rebase',
    force: true,
  });

  assert.equal(threads.get(card.threadId).board.status, 'sent-back');
  await svc.onTurnFinished(card.threadId);
  await svc.onTurnFinished(proofBot.threadId);
  assert.equal(threads.get(card.threadId).board.botReview.phase, 'checked');

  await svc.onTurnFinished(card.threadId);
  assert.equal(threads.get(card.threadId).board.status, 'waiting');
  assert.equal(threads.get(card.threadId).board.pendingStageId, 'prepare-pr');
});

test('final stage Prepare PR allows explicit completion with force: true and preserves originThreadId', async () => {
  const {ctx, threads} = makeFakeContext();
  const svc = boardService(ctx);

  const origin = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Origin task',
  });

  const child = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Publish v2 release notes',
    originThreadId: origin.threadId,
  });

  assert.equal(
    threads.get(child.threadId).board.originThreadId,
    origin.threadId,
  );

  await svc.moveBoardCard({
    threadId: child.threadId,
    toStageId: 'prepare-pr',
    force: true,
  });

  assert.equal(
    threads.get(child.threadId).board.originThreadId,
    origin.threadId,
  );

  // Attach final review feedback and failure details before completing; Mark done must preserve them without pendingStageId.
  threads.get(child.threadId).board.lastBotFeedback = {
    botId: 'bot-1',
    botName: 'Proof Auditor',
    at: 1234,
  };

  threads.get(child.threadId).board.botReview = {
    phase: 'failed',
    pendingBotIds: [],
    feedbackBotIds: ['bot-1'],
    failedBotIds: ['bot-2'],
  };

  const done = await svc.moveBoardCard({
    threadId: child.threadId,
    toStageId: 'prepare-pr',
    force: true,
  });

  assert.equal(done.stageId, 'prepare-pr');
  assert.equal(done.status, 'done');
  assert.equal(threads.get(child.threadId).board.status, 'done');
  assert.equal(
    threads.get(child.threadId).board.originThreadId,
    origin.threadId,
  );

  assert.deepEqual(threads.get(child.threadId).board.lastBotFeedback, {
    botId: 'bot-1',
    botName: 'Proof Auditor',
    at: 1234,
  });

  assert.deepEqual(threads.get(child.threadId).board.botReview, {
    phase: 'failed',
    pendingBotIds: [],
    feedbackBotIds: ['bot-1'],
    failedBotIds: ['bot-2'],
  });
});

test('werk_board send prefers thread_id over title, enforces mandatory confirmation for board-origin creations, and scopes non-board callers', async () => {
  const {ctx, threads} = makeFakeContext();
  const svc = boardService(ctx);

  const origin = await svc.sendToBoard({
    workspaceId: 'p1',
    title: 'Fix OAuth token refresh',
  });

  const provider = boardToolProvider(ctx, origin.threadId);
  const tool = provider.tools!.werk_board as any;

  // 1. Passing both thread_id and title must target thread_id, NOT create a brand-new card.
  const countBefore = threads.size;
  const bothInput = {
    action: 'send',
    thread_id: origin.threadId,
    title: 'Accidental duplicate title',
    stage: 'Build',
  };

  const bothApproval = await tool.policy.approval(bothInput, {});
  assert.equal(bothApproval.decision, 'allow');
  assert.equal(bothApproval.action.proposal.createsCard, undefined);
  assert.equal(bothApproval.needsUser, undefined);

  await tool.run(bothInput, {
    toolCallId: 'tc-both',
    emit: () => {},
    approved: bothApproval.action,
  });

  assert.equal(threads.size, countBefore);
  assert.equal(threads.get(origin.threadId).board.stageId, 'build');

  // 2. Board-origin send with title only: mandatory confirmation (needsUser + noRemember), destination bound, records originThreadId.
  const newInput = {action: 'send', title: 'Rotate expired refresh tokens'};
  const newApproval = await tool.policy.approval(newInput, {});

  assert.equal(newApproval.action.proposal.createsCard, true);
  assert.equal(newApproval.action.proposal.workspaceId, 'p1');
  assert.equal(newApproval.action.proposal.workspaceName, 'Relay');
  assert.equal(newApproval.action.proposal.createsWorktree, false);
  assert.notEqual(newApproval.decision, 'allow');
  assert.equal(newApproval.noRemember, true);
  assert.equal(newApproval.needsUser, true);

  // Unapproved run through appTool throws and leaves zero side effects.
  await assert.rejects(
    () => tool.run(newInput, {toolCallId: 'tc-unapproved', emit: () => {}}),
    /needs the user's approval/,
  );

  assert.equal(threads.size, countBefore);

  const createdRes = await tool.run(newInput, {
    toolCallId: 'tc-new',
    emit: () => {},
    approved: newApproval.action,
  });

  const parsed = JSON.parse(createdRes.output);
  const createdThread = threads.get(parsed.threadId);
  assert.ok(createdThread);
  assert.equal(createdThread.board.originThreadId, origin.threadId);
  assert.equal(createdThread.startedBy, origin.threadId);

  // 3. Real disposable git repo: off-board send creates a worktree and stamps originThreadId without overwriting startedBy,
  //    while ordinary moves on an already-on-board thread do not stamp originThreadId, and write-boundary rejects unapproved git init.
  const tmpDir = mkdtempSync(join(tmpdir(), 'board-wt-test-'));

  try {
    const repoDir = join(tmpDir, 'repo');
    const wtDir = join(tmpDir, 'worktrees');
    const hooksDir = join(tmpDir, 'empty-hooks');
    mkdirSync(hooksDir, {recursive: true});

    const initGitRepo = (dir: string) => {
      const gitArgs = [
        '-c',
        `core.hooksPath=${hooksDir}`,
        '-c',
        'commit.gpgsign=false',
        '-c',
        'tag.gpgsign=false',
      ];

      execFileSync('git', [...gitArgs, 'init', '-b', 'main', dir], {
        stdio: 'pipe',
      });

      execFileSync(
        'git',
        [...gitArgs, '-C', dir, 'config', 'core.hooksPath', hooksDir],
        {stdio: 'pipe'},
      );

      execFileSync(
        'git',
        [...gitArgs, '-C', dir, 'config', 'commit.gpgsign', 'false'],
        {stdio: 'pipe'},
      );

      execFileSync(
        'git',
        [...gitArgs, '-C', dir, 'config', 'tag.gpgsign', 'false'],
        {stdio: 'pipe'},
      );

      execFileSync(
        'git',
        [...gitArgs, '-C', dir, 'config', 'user.email', 'test@example.com'],
        {stdio: 'pipe'},
      );

      execFileSync(
        'git',
        [...gitArgs, '-C', dir, 'config', 'user.name', 'Test'],
        {stdio: 'pipe'},
      );

      writeFileSync(join(dir, 'README.md'), 'hello\n');
      execFileSync('git', [...gitArgs, '-C', dir, 'add', 'README.md'], {
        stdio: 'pipe',
      });

      execFileSync(
        'git',
        [...gitArgs, '-C', dir, 'commit', '--no-gpg-sign', '-m', 'init'],
        {stdio: 'pipe'},
      );
    };

    initGitRepo(repoDir);

    (ctx.env as any).dataDir = wtDir;
    (ctx.env as any).worktreesDir = wtDir;
    ctx.store.workspace('p1')!.sources = [
      {kind: 'folder', path: repoDir},
    ] as any;

    const offBoard = ctx.store.createThread(
      'p1',
      'Off-board git task',
      'model-1',
      undefined,
      'local',
      {startedBy: 'original-parent'},
    );

    const offApproval = await tool.policy.approval(
      {action: 'send', thread_id: offBoard.id},
      {},
    );

    assert.equal(offApproval.action.proposal.createsWorktree, true);
    assert.equal(offApproval.action.proposal.placement, 'local');
    assert.equal(offApproval.noRemember, true);
    assert.equal(offApproval.needsUser, true);

    const offRes = await tool.run(
      {action: 'send', thread_id: offBoard.id},
      {
        toolCallId: 'tc-off-wt',
        emit: () => {},
        approved: offApproval.action,
      },
    );

    assert.equal(offRes.ok, true, offRes.output);
    assert.ok(threads.get(offBoard.id).worktreeId);
    assert.equal(
      threads.get(offBoard.id).board.originThreadId,
      origin.threadId,
    );

    assert.equal(threads.get(offBoard.id).startedBy, 'original-parent');

    // Ordinary move on an already-on-board card does NOT stamp originThreadId.
    const existingCard = await svc.sendToBoard({
      workspaceId: 'p1',
      title: 'Already on board',
    });

    const moveApproval = await tool.policy.approval(
      {action: 'move', thread_id: existingCard.threadId, stage: 'Build'},
      {},
    );

    assert.equal(moveApproval.decision, 'allow');
    assert.equal(moveApproval.action.proposal.createsWorktree, undefined);
    await tool.run(
      {action: 'move', thread_id: existingCard.threadId, stage: 'Build'},
      {
        toolCallId: 'tc-ordinary-move',
        emit: () => {},
        approved: moveApproval.action,
      },
    );

    assert.equal(
      threads.get(existingCard.threadId).board.originThreadId,
      undefined,
    );

    // Write-boundary enforcement: start with a real non-git folder to get a genuine createsWorktree: false proposal,
    // then initialize git INSIDE the exclusive() lock (after any early precheck would have run) before roots() is read.
    const lateGitDir = join(tmpDir, 'late-git');
    mkdirSync(lateGitDir, {recursive: true});
    ctx.store.workspace('p1')!.sources = [
      {kind: 'folder', path: lateGitDir},
    ] as any;

    const nonGitApproval = await tool.policy.approval(
      {action: 'send', title: 'Late git init task'},
      {},
    );

    assert.equal(nonGitApproval.action.proposal.createsWorktree, false);
    const beforeRefuseCount = threads.size;
    const beforeRefuseWts = ctx.store.workspace('p1')!.worktrees?.length ?? 0;

    const origExclusive = ctx.gitLocks.exclusive;
    let injectedGit = false;

    ctx.gitLocks.exclusive = async (_key, _ids, fn) => {
      if (!injectedGit) {
        injectedGit = true;
        initGitRepo(lateGitDir);
      }

      return fn();
    };

    try {
      const refused = await tool.run(
        {action: 'send', title: 'Late git init task'},
        {
          toolCallId: 'tc-late-git',
          emit: () => {},
          approved: nonGitApproval.action,
        },
      );

      assert.equal(injectedGit, true);
      assert.equal(refused.ok, false);
      assert.match(refused.output, /fresh user confirmation/);
      assert.equal(threads.size, beforeRefuseCount);
      assert.equal(
        ctx.store.workspace('p1')!.worktrees?.length ?? 0,
        beforeRefuseWts,
      );

      // Verify Git itself still has only the main checkout (no linked worktree created).
      const wtList = execFileSync(
        'git',
        ['-C', lateGitDir, 'worktree', 'list', '--porcelain'],
        {encoding: 'utf8'},
      );

      const wtEntries = wtList
        .split(/\r?\n/)
        .filter(line => line.startsWith('worktree '));

      assert.equal(wtEntries.length, 1);
    } finally {
      ctx.gitLocks.exclusive = origExclusive;
    }

    // Cloud boundary control: configured Cloud workspace with a folder that has no saved repo metadata.
    // Proposal and unapproved/declined off-board send must require confirmation and make ZERO ctx.cloud.git / host.exists calls,
    // while an approved execution proves the spy observes the real Cloud boundary.
    let cloudGitCalls = 0;
    let cloudExistsCalls = 0;

    ctx.store.workspace('p1')!.cloud = {
      state: 'ready',
      secretFiles: [],
    };

    ctx.store.workspace('p1')!.sources = [
      {kind: 'folder', path: lateGitDir},
    ] as any;

    (ctx as any).cloud = {
      git: () => {
        cloudGitCalls++;

        return {
          roots: ['/workspace/repo'],
          worktreesDir: '/workspace/worktrees',
          g: {
            host: {
              exists: async () => {
                cloudExistsCalls++;

                return false;
              },
            },
          },
        };
      },
    };

    (ctx as any).placements = () => ['cloud'];
    (ctx as any).effectivePlacement = () => 'cloud';

    const cloudOffBoard = ctx.store.createThread(
      'p1',
      'Cloud off-board without repo meta',
      'model-1',
      undefined,
      'cloud',
    );

    const cloudOffApproval = await tool.policy.approval(
      {action: 'send', thread_id: cloudOffBoard.id},
      {},
    );

    assert.equal(cloudOffApproval.action.proposal.placement, 'cloud');
    assert.equal(cloudOffApproval.action.proposal.createsWorktree, true);
    assert.equal(cloudOffApproval.decision, 'ask');
    assert.equal(cloudOffApproval.noRemember, true);
    assert.equal(cloudOffApproval.needsUser, true);
    assert.equal(cloudGitCalls, 0);
    assert.equal(cloudExistsCalls, 0);

    // Unapproved direct call makes zero Cloud calls.
    await assert.rejects(
      () =>
        tool.run(
          {action: 'send', thread_id: cloudOffBoard.id},
          {toolCallId: 'tc-cloud-unapproved', emit: () => {}},
        ),
      /needs the user's approval/,
    );

    assert.equal(cloudGitCalls, 0);
    assert.equal(cloudExistsCalls, 0);

    // Move on an unchecked Cloud off-board thread also requires mandatory confirmation with zero Cloud calls.
    const cloudMoveApproval = await tool.policy.approval(
      {action: 'move', thread_id: cloudOffBoard.id, stage: 'Build'},
      {},
    );

    assert.equal(cloudMoveApproval.action.proposal.placement, 'cloud');
    assert.equal(cloudMoveApproval.action.proposal.createsWorktree, true);
    assert.equal(cloudMoveApproval.decision, 'ask');
    assert.equal(cloudMoveApproval.noRemember, true);
    assert.equal(cloudMoveApproval.needsUser, true);
    assert.equal(cloudGitCalls, 0);
    assert.equal(cloudExistsCalls, 0);

    // Stale Cloud reuse fallback: an off-board thread initially in a known Cloud worktree is auto-allowed to reuse it,
    // then the worktree is removed before run -> must reject BEFORE touching ctx.cloud.git or taking the Cloud Git lock.
    ctx.store.workspace('p1')!.worktrees = [
      {
        id: 'cloud-wt-1',
        createdAt: Date.now(),
        placement: 'cloud',
        repos: [],
      },
    ];

    const cloudReuseThread = ctx.store.createThread(
      'p1',
      'Cloud reuse then gone',
      'model-1',
      'cloud-wt-1',
      'cloud',
    );

    const reuseApproval = await tool.policy.approval(
      {action: 'send', thread_id: cloudReuseThread.id},
      {},
    );

    assert.equal(reuseApproval.decision, 'allow');
    assert.equal(reuseApproval.action.proposal.createsWorktree, undefined);

    // Simulate worktree disappearing before execution.
    ctx.store.workspace('p1')!.worktrees = [];
    threads.get(cloudReuseThread.id).worktreeId = null;

    const staleReuseRes = await tool.run(
      {action: 'send', thread_id: cloudReuseThread.id},
      {
        toolCallId: 'tc-cloud-stale-reuse',
        emit: () => {},
        approved: reuseApproval.action,
      },
    );

    assert.equal(staleReuseRes.ok, false);
    assert.match(staleReuseRes.output, /fresh user confirmation/);
    assert.equal(cloudGitCalls, 0);
    assert.equal(cloudExistsCalls, 0);

    // Positive control: once approved, execution reaches the real ctx.cloud.git + host.exists boundary.
    const cloudApprovedRes = await tool.run(
      {action: 'send', thread_id: cloudOffBoard.id},
      {
        toolCallId: 'tc-cloud-approved',
        emit: () => {},
        approved: cloudOffApproval.action,
      },
    );

    assert.equal(cloudApprovedRes.ok, true, cloudApprovedRes.output);
    assert.equal(cloudGitCalls, 1);
    assert.equal(cloudExistsCalls, 1);

    // Restore local placement and clean sources for remaining assertions.
    delete ctx.store.workspace('p1')!.cloud;
    delete (ctx as any).cloud;
    (ctx as any).placements = () => ['local'];
    (ctx as any).effectivePlacement = () => 'local';
    ctx.store.workspace('p1')!.sources = [];
  } finally {
    rmSync(tmpDir, {recursive: true, force: true});
  }

  // 4. Non-board caller keeps prior autoApprove behavior and does NOT stamp originThreadId.
  const nonBoardThread = ctx.store.createThread(
    'p1',
    'Regular caller',
    'model-1',
    undefined,
    'local',
  );

  const nonBoardTool = boardToolProvider(ctx, nonBoardThread.id).tools!
    .werk_board as any;

  const nonBoardApproval = await nonBoardTool.policy.approval(
    {action: 'send', title: 'Regular thread task'},
    {},
  );

  assert.equal(nonBoardApproval.decision, 'allow');
  assert.equal(nonBoardApproval.needsUser, undefined);
  const nonBoardRes = await nonBoardTool.run(
    {action: 'send', title: 'Regular thread task'},
    {toolCallId: 'tc-nb', emit: () => {}, approved: nonBoardApproval.action},
  );

  const nonBoardCreated = threads.get(JSON.parse(nonBoardRes.output).threadId);
  assert.equal(nonBoardCreated.board.originThreadId, undefined);
  assert.equal(nonBoardCreated.startedBy, undefined);

  // 5. threadAppTool and worktreeAppTool enforce noRemember + needsUser when requireConfirmation is true, only on creation actions.
  const tTool = threadAppTool(
    {
      plan: async input => ({
        threadId: 'child-1',
        title: input.title,
        prompt: input.prompt,
        workspaceId: 'p1',
        worktreeId: null,
        placement: 'local',
        places: [],
      }),
      start: async () => 'started',
      check: async () => 'ok',
    },
    {
      autoApprove: () => true,
      autoApproveWorktree: () => true,
      requireConfirmation: () => true,
    },
  );

  const startGate = await tTool.policy.approval!(
    {action: 'start', title: 'Subtask', prompt: 'Do work'},
    {} as any,
  );

  assert.equal(startGate?.decision, 'ask');
  assert.equal(startGate?.noRemember, true);
  assert.equal(startGate?.needsUser, true);

  const wTool = worktreeAppTool(
    {
      show: async () => 'shown',
      plan: async input =>
        input.action === 'create'
          ? {
              action: 'create',
              branch: input.branch ?? 'feat/x',
              base: 'main',
              from: 'main',
              to: input.branch ?? 'feat/x',
              changes: [],
            }
          : {
              action: 'switch',
              to: 'main',
              from: 'feat/x',
              branch: 'main',
              base: null,
              changes: [],
            },
      apply: async () => 'applied',
    },
    {autoApprove: () => true, requireConfirmation: () => true},
  );

  const wtCreateGate = await wTool.policy.approval!(
    {action: 'create', branch: 'feat/new-wt'},
    {} as any,
  );

  assert.equal(wtCreateGate?.decision, 'ask');
  assert.equal(wtCreateGate?.noRemember, true);
  assert.equal(wtCreateGate?.needsUser, true);

  const wtSwitchGate = await wTool.policy.approval!(
    {action: 'switch', to: 'main'},
    {} as any,
  );

  assert.equal(wtSwitchGate?.decision, 'allow');
  assert.equal(wtSwitchGate?.needsUser, undefined);
});

test('board sendToBoard coalesces duplicate concurrent sends and serializes parallel card worktree creations', async () => {
  const {execFileSync} = await import('node:child_process');
  const {mkdtempSync, realpathSync, rmSync, writeFileSync} =
    await import('node:fs');

  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');

  const tmp = mkdtempSync(join(tmpdir(), 'board-wt-par-'));
  const repoDir = realpathSync(mkdtempSync(join(tmp, 'repo-')));
  const wtDir = join(tmp, 'worktrees');

  try {
    const runGit = (...args: string[]) =>
      execFileSync('git', args, {cwd: repoDir, stdio: 'pipe'});

    runGit('init', '-q', '-b', 'main');
    writeFileSync(join(repoDir, 'README.md'), 'hi\n');
    runGit('add', '.');
    runGit(
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '--no-gpg-sign',
      '-qm',
      'init',
    );

    const {GitLocks} = await import('../src/git/git-locks');
    const {ctx, threads} = makeFakeContext();
    (ctx as any).gitLocks = new GitLocks();

    (ctx.store as any).removeWorktree = (wsId: string, wtId: string) => {
      const ws = ctx.store.workspace(wsId);

      if (ws?.worktrees) {
        ws.worktrees = ws.worktrees.filter(w => w.id !== wtId);
      }
    };

    (ctx.env as any).dataDir = wtDir;
    (ctx.env as any).worktreesDir = wtDir;
    ctx.store.workspace('p1')!.sources = [
      {kind: 'folder', path: repoDir},
    ] as any;

    const events: string[] = [];
    (ctx as any).scripts = {
      runHooksForTrigger: async (
        place: {worktreeId: string | null},
        trigger: string,
      ) => {
        await new Promise(r => setTimeout(r, 35));
        events.push(`hook:${trigger}:${place.worktreeId}`);

        return {ok: true, status: 'succeeded', failedHooks: []};
      },
    };

    const origAdd = ctx.queue.add.bind(ctx.queue);
    ctx.queue.add = ((threadId: string, msg: any, opts?: any) => {
      events.push(`queue:${threads.get(threadId)?.worktreeId}`);

      return origAdd(threadId, msg, opts);
    }) as any;

    const svc = boardService(ctx);
    const existing = ctx.store.createThread(
      'p1',
      'Duplicate board send',
      'model-1',
      undefined,
      'local',
    );

    // Concurrent equivalent sends for the same thread must coalesce into one worktree creation.
    const [dup1, dup2] = await Promise.all([
      svc.sendToBoard({threadId: existing.id}),
      svc.sendToBoard({threadId: existing.id}),
    ]);

    assert.equal(dup1.worktreeId, dup2.worktreeId);
    assert.ok(dup1.worktreeId);

    // Parallel new cards in the same git project must serialize cleanly under a real GitLocks instance.
    const [card1, card2] = await Promise.all([
      svc.sendToBoard({workspaceId: 'p1', title: 'Parallel card alpha'}),
      svc.sendToBoard({workspaceId: 'p1', title: 'Parallel card beta'}),
    ]);

    assert.ok(card1.worktreeId);
    assert.ok(card2.worktreeId);
    assert.notEqual(card1.worktreeId, card2.worktreeId);
    assert.equal(threads.get(card1.threadId).worktreeId, card1.worktreeId);
    assert.equal(threads.get(card2.threadId).worktreeId, card2.worktreeId);
    assert.equal(
      events.filter(c => c.startsWith('hook:worktree:create:')).length,
      3,
      'all three distinct board worktree creations must run worktree:create hooks',
    );

    // Downstream stage prompt queueing must occur unconditionally AFTER worktree:create finishes for all three cards.
    for (const wtId of [dup1.worktreeId, card1.worktreeId, card2.worktreeId]) {
      const hookIdx = events.indexOf(`hook:worktree:create:${wtId}`);
      const queueIdx = events.indexOf(`queue:${wtId}`);
      assert.ok(hookIdx >= 0, 'worktree:create hook must have run');
      assert.ok(queueIdx >= 0, 'stage prompt must have been queued');
      assert.ok(
        queueIdx > hookIdx,
        'board stage queue must wait for worktree:create hook',
      );
    }

    // A stale/conflicting send where the thread gets archived during setup must reject and clean up its unused worktree.
    const staleThread = ctx.store.createThread(
      'p1',
      'Thread archived mid-setup',
      'model-1',
      undefined,
      'local',
    );

    const wtsBeforeStale = (ctx.store.workspace('p1')!.worktrees ?? []).length;
    const queueCountBeforeStale = events.filter(e =>
      e.startsWith('queue:'),
    ).length;

    let staleCreatedPath = '';
    const origRun = (ctx as any).scripts.runHooksForTrigger;

    (ctx as any).scripts.runHooksForTrigger = async (
      place: {worktreeId: string | null},
      trigger: string,
    ) => {
      const res = await origRun(place, trigger);

      if (trigger === 'worktree:create') {
        const wtObj = (ctx.store.workspace('p1')!.worktrees ?? []).find(
          w => w.id === place.worktreeId,
        );

        if (wtObj) staleCreatedPath = wtObj.repos[0]?.path ?? '';
        threads.get(staleThread.id).archivedAt = Date.now();
      }

      return res;
    };

    await assert.rejects(
      () => svc.sendToBoard({threadId: staleThread.id}),
      /changed while setting up/,
    );

    const {existsSync} = await import('node:fs');
    assert.equal(
      (ctx.store.workspace('p1')!.worktrees ?? []).length,
      wtsBeforeStale,
      'unused worktree from rejected stale board send must be removed from store',
    );

    assert.ok(staleCreatedPath.length > 0);
    assert.equal(
      existsSync(staleCreatedPath),
      false,
      'unused worktree directory must be removed from disk on clean rollback',
    );

    assert.equal(
      events.filter(e => e.startsWith('queue:')).length,
      queueCountBeforeStale,
      'rejected stale board send must not queue a stale stage prompt',
    );

    // New-card path: editing ONLY the same stage's prompt (same stage id) mid-setup must reject without queueing
    // a stale prompt and roll back the unused worktree on disk cleanly.
    const wtsBeforeStageEdit = (ctx.store.workspace('p1')!.worktrees ?? [])
      .length;

    const queueBeforeStageEdit = events.filter(e =>
      e.startsWith('queue:'),
    ).length;

    let stageEditPath = '';

    (ctx as any).scripts.runHooksForTrigger = async (
      place: {worktreeId: string | null},
      trigger: string,
    ) => {
      const res = await origRun(place, trigger);

      if (trigger === 'worktree:create') {
        const wtObj = (ctx.store.workspace('p1')!.worktrees ?? []).find(
          w => w.id === place.worktreeId,
        );

        if (wtObj) stageEditPath = wtObj.repos[0]?.path ?? '';
        const ws = ctx.store.workspace('p1')!;
        ws.board = {
          ...ws.board,
          stages: [
            {
              id: 'prepare',
              name: 'Prepare',
              prompt: 'Edited prompt for the same prepare stage',
              gate: 'auto',
            },
          ],
        };
      }

      return res;
    };

    await assert.rejects(
      () => svc.sendToBoard({workspaceId: 'p1', title: 'Stale stage card'}),
      /changed while setting up/,
    );

    assert.equal(
      (ctx.store.workspace('p1')!.worktrees ?? []).length,
      wtsBeforeStageEdit,
      'unused worktree from same-stage prompt edit must be removed from store',
    );

    assert.ok(stageEditPath.length > 0);
    assert.equal(
      existsSync(stageEditPath),
      false,
      'unused worktree from same-stage prompt edit must be removed from disk',
    );

    assert.equal(
      events.filter(e => e.startsWith('queue:')).length,
      queueBeforeStageEdit,
      'rejected same-stage prompt edit must not queue a stale stage prompt',
    );

    // Existing-thread path: editing ONLY the same stage's prompt mid-setup must also reject and preserve a checkout
    // if another thread attaches to it before rollback finishes.
    const existingPromptThread = ctx.store.createThread(
      'p1',
      'Prompt-edit existing thread',
      'm1',
    );

    let inUseRollbackWtId = '';
    let inUseRollbackPath = '';
    let attachedBystanderId = '';

    (ctx as any).scripts.runHooksForTrigger = async (
      place: {worktreeId: string | null},
      trigger: string,
    ) => {
      const res = await origRun(place, trigger);

      if (trigger === 'worktree:create' && place.worktreeId) {
        inUseRollbackWtId = place.worktreeId;
        const wtObj = (ctx.store.workspace('p1')!.worktrees ?? []).find(
          w => w.id === place.worktreeId,
        );

        if (wtObj) inUseRollbackPath = wtObj.repos[0]?.path ?? '';
        const ws = ctx.store.workspace('p1')!;
        ws.board = {
          ...ws.board,
          stages: [
            {
              id: 'prepare',
              name: 'Prepare',
              prompt: 'Second edited prompt for the same prepare stage',
              gate: 'auto',
            },
          ],
        };

        // Do NOT attach yet — wait until rollback (`removeIfUnused`) has already entered `closeWorktree` with 0 threads.
      } else if (
        trigger === 'worktree:archive' &&
        place.worktreeId &&
        place.worktreeId === inUseRollbackWtId &&
        !attachedBystanderId
      ) {
        // Attach a bystander thread AFTER rollback started with 0 threads and acquired the shared removal reservation.
        attachedBystanderId = ctx.store.createThread(
          'p1',
          'Bystander thread',
          'm1',
          place.worktreeId,
          'local',
        ).id;
      }

      return res;
    };

    await assert.rejects(
      () =>
        svc.sendToBoard({
          workspaceId: 'p1',
          threadId: existingPromptThread.id,
        }),
      /changed while setting up/,
    );

    assert.ok(inUseRollbackWtId.length > 0);
    assert.ok(
      (ctx.store.workspace('p1')!.worktrees ?? []).some(
        w => w.id === inUseRollbackWtId,
      ),
      'rollback must preserve a checkout that gained a thread while waiting',
    );

    assert.equal(
      existsSync(inUseRollbackPath),
      true,
      'rollback must keep on-disk directory when checkout is now in use',
    );

    assert.equal(
      ctx.store.thread(attachedBystanderId)?.worktreeId,
      inUseRollbackWtId,
      'bystander thread must remain attached to the preserved worktree',
    );
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
});
