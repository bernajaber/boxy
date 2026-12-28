import {DEFAULT_BOARD_STAGES} from '@n8n-werk/protocol/host-api/board';

import {dedupeWorkspaceSources} from '../../data/host-bindings';
import {migrateLegacySources, type StoredWorktree} from '../../sources';
import type {
  Selection,
  StoredWorkspace,
  StoredThreadMeta,
  ThreadMeta,
} from './types';

/**
 * 1 (absent) stored `folders` on projects; 2 stores `artifacts`; 3 drops the branch each thread was tied to;
 * 4 renames `artifacts` to `sources`; 5 adds the gated Prepare PR stage to existing 3-stage preset boards;
 * 6 upgrades unmodified preset Prepare, Proof, and Prepare PR prompts to require real proof and PR/ticket publishing;
 * 7 updates unmodified preset board stage prompts from `loop_board` / `Loop` to `werk_board` / `Boxy`;
 * 8 deduplicates folder sources on projects that accumulated duplicates across hosts.
 */
export const WORKSPACE_VERSION = 9;

const LEGACY_PREPARE_PROMPT_V5 = [
  'Before writing production code, establish high-confidence baseline evidence and a clear implementation approach for the builder. Do not implement production code in Prepare (including while addressing Prepare bot feedback).',
  '',
  '- Bug fixes: reproduce the issue up to 3 ways (automated tests, standalone scripts, and the running app; stronger with all 3) and capture baseline failure evidence (logs, stack traces, outputs, and for any UI or interactive issue, a before video or screenshots from the running app so Proof has real baseline visuals to compare against).',
  '- New features: gather the relevant codebase context, constraints, prior decisions, and edge cases needed to design the feature.',
  '- Approach: outline which files or abstractions should own the change, which existing patterns to reuse, and why this fixes the root cause rather than patching a symptom.',
  '',
  'Explain what you found and verified in short, clear, readable terms without unnecessary prose. Address any relevant gaps raised by stage bots, then move this thread to Build with loop_board.',
].join('\n');

const LEGACY_PROOF_PROMPT = [
  'Collect concrete before/after proof for human review: videos, screenshots, interactive previews, benchmarks, and check or test outputs. Visual proof is essential for the end user to agree that the change actually fixes their issue.',
  '',
  'For any UI, visual, or user-facing behavior change, showcase before/after videos, screenshots, or an interactive comparison in a live preview card using show_page (build a folder in this thread’s pages folder with the video/image assets and an index.html comparison page, then pass dir to show_page) so the user can watch and inspect the fix directly in the UI. Pair it with show_view for scannable check results, metrics, and clickable links, and use interactive show_page previews or other UI elements whenever they help the user verify the outcome. Do not rely on prose or metrics tables alone when the user needs to see the behavior.',
  '',
  'Keep accompanying text brief and clear without unnecessary prose, with easy access to links, file paths, assets, or other evidence. Address any gaps raised by stage bots, then call loop_board with action "move" to mark the task done.',
].join('\n');

const LEGACY_PROOF_PROMPT_V5 = [
  'Collect concrete before/after proof for human review: videos, screenshots, interactive previews, benchmarks, and check or test outputs. Visual proof is essential for the end user to agree that the change actually fixes their issue.',
  '',
  'For any UI, visual, or user-facing behavior change, showcase before/after videos, screenshots, or an interactive comparison in a live preview card using show_page (build a folder in this thread’s pages folder with the video/image assets and an index.html comparison page, then pass dir to show_page) so the user can watch and inspect the fix directly in the UI. Pair it with show_view for scannable check results, metrics, and clickable links, and use interactive show_page previews or other UI elements whenever they help the user verify the outcome. Do not rely on prose or metrics tables alone when the user needs to see the behavior.',
  '',
  'Keep accompanying text brief and clear without unnecessary prose, with easy access to links, file paths, assets, or other evidence. Address any gaps raised by stage bots, then move this thread to Prepare PR with loop_board (it will pause for user approval before PR preparation begins).',
].join('\n');

const LEGACY_PREPARE_PR_PROMPT_V5 = [
  'Prepare the pull request and shepherd it until CI and reviews are green.',
  '',
  '- Ticket: create a ticket if one does not already exist for this work, and assign it to yourself.',
  '- Branch and PR: create or rename the branch from the ticket if not already using one, push it, and open the PR.',
  '- CI and reviews: keep an eye on CI checks and review comments from Devhub or Cubic, and address any valid feedback.',
  '- Do not stop until CI is green on both tests and reviews. Once everything is green and ready, ping the user with the PR and ticket links and call loop_board with action "move" to mark the task done.',
].join('\n');

const LEGACY_PREPARE_PROMPT_V6 = [
  'Before writing production code, establish high-confidence baseline evidence and a clear implementation approach for the builder. Do not implement production code in Prepare (including while addressing Prepare bot feedback).',
  '',
  '- Bug fixes: reproduce the issue up to 3 ways (automated tests, standalone scripts, and the running app; stronger with all 3) and capture real baseline failure evidence. Judge whether an issue is user-facing by its symptom (anything a user sees or experiences in the app, such as error messages, run statuses, banners, or UI state), not by whether the fix touches frontend files. For any user-facing bug, boot a disposable/isolated instance of the running app and capture a real before screenshot or video (or raw HTTP/DB/runtime transcript if a live app run is genuinely impossible, stating the exact limit plainly), saving baseline assets under this thread’s pages folder (`proof/`) so Proof has authentic baseline visuals to compare against.',
  '- New features: gather the relevant codebase context, constraints, prior decisions, and edge cases needed to design the feature.',
  '- Approach: outline which files or abstractions should own the change, which existing patterns to reuse, and why this fixes the root cause rather than patching a symptom.',
  '',
  'Explain what you found and verified in short, clear, readable terms without unnecessary prose. Address any relevant gaps raised by stage bots, then move this thread to Build with loop_board.',
].join('\n');

const LEGACY_BUILD_PROMPT_V6 = [
  'Build the fix or feature end to end using the baseline evidence and approach from Prepare. Fix the underlying invariant rather than adding call-site band-aids, reuse existing codebase patterns instead of duplicating logic, remove superseded or dead code paths, and avoid speculative abstractions or unrelated edits.',
  '',
  'Review your full git diff before finishing to catch leftovers or drift, add or update tests, and verify checks pass. Explain what you changed and verified in short, clear, readable terms without unnecessary prose. Address any relevant challenges raised by stage bots, then move this thread to Proof with loop_board.',
].join('\n');

const LEGACY_PROOF_PROMPT_V6 = [
  'Collect authentic, verifiable before/after proof for human review: real running-app recordings or screenshots, exact repro commands with raw outputs, benchmarks, and test/check results. Visual proof is essential for the end user to agree that the change actually fixes their issue.',
  '',
  'Judge whether an issue is user-facing by its symptom (anything a user sees or experiences in the app: error messages, run history, status badges, banners, or UI flows), even when the diff only touches backend files. For any UI, visual, or user-facing behavior change, run the real app in an isolated/disposable environment to capture authentic after screenshots or videos matching the unpatched baseline from Prepare (or run the unpatched base commit if baseline captures are missing).',
  '',
  'Never fabricate synthetic UI mockups, canvas diagrams, or hand-coded HTML before/after cards as a substitute for real captured evidence. When using show_page, build a folder in this thread’s pages folder (`proof/`) that embeds the actual captured video/image files (and/or verbatim runtime outputs) in an index.html comparison page, plus a concise `evidence.md` summary so Prepare PR can publish it. Pair it with show_view for scannable check results, metrics, and clickable links. If a live app capture is genuinely impossible (for example, an OS-level or external-service failure), state the exact limit plainly and provide real unpatched vs. fixed runtime transcripts instead of a mockup.',
  '',
  'Keep accompanying text brief and clear without unnecessary prose, with easy access to links, file paths, assets, or other evidence. Address any gaps raised by stage bots, then move this thread to Prepare PR with loop_board (it will pause for user approval before PR preparation begins).',
].join('\n');

const LEGACY_PREPARE_PR_PROMPT_V6 = [
  'Prepare the pull request, publish the proof artifacts so reviewers can inspect them outside Loop, and shepherd the PR until CI and reviews are green.',
  '',
  '- Ticket: create a ticket if one does not already exist for this work, and assign it to yourself.',
  '- Branch and PR: create or rename the branch from the ticket if not already using one, push it, and open the PR.',
  '- Publish evidence: include an `## Evidence` section in the PR description carrying over the Proof stage’s concrete before/after results (repro steps, exact observed before/after outputs, and links to any uploaded screenshots or recordings). Also post a concise verification comment on the Linear ticket (if linked) with the PR link and upload/attach captured proof files from this thread’s `proof/` folder using Linear’s file upload/attachment tools; link those uploaded assets in the PR `## Evidence` section when no public media host is configured.',
  '- CI and reviews: keep an eye on CI checks and review comments from Devhub or Cubic, and address any valid feedback.',
  '- Do not stop until CI is green on both tests and reviews. Once everything is green and ready, ping the user with the PR and ticket links and call loop_board with action "move" to mark the task done.',
].join('\n');

const LEGACY_STAGE_PROMPTS: Record<string, readonly string[]> = {
  prepare: [LEGACY_PREPARE_PROMPT_V5, LEGACY_PREPARE_PROMPT_V6],
  build: [LEGACY_BUILD_PROMPT_V6],
  proof: [LEGACY_PROOF_PROMPT, LEGACY_PROOF_PROMPT_V5, LEGACY_PROOF_PROMPT_V6],
  'prepare-pr': [LEGACY_PREPARE_PR_PROMPT_V5, LEGACY_PREPARE_PR_PROMPT_V6],
};

function migrateBoardStagePrompts(
  board: StoredWorkspace['board'],
): StoredWorkspace['board'] {
  if (!board?.stages?.length) return board;

  let changed = false;
  const stages = board.stages.map(stage => {
    const legacy = LEGACY_STAGE_PROMPTS[stage.id];
    if (!legacy?.includes(stage.prompt.trim())) return stage;

    const currentDefault = DEFAULT_BOARD_STAGES.find(s => s.id === stage.id);
    if (!currentDefault) return stage;

    changed = true;

    return {...stage, prompt: currentDefault.prompt};
  });

  return changed ? {...board, stages} : board;
}

function migratePresetBoard(
  board: StoredWorkspace['board'],
): StoredWorkspace['board'] {
  if (!board?.stages?.length) return board;

  const isLegacyThreeStagePreset =
    board.stages.length === 3 &&
    board.stages[0]?.id === 'prepare' &&
    board.stages[1]?.id === 'build' &&
    board.stages[2]?.id === 'proof';

  if (!isLegacyThreeStagePreset) return board;

  const defaultProof = DEFAULT_BOARD_STAGES.find(s => s.id === 'proof');
  const defaultPreparePr = DEFAULT_BOARD_STAGES.find(
    s => s.id === 'prepare-pr',
  );

  if (!defaultProof || !defaultPreparePr) return board;

  const proofStage = board.stages[2]!;
  const updatedProof = {
    ...proofStage,
    gate: 'you' as const,
    prompt:
      proofStage.prompt.trim() === LEGACY_PROOF_PROMPT
        ? defaultProof.prompt
        : proofStage.prompt,
  };

  return {
    ...board,
    stages: [
      board.stages[0]!,
      board.stages[1]!,
      updatedProof,
      {...defaultPreparePr},
    ],
  };
}

/** workspace.json as it's written. */
export interface StoredWorkspaceFile extends Selection {
  version: number;
  workspaces: StoredWorkspace[];
  threads: StoredThreadMeta[];
}

/** Brings a file an older copy of the app wrote up to WORKSPACE_VERSION. */
export function migrateWorkspace(
  raw: Omit<StoredWorkspaceFile, 'workspaces' | 'activeWorkspaceId'> & {
    workspaces?: StoredWorkspace[];
    projects?: StoredWorkspace[];
    activeWorkspaceId?: string | null;
    activeProjectId?: string | null;
  },
): StoredWorkspaceFile {
  const {
    projects: legacyProjects,
    activeProjectId: legacyActiveProjectId,
    ...base
  } = raw;

  const primary = raw.workspaces ?? [];
  const legacyList = legacyProjects ?? [];
  const rawWorkspaces = (() => {
    if (legacyList.length === 0) return primary;
    if (primary.length === 0) return legacyList;
    const seen = new Set(primary.map(w => w.id));

    return [...primary, ...legacyList.filter(w => !seen.has(w.id))];
  })();

  const activeWorkspaceId =
    raw.activeWorkspaceId || legacyActiveProjectId || null;

  const data = {...base, workspaces: rawWorkspaces, activeWorkspaceId};
  const workspaces = data.workspaces.map(p => {
    const legacy = p as StoredWorkspace & {
      folders?: {name: string; path: string}[];
      artifacts?: StoredWorkspace['sources'];
      showing?: unknown;
      folderBranch?: unknown;
    };

    const {
      folders: _,
      artifacts: _a,
      showing: _s,
      folderBranch: _f,
      ...rest
    } = legacy;

    const worktrees = rest.worktrees?.map(w => {
      // Worktrees used to record how they were made, and a branch to send the project folder back to.
      const {origin: _o, ...kept} = w as StoredWorktree & {origin?: unknown};
      const repos = kept.repos.map(r => {
        const {returnBranch: _r, ...repo} = r as typeof r & {
          returnBranch?: unknown;
        };

        return repo;
      });

      return {...kept, repos};
    });

    const version = data.version ?? 1;
    let board = version < 5 ? migratePresetBoard(rest.board) : rest.board;

    if (version < 7) board = migrateBoardStagePrompts(board);

    const migrated: StoredWorkspace = {
      ...rest,
      ...(board && {board}),
      ...(worktrees && {worktrees}),
      sources: migrateLegacySources(legacy) ?? rest.sources,
    };

    return dedupeWorkspaceSources(migrated).workspace;
  });

  // Threads used to be tied to a branch and moved between places after it; now they stay in their place.
  const threads = (data.threads ?? []).map(t => {
    const {
      branch: _,
      projectId: legacyProjectId,
      ...rest
    } = t as StoredThreadMeta & {branch?: unknown; projectId?: string};

    return {
      ...rest,
      workspaceId: rest.workspaceId || legacyProjectId || '',
    };
  });

  return {...data, workspaces, threads, version: WORKSPACE_VERSION};
}

/** A thread as read from the file, with where it works filled in. */
export function threadFromDisk(t: StoredThreadMeta): ThreadMeta {
  return {
    ...t,
    worktreeId: t.worktreeId ?? null,
    placement: t.placement ?? 'local',
  };
}

/** A thread as written to the file: Local and this computer left out. */
export function threadToDisk({
  worktreeId,
  placement,
  ...rest
}: ThreadMeta): StoredThreadMeta {
  return {
    ...rest,
    ...(worktreeId && {worktreeId}),
    ...(placement === 'cloud' && {placement}),
  };
}
