import {z} from 'zod';

import {
  ApprovalPolicy,
  CloudMachineSize,
  FavoriteModel,
  FeatureFlagId,
  MAX_ATTACHMENTS,
  MAX_BOT_TEAM_MAX_DEPTH,
  MessageIntent,
  MessageWhileRunning,
  MIN_BOT_TEAM_MAX_DEPTH,
  NetworkAccess,
  StartThreadsIn,
  SubagentAccess,
  ThreadPlacementDefault,
  VoiceInputMode,
} from '../index.ts';
import {
  MAX_WORKSPACE_IMAGE_CHARS,
  WORKSPACE_COLORS,
  WORKSPACE_IMAGE_DATA_URL_RE,
} from './types.ts';

export {
  AddModelInput,
  CredentialInput,
  CredentialUpdate,
  ModelUpdate,
} from '../index.ts';

/**
 * What the renderer may send. The renderer shows untrusted content (agent output),
 * so every call is checked for shape and size in the main process rather than trusted.
 * This module is also bundled into the sandboxed preload, so it can't use Node built-ins.
 */

export const Id = z.string().min(1).max(200);
const text = (max: number) => z.string().max(max);

/** Where a place runs: this computer, or the project's cloud machine. */
export const Placement = z.enum(['local', 'cloud']);

/**
 * A checkout of a project: its main one with a null `worktreeId` (Local, or Cloud with `cloud` placement), or one of
 * its worktrees, which knows its own placement.
 */
export const Place = z.strictObject({
  workspaceId: Id,
  worktreeId: Id.nullable(),
  placement: Placement.optional(),
});
export type Place = z.infer<typeof Place>;

/** What a git call works on: a thread's folders, or a checkout no thread works in yet, as a new thread's before it starts. */
export const Checkout = z.union([Id, Place]);
export type Checkout = z.infer<typeof Checkout>;

const isAbsolutePath = (p: string) =>
  p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');

export const SettingsUpdate = z.strictObject({
  policy: ApprovalPolicy.optional(),
  sandbox: z.boolean().optional(),
  network: NetworkAccess.optional(),
  defaultModelId: Id.optional(),
  /** Models pinned at the top of the composer picker, with their saved effort and context window defaults. */
  favoriteModels: z.array(FavoriteModel).max(50).optional(),
  /** null goes back to choosing automatically. */
  smallModelId: Id.nullable().optional(),
  subagentModelId: Id.nullable().optional(),
  subagentAccess: SubagentAccess.optional(),
  subagentMaxSteps: z.number().int().min(10).max(10_000).optional(),
  /** Up to a day. */
  subagentTimeoutMinutes: z.number().int().min(1).max(1440).optional(),
  subagentMaxConcurrent: z.number().int().min(1).max(64).optional(),
  observerModelId: Id.nullable().optional(),
  decisionModelId: Id.nullable().optional(),
  voiceModelId: text(120).nullable().optional(),
  voiceName: text(60).nullable().optional(),
  voiceSpokenReplies: z.boolean().optional(),
  voiceInputMode: VoiceInputMode.optional(),
  pushSnapshots: z.boolean().optional(),
  messageWhileRunning: MessageWhileRunning.optional(),
  memoryAskFirst: z.boolean().optional(),
  autoWorktrees: z.boolean().optional(),
  autoThreads: z.boolean().optional(),
  startThreadsIn: StartThreadsIn.optional(),
  autoPullDefaultBranch: z.boolean().optional(),
  promptSuggestions: z.boolean().optional(),
  commitAttribution: z.boolean().optional(),
  /** Files git ignores that new worktrees get a copy of, in every project; empty copies nothing. */
  worktreeCopy: z.array(text(200)).max(50).optional(),
  /** Days archived threads are kept before permanent deletion; 0 keeps them forever. */
  archiveRetentionDays: z.number().int().min(0).max(365).optional(),
  turnHistoryMB: z.number().int().min(0).max(1000).optional(),
  maxSteps: z.number().int().min(10).max(10_000).optional(),
  maxImages: z.number().int().min(1).max(500).optional(),
  botTeamMaxDepth: z
    .number()
    .int()
    .min(MIN_BOT_TEAM_MAX_DEPTH)
    .max(MAX_BOT_TEAM_MAX_DEPTH)
    .optional(),
  /** Turns the named feature flags on or off; flags left out keep their state. */
  featureFlags: z.partialRecord(FeatureFlagId, z.boolean()).optional(),
  /** Empty or null clears the saved value. */
  daytonaApiKey: text(4096).nullable().optional(),
  daytonaApiUrl: text(2048).nullable().optional(),
  gitToken: text(4096).nullable().optional(),
  /** Account-wide default for where new threads run when signed in. */
  defaultPlacement: ThreadPlacementDefault.optional(),
  /** Account-wide default cloud sandbox machine size. */
  machineSize: CloudMachineSize.optional(),
  /** Share anonymous product analytics and crash reports. */
  telemetryEnabled: z.boolean().optional(),
});
export type SettingsUpdate = z.infer<typeof SettingsUpdate>;

/** A new or kept source; `id` keeps an existing source's identity and name. */
export const SourceInput = z.discriminatedUnion('kind', [
  z.strictObject({
    id: Id.optional(),
    kind: z.literal('folder'),
    path: text(4096).refine(isAbsolutePath, 'A folder needs an absolute path.'),
  }),
  z.strictObject({
    id: Id.optional(),
    kind: z.literal('repo'),
    url: text(2048).refine(
      u => /^(https?:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)\S+$/.test(u.trim()),
      'A repository needs an https or ssh URL.',
    ),
    branch: text(255).nullable().optional(),
  }),
]);

export type SourceInput = z.infer<typeof SourceInput>;

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** A file to attach: one on disk, which main reads itself, or pasted bytes that have no path. */
export const AttachmentInput = z.union([
  z.strictObject({
    path: text(4096).refine(
      isAbsolutePath,
      'An attachment needs an absolute path.',
    ),
  }),
  z.strictObject({
    name: text(500),
    mediaType: text(200),
    data: z
      .instanceof(Uint8Array)
      .refine(
        d => d.byteLength <= MAX_ATTACHMENT_BYTES,
        'The file is over 20 MB.',
      ),
  }),
]);
export type AttachmentInput = z.infer<typeof AttachmentInput>;

export const MessageInput = z
  .strictObject({
    text: text(200_000),
    attachments: z.array(AttachmentInput).max(MAX_ATTACHMENTS),
    intent: MessageIntent.optional(),
    /** When starting a blank thread in the main checkout, make a new worktree from the default branch and start there. */
    freshWorktree: z.boolean().optional(),
    /**
     * True only from the composer, for text the user wrote there themselves: never for a prompt the app or anything
     * else generated. It lets the turn act on the user's word (save to project memory without a card).
     */
    typed: z.literal(true).optional(),
    /** Optional client origin for telemetry (e.g. `'cli'` for follow-up messages sent from the CLI). */
    source: z.enum(['cli']).optional(),
  })
  .refine(
    m => m.text.trim() || m.attachments.length,
    'A message needs text or an attachment.',
  );
export type MessageInput = z.infer<typeof MessageInput>;

/**
 * A thread started by a client that isn't a window, such as `loop`: made in the project's main checkout with its first
 * message, without opening it, so the app's open thread stays as it is. What's left out is the app's, as for a thread
 * started in the app.
 */
export const StartThreadInput = z
  .strictObject({
    workspaceId: Id,
    /** The id to give it, so the client can follow its events from the first one; a new one when absent. */
    id: Id.optional(),
    text: text(200_000),
    attachments: z.array(AttachmentInput).max(MAX_ATTACHMENTS),
    /** An enabled model, by name or id. */
    model: text(200).optional(),
    effort: text(40).optional(),
    policy: ApprovalPolicy.optional(),
    contextLimit: z.number().int().min(1000).max(100_000_000).optional(),
    /** Nobody is there to answer questions: the agent isn't offered `ask_user`, and decides for itself. */
    unattended: z.boolean().optional(),
    /** Model call limit for the first turn only. */
    maxSteps: z.number().int().min(1).max(10_000).optional(),
    /** Whether to auto-generate a title in the background (default true). */
    autoTitle: z.boolean().optional(),
    /** Whether to run post-turn memory observation after the first turn (default true). */
    observeOnFinish: z.boolean().optional(),
  })
  .refine(
    m => m.text.trim() || m.attachments.length,
    'A message needs text or an attachment.',
  );
export type StartThreadInput = z.infer<typeof StartThreadInput>;

export const QueueMessageInput = z
  .strictObject({
    text: text(200_000),
    attachments: z.array(AttachmentInput).max(MAX_ATTACHMENTS),
    intent: MessageIntent.optional(),
    /** Overrides `messageWhileRunning` (and the bot steer default) for this message. */
    mode: MessageWhileRunning.optional(),
    /** Target thread to queue into; defaults to the active thread. */
    threadId: Id.optional(),
    /**
     * True only from the composer, for text the user wrote there themselves: never for a prompt the app or anything
     * else generated. It lets the turn act on the user's word (save to project memory without a card).
     */
    typed: z.literal(true).optional(),
  })
  .refine(
    m => m.text.trim() || m.attachments.length,
    'A message needs text or an attachment.',
  );
export type QueueMessageInput = z.infer<typeof QueueMessageInput>;

export const WorkspaceIconInput = z.strictObject({
  glyph: z.string().trim().min(1).max(64),
  color: z.enum(WORKSPACE_COLORS),
  image: z
    .string()
    .max(MAX_WORKSPACE_IMAGE_CHARS)
    .regex(WORKSPACE_IMAGE_DATA_URL_RE, 'Not a supported image.')
    .optional(),
  background: z.boolean().optional(),
});

export const WorkspaceInput = z.strictObject({
  name: text(200),
  sources: z.array(SourceInput).max(100),
  /** Omitted keeps the current icon, or picks a random one for a new project; null goes back to the default. */
  icon: WorkspaceIconInput.nullable().optional(),
  /** Omitted keeps the current setting. */
  warnSharedCommits: z.boolean().optional(),
  /** Keeps the project's threads out of long-term memory. Omitted keeps the current setting. */
  memoryOff: z.boolean().optional(),
  /**
   * Files git ignores that new worktrees get a copy of, added to or replacing the account-wide ones. Null goes back to
   * the account-wide setting; omitted keeps the current setting.
   */
  worktreeCopy: z
    .object({
      mode: z.enum(['add', 'replace']),
      patterns: z.array(text(200)).max(50),
    })
    .nullable()
    .optional(),
  /** Where new worktrees on this computer go; null goes back to the app's data folder, omitted keeps the setting. */
  worktreeLocation: z
    .discriminatedUnion('kind', [
      z.strictObject({kind: z.literal('repo')}),
      z.strictObject({
        kind: z.literal('folder'),
        path: z.string().min(1).max(4096),
      }),
    ])
    .nullable()
    .optional(),
  /** Per-project override for where new threads run; null follows the account default. */
  defaultPlacement: ThreadPlacementDefault.nullable().optional(),
  /** Per-project override for cloud machine size; null follows the account default. */
  machineSize: CloudMachineSize.nullable().optional(),
});
export type WorkspaceInput = z.infer<typeof WorkspaceInput>;

/**
 * What a commit does with files other threads changed too: `own` takes only this thread's edits to them (all of a file's
 * changes when they can't be told apart), `all` takes everything in them, `skip` leaves them out.
 */
export const SharedChoice = z.enum(['own', 'all', 'skip']);
export type SharedChoice = z.infer<typeof SharedChoice>;

const MergeStrategy = z.enum(['merge', 'rebase']);

/** A branch name git would accept for a new branch; checked again by git itself. */
export const BranchName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(
    /^[\w][\w./-]*$/,
    'A branch name can use letters, numbers, dots, dashes, underscores and slashes.',
  )
  .refine(
    n =>
      !n.includes('..') &&
      !n.endsWith('/') &&
      !n.endsWith('.lock') &&
      !n.endsWith('.'),
    'Not a valid branch name.',
  );

/** An existing branch, by name, local or remote (`origin/x`). Never starts with a dash, so git can't read it as an
 * option. */
const ExistingBranch = z
  .string()
  .min(1)
  .max(250)
  .regex(/^[^-\s]\S*$/, 'Not a branch name.');

/** A full commit SHA as git prints it: SHA-1, or SHA-256 in repositories that use it. */
const CommitSha = z
  .string()
  .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, 'Not a commit SHA.');

export const DiffScopeInput = z.strictObject({
  stage: z.literal('branch'),
  base: z.string().min(1).max(300),
  head: CommitSha.optional(),
});
export type DiffScopeInput = z.infer<typeof DiffScopeInput>;

export const PostPrReviewInput = z.strictObject({
  prNumber: z.number().int().min(1),
  /** The PR head the reviewed diff was read at. Posting refuses when the PR has moved on since, and GitHub anchors the
   * review and its comments to this commit. */
  headSha: CommitSha,
  event: z.enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']),
  body: z.string().max(50_000),
  comments: z
    .array(
      z
        .strictObject({
          path: z.string().min(1).max(4096),
          /** A multi-line comment's first line, on the same side as `line`, its last. */
          startLine: z.number().int().min(1).optional(),
          line: z.number().int().min(1),
          side: z.enum(['LEFT', 'RIGHT']),
          body: z.string().min(1).max(20_000),
        })
        .refine(c => c.startLine === undefined || c.startLine < c.line, {
          message: 'startLine must come before line.',
          path: ['startLine'],
        }),
    )
    .max(200),
});
export type PostPrReviewInput = z.infer<typeof PostPrReviewInput>;

export const CreateWorktreeInput = z
  .strictObject({
    /** A new branch to cut. Omitted lets Boxy pick one. */
    branch: BranchName.optional(),
    /** The branch, local or remote, to cut it from; omitted starts from the one Local is on. */
    from: ExistingBranch.optional(),
    /** An existing branch to open the worktree on instead of cutting a new one. A remote branch (`origin/x`) gets a
     * local branch of the same name that tracks it. */
    existing: ExistingBranch.optional(),
    /** A GitHub pull request number to fetch and check out into a new worktree. */
    pr: z.number().int().min(1).optional(),
    /** What to call it; defaults to its branch. */
    name: z.string().trim().min(1).max(100).optional(),
    /** Where to make it: beside Local on this computer (default), or on the project's cloud machine. */
    placement: Placement.optional(),
    /** The folder of a worktree made outside Boxy, to add to the sidebar as it is instead of making one. */
    adopt: z.string().min(1).max(4096).optional(),
  })
  .refine(
    i => !i.existing || (!i.branch && !i.from && !i.pr),
    'Pick an existing branch or name a new one, not both.',
  )
  .refine(
    i => !i.adopt || (!i.existing && !i.branch && !i.from && !i.pr),
    'Add a worktree from disk or make a new one, not both.',
  )
  .refine(
    i => !i.pr || (!i.existing && !i.branch && !i.from && !i.adopt),
    'Check out a pull request or a branch, not both.',
  );
export type CreateWorktreeInput = z.infer<typeof CreateWorktreeInput>;

/** A local branch to check out. */
export const LocalBranchName = ExistingBranch;

/** One of a project's repositories, by its folder's name, as `RepoBranchStatus.name` gives it. */
export const RepoName = z.string().min(1).max(255);

export const WorktreeName = z
  .string()
  .trim()
  .min(1, 'Give it a name.')
  .max(100);

export const MergeWorktreeInput = z.strictObject({
  /** Commit the worktree's uncommitted changes first. */
  commit: z.boolean(),
  /** Switch Local to the default branch first, if it is on another one. */
  switchMain: z.boolean(),
});
export type MergeWorktreeInput = z.infer<typeof MergeWorktreeInput>;

export const MergeCurrentInput = z.strictObject({
  /** Commit Local's uncommitted changes first. */
  commit: z.boolean(),
});
export type MergeCurrentInput = z.infer<typeof MergeCurrentInput>;

export const SyncInput = z.strictObject({
  strategy: MergeStrategy,
  /** Commit the uncommitted changes first, so a clash with the base can be resolved in place. */
  commit: z.boolean(),
});
export type SyncInput = z.infer<typeof SyncInput>;

/** The local files, relative to the project's first folder or under `~/`, a cloud machine takes its secrets from. */
export const SecretFiles = z
  .array(
    z
      .string()
      .min(1)
      .max(1024)
      .refine(
        p => !p.startsWith('/') && !p.split(/[\\/]/).includes('..'),
        'A secret file is a path inside the project, or under ~/.',
      ),
  )
  .max(50);

export const ResolveConflictInput = z.strictObject({
  /** The checkout, as `ConflictCheckout.id` gives it. */
  checkout: z.string().regex(/^[0-9a-f]{16}$/),
  /** The conflicted file, relative to the checkout. */
  path: z.string().min(1).max(4096),
  /** The merged text to save, or one side's whole version of the file (which may be its deletion). */
  resolution: z.discriminatedUnion('kind', [
    z.strictObject({kind: z.literal('text'), text: z.string().max(10_000_000)}),
    z.strictObject({kind: z.enum(['mine', 'theirs'])}),
  ]),
});
export type ResolveConflictInput = z.infer<typeof ResolveConflictInput>;

export const RemoveWorktreeInput = z.strictObject({
  /** What happens to the worktree's threads: archived, or moved to Local. */
  threads: z.enum(['archive', 'local']),
  /** Remove it even with uncommitted changes. */
  force: z.boolean(),
  /** Retain an explicitly owned temporary PR ref during removal (local branches are always kept). */
  keepBranch: z.boolean().optional(),
  /** When set, refuse removal if the worktree's current branch no longer matches. */
  expectedBranch: z.string().max(255).optional(),
  /** When set, refuse removal if the worktree's HEAD commit no longer matches. */
  expectedHead: z.string().max(64).optional(),
  /** Expected base branch of the confirmed merged PR, verified against the live PR lookup before removal. */
  prBaseBranch: z.string().max(255).optional(),
  /** Merged pull request number confirmed in the PR tab, verified against the live checkout before removal. */
  expectedPrNumber: z.number().int().positive().optional(),
  /** Full URL of the confirmed merged PR, binding removal to the displayed repository. */
  expectedPrUrl: z.string().max(1000).optional(),
});
export type RemoveWorktreeInput = z.infer<typeof RemoveWorktreeInput>;

/** How a content search matches; comma-separated globs narrow it to files, as in an editor's search panel. */
export const SearchOptions = z.strictObject({
  caseSensitive: z.boolean(),
  wholeWord: z.boolean(),
  regex: z.boolean(),
  include: z.string().max(500),
  exclude: z.string().max(500),
});
export type SearchOptions = z.infer<typeof SearchOptions>;

/** Which entries listDir includes besides what it always shows; both default true, matching the plain listing. */
export const ListDirOptions = z.strictObject({
  dotfiles: z.boolean(),
  ignored: z.boolean(),
});
export type ListDirOptions = z.infer<typeof ListDirOptions>;
