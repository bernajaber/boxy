import {z} from 'zod';

import type {BotFace, BotShape} from './bots.ts';
import {Id, Placement} from './inputs.ts';

/** Recommended model and effort for the board preset and its precreated bots. */
export const RECOMMENDED_BOARD_MODEL_ID = 'gemini-4-neon';
export const RECOMMENDED_BOARD_MODEL_LABEL = 'Gemini 4 Neon';
export const RECOMMENDED_BOARD_EFFORT = 'medium';

/** Matches an enabled model config that corresponds to Gemini 4 Neon across providers. */
export function isRecommendedBoardModel(model: {
  id: string;
  modelId?: string;
  name?: string;
}): boolean {
  const id = model.id.toLowerCase();
  const modelId = model.modelId?.toLowerCase() ?? '';
  const name = model.name?.toLowerCase() ?? '';

  return (
    modelId === RECOMMENDED_BOARD_MODEL_ID ||
    modelId.endsWith(`/${RECOMMENDED_BOARD_MODEL_ID}`) ||
    id === RECOMMENDED_BOARD_MODEL_ID ||
    id.endsWith(`/${RECOMMENDED_BOARD_MODEL_ID}`) ||
    name.includes('gemini 4 neon')
  );
}

/** Whether a stage moves on by itself once the agent finishes, or pauses for the user. */
export const BoardStageGate = z.enum(['auto', 'you']);
export type BoardStageGate = z.infer<typeof BoardStageGate>;

/** One column on a project's board. */
export const BoardStage = z.object({
  id: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(60),
  prompt: z.string().max(4000),
  gate: BoardStageGate,
});
export type BoardStage = z.infer<typeof BoardStage>;

/** A project's board configuration: its ordered stages and optional default model/effort. */
export const WorkspaceBoard = z
  .object({
    stages: z.array(BoardStage).min(1).max(12),
    /** Model id used for new board threads (falls back to thread defaults when unset or unavailable). */
    model: z.string().min(1).max(200).optional(),
    /** Reasoning effort used for new board threads when the model supports it. */
    effort: z.string().min(1).max(40).optional(),
  })
  .refine(
    b =>
      new Set(b.stages.map(s => s.id.trim().toLowerCase())).size ===
      b.stages.length,
    {
      message: 'Board stage IDs must be unique.',
    },
  );
export type WorkspaceBoard = z.infer<typeof WorkspaceBoard>;

/** Where a thread stands inside its current board stage. */
export const BoardCardStatus = z.enum([
  'working',
  'waiting',
  'sent-back',
  'done',
]);
export type BoardCardStatus = z.infer<typeof BoardCardStatus>;

/** Board state attached to a thread when it is on its project's board. */
export interface ThreadBoardState {
  stageId: string;
  status: BoardCardStatus;
  /** Origin thread/card id when this card was created as a continuation from another thread. */
  originThreadId?: string;
  /** When paused at a gate (`status: 'waiting'`), the stage the card wants to move to next. */
  pendingStageId?: string;
  /** Reason provided when sent back from a later stage. */
  sentBackReason?: string;
  /** Stage id it was sent back from. */
  sentBackFrom?: string;
  /** Most recent bot that sent feedback to this card in its current stage. */
  lastBotFeedback?: {
    botId: string;
    botName: string;
    at: number;
  };
  /** Bot check-in state for the current stage. Absent when no check-in has started yet. */
  botReview?: {
    phase: 'waiting' | 'checked' | 'failed';
    pendingBotIds: string[];
    feedbackBotIds: string[];
    /** Bots whose review turn ended in a non-completed status (failed, cancelled, interrupted, etc.). */
    failedBotIds?: string[];
  };
  /** Timestamp of the last stage transition. */
  updatedAt: number;
}

/** The single board preset for bug fixes and features: Prepare -> Build -> Proof. */
export const DEFAULT_BOARD_STAGES: readonly BoardStage[] = [
  {
    id: 'prepare',
    name: 'Prepare',
    prompt: [
      'Before writing production code, establish high-confidence baseline evidence and a clear implementation approach for the builder. Do not implement production code in Prepare (including while addressing Prepare bot feedback).',
      '',
      '- Bug fixes: reproduce the issue up to 3 ways (automated tests, standalone scripts, and the running app; stronger with all 3) and capture real baseline failure evidence. Judge whether an issue is user-facing by its symptom (anything a user sees or experiences in the app, such as error messages, run statuses, banners, or UI state), not by whether the fix touches frontend files. For any user-facing bug, boot a disposable/isolated instance of the running app and capture a real before screenshot or video (or raw HTTP/DB/runtime transcript if a live app run is genuinely impossible, stating the exact limit plainly), saving baseline assets under this thread’s pages folder (`proof/`) so Proof has authentic baseline visuals to compare against.',
      '- New features: gather the relevant codebase context, constraints, prior decisions, and edge cases needed to design the feature.',
      '- Approach: outline which files or abstractions should own the change, which existing patterns to reuse, and why this fixes the root cause rather than patching a symptom.',
      '',
      'Explain what you found and verified in short, clear, readable terms without unnecessary prose. Address any relevant gaps raised by stage bots, then move this thread to Build with werk_board.',
    ].join('\n'),
    gate: 'auto',
  },
  {
    id: 'build',
    name: 'Build',
    prompt: [
      'Build the fix or feature end to end using the baseline evidence and approach from Prepare. Fix the underlying invariant rather than adding call-site band-aids, reuse existing codebase patterns instead of duplicating logic, remove superseded or dead code paths, and avoid speculative abstractions or unrelated edits.',
      '',
      'Review your full git diff before finishing to catch leftovers or drift, add or update tests, and verify checks pass. Explain what you changed and verified in short, clear, readable terms without unnecessary prose. Address any relevant challenges raised by stage bots, then move this thread to Proof with werk_board.',
    ].join('\n'),
    gate: 'auto',
  },
  {
    id: 'proof',
    name: 'Proof',
    prompt: [
      'Collect authentic, verifiable before/after proof for human review: real running-app recordings or screenshots, exact repro commands with raw outputs, benchmarks, and test/check results. Visual proof is essential for the end user to agree that the change actually fixes their issue.',
      '',
      'Judge whether an issue is user-facing by its symptom (anything a user sees or experiences in the app: error messages, run history, status badges, banners, or UI flows), even when the diff only touches backend files. For any UI, visual, or user-facing behavior change, run the real app in an isolated/disposable environment to capture authentic after screenshots or videos matching the unpatched baseline from Prepare (or run the unpatched base commit if baseline captures are missing).',
      '',
      'Never fabricate synthetic UI mockups, canvas diagrams, or hand-coded HTML before/after cards as a substitute for real captured evidence. When using show_page, build a folder in this thread’s pages folder (`proof/`) that embeds the actual captured video/image files (and/or verbatim runtime outputs) in an index.html comparison page, plus a concise `evidence.md` summary so Prepare PR can publish it. Pair it with show_view for scannable check results, metrics, and clickable links. If a live app capture is genuinely impossible (for example, an OS-level or external-service failure), state the exact limit plainly and provide real unpatched vs. fixed runtime transcripts instead of a mockup.',
      '',
      'Keep accompanying text brief and clear without unnecessary prose, with easy access to links, file paths, assets, or other evidence. Address any gaps raised by stage bots, then move this thread to Prepare PR with werk_board (it will pause for user approval before PR preparation begins).',
    ].join('\n'),
    gate: 'you',
  },
  {
    id: 'prepare-pr',
    name: 'Prepare PR',
    prompt: [
      'Prepare the pull request, publish the proof artifacts so reviewers can inspect them outside Boxy, and shepherd the PR until CI and reviews are green.',
      '',
      '- Ticket: create a ticket if one does not already exist for this work, and assign it to yourself.',
      '- Branch and PR: create or rename the branch from the ticket if not already using one, push it, and open the PR.',
      '- Publish evidence: include an `## Evidence` section in the PR description carrying over the Proof stage’s concrete before/after results (repro steps, exact observed before/after outputs, and links to any uploaded screenshots or recordings). Also post a concise verification comment on the Linear ticket (if linked) with the PR link and upload/attach captured proof files from this thread’s `proof/` folder using Linear’s file upload/attachment tools; link those uploaded assets in the PR `## Evidence` section when no public media host is configured.',
      '- CI and reviews: keep an eye on CI checks and review comments from Devhub or Cubic, and address any valid feedback.',
      '- Do not stop until CI is green on both tests and reviews. Once everything is green and ready, ping the user with the PR and ticket links and call werk_board with action "move" to mark the task done.',
    ].join('\n'),
    gate: 'auto',
  },
];

/** Blueprint for a bot precreated when a project enables the board. */
export interface BoardPresetBot {
  stageId: string;
  name: string;
  summary: string;
  face: BotFace;
  shape: BotShape;
  job: string;
  triggerPrompt: string;
}

/** Precreated challenger and hardener bots attached to each board stage on setup. */
export const DEFAULT_BOARD_BOTS: readonly BoardPresetBot[] = [
  {
    stageId: 'prepare',
    name: 'Prepare Challenger',
    summary: 'Tries to break reproduction logic and spots missing context.',
    face: 'citrus',
    shape: 'cushion',
    job: 'You challenge and harden completed work in the Prepare stage before anything gets built. For bug fixes, check whether the agent reproduced the real root cause across automated tests, standalone scripts, and the running app, captured authentic baseline failure evidence (a real before video or screenshots from a running app instance for any bug with a user-visible symptom, even when the likely fix is backend-only) so Proof can compare before and after, and probe for edge cases or false diagnoses. Do not waive running-app baseline captures just because the bug lives in backend code; if a live app run is genuinely impossible, verify the thread stated the exact limit plainly and captured raw runtime/HTTP/DB failure outputs instead. For new features, check whether all relevant codebase context, constraints, and knowledge-base details were gathered and try to break the proposed assumptions. Also challenge the proposed implementation approach if it patches a symptom instead of the root cause, duplicates existing patterns, or puts logic in the wrong layer. Never edit code or capture evidence yourself: when gaps remain, message the thread via werk_threads and instruct the thread to fill those gaps (including recording authentic baseline before videos or screenshots from the running app for user-visible bugs) before moving to Build. If the evidence, context, and approach are already solid with no material gaps, say so briefly in your own chat and do not message the thread.',
    triggerPrompt:
      'Review this thread’s latest completed turn in Prepare. Try to break its reproduction logic, feature research, and proposed approach: point out missing evidence (including authentic baseline before videos or screenshots from a running app for any bug with a user-visible symptom, even if the fix is backend-only), untested assumptions, edge cases, or design choices that patch symptoms instead of the root cause. Never do the work yourself: if concrete gaps remain, message the thread via werk_threads to instruct it on what to capture or fix; if everything is solid, note that here and do not message the thread.',
  },
  {
    stageId: 'build',
    name: 'Build Reviewer',
    summary: 'Hardens architecture, edge cases, and keeps scope tight.',
    face: 'iris',
    shape: 'orb',
    job: 'You challenge and harden completed work in the Build stage. Inspect the actual git diff and surrounding code (not just the agent summary) for architectural soundness, root-cause correctness, scope creep, edge-case bugs, regressions, and unnecessary complexity. Push back on symptom patches or call-site band-aids, duplicated logic, inconsistent codebase patterns, speculative abstractions, and leftover dead code. Never edit code yourself: when concrete issues remain, message the thread via werk_threads and instruct the thread with specific, actionable fixes before it moves to Proof. If the implementation is clean and no material issues remain, say so briefly in your own chat and do not message the thread.',
    triggerPrompt:
      'Review this thread’s latest completed turn in Build by inspecting the actual git diff and surrounding code. Push back on symptom patches, duplicated logic, inconsistent patterns, edge-case bugs, scope creep, speculative abstractions, or leftover dead code. Never edit code yourself: if concrete issues remain, message the thread via werk_threads with clear fix instructions; if everything looks solid, note that here and do not message the thread.',
  },
  {
    stageId: 'proof',
    name: 'Proof Auditor',
    summary: 'Checks before/after evidence and keeps handoff clear.',
    face: 'moss',
    shape: 'drop',
    job: 'You challenge and harden completed work in the Proof stage before human handoff. Authentic visual or runtime proof is essential for the end user to agree that a UI, visual, or user-facing issue is actually fixed. Judge whether an issue is user-facing by its symptom (what the user sees or experiences in the app), never waive running-app screenshots or videos just because the git diff only touches backend files. Inspect what any show_page preview actually contains: strictly reject synthetic HTML UI mockups, canvas.compare diagrams, or hand-coded before/after strings masquerading as app proof. Require real captured screenshots or videos from an isolated running app (or, when a live app capture is genuinely impossible and the thread states why plainly, real unpatched vs. fixed runtime/HTTP/DB transcripts) alongside exact check/test commands and results. Also verify baseline parity: confirm the Before evidence came from running unpatched code (from Prepare or the base commit), not strings typed into an HTML template during Proof, and check that proof assets and a concise evidence summary are saved under the thread’s proof/ folder for Prepare PR to publish. Never record videos, capture screenshots, or build show_page/show_view cards yourself: when authentic proof is missing or synthetic, message the thread via werk_threads with specific instructions on what real evidence to capture and showcase before moving to Prepare PR. If the proof is authentic, complete, and ready for human review, say so briefly in your own chat and do not message the thread.',
    triggerPrompt:
      'Audit this thread’s latest completed turn in Proof before human review. Judge whether the issue is user-facing by its symptom, not by whether frontend files changed: never waive running-app screenshots or videos just because the diff is backend-only. Inspect what any show_page card actually renders and reject synthetic HTML mockups, canvas diagrams, hand-coded Before/After strings, prose-only claims, or metrics-only show_view summaries. Confirm Before evidence came from unpatched code, After evidence came from the fixed running app (or real runtime transcripts with the limit stated plainly if live app capture is genuinely impossible), and proof artifacts are saved in the thread’s proof/ folder for Prepare PR. Never capture evidence or build preview cards yourself: if authentic proof is missing, message the thread via werk_threads instructing it on what real before/after evidence to capture; if it is ready for review, note that here and do not message the thread.',
  },
];

/** Returns a project's configured board stages, falling back to the defaults. The final stage is never gated. */
export function workspaceBoardStages(
  board?: WorkspaceBoard | null,
): readonly BoardStage[] {
  const stages = board?.stages?.length ? board.stages : DEFAULT_BOARD_STAGES;
  const last = stages.at(-1);
  if (!last || last.gate !== 'you') return stages;

  return [...stages.slice(0, -1), {...last, gate: 'auto'}];
}

/** Input to send either a brand-new item (creating a worktree + thread) or an existing thread onto the board. */
export const SendToBoardInput = z.union([
  z.object({
    /** Existing thread to place on the board. */
    threadId: Id,
    stageId: z.string().trim().min(1).max(60).optional(),
    /** Origin board card id when an eligible board card places an off-board thread into a new worktree. */
    originThreadId: Id.optional(),
  }),
  z.object({
    /** Create a new worktree + thread in this project and place it on the board. */
    workspaceId: Id,
    title: z.string().trim().min(1).max(400),
    prompt: z.string().max(20_000).optional(),
    stageId: z.string().trim().min(1).max(60).optional(),
    placement: Placement.optional(),
    /** Optional workspace group to link the created worktree or thread to. */
    workspaceGroupId: Id.optional(),
    /** Origin thread/card id when created as a continuation from another thread. */
    originThreadId: Id.optional(),
  }),
]);
export type SendToBoardInput = z.infer<typeof SendToBoardInput>;

export const MoveBoardCardInput = z.object({
  threadId: Id,
  toStageId: z.string().trim().min(1).max(60),
  reason: z.string().trim().max(2000).optional(),
  /** True when the user moves the card directly (bypasses gates). */
  force: z.boolean().optional(),
  /** Origin board card id when an eligible board card places an off-board thread into a new worktree. */
  originThreadId: Id.optional(),
});
export type MoveBoardCardInput = z.infer<typeof MoveBoardCardInput>;

export const ApproveBoardCardInput = z.object({
  threadId: Id,
});
export type ApproveBoardCardInput = z.infer<typeof ApproveBoardCardInput>;

export const RemoveFromBoardInput = z.object({
  threadId: Id,
});
export type RemoveFromBoardInput = z.infer<typeof RemoveFromBoardInput>;

export const UpdateBoardConfigInput = z.object({
  workspaceId: Id,
  board: WorkspaceBoard,
  /** When true, also update this project's board bots to match `board.model` and `board.effort`. */
  applyModelToBots: z.boolean().optional(),
});
export type UpdateBoardConfigInput = z.infer<typeof UpdateBoardConfigInput>;

export const EnableBoardInput = z.object({
  workspaceId: Id,
});
export type EnableBoardInput = z.infer<typeof EnableBoardInput>;

export interface EnableBoardResult {
  board: WorkspaceBoard;
  createdBotIds: string[];
  usedRecommendedModel: boolean;
  modelId: string | null;
  effort: string | null;
}

export const DeleteBoardInput = z.object({
  workspaceId: Id,
});
export type DeleteBoardInput = z.infer<typeof DeleteBoardInput>;

export interface DeleteBoardResult {
  removedThreadIds: string[];
  deletedBotIds: string[];
}

export interface SendToBoardResult {
  threadId: string;
  worktreeId: string | null;
  stageId: string;
  branch: string | null;
}

export interface MoveBoardCardResult {
  threadId: string;
  stageId: string;
  status: BoardCardStatus;
  pausedForGate?: boolean;
  pendingStageId?: string;
}
