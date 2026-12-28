import type {CoreEvent, TurnStatus} from '@n8n-werk/protocol';
import {LOOP_THREAD_PREFIX} from '@n8n-werk/protocol/constants';
import {answerSummary, runDigest} from '@n8n-werk/protocol/host-api/run-digest';
import type {TriggerEvent} from '@n8n-werk/protocol/host-api/triggers';
import type {GitJobOutcome} from '@n8n-werk/protocol/host-api/types';

import {cardAsks} from '../bots/bot-handoff';
import type {TriggerSource} from './trigger-hub';

export interface CommittedInfo {
  workspaceId: string;
  folderPath: string;
  branch: string;
  hash: string;
  subject: string;
  author: string;
  threadId?: string;
}

/** What the Loop source needs to know about the app's threads and projects. */
export interface LoopSourceDeps {
  thread(threadId: string):
    | {
        title: string;
        workspaceId: string;
        reviewOf?: string;
        board?: {stageId: string; status: string};
      }
    | undefined;
  workspaceName(workspaceId: string): string | undefined;
  /** Human-readable name for a project's board stage id. */
  stageName?(workspaceId: string, stageId: string): string | undefined;
  /** Whether the thread is a bot's conversation, or in a bot's place: bots talk to each other by handoffs, not triggers. */
  ofBot(threadId: string): boolean;
  events(threadId: string): readonly CoreEvent[];
  /** Whether the Board feature flag is enabled; board trigger events are dropped when false. */
  boardEnabled?(): boolean;
  now?(): number;
}

const STATUS_WORDS: Partial<Record<TurnStatus, string>> = {
  completed: 'finished',
  failed: 'failed',
  cancelled: 'was stopped',
  'step-limit': 'ran out of steps',
};

/**
 * Boxy's own happenings, as trigger events: a thread's turn ending, a thread stopping on a card, a queued git
 * change finishing. The app feeds it as things happen; it leaves out reviews and bots' own conversations, so a bot's
 * trigger can't set off another bot's in a loop.
 */
export class LoopTriggerSource implements TriggerSource {
  readonly id = 'loop' as const;
  private emit: ((e: TriggerEvent) => void) | undefined;

  constructor(private readonly deps: LoopSourceDeps) {}

  start(emit: (event: TriggerEvent) => void): void {
    this.emit = emit;
  }

  stop(): void {
    this.emit = undefined;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** A thread of the user's, with the lines every event about it starts with; undefined for ones triggers skip. */
  private place(threadId: string) {
    const t = this.deps.thread(threadId);
    if (!t || t.reviewOf || this.deps.ofBot(threadId)) return undefined;
    const project = this.deps.workspaceName(t.workspaceId);

    return {
      ...t,
      lines: [
        {
          label: 'Thread',
          value: `[${t.title}](${LOOP_THREAD_PREFIX}${threadId})`,
        },
        ...(project ? [{label: 'Project', value: project}] : []),
      ],
    };
  }

  turnFinished(threadId: string): void {
    if (!this.emit) return;
    const p = this.place(threadId);
    if (!p) return;
    const digest = runDigest(this.deps.events(threadId));
    const words = digest.status && STATUS_WORDS[digest.status];
    // A turn cut off by a quit or a full context carries on by itself: not an ending anyone waits for.
    if (!digest.status || !words) return;
    const answer = answerSummary(digest.answer, 300);

    this.emit({
      source: 'loop',
      type: 'thread.finished',
      at: this.now(),
      fields: {status: digest.status, workspace: p.workspaceId},
      summary: `"${p.title}" ${words}`,
      details: [
        ...p.lines,
        ...(digest.error ? [{label: 'Error', value: digest.error}] : []),
        ...(answer ? [{label: 'Its last words', value: answer}] : []),
      ],
      threadId,
    });
  }

  /** Fires `board.stage.finished` once when a board thread completes its stage work and is ready for bot check-in. */
  boardStageFinished(threadId: string): void {
    if (!this.emit || this.deps.boardEnabled?.() === false) return;
    const p = this.place(threadId);
    if (!p?.board || p.board.status === 'done') return;

    const digest = runDigest(this.deps.events(threadId));
    if (digest.status !== 'completed') return;

    const answer = answerSummary(digest.answer, 300);
    const stageName =
      this.deps.stageName?.(p.workspaceId, p.board.stageId) ?? p.board.stageId;

    this.emit({
      source: 'loop',
      type: 'board.stage.finished',
      at: this.now(),
      fields: {stage: p.board.stageId, workspace: p.workspaceId},
      summary: `"${p.title}" finished a turn in ${stageName}`,
      details: [
        ...p.lines,
        {label: 'Stage', value: stageName},
        ...(answer ? [{label: 'Its last words', value: answer}] : []),
      ],
      threadId,
    });
  }

  threadEvent(threadId: string, event: CoreEvent): void {
    if (!this.emit) return;
    if (event.type === 'turn.started')
      return this.started(threadId, event.text);
    if (event.type !== 'approval.request') return;
    const p = this.place(threadId);
    if (!p) return;
    const question = event.action.kind === 'question';

    this.emit({
      source: 'loop',
      type: 'thread.needs-you',
      at: this.now(),
      fields: {
        kind: question ? 'question' : 'approval',
        workspace: p.workspaceId,
      },
      summary: `"${p.title}" ${question ? 'has a question' : 'needs your OK'}`,
      details: [
        ...p.lines,
        {label: 'It asks to', value: cardAsks(event.action)},
      ],
      threadId,
    });
  }

  /**
   * A thread's first turn starting is when it's created as far as anyone watching cares: it has its first message and
   * knows what it is (a review, a bot's), however it was made. A fork starts with turns already, so it isn't new.
   */
  private started(threadId: string, text: string): void {
    const turns = this.deps
      .events(threadId)
      .filter(e => e.type === 'turn.started').length;

    if (turns > 1) return;
    const p = this.place(threadId);
    if (!p) return;
    // The whole ask, as a Linear sync needs it, not just its first line.
    const trimmed = text.trim().replace(/\n{2,}/g, '\n');
    const first =
      trimmed.length > 1000 ? `${trimmed.slice(0, 1000)}…` : trimmed;

    this.emit?.({
      source: 'loop',
      type: 'thread.created',
      at: this.now(),
      fields: {workspace: p.workspaceId},
      summary: `"${p.title}" was started`,
      details: [
        ...p.lines,
        ...(first ? [{label: 'First message', value: first}] : []),
      ],
      threadId,
    });
  }

  archived(threadIds: readonly string[]): void {
    if (!this.emit) return;

    for (const threadId of threadIds) {
      const p = this.place(threadId);
      if (!p) continue;

      this.emit({
        source: 'loop',
        type: 'thread.archived',
        at: this.now(),
        fields: {workspace: p.workspaceId},
        summary: `"${p.title}" was archived`,
        details: p.lines,
        threadId,
      });
    }
  }

  gitFinished(outcome: GitJobOutcome): void {
    if (!this.emit) return;
    const {job, error} = outcome;
    const project = this.deps.workspaceName(job.workspaceId);

    this.emit({
      source: 'loop',
      type: 'git.finished',
      at: this.now(),
      fields: {outcome: error ? 'failed' : 'ok', workspace: job.workspaceId},
      summary: `${job.label} on ${job.place} ${error ? 'failed' : 'worked'}`,
      details: [
        ...(project ? [{label: 'Project', value: project}] : []),
        {label: 'Where', value: job.place},
        ...(error ? [{label: 'Error', value: error}] : []),
      ],
    });
  }

  committed(info: CommittedInfo): void {
    if (!this.emit) return;
    const thread = info.threadId ? this.place(info.threadId) : undefined;
    const project = this.deps.workspaceName(info.workspaceId);
    const shortHash = info.hash.slice(0, 7);
    const subject = info.subject.trim() || '(no message)';
    const clipped =
      subject.length > 80 ? `${subject.slice(0, 80).trimEnd()}…` : subject;

    const header =
      thread?.lines ?? (project ? [{label: 'Project', value: project}] : []);

    this.emit({
      source: 'loop',
      type: 'git.committed',
      at: this.now(),
      fields: {workspace: info.workspaceId},
      summary: `Committed "${clipped}" on ${info.branch}`,
      details: [
        ...header,
        {label: 'Folder', value: info.folderPath},
        {label: 'Branch', value: info.branch},
        {label: 'Commit', value: `${shortHash} ${subject}`},
        ...(info.author ? [{label: 'Author', value: info.author}] : []),
      ],
      ...(thread && info.threadId ? {threadId: info.threadId} : {}),
    });
  }

  boardStageEntered(info: {
    threadId: string;
    stageId: string;
    stageName: string;
    fromStageName?: string;
    branch?: string | null;
  }): void {
    if (!this.emit || this.deps.boardEnabled?.() === false) return;
    const p = this.place(info.threadId);
    if (!p) return;

    this.emit({
      source: 'loop',
      type: 'board.stage.entered',
      at: this.now(),
      fields: {stage: info.stageId, workspace: p.workspaceId},
      summary: `"${p.title}" entered ${info.stageName}`,
      details: [
        ...p.lines,
        {label: 'Stage', value: info.stageName},
        ...(info.fromStageName
          ? [{label: 'From', value: info.fromStageName}]
          : []),
        ...(info.branch ? [{label: 'Branch', value: info.branch}] : []),
      ],
      threadId: info.threadId,
    });
  }

  boardStageLeft(info: {
    threadId: string;
    stageId: string;
    stageName: string;
    toStageName: string;
    branch?: string | null;
  }): void {
    if (!this.emit || this.deps.boardEnabled?.() === false) return;
    const p = this.place(info.threadId);
    if (!p) return;

    this.emit({
      source: 'loop',
      type: 'board.stage.left',
      at: this.now(),
      fields: {stage: info.stageId, workspace: p.workspaceId},
      summary: `"${p.title}" left ${info.stageName} for ${info.toStageName}`,
      details: [
        ...p.lines,
        {label: 'Left stage', value: info.stageName},
        {label: 'Next stage', value: info.toStageName},
        ...(info.branch ? [{label: 'Branch', value: info.branch}] : []),
      ],
      threadId: info.threadId,
    });
  }

  boardSentBack(info: {
    threadId: string;
    stageId: string;
    stageName: string;
    fromStageName: string;
    reason?: string;
    branch?: string | null;
  }): void {
    if (!this.emit || this.deps.boardEnabled?.() === false) return;
    const p = this.place(info.threadId);
    if (!p) return;

    this.emit({
      source: 'loop',
      type: 'board.sent_back',
      at: this.now(),
      fields: {stage: info.stageId, workspace: p.workspaceId},
      summary: `"${p.title}" was sent back from ${info.fromStageName} to ${info.stageName}`,
      details: [
        ...p.lines,
        {label: 'Stage', value: info.stageName},
        {label: 'Sent back from', value: info.fromStageName},
        ...(info.reason ? [{label: 'Reason', value: info.reason}] : []),
        ...(info.branch ? [{label: 'Branch', value: info.branch}] : []),
      ],
      threadId: info.threadId,
    });
  }
}
