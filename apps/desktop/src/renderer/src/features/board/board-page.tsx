import {
  type BoardStage,
  workspaceBoardStages,
} from '@n8n-werk/protocol/host-api/board';
import type {Bot} from '@n8n-werk/protocol/host-api/bots';
import type {
  Workspace,
  ThreadSummary,
  Worktree,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  Columns3Icon,
  CornerUpLeftIcon,
  EllipsisIcon,
  GitBranchIcon,
  Link2Icon,
  MessageSquareIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import {useMemo, useState} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {BotFace} from '@/features/bots/bot-face';
import {useBots} from '@/features/bots/use-bots';
import {ModThreadBadges} from '@/features/mods';
import {useSettings} from '@/features/settings/use-settings';
import {host} from '@/lib/host';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

import {BoardOnboarding} from './board-onboarding';
import {ExistingThreadPicker} from './existing-thread-picker';
import {NewTaskPopover} from './new-task-popover';

const BOARD_EVENTS = new Set([
  'board.stage.entered',
  'board.stage.finished',
  'board.stage.left',
  'board.sent_back',
]);

/** Bots that have at least one enabled trigger listening to this project + stage. */
function botsForStage(
  bots: readonly Bot[],
  workspaceId: string,
  stageId: string,
): Bot[] {
  return bots.filter(bot =>
    (bot.triggers ?? []).some(t => {
      if (
        !t.enabled ||
        t.when.source !== 'loop' ||
        !BOARD_EVENTS.has(t.when.event)
      )
        return false;
      const workspaces = t.when.match?.workspace ?? t.when.match?.project;
      if (workspaces?.length && !workspaces.includes(workspaceId)) return false;
      const stages = t.when.match?.stage;
      if (stages?.length && !stages.includes(stageId)) return false;

      return true;
    }),
  );
}

const MAX_TASK_TITLE_LENGTH = 100;

function splitTaskInput(raw: string): {title: string; prompt?: string} {
  const trimmed = raw.trim();
  const lines = trimmed.split(/\r?\n/);
  const firstLine = (lines.find(line => line.trim().length > 0) ?? trimmed)
    .replace(/\s+/g, ' ')
    .trim();

  const truncated = firstLine.length > MAX_TASK_TITLE_LENGTH;
  const title = truncated
    ? `${firstLine.slice(0, MAX_TASK_TITLE_LENGTH - 1).trimEnd()}…`
    : firstLine;

  if (lines.length > 1 || truncated) {
    return {title, prompt: trimmed};
  }

  return {title};
}

function worktreeBranch(
  worktrees: readonly Worktree[],
  worktreeId: string | null,
): string | null {
  if (!worktreeId) return null;
  const w = worktrees.find(x => x.id === worktreeId);

  return w?.repos[0]?.branch ?? w?.name ?? null;
}

type CardDisplayState =
  | 'done'
  | 'needs-approval'
  | 'sent-back'
  | 'bot-failed'
  | 'waiting-gate'
  | 'waiting-bot'
  | 'working'
  | 'idle';

function resolveCardDisplayState(card: ThreadSummary): CardDisplayState {
  const b = card.board;
  if (!b) return 'idle';
  if (b.status === 'done') return 'done';
  if (card.status === 'waiting') return 'needs-approval';
  if (b.status === 'sent-back') return 'sent-back';

  if (
    b.botReview?.phase === 'failed' ||
    (b.botReview?.failedBotIds?.length ?? 0) > 0
  ) {
    return 'bot-failed';
  }

  if (b.status === 'waiting') return 'waiting-gate';

  if (
    b.botReview?.phase === 'waiting' &&
    b.botReview.pendingBotIds.length > 0
  ) {
    return 'waiting-bot';
  }

  if (card.status === 'running') return 'working';

  return 'idle';
}

function cardNeedsAttention(state: CardDisplayState): boolean {
  return (
    state === 'needs-approval' ||
    state === 'waiting-gate' ||
    state === 'sent-back' ||
    state === 'bot-failed'
  );
}

export function BoardPage({
  project,
  threads,
  runningThreadIds,
  onOpenModelSettings,
  onOpenThread,
}: {
  project: Workspace;
  threads: ThreadSummary[];
  runningThreadIds?: ReadonlySet<string>;
  onOpenModelSettings?: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  const stages = useMemo(
    () => workspaceBoardStages(project.board),
    [project.board],
  );

  const botsView = useBots();
  const bots = useMemo(() => botsView?.bots ?? [], [botsView?.bots]);
  const settings = useSettings();

  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [editingStageId, setEditingStageId] = useState<string | null>(null);
  const [sendBackCard, setSendBackCard] = useState<{
    threadId: string;
    toStageId: string;
  } | null>(null);

  const [sendBackReason, setSendBackReason] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deletingBoard, setDeletingBoard] = useState(false);
  const [doneExpanded, setDoneExpanded] = useState(false);

  function markBusy(id: string, busy: boolean) {
    setBusyIds(prev => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);

      return next;
    });
  }

  const activeThreads = useMemo(
    () => threads.filter(t => !t.archivedAt && !t.reviewOf && !t.privateTo),
    [threads],
  );

  const boardThreads = useMemo(
    () => activeThreads.filter(t => Boolean(t.board)),
    [activeThreads],
  );

  const offBoardThreads = useMemo(
    () => activeThreads.filter(t => !t.board),
    [activeThreads],
  );

  const activeBoardThreads = useMemo(
    () => boardThreads.filter(t => t.board?.status !== 'done'),
    [boardThreads],
  );

  const doneThreads = useMemo(
    () =>
      boardThreads
        .filter(t => t.board?.status === 'done')
        .toSorted(
          (a, b) => (b.board?.updatedAt ?? 0) - (a.board?.updatedAt ?? 0),
        ),
    [boardThreads],
  );

  const threadsById = useMemo(
    () => new Map(activeThreads.map(t => [t.id, t])),
    [activeThreads],
  );

  const continuationsByOrigin = useMemo(() => {
    const map = new Map<string, ThreadSummary[]>();

    for (const t of activeThreads) {
      const originId = t.board?.originThreadId ?? t.startedBy;
      if (!originId || originId === t.id) continue;
      const list = map.get(originId);
      if (list) list.push(t);
      else map.set(originId, [t]);
    }

    return map;
  }, [activeThreads]);

  const byStage = useMemo(() => {
    const map = new Map<string, ThreadSummary[]>();
    for (const s of stages) map.set(s.id, []);
    const fallbackId = stages[0]!.id;

    for (const t of activeBoardThreads) {
      const id = map.has(t.board!.stageId) ? t.board!.stageId : fallbackId;
      map.get(id)!.push(t);
    }

    return map;
  }, [stages, activeBoardThreads]);

  const attentionCount = useMemo(
    () =>
      activeBoardThreads.filter(t =>
        cardNeedsAttention(resolveCardDisplayState(t)),
      ).length,
    [activeBoardThreads],
  );

  const editingStage = editingStageId
    ? (stages.find(s => s.id === editingStageId) ?? null)
    : null;

  const botsById = useMemo(() => new Map(bots.map(b => [b.id, b])), [bots]);

  const boardOnlyBotCount = useMemo(
    () =>
      bots.filter(bot => {
        const triggers = bot.triggers ?? [];

        return (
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
          })
        );
      }).length,
    [bots, project.id],
  );

  async function handleSendNew(input: string): Promise<boolean> {
    setError(null);
    const {title, prompt} = splitTaskInput(input);

    try {
      await host.sendToBoard({
        workspaceId: project.id,
        title,
        ...(prompt && {prompt}),
        stageId: stages[0]!.id,
      });

      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));

      return false;
    }
  }

  async function handleSendExisting(threadId: string, stageId: string) {
    if (busyIds.has(threadId)) return;
    markBusy(threadId, true);
    setError(null);

    try {
      await host.sendToBoard({threadId, stageId});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      markBusy(threadId, false);
    }
  }

  async function handleApprove(threadId: string) {
    if (busyIds.has(threadId)) return;
    markBusy(threadId, true);
    setError(null);

    try {
      await host.approveBoardCard({threadId});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      markBusy(threadId, false);
    }
  }

  async function handleMove(
    threadId: string,
    toStageId: string,
    opts?: {reason?: string; force?: boolean},
  ) {
    if (busyIds.has(threadId)) return;
    markBusy(threadId, true);
    setError(null);

    try {
      await host.moveBoardCard({
        threadId,
        toStageId,
        ...(opts?.reason && {reason: opts.reason}),
        force: opts?.force ?? true,
      });

      setSendBackCard(null);
      setSendBackReason('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      markBusy(threadId, false);
    }
  }

  async function handleRemove(threadId: string) {
    if (busyIds.has(threadId)) return;
    markBusy(threadId, true);
    setError(null);

    try {
      await host.removeFromBoard({threadId});
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      markBusy(threadId, false);
    }
  }

  async function handleEnableBoard() {
    setError(null);
    await host.enableBoard({workspaceId: project.id});
  }

  async function handleDeleteBoard() {
    if (deletingBoard) return;
    setDeletingBoard(true);
    setError(null);

    try {
      await host.deleteBoard({workspaceId: project.id});
      setConfirmDeleteOpen(false);
      setEditingStageId(null);
      setSendBackCard(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingBoard(false);
    }
  }

  async function handleSaveStage(updated: BoardStage) {
    const next = stages.map(s => (s.id === updated.id ? updated : s));
    setError(null);
    await host.updateBoardConfig({
      workspaceId: project.id,
      board: {
        ...project.board,
        stages: next,
      },
    });

    setEditingStageId(null);
  }

  async function handleAddStageBot(
    stage: BoardStage,
    name: string,
    job: string,
  ) {
    const folders = project.sources
      .filter(s => s.kind === 'folder')
      .map(s => s.path);

    const model =
      project.board?.model ??
      settings?.defaultModelId ??
      settings?.models[0]?.id;

    await host.saveBot(null, {
      name,
      job,
      mcpServers: [],
      ...(folders.length > 0 && {folders}),
      policy: settings?.policy ?? 'ask',
      ...(model && {model}),
      routines: [],
      triggers: [
        {
          when: {
            source: 'loop',
            event: 'board.stage.finished',
            match: {
              workspace: [project.id],
              stage: [stage.id],
            },
          },
          prompt: `Review this thread’s latest completed turn in ${stage.name} according to your role. Message the thread only if concrete gaps remain; otherwise note that it looks solid here.`,
          enabled: true,
        },
      ],
    });
  }

  if (!project.board && boardThreads.length === 0) {
    return (
      <BoardOnboarding
        project={project}
        onEnable={handleEnableBoard}
        onOpenModelSettings={onOpenModelSettings}
      />
    );
  }

  return (
    <div
      className="relative flex h-full min-h-0 flex-col text-ink"
      onKeyDown={e => {
        if (e.key !== 'Escape') return;

        if (editingStageId) {
          e.stopPropagation();
          setEditingStageId(null);
        } else if (sendBackCard) {
          e.stopPropagation();
          setSendBackCard(null);
        } else if (
          e.target instanceof HTMLElement &&
          (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')
        ) {
          e.stopPropagation();
          e.target.blur();
        }
      }}
    >
      {/* Header + actions */}
      <div className="flex flex-wrap items-center gap-3 px-6 pt-4 pb-2">
        <div className="flex items-center gap-2.5">
          <Columns3Icon size={16} className="text-muted-ink" />
          <h1 className="text-[15px] font-medium tracking-[-0.01em]">
            {project.name} Board
          </h1>
          <span className="rounded-full bg-surface-card px-2 py-0.5 text-[11px] text-muted-ink">
            {boardThreads.length} {boardThreads.length === 1 ? 'task' : 'tasks'}
          </span>
          {attentionCount > 0 && (
            <span className="rounded-full bg-warning-ink/15 px-2 py-0.5 text-[11px] font-medium text-warning-ink">
              {attentionCount} needs you
            </span>
          )}
        </div>

        <div className="ml-auto flex items-center gap-2">
          {offBoardThreads.length > 0 && (
            <ExistingThreadPicker
              project={project}
              threads={offBoardThreads}
              onSelect={threadId =>
                void handleSendExisting(threadId, stages[0]!.id)
              }
            />
          )}
          <NewTaskPopover
            stageName={stages[0]?.name ?? 'Prepare'}
            onSend={handleSendNew}
          />
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  title="Board options"
                  aria-label="Board options"
                  className="text-muted-ink hover:text-ink"
                />
              }
            >
              <EllipsisIcon size={15} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-40">
              <DropdownMenuItem
                variant="destructive"
                onClick={() => setConfirmDeleteOpen(true)}
              >
                <Trash2Icon size={13} />
                Delete board
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {error && (
        <div className="flex items-center justify-between border-b border-danger/25 bg-danger/10 px-6 py-2 text-[12px] text-danger">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-danger/80 hover:text-danger"
          >
            <XIcon size={13} />
          </button>
        </div>
      )}

      {/* Conveyor belt */}
      <div className="flex min-h-0 flex-1 overflow-x-auto px-6 pt-2 pb-5">
        <div className="flex min-w-full items-stretch gap-3">
          {stages.map((stage, idx) => {
            const cards = byStage.get(stage.id) ?? [];
            const stageBots = botsForStage(bots, project.id, stage.id);
            const nextStage = stages[idx + 1];
            const prevStage = stages[idx - 1];

            return (
              <div
                key={stage.id}
                className="flex min-w-[260px] flex-1 flex-col rounded-[14px] border border-hairline-soft bg-surface-card/40"
              >
                {/* Stage header */}
                <div className="flex items-center justify-between gap-2 border-b border-hairline-soft px-3.5 py-2.5">
                  <button
                    type="button"
                    onClick={() => setEditingStageId(stage.id)}
                    className="group flex min-w-0 flex-1 items-center gap-2 text-left"
                    title="Configure stage prompt, gate, and bots"
                  >
                    <span className="text-[12.5px] font-medium text-ink">
                      {stage.name}
                    </span>
                    <span className="text-[11px] text-muted-soft tabular-nums">
                      {cards.length}
                    </span>
                    {stage.gate === 'you' && (
                      <span className="rounded bg-warning-ink/12 px-1.5 py-0.5 text-[10px] font-medium text-warning-ink">
                        Gate
                      </span>
                    )}
                    <SlidersHorizontalIcon
                      size={12}
                      className="ml-auto shrink-0 text-muted-soft opacity-0 transition-opacity group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                    />
                  </button>

                  {stageBots.length > 0 && (
                    <div className="flex shrink-0 items-center -space-x-1">
                      {stageBots.slice(0, 3).map(bot => {
                        const botRunning = Boolean(
                          runningThreadIds?.has(bot.threadId),
                        );

                        return (
                          <span
                            key={bot.id}
                            title={
                              botRunning
                                ? `${bot.name} · Reviewing`
                                : `Bot: ${bot.name}`
                            }
                            className={cn(
                              'rounded-full ring-1',
                              botRunning
                                ? 'animate-pulse ring-success-ink'
                                : 'ring-surface',
                            )}
                          >
                            <BotFace
                              face={bot.face}
                              shape={bot.shape}
                              size={16}
                              seed={bot.name}
                            />
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Cards */}
                <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-2.5">
                  {cards.length === 0 ? (
                    <div className="flex flex-1 items-center justify-center rounded-[10px] border border-dashed border-hairline-soft/70 px-3 py-8 text-center text-[12px] text-muted-soft">
                      {idx === 0
                        ? 'Send a task above to start'
                        : 'Nothing here'}
                    </div>
                  ) : (
                    cards.map(card => {
                      const b = card.board!;
                      const branch = worktreeBranch(
                        project.worktrees,
                        card.worktreeId,
                      );

                      const isBusy = busyIds.has(card.id);
                      const isSendingBack = sendBackCard?.threadId === card.id;
                      const displayState = resolveCardDisplayState(card);
                      const originId = b.originThreadId ?? card.startedBy;
                      const originThread =
                        originId && originId !== card.id
                          ? threadsById.get(originId)
                          : undefined;

                      const continuations =
                        continuationsByOrigin.get(card.id) ?? [];

                      return (
                        <div
                          key={card.id}
                          className={cn(
                            'group flex flex-col gap-2 rounded-[11px] border bg-surface-card p-3 transition-colors',
                            displayState === 'needs-approval'
                              ? 'border-attention-ink/45'
                              : displayState === 'waiting-gate'
                                ? 'border-warning-ink/45'
                                : displayState === 'sent-back' ||
                                    displayState === 'bot-failed'
                                  ? 'border-danger/45'
                                  : 'border-hairline-soft hover:border-hairline',
                          )}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => onOpenThread(card.id)}
                              className="min-w-0 flex-1 text-left text-[13px] font-medium leading-snug text-ink hover:underline"
                            >
                              {card.title}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRemove(card.id)}
                              disabled={isBusy}
                              title="Remove from board"
                              className="shrink-0 rounded p-0.5 text-muted-soft opacity-0 transition-opacity hover:bg-floor-hover hover:text-ink group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                            >
                              <XIcon size={12} />
                            </button>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-ink">
                            <StatusPill state={displayState} />
                            {branch && (
                              <span className="inline-flex max-w-[165px] items-center gap-1 truncate rounded bg-surface px-1.5 py-0.5 font-mono text-[10.5px] text-muted-ink">
                                <GitBranchIcon size={10} className="shrink-0" />
                                <span className="truncate">{branch}</span>
                              </span>
                            )}
                            <span className="ml-auto text-[10.5px] text-muted-soft">
                              {relativeTime(b.updatedAt)}
                            </span>
                          </div>

                          <ModThreadBadges
                            threadId={card.id}
                            workspaceId={project.id}
                            className="flex-wrap"
                          />

                          {(originThread || continuations.length > 0) && (
                            <CardLinksRow
                              originThread={originThread}
                              continuations={continuations}
                              onOpenThread={onOpenThread}
                            />
                          )}

                          {b.status === 'sent-back' && b.sentBackReason && (
                            <p className="rounded-[8px] bg-danger/8 px-2 py-1.5 text-[11.5px] leading-snug text-danger">
                              {b.sentBackReason}
                            </p>
                          )}

                          {(b.botReview?.phase === 'waiting' ||
                            b.botReview?.phase === 'failed' ||
                            (b.botReview?.failedBotIds?.length ?? 0) > 0 ||
                            card.queuedBots?.length ||
                            b.lastBotFeedback) && (
                            <BotActivityRow
                              waitingBotIds={
                                b.botReview?.phase === 'waiting'
                                  ? b.botReview.pendingBotIds
                                  : undefined
                              }
                              failedBotIds={b.botReview?.failedBotIds}
                              queuedBots={card.queuedBots}
                              lastFeedback={b.lastBotFeedback}
                              botsById={botsById}
                              onOpenThread={onOpenThread}
                            />
                          )}

                          {isSendingBack ? (
                            <div className="flex flex-col gap-1.5 pt-1">
                              <input
                                dir="auto"
                                type="text"
                                autoFocus
                                value={sendBackReason}
                                onChange={e =>
                                  setSendBackReason(e.target.value)
                                }
                                onKeyDown={e => {
                                  if (e.key === 'Enter' && !isBusy) {
                                    void handleMove(
                                      card.id,
                                      sendBackCard.toStageId,
                                      {
                                        reason:
                                          sendBackReason.trim() || undefined,
                                        force: true,
                                      },
                                    );
                                  } else if (e.key === 'Escape') {
                                    e.stopPropagation();
                                    setSendBackCard(null);
                                  }
                                }}
                                placeholder="Why send it back?"
                                className="w-full rounded-[7px] border border-hairline bg-surface px-2 py-1 text-[12px] text-ink placeholder:text-muted-soft focus:border-cta focus:outline-none"
                              />
                              <div className="flex items-center justify-end gap-1.5">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 px-2 text-[11px]"
                                  onClick={() => setSendBackCard(null)}
                                >
                                  Cancel
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  className="h-6 px-2 text-[11px]"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleMove(
                                      card.id,
                                      sendBackCard.toStageId,
                                      {
                                        reason:
                                          sendBackReason.trim() || undefined,
                                        force: true,
                                      },
                                    )
                                  }
                                >
                                  Send back
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5 pt-0.5">
                              {b.status === 'waiting' ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  className="h-6 gap-1 px-2 text-[11px]"
                                  disabled={isBusy}
                                  onClick={() => void handleApprove(card.id)}
                                >
                                  <CheckIcon size={11} />
                                  Approve
                                </Button>
                              ) : nextStage ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-6 gap-1 px-2 text-[11px]"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleMove(card.id, nextStage.id, {
                                      force: true,
                                    })
                                  }
                                >
                                  {nextStage.name}
                                  <ArrowRightIcon size={11} />
                                </Button>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  className="h-6 gap-1 px-2 text-[11px]"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleMove(card.id, stage.id, {
                                      force: true,
                                    })
                                  }
                                >
                                  <CheckIcon size={11} />
                                  Mark done
                                </Button>
                              )}

                              {prevStage && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 gap-1 px-2 text-[11px] text-muted-ink hover:text-ink"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setSendBackCard({
                                      threadId: card.id,
                                      toStageId: prevStage.id,
                                    });

                                    setSendBackReason('');
                                  }}
                                >
                                  <CornerUpLeftIcon size={11} />
                                  Back
                                </Button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Collapsible completed section (separate-done-section layout) */}
      {doneThreads.length > 0 && (
        <div className="shrink-0 border-t border-hairline-soft px-6 py-2.5">
          <button
            type="button"
            onClick={() => setDoneExpanded(v => !v)}
            aria-expanded={doneExpanded}
            className="flex w-full items-center gap-2 text-left text-[12.5px] font-medium text-muted-ink transition-colors hover:text-ink"
          >
            <ChevronRightIcon
              size={14}
              className={cn(
                'shrink-0 transition-transform',
                doneExpanded && 'rotate-90',
              )}
            />
            <span>Completed</span>
            <span className="rounded-full bg-surface-card px-2 py-0.5 text-[11px] tabular-nums text-muted-ink">
              {doneThreads.length}
            </span>
          </button>

          {doneExpanded && (
            <div className="mt-2.5 grid max-h-[220px] grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {doneThreads.map(card => {
                const b = card.board!;
                const branch = worktreeBranch(
                  project.worktrees,
                  card.worktreeId,
                );

                const isBusy = busyIds.has(card.id);
                const originId = b.originThreadId ?? card.startedBy;
                const originThread =
                  originId && originId !== card.id
                    ? threadsById.get(originId)
                    : undefined;

                const continuations = continuationsByOrigin.get(card.id) ?? [];
                const lastIdx = stages.length - 1;
                const reopenStage = stages[Math.max(0, lastIdx - 1)];

                return (
                  <div
                    key={card.id}
                    className="group flex flex-col gap-1.5 rounded-[11px] border border-hairline-soft bg-surface-card/70 p-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenThread(card.id)}
                        className="min-w-0 flex-1 text-left text-[12.5px] font-medium leading-snug text-ink hover:underline"
                      >
                        {card.title}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRemove(card.id)}
                        disabled={isBusy}
                        title="Remove from board"
                        className="shrink-0 rounded p-0.5 text-muted-soft opacity-0 transition-opacity hover:bg-floor-hover hover:text-ink group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                      >
                        <XIcon size={12} />
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-ink">
                      <StatusPill state="done" />
                      {branch && (
                        <span className="inline-flex max-w-[150px] items-center gap-1 truncate rounded bg-surface px-1.5 py-0.5 font-mono text-[10.5px] text-muted-ink">
                          <GitBranchIcon size={10} className="shrink-0" />
                          <span className="truncate">{branch}</span>
                        </span>
                      )}
                      <span className="ml-auto text-[10.5px] text-muted-soft">
                        {relativeTime(b.updatedAt)}
                      </span>
                    </div>

                    {(originThread || continuations.length > 0) && (
                      <CardLinksRow
                        originThread={originThread}
                        continuations={continuations}
                        onOpenThread={onOpenThread}
                      />
                    )}

                    {reopenStage && reopenStage.id !== b.stageId && (
                      <div className="flex items-center gap-1.5 pt-0.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 gap-1 px-2 text-[11px] text-muted-ink hover:text-ink"
                          disabled={isBusy}
                          onClick={() =>
                            void handleMove(card.id, reopenStage.id, {
                              force: true,
                            })
                          }
                        >
                          <CornerUpLeftIcon size={11} />
                          Send back to {reopenStage.name}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Stage settings slide-over drawer */}
      {editingStage && (
        <StageDrawer
          key={editingStage.id}
          stage={editingStage}
          bots={botsForStage(bots, project.id, editingStage.id)}
          onClose={() => setEditingStageId(null)}
          onSave={handleSaveStage}
          onAddBot={(name, job) => handleAddStageBot(editingStage, name, job)}
          onOpenBotThread={onOpenThread}
        />
      )}

      <Dialog
        open={confirmDeleteOpen}
        onOpenChange={open => {
          if (!deletingBoard) setConfirmDeleteOpen(open);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete board?</DialogTitle>
            <DialogDescription>
              Deletes the board configuration for &ldquo;{project.name}&rdquo;
              and takes you back to board setup. Your threads and worktrees stay
              intact
              {boardThreads.length > 0 &&
                ` (${boardThreads.length} ${boardThreads.length === 1 ? 'thread' : 'threads'} will be removed from the board)`}
              {boardOnlyBotCount > 0 &&
                `, and ${boardOnlyBotCount} board ${boardOnlyBotCount === 1 ? 'bot' : 'bots'} will be deleted`}
              .
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={deletingBoard}
              onClick={() => setConfirmDeleteOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deletingBoard}
              onClick={() => void handleDeleteBoard()}
            >
              {deletingBoard ? 'Deleting…' : 'Delete board'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function StatusPill({state}: {state: CardDisplayState}) {
  if (state === 'needs-approval') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-attention-ink/15 px-1.5 py-0.5 text-[10.5px] font-medium text-attention-ink">
        <span className="size-1.5 rounded-full bg-attention-ink" />
        Needs approval
      </span>
    );
  }

  if (state === 'waiting-gate') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-warning-ink/15 px-1.5 py-0.5 text-[10.5px] font-medium text-warning-ink">
        <span className="size-1.5 rounded-full bg-warning-ink" />
        Waiting for gate
      </span>
    );
  }

  if (state === 'sent-back') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-danger/15 px-1.5 py-0.5 text-[10.5px] font-medium text-danger">
        <span className="size-1.5 rounded-full bg-danger" />
        Sent back
      </span>
    );
  }

  if (state === 'bot-failed') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-danger/15 px-1.5 py-0.5 text-[10.5px] font-medium text-danger">
        <span className="size-1.5 rounded-full bg-danger" />
        Bot failed
      </span>
    );
  }

  if (state === 'waiting-bot') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-info-ink/15 px-1.5 py-0.5 text-[10.5px] font-medium text-info-ink">
        <span className="size-1.5 animate-pulse rounded-full bg-info-ink" />
        Waiting for bot
      </span>
    );
  }

  if (state === 'done') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-success-ink/15 px-1.5 py-0.5 text-[10.5px] font-medium text-success-ink">
        <span className="size-1.5 rounded-full bg-success-ink" />
        Done
      </span>
    );
  }

  if (state === 'working') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-success-ink/12 px-1.5 py-0.5 text-[10.5px] font-medium text-success-ink">
        <span className="size-1.5 animate-pulse rounded-full bg-success-ink" />
        Working
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-hairline-soft bg-surface px-1.5 py-0.5 text-[10.5px] font-medium text-muted-ink">
      <span className="size-1.5 rounded-full bg-muted-soft" />
      Idle in stage
    </span>
  );
}

function CardLinksRow({
  originThread,
  continuations,
  onOpenThread,
}: {
  originThread?: ThreadSummary;
  continuations: readonly ThreadSummary[];
  onOpenThread: (threadId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1 text-[11px]">
      {originThread && (
        <button
          type="button"
          onClick={() => onOpenThread(originThread.id)}
          className="flex w-full items-center gap-1.5 rounded-[7px] bg-surface/80 px-2 py-1 text-left text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
          title={`Open origin thread: ${originThread.title}`}
        >
          <Link2Icon size={11} className="shrink-0 text-muted-soft" />
          <span className="min-w-0 flex-1 truncate">
            From {originThread.title}
          </span>
        </button>
      )}
      {continuations.map(child => (
        <button
          key={child.id}
          type="button"
          onClick={() => onOpenThread(child.id)}
          className="flex w-full items-center gap-1.5 rounded-[7px] bg-surface/80 px-2 py-1 text-left text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
          title={`Open continuation: ${child.title}`}
        >
          <ArrowRightIcon size={11} className="shrink-0 text-muted-soft" />
          <span className="min-w-0 flex-1 truncate">
            Continued in {child.title}
          </span>
        </button>
      ))}
    </div>
  );
}

function BotActivityRow({
  waitingBotIds,
  failedBotIds,
  queuedBots,
  lastFeedback,
  botsById,
  onOpenThread,
}: {
  waitingBotIds?: string[];
  failedBotIds?: string[];
  queuedBots?: {botId: string; botName: string}[];
  lastFeedback?: {botId: string; botName: string; at: number};
  botsById: ReadonlyMap<string, Bot>;
  onOpenThread: (threadId: string) => void;
}) {
  if (failedBotIds && failedBotIds.length > 0) {
    const firstId = failedBotIds[0];
    const bot = firstId ? botsById.get(firstId) : undefined;
    const extra = failedBotIds.length - 1;
    const label = bot
      ? extra > 0
        ? `${bot.name} +${extra} failed`
        : `${bot.name} failed`
      : 'Stage bot failed';

    return (
      <button
        type="button"
        disabled={!bot}
        onClick={() => bot && onOpenThread(bot.threadId)}
        className="flex w-full items-center gap-1.5 rounded-[7px] bg-danger/8 px-2 py-1 text-left text-[11px] text-danger transition-colors enabled:hover:bg-danger/15 disabled:cursor-default"
      >
        {bot ? (
          <BotFace
            face={bot.face}
            shape={bot.shape}
            size={14}
            seed={bot.name}
          />
        ) : (
          <MessageSquareIcon size={11} className="shrink-0 text-danger" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="size-1.5 shrink-0 rounded-full bg-danger" />
      </button>
    );
  }

  if (waitingBotIds && waitingBotIds.length > 0) {
    const firstId = waitingBotIds[0];
    const bot = firstId ? botsById.get(firstId) : undefined;
    const extra = waitingBotIds.length - 1;
    const label = bot
      ? extra > 0
        ? `Waiting for ${bot.name} +${extra}…`
        : `Waiting for ${bot.name}…`
      : 'Waiting for stage bots…';

    return (
      <button
        type="button"
        disabled={!bot}
        onClick={() => bot && onOpenThread(bot.threadId)}
        className="flex w-full items-center gap-1.5 rounded-[7px] bg-surface px-2 py-1 text-left text-[11px] text-muted-ink transition-colors enabled:hover:bg-floor-hover hover:text-ink disabled:cursor-default"
      >
        {bot ? (
          <BotFace
            face={bot.face}
            shape={bot.shape}
            size={14}
            seed={bot.name}
          />
        ) : (
          <MessageSquareIcon size={11} className="shrink-0 text-muted-soft" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-info-ink" />
      </button>
    );
  }

  if (queuedBots && queuedBots.length > 0) {
    const first = queuedBots[0];
    if (!first) return null;
    const bot = botsById.get(first.botId);
    const extra = queuedBots.length - 1;
    const label =
      extra > 0
        ? `${first.botName} +${extra} queued feedback`
        : `${first.botName} queued feedback`;

    return (
      <button
        type="button"
        disabled={!bot}
        onClick={() => bot && onOpenThread(bot.threadId)}
        className="flex w-full items-center gap-1.5 rounded-[7px] bg-surface px-2 py-1 text-left text-[11px] text-muted-ink transition-colors enabled:hover:bg-floor-hover hover:text-ink disabled:cursor-default"
      >
        {bot ? (
          <BotFace
            face={bot.face}
            shape={bot.shape}
            size={14}
            seed={bot.name}
          />
        ) : (
          <MessageSquareIcon size={11} className="shrink-0 text-muted-soft" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-warning-ink" />
      </button>
    );
  }

  if (!lastFeedback) return null;
  const bot = botsById.get(lastFeedback.botId);

  return (
    <button
      type="button"
      disabled={!bot}
      onClick={() => bot && onOpenThread(bot.threadId)}
      className="flex w-full items-center gap-1.5 rounded-[7px] bg-surface/70 px-2 py-1 text-left text-[11px] text-muted-soft transition-colors enabled:hover:bg-floor-hover hover:text-ink disabled:cursor-default"
    >
      {bot ? (
        <BotFace face={bot.face} shape={bot.shape} size={14} seed={bot.name} />
      ) : (
        <MessageSquareIcon size={11} className="shrink-0" />
      )}
      <span className="min-w-0 flex-1 truncate">
        Feedback from {lastFeedback.botName}
      </span>
      <span className="shrink-0 text-[10px]">
        {relativeTime(lastFeedback.at)}
      </span>
    </button>
  );
}

function StageDrawer({
  stage,
  bots,
  onClose,
  onSave,
  onAddBot,
  onOpenBotThread,
}: {
  stage: BoardStage;
  bots: Bot[];
  onClose: () => void;
  onSave: (stage: BoardStage) => Promise<void>;
  onAddBot: (name: string, job: string) => Promise<void>;
  onOpenBotThread: (threadId: string) => void;
}) {
  const [prompt, setPrompt] = useState(stage.prompt);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [addingBot, setAddingBot] = useState(false);
  const [botName, setBotName] = useState('');
  const [botJob, setBotJob] = useState('');
  const [creatingBot, setCreatingBot] = useState(false);

  async function submit() {
    if (saving) return;
    setSaving(true);
    setSaveError(null);

    try {
      await onSave({
        ...stage,
        prompt,
      });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function submitBot() {
    const trimmedName = botName.trim();
    const trimmedJob = botJob.trim();
    if (creatingBot || !trimmedName || !trimmedJob) return;
    setCreatingBot(true);
    setSaveError(null);

    try {
      await onAddBot(trimmedName, trimmedJob);
      setBotName('');
      setBotJob('');
      setAddingBot(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingBot(false);
    }
  }

  return (
    <div
      className="absolute inset-y-0 right-0 z-20 flex w-[380px] max-w-full flex-col border-l border-hairline bg-surface shadow-xl"
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex items-center justify-between border-b border-hairline-soft px-4 py-3">
        <div className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
          <span>Stage</span>
          <ChevronRightIcon size={13} className="text-muted-soft" />
          <span>{stage.name}</span>
          {stage.gate === 'you' && (
            <span className="ml-1 rounded bg-warning-ink/12 px-1.5 py-0.5 text-[10px] font-medium text-warning-ink">
              Human gate
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-1 text-muted-ink hover:bg-floor-hover hover:text-ink"
        >
          <XIcon size={14} />
        </button>
      </div>

      <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-4">
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="board-stage-prompt"
            className="text-[11.5px] font-medium text-muted-ink"
          >
            Stage instructions
          </label>
          <p className="text-[11px] text-muted-soft">
            Sent to the thread when it enters {stage.name}. The agent decides
            when it is done and calls werk_board.
          </p>
          <textarea
            dir="auto"
            id="board-stage-prompt"
            rows={7}
            maxLength={4000}
            value={prompt}
            onChange={e => setPrompt(e.target.value)}
            className="rounded-[8px] border border-hairline bg-surface-card p-2.5 text-[12.5px] leading-relaxed text-ink focus:border-cta focus:outline-none"
          />
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[11.5px] font-medium text-muted-ink">
              Bots on this stage
            </span>
            {!addingBot && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 gap-1 px-2 text-[11.5px] text-muted-ink hover:text-ink"
                onClick={() => setAddingBot(true)}
              >
                <PlusIcon size={12} />
                Add bot
              </Button>
            )}
          </div>

          {addingBot && (
            <div className="flex flex-col gap-2 rounded-[10px] border border-hairline bg-surface-card p-3">
              <input
                dir="auto"
                type="text"
                autoFocus
                maxLength={60}
                value={botName}
                onChange={e => setBotName(e.target.value)}
                placeholder="Bot name (e.g. Security Challenger)"
                className="rounded-[7px] border border-hairline bg-surface px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-muted-soft focus:border-cta focus:outline-none"
              />
              <textarea
                dir="auto"
                rows={3}
                maxLength={4000}
                value={botJob}
                onChange={e => setBotJob(e.target.value)}
                placeholder={`What should this bot check or challenge during ${stage.name}?`}
                className="rounded-[7px] border border-hairline bg-surface p-2 text-[12px] leading-relaxed text-ink placeholder:text-muted-soft focus:border-cta focus:outline-none"
              />
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11.5px]"
                  disabled={creatingBot}
                  onClick={() => {
                    setAddingBot(false);
                    setBotName('');
                    setBotJob('');
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-[11.5px]"
                  disabled={creatingBot || !botName.trim() || !botJob.trim()}
                  onClick={() => void submitBot()}
                >
                  {creatingBot ? 'Adding…' : 'Add bot'}
                </Button>
              </div>
            </div>
          )}

          {bots.length === 0 ? (
            <p className="rounded-[9px] border border-dashed border-hairline-soft p-3 text-[12px] text-muted-soft">
              No bots attached yet. Add a bot above to challenge or harden work
              in {stage.name}.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {bots.map(bot => (
                <button
                  key={bot.id}
                  type="button"
                  onClick={() => onOpenBotThread(bot.threadId)}
                  className="flex items-center gap-2 rounded-[9px] border border-hairline-soft bg-surface-card px-2.5 py-2 text-left transition-colors hover:border-hairline"
                >
                  <BotFace
                    face={bot.face}
                    shape={bot.shape}
                    size={18}
                    seed={bot.name}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12.5px] font-medium text-ink">
                      {bot.name}
                    </div>
                    <div className="truncate text-[11px] text-muted-soft">
                      {bot.job.split('\n')[0]}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {saveError && (
        <div className="border-t border-danger/25 bg-danger/10 px-4 py-2 text-[12px] text-danger">
          {saveError}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 border-t border-hairline-soft px-4 py-3">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={saving}
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={saving}
          onClick={() => void submit()}
        >
          {saving ? 'Saving…' : 'Save instructions'}
        </Button>
      </div>
    </div>
  );
}
