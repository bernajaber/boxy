import {z} from 'zod';

import {
  Attachment,
  ClientMsg,
  type CoreEvent,
  MAX_ANSWER_CHARS,
  type McpCatalog,
  McpCatalogQuery,
  McpRequest,
  type McpView,
  MemoryChange,
  type MemoryEntry,
  type MemoryLearned,
  type MemoryProposal,
  type MemoryProposalView,
  MemoryQuery,
  type MemoryRevision,
  MemoryScope,
  ScratchpadAppendEntryInput,
  type ScratchpadChangedEvent,
  type ScratchpadEntry,
  type ScratchpadLinkTarget,
  ScratchpadEntryKey,
  type ScratchpadPad,
  ScratchpadPadId,
  ScratchpadReadQuery,
  ScratchpadUpsertEntryInput,
  ScratchpadUpsertPadInput,
  SettingsRequest,
  SubscriptionProvider,
  AddSkillSourceInput,
  InspectSkillRepoInput,
  type InspectSkillRepoResult,
  SkillOpen,
  type SkillSourcesView,
  SkillsQuery,
  type SkillsView,
  UpdateSkillSourceInput,
  type UsageRecord,
} from '../index.ts';
import {
  type AgentSession,
  AgentSessionAgent,
  AgentSessionScope,
  type AgentSessionMatch,
  type AgentSessionTranscript,
  MAX_SESSION_QUERY_CHARS,
} from './agent-sessions.ts';
import type {AppStateChanges, AppStateUpdate} from './app-state-delta.ts';
import type {
  CodeMatch,
  DirEntry,
  FileArtifact,
  ThreadArtifact,
} from './artifacts.ts';
import {
  ApproveBoardCardInput,
  DeleteBoardInput,
  type DeleteBoardResult,
  EnableBoardInput,
  type EnableBoardResult,
  MoveBoardCardInput,
  type MoveBoardCardResult,
  RemoveFromBoardInput,
  SendToBoardInput,
  type SendToBoardResult,
  UpdateBoardConfigInput,
} from './board.ts';
import {
  type Bot,
  type BotActivity,
  BotInput,
  type BotPace,
  type BotsView,
} from './bots.ts';
import type {
  HostCapabilities,
  LocalInvokeName,
  LocalPushName,
} from './capabilities.ts';
import {
  type ChecksView,
  CreatePullRequestInput,
  type PullRequestDraft,
  SuggestPullRequestInput,
} from './checks.ts';
import type {CodeGuideSnapshot} from './code-guide.ts';
import {CommentOp, type CommentThread} from './comments.ts';
import {
  type FeedbackDiagnosticReport,
  type FeedbackReceipt,
  FeedbackSubmitInput,
  InterviewRequestInput,
} from './feedback.ts';
import {
  type ImportResult,
  type ImportScan,
  ImportSelection,
} from './imports.ts';
import {
  AddModelInput,
  BranchName,
  Checkout,
  CreateWorktreeInput,
  CredentialInput,
  CredentialUpdate,
  DiffScopeInput,
  Id,
  ListDirOptions,
  LocalBranchName,
  RepoName,
  MergeCurrentInput,
  MergeWorktreeInput,
  MAX_ATTACHMENT_BYTES,
  MessageInput,
  ModelUpdate,
  Place,
  Placement,
  PostPrReviewInput,
  WorkspaceInput,
  QueueMessageInput,
  RemoveWorktreeInput,
  ResolveConflictInput,
  SearchOptions,
  SecretFiles,
  SettingsUpdate,
  SharedChoice,
  StartThreadInput,
  SyncInput,
  WorktreeName,
} from './inputs.ts';
import type {invokeChannels, pushChannels} from './ipc-channels.ts';
import {type LinkPreviewResult, LinkPreviewUrl} from './link-preview.ts';
import {
  DiscoveredMemoryItem,
  MAX_DISCOVERED_ITEMS,
  type ProjectMemoryDiscovery,
  type ProjectMemoryDiscoveryProgress,
} from './memory-discovery.ts';
import {
  ModApplyImportInput,
  type ModApplyImportResult,
  ModCreateGroupInput,
  ModExportInput,
  type ModExportResult,
  type ModImportPreview,
  ModOpenImportInput,
  type ModEventPayload,
  type ModPromptRequest,
  ModPromptResponseInput,
  type ModThreadDraft,
  type ModUiEffect,
  ModGroupId,
  ModId,
  ModRenameGroupInput,
  ModRpcInput,
  ModSetEnabledInput,
  ModSetWorkspacesInput,
  ModSetGroupEnabledInput,
  ModSetGroupInput,
  ModSetSecretsInput,
  ModSetSettingsInput,
  ModUiActionInput,
  ModUiErrorInput,
  ModUiRenderInput,
  type ModUiRenderResult,
  type ModUiSnapshot,
  type ModsView,
} from './mods.ts';
import {type PaneCommand, PaneCommandAck, ThreadUiLayout} from './panes.ts';
import {type ListeningPort, StopPortInput} from './ports.ts';
import {
  type AgentReviewRun,
  type ReviewGuide,
  ReviewQuestion,
  ReviewState,
} from './review.ts';
import {
  CreateHookInput,
  CreateScriptInput,
  type WorkspaceHook,
  type WorkspaceScript,
  RunScriptInput,
  type ScriptRunState,
  type ScriptsView,
  UpdateHookInput,
  UpdateScriptInput,
} from './scripts.ts';
import type {
  ThreadExportSummary,
  ThreadImportPreview,
} from './thread-bundle.ts';
import {type ThreadRoutine, ThreadRoutineInput} from './thread-routines.ts';
import {
  TodoCreateInput,
  type TodoItem,
  type TodoPostCommentResult,
  TodoSourceId,
  type TodoSourceStatus,
  TodoSourceUpdateInput,
  type TodosSnapshot,
  TodoUpdateInput,
} from './todos.ts';
import type {
  AccountStatus,
  ChatGptSignInCompleteResult,
  ChatGptSignInStart,
  ClaudeCliUpdateStatus,
  SubscriptionCliStatus,
  AgentStaging,
  AgentTranscript,
  AppSettings,
  BotQueuePauseReason,
  BranchChoice,
  OutsideWorktree,
  BranchLog,
  BranchPr,
  BtwEvent,
  CatalogProviderSummary,
  DetectedLocalProvider,
  CloudProgressEvent,
  ConflictState,
  DevDataState,
  EarlierEventsPage,
  ToolCallDetail,
  FileDiff,
  GhTokenSyncResult,
  GitHubReposResult,
  TerminalAppearanceCatalog,
  StorageOptimizeResult,
  StorageUsage,
  GitJobOutcome,
  GitState,
  InstalledFont,
  LocalBranch,
  PostPrReviewResult,
  PullRequestChoice,
  PlaceTabs,
  LinearIssue,
  ProjectActivity,
  ProjectLinearView,
  GroupLinearIssues,
  ProjectLaunchResult,
  WorkspaceIssues,
  ProviderSummary,
  QueuedMessage,
  SecretFileChoice,
  SessionInfo,
  ThreadSpend,
  SharedFile,
  StagedChange,
  ThreadEventsSince,
  TerminalShellConfig,
  TerminalSnapshot,
  TerminalTab,
  ThreadContext,
  ThreadSummary,
  ToolTab,
  UnstagedChange,
  UsageHourlyReport,
  UsageReport,
  AppState,
  WorktreeResult,
  WorktreeStatus,
} from './types.ts';

/**
 * The renderer <-> main contract. Each entry is one `ipcRenderer.invoke` call on the channel of
 * the same name in `invokeChannels`: a schema for its arguments, checked in main before the
 * handler runs, and its result type. The preload API and the main handler table derive from it.
 */
interface InvokeDef<Args extends z.ZodTuple, Result> {
  args: Args;
  /** Type-only marker for the result. */
  result?: Result;
}

const returns =
  <Result = void>() =>
  <Args extends z.ZodTuple>(args: Args): InvokeDef<Args, Result> => ({args});

const none = z.tuple([]);
const DevDataId = z
  .string()
  .regex(/^[\w.-]+$/)
  .max(200);

const BrowserId = z
  .string()
  .regex(/^browser:[\w-]+$/)
  .max(200);

/** Longest find query; Chrome's own find bar takes about this much. */
const FIND_MAX = 1000;

const Paths = z.array(z.string().min(1).max(4096)).max(10_000);

/**
 * When the desktop app stops the computer from going to sleep on its own: never, while an agent is working (a turn is
 * running in some thread), or for as long as the app runs.
 */
export const KeepAwakeMode = z.enum(['off', 'agents', 'always']);
export type KeepAwakeMode = z.infer<typeof KeepAwakeMode>;

/** macOS / OS microphone permission status for realtime voice control. */
export type VoiceMicStatus =
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'not-determined'
  | 'unknown';

export const VoiceRealtimeConnectInput = z.object({
  sdp: z.string().min(1).max(200_000),
  model: z.string().min(1).max(120).optional(),
  outputModalities: z
    .array(z.enum(['text', 'audio']))
    .min(1)
    .max(2)
    .optional(),
  voice: z.string().min(1).max(60).optional(),
});

export type VoiceRealtimeConnectInput = z.infer<
  typeof VoiceRealtimeConnectInput
>;

export interface VoiceRealtimeConnectResult {
  sdp: string;
  model: string;
}

const GroupId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[\w.-]+$/);

const TaskId = z.string().trim().min(1).max(300);

const GroupLinks = {
  issueIds: z
    .array(
      z
        .string()
        .trim()
        .max(100)
        .regex(/^[a-z][a-z0-9]*-\d+$/i)
        .toUpperCase(),
    )
    .max(200),
  linearProjectIds: z.array(GroupId).max(100),
  linearInitiativeIds: z.array(GroupId).max(50).optional(),
};

export const VoiceRealtimeSessionInput = z.object({
  provider: z.enum(['google', 'xai']),
  model: z.string().min(1).max(120).optional(),
});

export type VoiceRealtimeSessionInput = z.infer<
  typeof VoiceRealtimeSessionInput
>;

export interface VoiceRealtimeSessionResult {
  provider: 'google' | 'xai';
  model: string;
  wsUrl: string;
  protocols?: string[];
}

export interface ContextMenuRequest {
  x: number;
  y: number;
  isEditable: boolean;
  selectionText: string;
  linkURL: string;
  misspelledWord: string;
  dictionarySuggestions: string[];
  editFlags: {
    canUndo: boolean;
    canRedo: boolean;
    canCut: boolean;
    canCopy: boolean;
    canPaste: boolean;
    canSelectAll: boolean;
  };
  isDev: boolean;
}

export const ContextMenuActionInput = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum([
      'undo',
      'redo',
      'cut',
      'copy',
      'paste',
      'pasteAndMatchStyle',
      'selectAll',
    ]),
  }),
  z.object({kind: z.literal('replaceMisspelling'), word: z.string()}),
  z.object({kind: z.literal('copyLink'), url: z.string()}),
  z.object({
    kind: z.literal('inspectElement'),
    x: z.number(),
    y: z.number(),
  }),
]);
export type ContextMenuAction = z.infer<typeof ContextMenuActionInput>;

const HexColor = z.string().regex(/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);

export const TitleBarOverlayAppearanceInput = z.object({
  dark: z.boolean(),
  color: HexColor.optional(),
  symbolColor: HexColor.optional(),
});

export type TitleBarOverlayAppearance = z.infer<
  typeof TitleBarOverlayAppearanceInput
>;

export const invokes = {
  getSettings: returns<AppSettings>()(none),
  updateSettings: returns<AppSettings>()(z.tuple([SettingsUpdate])),
  getCatalog: returns<CatalogProviderSummary[]>()(none),
  /** Re-fetches the models.dev catalog now, bypassing the on-disk cache, and returns the updated list. */
  refreshCatalog: returns<CatalogProviderSummary[]>()(none),
  getProviders: returns<ProviderSummary[]>()(none),
  /** Probes well-known local inference servers (Ollama, LM Studio) on this machine. */
  detectLocalProviders: returns<DetectedLocalProvider[]>()(none),
  addCredential: returns<AppSettings>()(z.tuple([CredentialInput])),
  updateCredential: returns<AppSettings>()(z.tuple([Id, CredentialUpdate])),
  /** Reads the decrypted custom headers for a single credential, only when its editor is opened. */
  getCredentialHeaders: returns<Record<string, string>>()(z.tuple([Id])),
  removeCredential: returns<AppSettings>()(z.tuple([Id])),
  /** Checks a saved credential against its provider; the result arrives as its `status`. */
  testCredential: returns<AppSettings>()(z.tuple([Id])),
  /** Checks whether a local CLI subscription session (e.g. Claude Code) is already signed in, without enabling or saving anything. */
  subscriptionCliStatus: returns<SubscriptionCliStatus | null>()(
    z.tuple([SubscriptionProvider]),
  ),
  /** Checks the installed local Claude Code CLI version against the latest published release. */
  claudeCliVersion: returns<ClaudeCliUpdateStatus | null>()(none),
  /** Updates the local Claude Code CLI and optionally re-discovers models for the given credential. */
  updateClaudeCli: returns<ClaudeCliUpdateStatus>()(z.tuple([Id.optional()])),
  /** Signs in with a Claude or ChatGPT subscription and saves (or reconnects) the credential. */
  signInSubscription: returns<AppSettings>()(
    z.tuple([SubscriptionProvider, Id.optional()]),
  ),
  /** Cancels an in-progress Claude or ChatGPT subscription sign-in. */
  cancelSubscriptionSignIn: returns()(z.tuple([SubscriptionProvider])),
  /** Starts a two-step ChatGPT subscription sign-in (for remote/web hosts) and returns the authorize URL. */
  startChatGptSignIn: returns<ChatGptSignInStart>()(z.tuple([Id.optional()])),
  /** Finishes a two-step ChatGPT subscription sign-in using the pasted callback URL. */
  completeChatGptSignIn: returns<ChatGptSignInCompleteResult>()(
    z.tuple([Id, z.string().trim().min(1).max(8192)]),
  ),
  /** Cancels an in-progress two-step ChatGPT subscription sign-in. */
  cancelChatGptSignIn: returns()(z.tuple([Id])),
  /** Discovers the models a gateway credential (such as Bifrost) currently allows. */
  discoverCredentialModels: returns<CatalogProviderSummary['models']>()(
    z.tuple([Id]),
  ),
  /** Tests a replacement key on this model's endpoint, saving it only when the provider accepts the call. */
  testModelKey: returns<AppSettings>()(
    z.tuple([Id, z.string().trim().min(1).max(4096)]),
  ),
  addModels: returns<AppSettings>()(z.tuple([z.array(AddModelInput).max(200)])),
  updateModel: returns<AppSettings>()(z.tuple([Id, ModelUpdate])),
  removeModel: returns<AppSettings>()(z.tuple([Id])),
  /** Runs the open thread on this model, and makes it the default for new threads. */
  selectModel: returns<AppSettings>()(z.tuple([Id])),
  /** Any settings change, as every client sends it, e.g. a proposal card saving the API key the user typed. */
  settings: returns<AppSettings>()(z.tuple([SettingsRequest])),
  getAppState: returns<AppState>()(none),
  /** The way from an app state a window has (null for none) to now; see app-state-delta.ts. Transports call it, not views. */
  getAppStateChanges: returns<AppStateChanges>()(
    z.tuple([
      z
        .object({epoch: z.string().max(100), seq: z.number().int().min(0)})
        .nullable(),
    ]),
  ),
  pickFolders: returns<string[]>()(z.tuple([z.string().max(1024).optional()])),
  /** Lists recent GitHub repositories via the local `gh` CLI and returns default App data paths. */
  listGitHubRepos: returns<GitHubReposResult>()(none),
  /** Clones a git repository into App data (or a chosen parent folder) and returns its local path. */
  cloneGitHubRepo: returns<string>()(
    z.tuple([
      z.strictObject({
        url: z.string().min(1).max(2048),
        /** Set when picked from the GitHub list so `gh repo clone` uses the user's configured protocol (SSH/HTTPS). */
        githubRepo: z
          .string()
          .regex(/^[\w.-]+\/[\w.-]+$/)
          .max(256)
          .nullable()
          .optional(),
        parentDir: z.string().min(1).max(4096).nullable().optional(),
      }),
    ]),
  ),
  /** Creates a new empty folder in App data (or a chosen parent folder) and returns its local path. */
  createWorkspaceFolder: returns<string>()(
    z.tuple([
      z.strictObject({
        name: z.string().min(1).max(200),
        parentDir: z.string().min(1).max(4096).nullable().optional(),
      }),
    ]),
  ),
  wslDistros:
    returns<{name: string; default: boolean; rootPath: string}[]>()(none),
  createWorkspace: returns()(z.tuple([WorkspaceInput])),
  /** Opens the Personal project on ~/Boxy/Personal, creating the folder and the project when they don't exist. */
  createPersonalWorkspace: returns()(none),
  updateWorkspace: returns()(z.tuple([Id, WorkspaceInput])),
  moveThreadToGroup: returns()(z.tuple([Id, GroupId, Id])),
  moveWorktreesToGroup: returns()(
    z.tuple([Id, GroupId, z.array(Id).min(1).max(1000)]),
  ),
  /** Orders a workspace's named projects as listed, as the sidebar shows them. */
  reorderWorkspaceGroups: returns()(z.tuple([Id, z.array(GroupId).max(1000)])),
  workspaceGroupImpact: returns<{
    name: string;
    worktrees: number;
    threads: number;
    /** Active entries in the project's own memory, deleted with it. */
    memories: number;
    links: number;
    revision: string;
  }>()(z.tuple([Id, GroupId])),
  deleteWorkspaceGroup: returns()(
    z.tuple([Id, GroupId, z.string().length(64)]),
  ),
  saveWorkspaceGroup: returns()(
    z.tuple([
      Id,
      z.object({
        id: GroupId,
        name: z.string().trim().min(1).max(200),
        description: z.string().max(10_000),
        worktreeIds: z.array(Id).max(1000),
        ...GroupLinks,
        taskIds: z.array(TaskId).max(1000).optional(),
        notes: z.string().max(100_000),
        autoLinearStatus: z.boolean().optional(),
        icon: z
          .string()
          .max(200)
          .nullable()
          .transform(v => v ?? undefined)
          .optional(),
        status: z
          .enum(['planned', 'in_progress', 'paused', 'completed', 'canceled'])
          .nullable()
          .transform(v => v ?? undefined)
          .optional(),
        priority: z
          .enum(['urgent', 'high', 'medium', 'low', 'none'])
          .nullable()
          .transform(v => v ?? undefined)
          .optional(),
        targetDate: z
          .string()
          .max(100)
          .nullable()
          .transform(v => v ?? undefined)
          .optional(),
        archivedAt: z
          .number()
          .finite()
          .nullable()
          .transform(v => v ?? undefined)
          .optional(),
        leadThreadId: Id.nullable()
          .transform(v => v ?? undefined)
          .optional(),
      }),
      z.enum(['create', 'edit']).optional(),
    ]),
  ),
  deleteWorkspace: returns()(z.tuple([Id])),
  /** Moves a project to this position in the sidebar's list. */
  moveWorkspace: returns()(z.tuple([Id, z.number().int().min(0)])),
  /**
   * Selects the project with a blank thread; the thread is created when its first message is sent. With a worktree id
   * the thread will work there, else in Local. With `cloud` placement it runs in its own cloud sandbox instead. With a
   * parent thread's id it's a sub-thread of that thread: it works where the parent does and starts linked to it.
   * Without a worktree or parent, the fifth argument selects its named project.
   */
  newThread: returns()(
    z.tuple([
      Id,
      Id.nullable().optional(),
      Placement.nullable().optional(),
      Id.nullable().optional(),
      GroupId.optional(),
    ]),
  ),
  /** Creates an empty thread in a checkout so code review (guide, comments, agent review) has a place to live. */
  createReviewThread: returns<string>()(
    z.tuple([
      Id,
      Id.nullable().optional(),
      z.string().min(1).max(200).optional(),
    ]),
  ),
  openThread: returns()(z.tuple([Id])),
  /** Opens a project's Overview: its thread closes, and no blank one takes its place. */
  openOverview: returns()(z.tuple([Id])),
  /** Opens a project's Board: its thread closes, and no blank one takes its place. */
  openBoard: returns()(z.tuple([Id])),
  /** Warms a thread's events on the host ahead of a click (e.g. sidebar hover). */
  prefetchThread: returns()(z.tuple([Id])),
  /** A page covers the open thread (true) or no longer does, so the host knows whether the user can see it. */
  coverThread: returns()(z.tuple([z.boolean()])),
  renameThread: returns()(z.tuple([Id, z.string().max(200)])),
  /** Pins a thread to the top of its project, or lets it go again. */
  pinThread: returns()(z.tuple([Id, z.boolean()])),
  deleteThread: returns()(z.tuple([Id])),
  /** Copies a thread's first `turns` finished turns into a new thread and opens it. */
  forkThread: returns()(z.tuple([Id, z.number().int().min(1).max(100_000)])),
  /** Rewinds a thread in place to its first `turns` turns, then resends `text` as the next turn. */
  rewindThread: returns()(
    z.tuple([Id, z.number().int().min(0).max(100_000), z.string().min(1)]),
  ),
  /**
   * Builds a thread's export, cleaned of secrets and its folders, and holds it for the user to review; nothing is
   * written yet. Save or discard it by the summary's token.
   */
  prepareThreadExport: returns<ThreadExportSummary>()(z.tuple([Id])),
  /** Asks where to save a prepared export and writes it there, with the user's note; null when they cancel. */
  saveThreadExport: returns<string | null>()(
    z.tuple([Id, z.string().max(10_000)]),
  ),
  /** Returns the redacted `.loopthread` zip bytes for a prepared export token. */
  readThreadExport: returns<Uint8Array>()(z.tuple([Id])),
  discardThreadExport: returns()(z.tuple([Id])),
  /** Reads a picked file or the pending desktop link; null on cancel or when there's no link. */
  openThreadImport: returns<ThreadImportPreview | null>()(
    z.tuple([z.literal('devhub').optional()]),
  ),
  /** Adds a read export to a project as a new thread and opens it. */
  importThread: returns()(z.tuple([Id, Id])),
  discardThreadImport: returns()(z.tuple([Id])),
  /**
   * Archives the threads, stopping any that are running, or brings them back with `false`. When the open one is
   * archived, `next` opens in its place: the row below it in the list it was archived from. Without it, the host picks
   * the one below in the thread's project.
   */
  archiveThreads: returns()(
    z.tuple([z.array(Id).max(10_000), z.boolean(), Id.nullable().optional()]),
  ),
  getSession: returns<SessionInfo>()(none),
  /**
   * A thread's events after `seq` (-1 for all), as the host holds them: a client that missed pushes (a reload, a dropped
   * connection) catches up from the last `seq` it saw instead of reloading the thread.
   */
  threadEventsSince: returns<ThreadEventsSince>()(
    z.tuple([Id, z.number().int().min(-1)]),
  ),
  /** Pages earlier events before `beforeSeq` for a huge thread loaded tail-first. */
  getEarlierThreadEvents: returns<EarlierEventsPage>()(
    z.tuple([
      Id,
      z.number().int().min(0),
      z.number().int().min(1).max(20_000).optional(),
    ]),
  ),
  /** Loads full input/output/steps for a tool call whose oversized details were omitted from the initial tail view. */
  getToolCallDetail: returns<ToolCallDetail | null>()(
    z.tuple([Id, z.array(z.number().int().nonnegative()).min(1).max(10)]),
  ),
  /** Searches threads on the host (across all threads even when `workspace.threads` is truncated). */
  searchThreads: returns<ThreadSummary[]>()(
    z.tuple([
      z.string().max(500),
      z
        .object({
          workspaceId: Id.optional(),
          limit: z.number().int().min(1).max(500).optional(),
          excludeIds: z.array(Id).max(10_000).optional(),
        })
        .optional(),
    ]),
  ),
  /** Lists a project's threads sorted by `updatedAt` descending, paged by `offset`/`limit`. */
  listWorkspaceThreads: returns<{
    threads: ThreadSummary[];
    total: number;
    hasMore: boolean;
  }>()(
    z.tuple([
      Id,
      z
        .object({
          limit: z.number().int().min(1).max(5000).optional(),
          offset: z.number().int().min(0).optional(),
        })
        .optional(),
    ]),
  ),
  /** Approvals and cancels. Messages go through `sendMessage`, which stores their attachments first. */
  send: returns()(z.tuple([ClientMsg])),
  /** Starts a turn with the message. Resolves false when the user stopped it before the turn began, so nothing ran. */
  sendMessage: returns<boolean>()(z.tuple([MessageInput])),
  /** Queues a message for the open thread, to go out when its running turn finishes; sent at once if it's idle. */
  queueMessage: returns()(z.tuple([QueueMessageInput])),
  /**
   * Acts on a queued message of a thread: `send` stops the running turn and sends it as the next one, `steer` hands it
   * to the running turn without stopping it, `unsteer` takes it back from the turn if not yet read, `remove` drops it.
   */
  queuedMessage: returns()(
    z.tuple([Id, Id, z.enum(['send', 'steer', 'unsteer', 'remove'])]),
  ),
  /** Pauses or resumes a thread's special bot message queue. */
  setBotQueuePaused: returns()(z.tuple([Id, z.boolean()])),
  /** Tells the host whether the user has content in a thread's composer input box. */
  setThreadActivity: returns()(
    z.tuple([Id, z.object({composing: z.boolean()})]),
  ),
  /**
   * Asks an ephemeral `/btw` side question against a thread's conversation without adding it to the thread's
   * history or interrupting a running turn. Returns the request id; the answer streams on `btwEvent`.
   */
  askBtw: returns<string>()(
    z.tuple([Id, z.string().trim().min(1).max(10_000)]),
  ),
  /** Cancels an in-flight `/btw` side question on a thread, if one is running. */
  cancelBtw: returns()(z.tuple([Id])),
  /** Approvals and cancels for a thread that isn't the open one, e.g. a bot's peer answered from the conversation that asked. */
  sendToThread: returns()(z.tuple([Id, ClientMsg])),
  /** Starts a turn in a thread that isn't the open one, e.g. one sent to a specific thread. Resolves like `sendMessage`. */
  messageThread: returns<boolean>()(z.tuple([Id, MessageInput])),
  /** Starts a thread with its first message without opening it, e.g. from `loop`; resolves to its id. */
  startThread: returns<string>()(z.tuple([StartThreadInput])),
  /** Marks threads read, or (`false`) unread again. */
  markThreadsRead: returns()(z.tuple([z.array(Id).max(10_000), z.boolean()])),
  /** Every bot. */
  listBots: returns<BotsView>()(none),
  /** Makes a bot (null id), with a folder and a conversation of its own, or changes one. */
  saveBot: returns<Bot>()(z.tuple([Id.nullable(), BotInput])),
  /** Deletes a bot, its folder and its conversation. */
  deleteBot: returns()(z.tuple([Id])),
  /** Move to a flat index, or a sibling index under parentId (null for top-level). */
  moveBot: returns()(
    z.tuple([Id, z.number().int().min(0), Id.nullable().optional()]),
  ),
  /** Mutes or unmutes a bot's notifications (banners and finish chimes). */
  muteBot: returns()(z.tuple([Id, z.boolean()])),
  /** Sends a bot's routine now, whatever its schedule. Throws while the bot is busy. */
  runBotRoutine: returns()(z.tuple([Id, Id])),
  /** A thread's own schedules (reminders and recurring asks), soonest first. */
  listThreadRoutines: returns<ThreadRoutine[]>()(z.tuple([Id])),
  /** Adds a schedule to a thread. Throws for an archived thread, a bot's conversation, a full thread or a past time. */
  saveThreadRoutine: returns<ThreadRoutine>()(
    z.tuple([Id, ThreadRoutineInput]),
  ),
  /** Removes one of a thread's schedules. */
  removeThreadRoutine: returns()(z.tuple([Id, Id])),
  /** Sends one of a thread's schedules now, whatever its time; a one-off is then done. Throws while the thread is busy. */
  runThreadRoutine: returns()(z.tuple([Id, Id])),
  /** A bot proposed from one sentence about the job, for the user to look over before saving it. */
  draftBot: returns<BotInput>()(z.tuple([z.string().trim().min(1).max(4000)])),
  /** What a bot did in its conversation, newest first: each thing it did or tried in an app, a file or a command. */
  botActivity: returns<BotActivity[]>()(z.tuple([Id])),
  /** How long a bot takes to answer the user, over its recent answers; null before it has answered any. */
  botPace: returns<BotPace | null>()(z.tuple([Id])),
  /** A small data URL of an attached image in a thread, or null when it can't be shown. */
  attachmentPreview: returns<string | null>()(
    z.tuple([Id, Attachment.shape.id]),
  ),
  /** The full-size data URL of an attached image in a thread, or null when it can't be shown. */
  attachmentImage: returns<string | null>()(z.tuple([Id, Attachment.shape.id])),
  /** Opens an attached file in its default app: the original when it's still there, else the thread's copy. */
  openAttachment: returns()(z.tuple([Id, Attachment.shape.id])),
  /** Holds an HTML file that's about to be sent and returns a sandboxed URL to view it at. */
  stagePendingPage: returns<string>()(z.tuple([z.string().max(20_000_000)])),
  /**
   * Holds a PDF, video or audio file that's about to be sent and returns a URL to view it at, or null when the app
   * doesn't show its kind of file.
   */
  stagePendingFile: returns<string | null>()(
    z.tuple([
      z.string().max(500),
      z
        .instanceof(Uint8Array)
        .refine(d => d.byteLength <= MAX_ATTACHMENT_BYTES),
    ]),
  ),
  /** Asks where to save an image the user is viewing, suggesting its name, and writes it there; null when they cancel. */
  saveImage: returns<string | null>()(
    z.tuple([
      z.string().max(500),
      z
        .instanceof(Uint8Array)
        .refine(d => d.byteLength <= MAX_ATTACHMENT_BYTES),
    ]),
  ),
  /** An attached text file's contents (text, Markdown, CSV, JSON), or null when it isn't one or isn't readable. */
  attachmentText: returns<string | null>()(z.tuple([Id, Attachment.shape.id])),
  /** The system prompt, tool definitions and messages the model works from in a thread. */
  getThreadContext: returns<ThreadContext>()(z.tuple([Id])),
  /** A subagent's own transcript in a thread, or null when it wasn't saved. */
  getAgentTranscript: returns<AgentTranscript | null>()(
    z.tuple([Id, z.string().regex(/^[\w-]{1,100}$/)]),
  ),
  /** Saved source and guidance for a successful code-guide call. */
  getCodeGuide: returns<CodeGuideSnapshot>()(
    z.tuple([Id, z.string().min(1).max(1000)]),
  ),
  /** A thread's review page: viewed files, pending comments, its guide and questions. */
  getReview: returns<ReviewState>()(z.tuple([Id])),
  saveReview: returns()(z.tuple([Id, ReviewState])),
  /** Puts these changed files in reading order with the thread's model, and saves it under the fingerprint. */
  generateReviewGuide: returns<ReviewGuide>()(
    z.tuple([
      Id,
      Paths.min(1),
      z.string().min(1).max(200),
      DiffScopeInput.optional(),
    ]),
  ),
  /**
   * Starts an agent review of these changed files in a hidden thread of its own, replacing the last one's findings.
   * Returns at once; the run and its findings are saved in the thread's review as they come.
   */
  startAgentReview: returns<AgentReviewRun>()(
    z.tuple([
      Id,
      Paths.min(1),
      z.string().min(1).max(200),
      DiffScopeInput.optional(),
    ]),
  ),
  /** Stops the thread's running agent review, keeping what it found so far. */
  stopAgentReview: returns()(z.tuple([Id])),
  /** Answers a question about the thread's change on the side, without touching the conversation. */
  askReview: returns<string>()(z.tuple([Id, ReviewQuestion])),
  /** Artifacts the project's other recent threads showed, newest thread first; `except` is left out. */
  listWorkspaceArtifacts: returns<ThreadArtifact[]>()(
    z.tuple([Id, Id.nullable()]),
  ),
  /**
   * The before and after text of a file a thread changed, given its path as the agent wrote it; with a stage, the
   * checkout's staged or unstaged change to any file in the thread's folders, or with 'branch' and a base, what the
   * branch committed to it since it left that base. A checkout with no thread needs a stage.
   */
  getFileDiff: returns<FileDiff>()(
    z.tuple([
      Checkout,
      z.string().min(1).max(4096),
      z.enum(['staged', 'unstaged', 'branch']).optional(),
      z.string().min(1).max(300).optional(),
    ]),
  ),
  /** getFileDiff for many files in one call, in the same order; a file that fails gets its error instead. */
  getFileDiffs: returns<(FileDiff | {error: string})[]>()(
    z.tuple([
      Checkout,
      z.array(z.string().min(1).max(4096)).max(10_000),
      DiffScopeInput.optional(),
    ]),
  ),
  /** Whether a thread's changed files (paths as the agent wrote them) are committed and pushed. */
  getGitState: returns<GitState>()(
    z.tuple([Id, z.array(z.string().min(1).max(4096)).max(10_000)]),
  ),
  /**
   * Commits just the given changed files of a thread, in each folder's repository, with the message. Files other threads
   * changed too are handled as `shared` says (default `own`). Anything else staged is left alone.
   */
  commitChanges: returns<GitState>()(
    z.tuple([
      Id,
      Paths.min(1),
      z.string().trim().min(1).max(10_000),
      SharedChoice.optional(),
    ]),
  ),
  /** Which of a thread's changed files other threads in the same checkout changed too, and still differ from HEAD. */
  getSharedChanges: returns<SharedFile[]>()(z.tuple([Id, Paths])),
  /**
   * Stages exactly what a commit of the files would take, for the agent to commit. When other changes are staged
   * already, nothing is done and they come back in `otherStaged`, unless `others` says to include or unstage them.
   */
  stageForAgent: returns<AgentStaging>()(
    z.tuple([
      Id,
      Paths.min(1),
      SharedChoice,
      z.enum(['include', 'unstage']).optional(),
    ]),
  ),
  /** Pushes the current branch of every project folder that has unpushed commits; sets its upstream if it has none. */
  pushChanges: returns<GitState>()(
    z.tuple([Checkout, z.array(z.string().min(1).max(4096)).max(10_000)]),
  ),
  /**
   * Pulls the current branch of every project folder whose branch tracks a remote one. Unpushed commits are combined
   * as the user's pull.rebase or pull.ff setting says, else rebased; a conflict changes nothing and throws.
   */
  pullChanges: returns<GitState>()(
    z.tuple([Checkout, z.array(z.string().min(1).max(4096)).max(10_000)]),
  ),
  /**
   * Throws away the uncommitted changes in these files of a thread: back to HEAD, or deleted when HEAD lacks them. With
   * 'unstaged', only what isn't staged: back to the index, or deleted when the index lacks them. Files other threads
   * changed too, and files outside git, are left as they are and returned. Not for cloud threads.
   */
  discardChanges: returns<string[]>()(
    z.tuple([Checkout, Paths.min(1), z.literal('unstaged').optional()]),
  ),
  /**
   * The thread's branch in its first repository, with its latest commits; null outside git and for cloud threads. With
   * `base`, the ahead/behind counts and commit refs compare against it instead of the repository's default branch. Without
   * `base`, `prTarget` (the branch the open pull request goes into, which the caller already knows) is used when the
   * checkout has it, ahead of the branch it was cut from.
   */
  getBranchLog: returns<BranchLog | null>()(
    z.tuple([
      Checkout,
      // A remote host receives an absent `base` before a `prTarget` as null: JSON has no undefined.
      z.string().max(300).nullish(),
      z.string().max(300).nullish(),
    ]),
  ),
  /**
   * The pull request opened from the thread's branch, found with the GitHub CLI; null when there is none, on the default
   * branch, without `gh` or its sign-in, and for cloud threads.
   */
  getBranchPr: returns<BranchPr | null>()(z.tuple([Checkout])),
  /** Posts a GitHub pull request review (summary + inline comments) using `gh`. */
  postPrReview: returns<PostPrReviewResult>()(
    z.tuple([Checkout, PostPrReviewInput]),
  ),
  /**
   * The files in the real git index of the thread's folders, across their repositories. `paths` are the thread's changed
   * files, so staged ones come back named as the thread names them. Empty for cloud threads.
   */
  getStagedChanges: returns<StagedChange[]>()(z.tuple([Checkout, Paths])),
  /** The thread's folders' changes git hasn't staged, untracked files included, named like getStagedChanges. Empty for cloud threads. */
  getUnstagedChanges: returns<UnstagedChange[]>()(z.tuple([Checkout, Paths])),
  /** Stages these files, deletions included, in the real index. Not for cloud threads. */
  stagePaths: returns()(z.tuple([Checkout, Paths.min(1)])),
  /** Takes these files out of the real index; the files on disk keep their changes. Not for cloud threads. */
  unstagePaths: returns()(z.tuple([Checkout, Paths.min(1)])),
  /**
   * Starts telling `checkoutChanged` when the checkout's files or git's record of it (index, HEAD, branches) change.
   * Replaces any earlier watch; watches nothing for cloud threads.
   */
  watchCheckout: returns()(z.tuple([Checkout])),
  /** Stops the watch `watchCheckout` started. */
  unwatchCheckout: returns()(none),
  /** Commits whatever is staged in each folder's repository, as a plain `git commit` does; fails when nothing is staged. */
  commitStaged: returns()(
    z.tuple([Checkout, z.string().trim().min(1).max(10_000)]),
  ),
  suggestCommitMessage: returns<string>()(z.tuple([Id])),
  /** How Local and each worktree of a project stand: changes, and commits ahead of or behind the base. */
  getWorktreeStatus: returns<WorktreeStatus>()(
    z.tuple([Id, Placement.optional()]),
  ),
  /** Pull requests for a project's worktree branches, by worktree id. */
  getWorktreePrs: returns<Record<string, BranchPr | null>>()(
    z.tuple([Id, Placement.optional(), z.array(Id).optional()]),
  ),
  /**
   * The Linear issues a project's threads (on the placement, this computer by default) link to, and their teams'
   * statuses. Links found in branch names, pull requests and first messages are saved first; `connected` is false, and
   * nothing changes, when Linear isn't connected. `include` names issues to read as well, like an archived thread's.
   */
  getWorkspaceIssues: returns<WorkspaceIssues>()(
    z.tuple([
      Id,
      Placement.optional(),
      z.array(z.string().max(100)).max(50).optional(),
    ]),
  ),
  /**
   * Links a thread to a Linear issue by hand, by its ID (`CET-1296`) or URL; null unlinks it, so automatic sources
   * don't link it again. Fails on anything else.
   */
  setThreadIssue: returns()(
    z.tuple([Id, z.string().trim().min(1).max(2000).nullable()]),
  ),
  /** Links a thread to a task/ticket from any Todo source (by ref/URL or existing TodoItem id). */
  linkThreadTask: returns()(
    z.tuple([
      Id,
      z.object({
        source: TodoSourceId.optional(),
        ref: z.string().trim().min(1).max(2000),
        key: z.string().trim().max(120).optional(),
      }),
    ]),
  ),
  /** Unlinks a specific task/ticket from a thread so auto-detection won't re-add it. */
  unlinkThreadTask: returns()(
    z.tuple([Id, TodoSourceId, z.string().trim().min(1).max(500)]),
  ),
  /** Read ticket status and dependencies without a model call. */
  projectTicketPlan: returns<ProjectLinearView>()(
    z.tuple([Id, GroupId, z.enum(['refresh', 'cached']).optional()]),
  ),
  validateProjectTicket: returns<LinearIssue>()(z.tuple([Id, GroupId, Id])),
  /** Return cached results and waiting cards. Backfill recent unread turns and the optional resume thread. */
  projectCatchUp: returns<ProjectActivity[]>()(
    z.tuple([Id, GroupId, Id.optional()]),
  ),
  /**
   * Reviews a named project's existing threads for what its memory should hold, on the memory model, and returns
   * candidates without saving any. Only when the user asks. One review per project at a time: a second one stops
   * the first, which then returns `cancelled`.
   */
  discoverProjectMemory: returns<ProjectMemoryDiscovery>()(
    z.tuple([Id, GroupId]),
  ),
  /** Stops a running review of the project's threads, if there is one. */
  cancelProjectDiscovery: returns()(z.tuple([Id, GroupId])),
  /**
   * Keeps the candidates the user picked in the project's memory, each with the thread it came from as its source.
   * Skips what the memory already has and what came from a thread no longer in the project.
   */
  saveDiscoveredMemory: returns<{saved: number; skipped: number}>()(
    z.tuple([
      Id,
      GroupId,
      z.array(DiscoveredMemoryItem).min(1).max(MAX_DISCOVERED_ITEMS),
    ]),
  ),
  /** Notes the candidates the user left out as dismissed, so a later review doesn't bring them back. */
  dismissDiscoveredMemory: returns<{dismissed: number}>()(
    z.tuple([
      Id,
      GroupId,
      z.array(DiscoveredMemoryItem).min(1).max(MAX_DISCOVERED_ITEMS),
    ]),
  ),
  replyProjectQuestions: returns<{threadId: string; error?: string}[]>()(
    z.tuple([
      Id,
      GroupId,
      z
        .array(z.strictObject({threadId: Id, requestId: Id}))
        .min(1)
        .max(1000),
      z.string().trim().min(1).max(MAX_ANSWER_CHARS),
    ]),
  ),
  startProjectTask: returns<string>()(
    z.tuple([
      Id,
      GroupId,
      TaskId.or(z.strictObject({issueId: Id})),
      BranchName.nullable(),
      z.string().min(1).max(1000),
    ]),
  ),
  launchProjectTickets: returns<ProjectLaunchResult[]>()(
    z.tuple([
      Id,
      GroupId,
      z
        .array(
          z.strictObject({
            issueId: Id,
            branch: z.string().min(1).max(200),
            revision: z.string().min(1).max(200),
          }),
        )
        .min(1)
        .max(5),
    ]),
  ),
  /** With a query (even empty), search Linear. Otherwise resolve linked issues and projects. */
  groupLinearIssues: returns<GroupLinearIssues>()(
    z.tuple([
      Id,
      z.object({query: z.string().trim().max(200), ...GroupLinks}).partial(),
    ]),
  ),
  /** Assigned and recent Linear issues for the link picker, optionally filtered by a search query. */
  listRecentIssues: returns<LinearIssue[]>()(
    z.tuple([z.string().trim().max(200).optional()]),
  ),
  /**
   * A worktree on a new branch, or on an existing local or remote one, with a blank thread open in it. Uncommitted work
   * stays where it is.
   */
  createWorktree: returns<WorktreeResult>()(z.tuple([Id, CreateWorktreeInput])),
  /** Local and remote branches whose name has the query in it, the most recently committed to first; a few dozen each. */
  listBranches: returns<BranchChoice[]>()(
    z.tuple([Id, z.string().max(200), Placement.optional()]),
  ),
  /** Open GitHub pull requests for the project's first repository, prioritized by review-requested then authored. */
  listPullRequests: returns<PullRequestChoice[]>()(
    z.tuple([Id, Placement.optional()]),
  ),
  /** Worktrees on this computer git knows for the project's repository but the sidebar doesn't have. */
  listOutsideWorktrees: returns<OutsideWorktree[]>()(z.tuple([Id])),
  /** Adds worktrees made outside Boxy to the sidebar as they are, by folder; nothing opens. */
  importWorktrees: returns<WorktreeResult>()(
    z.tuple([Id, z.array(z.string().min(1).max(4096)).min(1).max(500)]),
  ),
  /**
   * Deletes worktrees made outside Boxy from disk, by folder; only ones `listOutsideWorktrees` has. One with
   * uncommitted changes is kept, and so is its branch unless it's merged.
   */
  deleteOutsideWorktrees: returns<WorktreeResult>()(
    z.tuple([Id, z.array(z.string().min(1).max(4096)).min(1).max(500)]),
  ),
  /**
   * Fetches the remotes of the project's first repository, so `listBranches` sees branches pushed since; false when it
   * couldn't (offline, or the remote wants a sign-in).
   */
  fetchBranches: returns<boolean>()(z.tuple([Id, Placement.optional()])),
  /** Local branches for Local (or Cloud) to check out: the default first, then the most recently committed to. */
  listLocalBranches: returns<LocalBranch[]>()(
    z.tuple([Id, Placement.optional(), RepoName.optional()]),
  ),
  /**
   * Checks out a branch in Local, as `git checkout` would: uncommitted changes come along unless they clash, and Local's
   * threads stay in Local. With a repository's name, only that repository switches; otherwise every one that has it.
   * With `create`, it cuts the branch from where each repository is, as `git checkout -b` would.
   */
  checkoutLocal: returns<WorktreeResult>()(
    z.tuple([
      Id,
      LocalBranchName,
      Placement.optional(),
      RepoName.optional(),
      z.boolean().optional(),
    ]),
  ),
  renameWorktree: returns()(z.tuple([Id, Id, WorktreeName])),
  reorderWorktrees: returns()(z.tuple([Id, z.array(Id)])),
  /**
   * Trades branches between Local and a worktree, threads included: a repair for a worktree that holds the default
   * branch, which older versions of the app could leave behind.
   */
  swapWithLocal: returns<WorktreeResult>()(z.tuple([Id, Id])),
  /** Shows Local (null) or a worktree's folder in the file manager. */
  openPlace: returns()(z.tuple([Place, z.enum(['reveal'])])),
  /**
   * Brings a worktree's base branch into it. When uncommitted work clashes with the update, nothing changes and the
   * result is `blocked` until it is run again with `commit`.
   */
  syncWorktree: returns<WorktreeResult>()(z.tuple([Id, Id, SyncInput])),
  /** Brings the default branch into the branch Local has checked out; blocked like `syncWorktree`. */
  syncCurrent: returns<WorktreeResult>()(
    z.tuple([Id, SyncInput, Placement.optional()]),
  ),
  /** Pulls the branch Local has checked out from its upstream (fast-forward only), in each repository that has one. */
  pullCurrent: returns<WorktreeResult>()(z.tuple([Id, Placement.optional()])),
  /** Fetches `origin/<default>` (throttled unless forced) and fast-forwards Local's default branch when auto-pull is on, clean and idle. */
  checkDefaultBranch: returns<{fetched: boolean; pulled: boolean}>()(
    z.tuple([Id, Placement.optional(), z.boolean().optional()]),
  ),
  /**
   * Acts on a queued git job: `run` stops the turns it waits for so it runs now, `remove` takes it off the queue. A job
   * already running can't be removed.
   */
  gitJob: returns()(z.tuple([Id, z.enum(['run', 'remove'])])),
  /** Merges a worktree's branch into the default branch, which must be the one Local has checked out. */
  mergeWorktree: returns<WorktreeResult>()(
    z.tuple([Id, Id, MergeWorktreeInput]),
  ),
  /** Merges the branch Local has checked out into the default branch, leaving Local on the default branch. */
  mergeCurrent: returns<WorktreeResult>()(
    z.tuple([Id, MergeCurrentInput, Placement.optional()]),
  ),
  /** Local files that look like they hold the project's secrets, for the cloud machine to take them from. */
  cloudSecretCandidates: returns<SecretFileChoice[]>()(z.tuple([Id])),
  /**
   * Sets up the project's Cloud: saves which local files its secrets come from, then opens a cloud thread that gets the
   * machine ready (clone, install, check). The machine is kept, so later cloud threads start from it.
   */
  setupCloud: returns()(z.tuple([Id, SecretFiles])),
  /** Changes which local files the cloud machine takes its secrets from; they're copied on its next start. */
  setCloudSecretFiles: returns()(z.tuple([Id, SecretFiles])),
  /** Forgets the project's Cloud and deletes its machine, cloud worktrees included. */
  resetCloud: returns()(z.tuple([Id])),
  /**
   * Runs a local worktree in the cloud: a cloud worktree on the same branch, with its unpushed commits and uncommitted
   * changes carried over. Nothing is pushed to origin and the local worktree is left as it is.
   */
  sendWorktreeToCloud: returns<WorktreeResult>()(z.tuple([Id, Id])),
  /**
   * Brings a cloud worktree's commits to this computer, into a local worktree on the same branch (made when there's
   * none). Uncommitted changes in the cloud stay there.
   */
  openCloudWorktreeLocally: returns<WorktreeResult>()(z.tuple([Id, Id])),
  /** A URL that reaches a port on the project's cloud machine, e.g. a dev server a cloud thread started. */
  cloudPreviewUrl: returns<string>()(
    z.tuple([Id, z.number().int().min(1).max(65535)]),
  ),
  /** The conflicts in a place's checkouts (Local, or a worktree), and any merge or rebase in progress. */
  getConflicts: returns<ConflictState>()(z.tuple([Place])),
  /** Saves one conflicted file's resolution and marks it resolved (git add). */
  resolveConflict: returns<ConflictState>()(
    z.tuple([Place, ResolveConflictInput]),
  ),
  /** Commits the merge, or continues the rebase, in each checkout of the place whose conflicts are all resolved. */
  finishConflicts: returns<ConflictState>()(z.tuple([Place])),
  /** Aborts the merge or rebase in each checkout of the place, putting it back as it was before. */
  abortConflicts: returns<ConflictState>()(z.tuple([Place])),
  /** Removes a Boxy-owned worktree and its folder, or forgets an adopted checkout without deleting its folder, while keeping local branches intact. */
  removeWorktree: returns<WorktreeResult>()(
    z.tuple([Id, Id, RemoveWorktreeInput]),
  ),
  /** Any MCP request, as every client sends it; returns the view for the request's project, or the global one. */
  mcp: returns<McpView>()(z.tuple([McpRequest])),
  /** Known servers to add; answers at once, and `mcpChanged` follows when registry results or logos arrive. */
  mcpCatalog: returns<McpCatalog>()(z.tuple([McpCatalogQuery])),
  /** Claims a pending `werk://mcp/install` deep-link prefill held by main, if any. */
  takePendingMcpInstall: returns<McpInstallRequest | null>()(none),
  /** Claims a pending `werk://scratchpad/<pad>/<key>` deep link held by main, if any. */
  takePendingScratchpadLink: returns<ScratchpadLinkTarget | null>()(none),
  /** The skills found on disk for a project, or the global ones without `projectId`. Read-only. */
  skills: returns<SkillsView>()(z.tuple([SkillsQuery])),
  openSkill: returns()(z.tuple([SkillOpen])),
  skillSources: returns<SkillSourcesView>()(none),
  inspectSkillRepo: returns<InspectSkillRepoResult>()(
    z.tuple([InspectSkillRepoInput]),
  ),
  addSkillSource: returns<SkillSourcesView>()(z.tuple([AddSkillSourceInput])),
  updateSkillSource: returns<SkillSourcesView>()(
    z.tuple([UpdateSkillSourceInput]),
  ),
  removeSkillSource: returns<SkillSourcesView>()(z.tuple([z.string().min(1)])),
  syncSkillSource: returns<SkillSourcesView>()(
    z.tuple([z.string().min(1).optional()]),
  ),
  dismissDetectedSkillSource: returns<SkillSourcesView>()(
    z.tuple([z.string().min(1)]),
  ),
  /** Themes the user added: each folder in `~/.n8n-loop/themes` with a `theme.css`, by name. Read-only. */
  themes: returns<UserTheme[]>()(none),
  /** Shows the themes folder in Finder, making it with an example theme the first time. */
  openThemes: returns()(none),
  /** File icon themes the user added: each folder in `~/.n8n-werk/icon-themes` with a `theme.json`, by name. Read-only. */
  iconThemes: returns<UserIconTheme[]>()(none),
  /** Shows the icon-themes folder in Finder, creating it the first time. */
  openIconThemes: returns()(none),
  /**
   * The user's keys for Vim-style navigation, read from `~/.config/loop/keymap.json`, which is data and never run.
   * Read-only: with no file there are no keys of the user's, and none is made. Asked for while the navigation is on.
   */
  keymap: returns<UserKeymap>()(none),
  /** Opens `keymap.json` in the user's editor, made first when it isn't there, with its schema beside it. */
  openKeymap: returns()(none),
  /**
   * What other coding agents on this computer (Claude Code, Codex, Cursor, opencode) have set up that Boxy doesn't
   * have yet: MCP servers, project folders and skills. Reads their files; changes nothing.
   */
  scanImports: returns<ImportScan>()(none),
  /** Brings over the chosen items of a scan. The other agents' files are left as they are. */
  runImport: returns<ImportResult>()(z.tuple([ImportSelection])),
  /** Long-term memory entries matching a query. */
  memoryFind: returns<MemoryEntry[]>()(z.tuple([MemoryQuery])),
  /** Every scope with active entries, and how many: how the Memory view finds outside systems' shared memory. */
  memoryScopes: returns<{scope: MemoryScope; count: number}[]>()(z.tuple([])),
  /** Changes waiting for approval, oldest first; for some scopes only when given. */
  memoryProposals: returns<MemoryProposal[]>()(
    z.tuple([z.array(MemoryScope).max(10).optional()]),
  ),
  /**
   * One proposal as its card in a thread shows it, whatever its state: pending, approved, rejected or expired, and
   * whether it can still be approved. Null once the store no longer holds it (too old, or its project was deleted).
   */
  memoryProposal: returns<MemoryProposalView | null>()(z.tuple([Id])),
  /** Approves a proposal, as proposed or as the user changed it; returns the entry, or null when it removed one. */
  memoryApprove: returns<MemoryEntry | null>()(
    z.tuple([Id, MemoryChange.optional()]),
  ),
  memoryReject: returns()(z.tuple([Id])),
  /**
   * A change the user makes directly in the Memory view. `source` names where a new entry came from, e.g. the thread a
   * note was kept from (`thread:<id>`), so it can be checked against it later; the user by default.
   */
  memoryApply: returns<MemoryEntry | null>()(
    z.tuple([
      MemoryScope,
      MemoryChange,
      z
        .string()
        .regex(/^thread:[\w-]{1,100}$/)
        .optional(),
    ]),
  ),
  /** Every change to an entry, oldest first. */
  memoryHistory: returns<MemoryRevision[]>()(z.tuple([Id])),
  /** Puts an entry back as it was at a version. */
  memoryRevert: returns<MemoryEntry | null>()(
    z.tuple([Id, z.number().int().min(1)]),
  ),
  /**
   * What a thread taught long-term memory, oldest first: entries it added or changed that are still there. The
   * latest change per entry.
   */
  memoryLearned: returns<MemoryLearned[]>()(z.tuple([Id])),
  /**
   * Takes back one change to an entry: an added entry is removed (and not suggested again), a changed one goes back
   * to how it was before.
   */
  memoryUndo: returns<MemoryEntry | null>()(
    z.tuple([Id, z.number().int().min(1)]),
  ),
  /**
   * The user says an entry brought up in a thread had nothing to do with it: it counts for less when ranking what
   * to bring up from now on.
   */
  memoryNotRelevant: returns()(z.tuple([Id, Id])),
  /** A thread's observation log (its short-term memory), or null before the Observer first ran. Read-only. */
  memoryThreadNotes: returns<string | null>()(z.tuple([Id])),
  /**
   * Tidies a project's, the user's and the shared memories: files entries under topics, notes when each applies,
   * merges duplicates and marks what the code no longer has (`tidied` changes, made directly and undoable), then
   * checks what's left against today's rules; what fails waits in the inbox as proposals. The workspace's named
   * projects' memories are tidied too. With a named project's id, only that project's memory is tidied (a flat
   * list: no topics), and `checked` is how many entries it has.
   */
  memoryCleanup: returns<{
    checked: number;
    proposed: number;
    skipped: number;
    tidied: number;
  }>()(z.tuple([Id, Id.optional()])),
  /**
   * Where a path the agent mentioned is in the open project, or null when it isn't an existing file there. `dir` is set
   * when it's a folder (local projects only).
   */
  findFile: returns<{folder: string; relative: string; dir?: boolean} | null>()(
    z.tuple([z.string().min(1).max(4096)]),
  ),
  /**
   * The full path on this computer of a file in the open local project (even before a new file is first saved), or
   * null when it isn't in the project.
   */
  filePath: returns<string | null>()(z.tuple([z.string().min(1).max(4096)])),
  /**
   * Opens a file of the open project: shown in Finder, in the default browser, or in its default app. `reveal` also
   * takes one of the project's own folders, or falls back to the nearest existing parent folder of an unsaved new file.
   */
  openFile: returns()(
    z.tuple([
      z.string().min(1).max(4096),
      z.enum(['reveal', 'browser', 'default']),
    ]),
  ),
  /** The full path on this computer of a saved `show_page` page, written out as one HTML file; null when it isn't saved. */
  pagePath: returns<string | null>()(
    z.tuple([Id, z.string().min(1).max(1000), z.string().min(1).max(4096)]),
  ),
  /** Opens a saved `show_page` HTML file in the file manager (`reveal`) or in the default browser (`browser`). */
  openPage: returns()(
    z.tuple([
      Id,
      z.string().min(1).max(1000),
      z.string().min(1).max(4096),
      z.enum(['reveal', 'browser']),
    ]),
  ),
  /** The comment threads on a thread's page artifacts. */
  listComments: returns<CommentThread[]>()(z.tuple([Id])),
  /** Adds, answers, resolves or deletes a comment thread, or marks queued comments sent; returns them all. */
  editComments: returns<CommentThread[]>()(z.tuple([Id, CommentOp])),
  /**
   * Asks where to save a `show_page` page, suggesting its title, and writes it there as one HTML file that works on its
   * own; null when the user cancels.
   */
  savePage: returns<string | null>()(
    z.tuple([
      Id,
      z.string().min(1).max(1000),
      z.string().min(1).max(4096),
      z.string().max(500),
    ]),
  ),
  /** Reads a file for a tab. Source mode returns HTML as text instead of a sandboxed preview. */
  readFile: returns<FileArtifact>()(
    z.tuple([z.string().min(1).max(4096), z.literal('source').optional()]),
  ),
  /**
   * Saves a text file edited in its tab, given as for readFile: the new text, then the text it was edited from. When
   * the file no longer holds that (the agent changed it meanwhile), nothing is written and what it holds comes back.
   * null creates the file (and the folders above it), only if nothing is there yet; if something is, it comes back.
   */
  saveFile: returns<{saved: true} | {saved: false; text: string}>()(
    z.tuple([
      z.string().min(1).max(4096),
      z.string().max(5 * 1024 * 1024),
      z
        .string()
        .max(5 * 1024 * 1024)
        .nullable(),
    ]),
  ),
  /**
   * Writes a binary image asset (base64-encoded) into the open project, e.g. pasted or dropped into a Markdown
   * document. Creates parent folders and avoids overwriting an existing file by adding a numeric suffix when needed.
   */
  saveFileAsset: returns<{path: string; relative: string}>()(
    z.tuple([
      z.string().min(1).max(4096),
      z
        .string()
        .min(1)
        .max(16 * 1024 * 1024),
    ]),
  ),
  /**
   * What's in a folder of the open project, for the file explorer: "" lists the project's folders, "folder-name/rest"
   * a folder inside one. Folders first, then files, each by name. `options` defaults to showing dotfiles and
   * git-ignored entries, as a plain listing always has.
   */
  listDir: returns<DirEntry[]>()(
    z.tuple([z.string().max(4096), ListDirOptions.optional()]),
  ),
  /**
   * Lines containing the text in a folder of the open project, given as for listDir. Without `options` it's plain text,
   * case-insensitive unless it has capitals. Honours .gitignore; capped at a couple hundred matches.
   */
  searchCode: returns<CodeMatch[]>()(
    z.tuple([
      z.string().max(4096),
      z.string().min(1).max(500),
      SearchOptions.optional(),
    ]),
  ),
  /**
   * Files whose path matches the text (fuzzy, best first; hits in the file's own name rank above hits in its
   * folders) in a folder of the open project, given as for listDir. Honours .gitignore; capped at a hundred.
   */
  searchFiles: returns<string[]>()(
    z.tuple([z.string().max(4096), z.string().min(1).max(500)]),
  ),
  /** Warms the in-memory filename index for the open project in the background (fire-and-forget). */
  warmFileSearch: returns<void>()(z.tuple([z.string().max(4096).optional()])),
  /** Creates an empty file or folder at a path of the open project, given as for listDir; its parent must exist. */
  createEntry: returns()(
    z.tuple([z.string().min(1).max(4096), z.enum(['file', 'folder'])]),
  ),
  /**
   * Renames or moves the file or folder at a path of the open project: a plain name keeps it in the same parent; a
   * destination with a slash, given as for listDir, moves it there instead.
   */
  renamePath: returns()(
    z.tuple([z.string().min(1).max(4096), z.string().min(1).max(4096)]),
  ),
  /** Copies a file or folder of the open project beside itself, as "name copy", "name copy 2", etc. Returns its path. */
  duplicatePath: returns<string>()(z.tuple([z.string().min(1).max(4096)])),
  /**
   * Starts telling `filesChanged` when files under a folder of the open project change, given as for listDir ("" for
   * all its folders). Replaces any earlier watch; fails where it can't watch, and the caller polls instead.
   */
  watchFiles: returns()(z.tuple([z.string().max(4096)])),
  /** Stops the watch `watchFiles` started. */
  unwatchFiles: returns()(none),
  /** Deletes a file or folder of the open project: to the trash where the host can, otherwise for good. */
  deletePath: returns()(z.tuple([z.string().min(1).max(4096)])),
  /** Token use across every thread, by day, with each thread's prices. */
  getUsage: returns<UsageReport>()(none),
  /** Recent token use across every thread, summed by hour (last 72 hours), for hourly usage views. */
  getUsageHourly: returns<UsageHourlyReport>()(none),
  /**
   * What the app was left showing that's worth keeping across restarts and devices: unsent drafts, what each place
   * last showed, each project's place and side. Keyed by name; each value is the client's own JSON.
   */
  getViewState: returns<Record<string, unknown>>()(none),
  /** Keeps one view-state value; null forgets it. */
  setViewState: returns()(
    z.tuple([z.string().regex(/^[\w.-]{1,100}$/), z.unknown()]),
  ),
  /** The tabs beside the threads of a checkout: the project's main one, or a worktree. */
  getTabs: returns<ToolTab[]>()(z.tuple([Place])),
  /**
   * A new terminal tab in a checkout for one thread (its id, or `new:<projectId>` on a new thread's page), in its
   * folder at this index of the project's folders (default: the first).
   */
  openTerminalTab: returns<TerminalTab>()(
    z.tuple([
      Place,
      z.string().min(1).max(200),
      z.number().int().min(0).max(10_000).optional(),
    ]),
  ),
  /** Starts a fresh shell for a terminal tab whose shell ended. */
  restartTab: returns<ToolTab>()(z.tuple([Place, Id])),
  renameTab: returns()(z.tuple([Place, Id, z.string().trim().min(1).max(100)])),
  /** Closes a tab, ending its shell. */
  closeTab: returns()(z.tuple([Place, Id])),
  /** Hands a checkout's tabs from one owner to another: a new thread's page to the thread its first message started. */
  adoptTabs: returns()(
    z.tuple([Place, z.string().min(1).max(200), z.string().min(1).max(200)]),
  ),
  /** What a shell has printed so far, or null once its tab is closed. */
  terminalSnapshot: returns<TerminalSnapshot | null>()(z.tuple([Id])),
  /** Keystrokes and pastes for a shell. */
  terminalWrite: returns()(z.tuple([Id, z.string().max(1_000_000)])),
  terminalResize: returns()(
    z.tuple([
      Id,
      z.number().int().min(1).max(2000),
      z.number().int().min(1).max(1000),
    ]),
  ),
  /** Forgets a shell's past output, so a tab shown again later doesn't replay what ⌘K cleared. */
  terminalClear: returns()(z.tuple([Id])),
  /** Local shell configuration used when opening new desktop terminal tabs. */
  terminalShellConfig: returns<TerminalShellConfig>()(none),
  /** Updates the local shell configuration persisted on this machine. */
  setTerminalShellConfig: returns<TerminalShellConfig>()(
    z.tuple([
      z.object({
        shell: z.string().max(1000),
        args: z.string().max(1000),
        startupCommand: z.string().max(2000),
        env: z
          .array(
            z.object({
              key: z.string().max(200),
              value: z.string().max(4000),
            }),
          )
          .max(100),
      }),
    ]),
  ),
  /** Font families installed on this machine, with monospace ones flagged. */
  listInstalledFonts: returns<InstalledFont[]>()(none),
  terminalAppearance: returns<TerminalAppearanceCatalog>()(none),
  /** Every built-in browser tab open, in every thread, with its page. */
  browserTabs: returns<BrowserTab[]>()(none),
  /** Opens an empty browser tab in a thread and returns it. */
  browserOpen: returns<BrowserTab>()(z.tuple([Id])),
  /** Closes a browser tab, dropping its page and history. */
  browserClose: returns()(z.tuple([BrowserId])),
  /** Loads an address or search terms in a browser tab. */
  browserNavigate: returns<BrowserTab>()(
    z.tuple([
      BrowserId,
      z.string().trim().min(1).max(8192),
      z.object({loopbackOnly: z.boolean().optional()}).optional(),
    ]),
  ),
  browserGo: returns<BrowserTab>()(
    z.tuple([BrowserId, z.enum(['back', 'forward', 'reload', 'stop'])]),
  ),
  /** A small JPEG of a browser tab's page as a data URL, even while it's hidden; null when it has no page yet. */
  browserThumb: returns<string | null>()(z.tuple([BrowserId])),
  /** Where a browser tab's page sits in the window, in CSS pixels, or null when it isn't showing. */
  browserSetBounds: returns()(
    z.tuple([
      BrowserId,
      z
        .object({
          x: z.number().min(0).max(100_000),
          y: z.number().min(0).max(100_000),
          width: z.number().min(0).max(100_000),
          height: z.number().min(0).max(100_000),
        })
        .nullable(),
    ]),
  ),
  /**
   * The browser tab the user has in front of the pane in focus: the one its thread's agent acts in from now on. Said
   * apart from where the tabs sit, since several can be in view at once.
   */
  browserSetCurrent: returns()(z.tuple([BrowserId])),
  /**
   * Opens the find bar over the app window (null) or a browser tab, with `seed` as its query when it isn't blank (the
   * text the user had selected); otherwise the last query. `editor`: the window's focused code editor is searched,
   * through its own find (every line of the file, not only those on screen), instead of the page.
   */
  findOpen: returns()(
    z.tuple([BrowserId.nullable(), z.string().max(FIND_MAX), z.boolean()]),
  ),
  /** The find bar's query changed: a new search from the top. An empty one clears the highlights. */
  findQuery: returns()(z.tuple([z.string().max(FIND_MAX), z.boolean()])),
  /** The next (true) or previous (false) match of the current search; nothing while the bar is closed. */
  findStep: returns()(z.tuple([z.boolean()])),
  /** Closes the find bar, leaving the current match selected, as Chrome does. */
  findClose: returns()(none),
  /** What the window shows changed (thread, tab, page): searches it again while the bar is open over it. */
  findRefresh: returns()(none),
  /** From the window: where a search in its code editor stands (see `findEditor`), for the find bar. */
  findEditorResult: returns()(
    z.tuple([z.number().int().min(0), z.number().int().min(0)]),
  ),
  /** Dev build only: the saved databases and which one is in use. */
  devData: returns<DevDataState>()(none),
  /** Dev build only: switches to a saved database, a new empty one ("fresh"), a copy of stable ("clone-stable"), or the shared folder (null), then reloads. */
  devDataUse: returns()(z.tuple([z.union([DevDataId, z.null()])])),
  /** Dev build only: deletes a saved database that isn't in use. */
  devDataDelete: returns<DevDataState>()(z.tuple([DevDataId])),
  /** Dev build only: shows the data folder in use in Finder. */
  devDataReveal: returns()(none),
  /** Dev build only: forces the native light or dark appearance (window glass, menus), or follows the system. */
  devAppearance: returns()(z.tuple([z.enum(['light', 'dark', 'system'])])),
  /** The installed version and where the app is with its next update. */
  updateState: returns<UpdateState>()(none),
  /** Looks for a newer release now; one that's found downloads in the background. */
  updateCheck: returns<UpdateState>()(none),
  /**
   * Restarts into a downloaded update: at once, or (`idle`) as soon as no agent is working. Agents cut off by a
   * restart continue in the new version, and queued messages stay queued.
   */
  updateInstall: returns()(
    z.tuple([
      z.enum(['now', 'idle']).optional(),
      z.enum(['navbar', 'notice', 'settings']).optional(),
    ]),
  ),
  /** Takes back a restart that waits for agents to finish; the update stays ready. */
  updateCancelRestart: returns()(none),
  /** What restarting now would cut short; null when the host can't say. */
  updateRunningWork: returns<RunningWork | null>()(none),
  /** macOS only: whether the app currently has Full Disk Access (checked without triggering a TCC prompt). */
  fullDiskAccessStatus: returns<boolean>()(none),
  /** macOS only: opens System Settings to Privacy & Security > Full Disk Access. */
  openFullDiskAccessSettings: returns()(none),
  /** macOS only: whether `boxy` is on PATH as a link to this app's agent CLI (`CliInstallStatus`). */
  cliInstallStatus: returns<CliInstallStatus>()(none),
  /** macOS only: links `boxy` on PATH to this app's agent CLI, asking for an admin password when needed. Replaces another `boxy` there only with `true`. */
  installCli: returns<CliInstallStatus>()(z.tuple([z.boolean()])),
  /** macOS only: removes `boxy` from PATH when it's this app's link; anything else there stays. */
  uninstallCli: returns<CliInstallStatus>()(none),
  /** The worktrees with work that a factory reset would delete. */
  factoryResetWorktrees: returns<FactoryResetWorktree[]>()(none),
  /** Deletes all of the app's data on this computer and restarts it. */
  factoryReset: returns()(none),
  /** Whether this launch follows a factory reset, so setup shows even with an API key in the environment; true once. */
  takeFactoryReset: returns<boolean>()(none),
  /** When this computer is kept from sleeping, and whether it is right now. */
  keepAwake: returns<KeepAwakeState>()(none),
  /** Chooses when this computer and its screen are kept from sleeping; saved on this computer only. */
  setKeepAwake: returns<KeepAwakeState>()(z.tuple([KeepAwakeMode])),
  /** TCP ports in LISTEN state on this machine, for the checkout's Ports tab. */
  listPorts: returns<ListeningPort[]>()(z.tuple([Place])),
  /** Sends SIGTERM to a port's process; refused unless the host still sees it listening and owned by the place. */
  stopPort: returns<boolean>()(z.tuple([Place, StopPortInput])),
  /** Project scripts, lifecycle hooks, and their current run state in this checkout. */
  listScripts: returns<ScriptsView>()(z.tuple([Place])),
  /** Adds a new script to a project. */
  createScript: returns<WorkspaceScript>()(z.tuple([Id, CreateScriptInput])),
  /** Updates an existing project script's name or command. */
  updateScript: returns<WorkspaceScript>()(z.tuple([Id, UpdateScriptInput])),
  /** Deletes a project script and stops any running instance of it. */
  deleteScript: returns()(z.tuple([Id, Id])),
  /** Adds a new lifecycle hook to a project. */
  createHook: returns<WorkspaceHook>()(z.tuple([Id, CreateHookInput])),
  /** Updates a lifecycle hook's trigger, command, or enabled state. */
  updateHook: returns<WorkspaceHook>()(z.tuple([Id, UpdateHookInput])),
  /** Deletes a lifecycle hook and stops any running instance of it. */
  deleteHook: returns()(z.tuple([Id, Id])),
  /** Starts (or restarts) a project script or hook in the given checkout. */
  runScript: returns<ScriptRunState>()(z.tuple([Place, RunScriptInput])),
  /** Stops a running project script or hook in the given checkout. */
  stopScript: returns<boolean>()(z.tuple([Place, RunScriptInput])),
  /** The checkout's pull request, its CI checks and review comments; why there's nothing to show when there isn't one. */
  getChecks: returns<ChecksView>()(z.tuple([Place])),
  /** The tail of a failed check's log, from its link in `getChecks`; null when it isn't a GitHub Actions job. */
  getCheckLog: returns<string | null>()(
    z.tuple([Place, z.string().trim().min(1).max(2048)]),
  ),
  createPullRequest: returns<ChecksView>()(
    z.tuple([Place, CreatePullRequestInput]),
  ),
  /** Drafts a pull request title and description from the branch's commits and diff against `base`. */
  suggestPullRequest: returns<PullRequestDraft>()(
    z.tuple([Place, SuggestPullRequestInput.optional()]),
  ),
  /** Replies to a review thread of pull request number N, by one of its comments' ids. */
  replyToPrComment: returns<ChecksView>()(
    z.tuple([
      Place,
      z.number().int().positive(),
      z.number().int().positive(),
      z.string().min(1).max(65_536),
    ]),
  ),
  /** Marks a review thread resolved, by its id from `getChecks`. */
  resolvePrThread: returns<ChecksView>()(
    z.tuple([Place, z.string().min(1).max(200)]),
  ),
  /** Posts a top-level comment on the pull request at this URL: the one shown, even if the checkout has moved on since. */
  postPrComment: returns<ChecksView>()(
    z.tuple([
      Place,
      z
        .string()
        .max(500)
        .regex(/^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+$/),
      z.string().min(1).max(65_536),
    ]),
  ),
  /** Edits one of the viewer's own review comments, by its REST id from `getChecks`. */
  editPrComment: returns<ChecksView>()(
    z.tuple([
      Place,
      z.number().int().positive(),
      z.string().min(1).max(65_536),
    ]),
  ),
  /** Deletes one of the viewer's own review comments, by its REST id from `getChecks`. */
  deletePrComment: returns<ChecksView>()(
    z.tuple([Place, z.number().int().positive()]),
  ),
  /** Past Claude Code and Codex sessions found on this machine, for the checkout's Agent sessions tab. */
  listAgentSessions: returns<AgentSession[]>()(
    z.tuple([Place, AgentSessionScope]),
  ),
  /** Sessions in scope whose title or body text matches the query; a snippet for the ones matched by body. */
  searchAgentSessions: returns<AgentSessionMatch[]>()(
    z.tuple([
      Place,
      AgentSessionScope,
      z.string().max(MAX_SESSION_QUERY_CHARS),
    ]),
  ),
  /** Shows a session's JSONL file in the file manager. */
  revealAgentSessionFile: returns()(z.tuple([z.string().min(1).max(4096)])),
  /** A session's conversation, for reading it in the app; capped for a huge session. */
  readAgentSessionTranscript: returns<AgentSessionTranscript>()(
    z.tuple([z.string().min(1).max(4096), AgentSessionAgent]),
  ),
  /** Imports a past external agent session (e.g. Claude Code) as a new Loop thread in `projectId` and opens it. */
  importAgentSession: returns<{threadId: string}>()(
    z.tuple([z.string().min(1).max(4096), AgentSessionAgent, Id]),
  ),
  /** Desktop cloud account status: signed in/out, configured server URL, and account details. */
  accountStatus: returns<AccountStatus>()(none),
  /** Starts desktop sign-in via the system browser + loopback PKCE and switches to the cloud host. */
  accountSignIn: returns<AccountStatus>()(
    z.tuple([z.string().url().max(2048).optional()]),
  ),
  /** Signs out of the cloud account and switches back to the local host. */
  accountSignOut: returns<AccountStatus>()(none),
  /** Clears an unexpected sign-out notice once the user has seen or dismissed it. */
  accountDismissUnexpectedSignOut: returns<AccountStatus>()(none),
  /** Saves the cloud account server URL used when signing in. */
  accountSetServerUrl: returns<AccountStatus>()(
    z.tuple([z.string().url().max(2048)]),
  ),
  /** Enables or disables automatic sync on sign-in and sign-out. */
  accountSetAutoSync: returns<AccountStatus>()(z.tuple([z.boolean()])),
  /** Starts a background upload of local data into the signed-in cloud account. */
  accountSyncUpload: returns<AccountStatus>()(none),
  /** Starts a background download of cloud account data into local storage. */
  accountSyncDownload: returns<AccountStatus>()(none),
  /** Skips an active sign-in/sign-out sync or cancels an in-flight background sync. */
  accountCancelSync: returns<AccountStatus>()(none),
  accountCancelSignIn: returns<AccountStatus>()(none),
  /** Measures current local synced blob storage size on disk. */
  accountStorageUsage: returns<StorageUsage>()(none),
  /** Optimizes local synced blob storage (migrates legacy previews to CAS, gzips logs/patches, GCs assets). */
  accountOptimizeStorage: returns<StorageOptimizeResult>()(none),
  /** Reads `gh auth token` on this computer and saves it into settings if it changed. */
  syncGhToken: returns<GhTokenSyncResult>()(none),
  /** Sends a new item (creating a worktree + thread) or an existing thread onto a project's board. */
  sendToBoard: returns<SendToBoardResult>()(z.tuple([SendToBoardInput])),
  /** Moves a thread on the board to another stage (or pauses if the current stage is gated). */
  moveBoardCard: returns<MoveBoardCardResult>()(z.tuple([MoveBoardCardInput])),
  /** Approves a gated board thread and advances it to its next stage. */
  approveBoardCard: returns<MoveBoardCardResult>()(
    z.tuple([ApproveBoardCardInput]),
  ),
  /** Removes a thread from the board without archiving or deleting the thread. */
  removeFromBoard: returns()(z.tuple([RemoveFromBoardInput])),
  /** Updates a project's board stages (names, prompts, gates). */
  updateBoardConfig: returns()(z.tuple([UpdateBoardConfigInput])),
  /** Enables a project's board with the preset stages, precreated stage bots, and recommended model/effort. */
  enableBoard: returns<EnableBoardResult>()(z.tuple([EnableBoardInput])),
  /** Deletes a project's board, removes its threads from the board, and deletes its board-only stage bots. */
  deleteBoard: returns<DeleteBoardResult>()(z.tuple([DeleteBoardInput])),
  listScratchpadPads: returns<ScratchpadPad[]>()(none),
  getScratchpadPad: returns<ScratchpadPad | null>()(z.tuple([ScratchpadPadId])),
  upsertScratchpadPad: returns<ScratchpadPad>()(
    z.tuple([ScratchpadUpsertPadInput]),
  ),
  deleteScratchpadPad: returns<boolean>()(z.tuple([ScratchpadPadId])),
  readScratchpadEntries: returns<ScratchpadEntry[]>()(
    z.tuple([ScratchpadReadQuery]),
  ),
  upsertScratchpadEntry: returns<ScratchpadEntry>()(
    z.tuple([ScratchpadUpsertEntryInput]),
  ),
  appendScratchpadEntry: returns<ScratchpadEntry>()(
    z.tuple([ScratchpadAppendEntryInput]),
  ),
  deleteScratchpadEntry: returns<boolean>()(
    z.tuple([ScratchpadPadId, ScratchpadEntryKey]),
  ),
  /** Returns the current unified tasks snapshot (tasks + source statuses). */
  todosSnapshot: returns<TodosSnapshot>()(none),
  /** Syncs enabled external task sources (or one specific source) and returns the fresh snapshot. */
  todosSync: returns<TodosSnapshot>()(z.tuple([TodoSourceId.optional()])),
  /** Creates a new task (in Loop Local or a connected writable source) and optionally runs it in Loop. */
  todosCreate: returns<TodoItem>()(z.tuple([TodoCreateInput])),
  /** Updates a task's local overlay and/or remote fields according to its source capabilities. */
  todosUpdate: returns<TodoItem>()(z.tuple([TodoUpdateInput])),
  /** Permanently deletes a personal task (blocked on team trackers/triage sources). */
  todosDelete: returns()(z.tuple([z.string().min(1).max(300)])),
  /** Starts or opens a Loop thread for a task (or forces a new thread in another workspace). */
  todosRunInLoop: returns<TodoItem>()(
    z.tuple([
      z.string().min(1).max(300),
      Id.optional(),
      z.boolean().optional(),
    ]),
  ),
  /** Sends a private inline reply to the task's linked Loop thread. */
  todosReply: returns<TodoItem>()(
    z.tuple([z.string().min(1).max(300), z.string().trim().min(1).max(20_000)]),
  ),
  /** Moves an idle, non-worktree linked thread to another workspace. */
  todosMoveThread: returns<TodoItem>()(
    z.tuple([z.string().min(1).max(300), Id]),
  ),
  /** Detaches the linked Loop thread from a task without deleting the thread. */
  todosUnlinkThread: returns<TodoItem>()(z.tuple([z.string().min(1).max(300)])),
  /** Explicitly posts a user-reviewed comment to the task's external source. */
  todosPostComment: returns<TodoPostCommentResult>()(
    z.tuple([z.string().min(1).max(300), z.string().trim().min(1).max(20_000)]),
  ),
  /** Updates per-source sync configuration (enabled, scope, comment mode, auto-run section). */
  todosUpdateSource: returns<TodoSourceStatus>()(
    z.tuple([TodoSourceUpdateInput]),
  ),
  /** A hover card's details for a link to an item in a connected app (a Linear issue, a GitHub issue or pull request), read from its MCP server. */
  linkPreview: returns<LinkPreviewResult>()(z.tuple([LinkPreviewUrl])),
  /** Exchanges a WebRTC SDP offer for an OpenAI Realtime SDP answer using the host's configured OpenAI API key. */
  voiceRealtimeConnect: returns<VoiceRealtimeConnectResult>()(
    z.tuple([VoiceRealtimeConnectInput]),
  ),
  /** Returns WebSocket connection details (or an ephemeral client secret) for Google Gemini Live or xAI Grok Voice. */
  voiceRealtimeSession: returns<VoiceRealtimeSessionResult>()(
    z.tuple([VoiceRealtimeSessionInput]),
  ),
  /** Checks macOS microphone permission status without prompting. */
  voiceMicStatus: returns<VoiceMicStatus>()(none),
  /** Requests macOS microphone access (or opens Privacy settings when already denied). */
  voiceRequestMicPermission: returns<VoiceMicStatus>()(none),
  /** Lists discovered user and workspace mods, their groups, and global pause state. */
  modsList: returns<ModsView>()(none),
  /** Rescans mod folders on disk and returns the updated mods view. */
  modsRefresh: returns<ModsView>()(none),
  /** Re-reads a broken mod from disk and starts it again. */
  modsRetry: returns<ModsView>()(z.tuple([ModId])),
  /** Turns a mod on or off. */
  modsSetEnabled: returns<ModsView>()(z.tuple([ModSetEnabledInput])),
  /** Sets which workspaces a mod is enabled for (null = all workspaces). */
  modsSetWorkspaces: returns<ModsView>()(z.tuple([ModSetWorkspacesInput])),
  /** Approves a workspace mod (and optionally enables it). */
  modsApprove: returns<ModsView>()(z.tuple([ModId, z.boolean().optional()])),
  /** Moves a mod into another group. */
  modsSetGroup: returns<ModsView>()(z.tuple([ModSetGroupInput])),
  /** Saves encrypted secret values for a mod (empty string clears a key). */
  modsSetSecrets: returns<ModsView>()(z.tuple([ModSetSecretsInput])),
  /** Saves declarative setting values for a mod (null resets a key to its default). */
  modsSetSettings: returns<ModsView>()(z.tuple([ModSetSettingsInput])),
  /** Delivers the user's answer to an interactive mod prompt (confirm, pick, or prompt). */
  modsPromptRespond: returns()(z.tuple([ModPromptResponseInput])),
  /** Deletes a mod's folder from disk and unloads it. */
  modsRemove: returns<ModsView>()(z.tuple([ModId])),
  /** Pauses or resumes all active mods without changing their individual switches. */
  modsSetPaused: returns<ModsView>()(z.tuple([z.boolean()])),
  /** Creates a new mod group. */
  modsCreateGroup: returns<ModsView>()(z.tuple([ModCreateGroupInput])),
  /** Renames a mod group. */
  modsRenameGroup: returns<ModsView>()(z.tuple([ModRenameGroupInput])),
  /** Deletes a mod group, moving its mods to the default group. */
  modsDeleteGroup: returns<ModsView>()(z.tuple([ModGroupId])),
  /** Enables or disables every approved mod in a group. */
  modsSetGroupEnabled: returns<ModsView>()(z.tuple([ModSetGroupEnabledInput])),
  /** Opens a mod's folder (or the root user mods folder when omitted) in Finder / Explorer. */
  modsOpenFolder: returns()(z.tuple([ModId.optional()])),
  /** Packs one or more mods into a .werkmod archive and saves it via the native save dialog. */
  modsExport: returns<ModExportResult>()(z.tuple([ModExportInput])),
  /** Inspects a .werkmod archive (from native file picker or dropped bytes) without running any mod code. */
  modsOpenImport: returns<ModImportPreview | null>()(
    z.tuple([ModOpenImportInput]),
  ),
  /** Installs selected mods from a previously inspected .werkmod archive. */
  modsApplyImport: returns<ModApplyImportResult>()(
    z.tuple([ModApplyImportInput]),
  ),
  /** Discards a held .werkmod import preview when the user cancels. */
  modsDiscardImport: returns()(z.tuple([z.string().min(1).max(120)])),
  /** Calls a custom RPC method registered by an active host mod. */
  modsRpc: returns<unknown>()(z.tuple([ModRpcInput])),
  /** Lists UI contributions registered by active mods (panels, rail pages, commands, badges, menus, pills). */
  modsUiList: returns<ModUiSnapshot>()(none),
  /** Renders a mod's panel or rail page (returns a declarative ViewSpec or sandboxed HTML). */
  modsUiRender: returns<ModUiRenderResult>()(z.tuple([ModUiRenderInput])),
  /** Executes a mod-registered command palette or thread context-menu action. */
  modsUiAction: returns<unknown>()(z.tuple([ModUiActionInput])),
  /** Records a runtime error reported by a mod's sandboxed HTML slot into its log buffer. */
  modsReportUiError: returns()(z.tuple([ModUiErrorInput])),
  /** Runs an action chosen from the renderer's fallback right-click context menu. */
  contextMenuAction: returns()(z.tuple([ContextMenuActionInput])),
  /** Syncs the Windows/Linux Window Controls Overlay colours with the active renderer theme. */
  setTitleBarOverlay: returns()(z.tuple([TitleBarOverlayAppearanceInput])),
  /** Whether the user just pressed something in the frame loaded with this nonce, once per press; null if no input was seen. */
  takeFrameGesture: returns<boolean | null>()(
    z.tuple([z.string().min(1).max(200)]),
  ),
  /** Returns the anonymized diagnostic snapshot that will be attached to feedback if opted in. */
  previewFeedbackReport: returns<FeedbackDiagnosticReport>()(none),
  /** Sends a bug report, feature idea, or other feedback to the configured n8n feedback webhook. */
  submitFeedback: returns<FeedbackReceipt>()(z.tuple([FeedbackSubmitInput])),
  /** Sends a name and email to n8n's user interview webhook, apart from feedback and telemetry. */
  requestInterview: returns<FeedbackReceipt>()(
    z.tuple([InterviewRequestInput]),
  ),
  /** Reports the active thread's pane & sidebar layout (or null when no thread is selected) to the host for agent awareness and command routing. */
  setThreadLayout: returns()(z.tuple([Id.nullable(), ThreadUiLayout])),
  /** Acknowledges completion (or rejection) of a host-issued PaneCommand in the renderer. */
  ackPaneCommand: returns()(z.tuple([PaneCommandAck])),
} satisfies Record<keyof typeof invokeChannels, InvokeDef<z.ZodTuple, unknown>>;

/**
 * What a window-wide tab or workspace shortcut asks for:
 * - `cycle`: step to the next/previous tab in the open thread's strip
 * - `workspace`: jump to the 1-based workspace in the rail (1…9)
 */
export type TabKeyAction =
  | {kind: 'cycle'; step: 1 | -1}
  | {kind: 'workspace'; index: number}
  | {kind: 'history'; direction: 'back' | 'forward'};

export interface Pushes {
  event: CoreEvent;
  sessionChanged: SessionInfo;
  /** A change since the last push, or the whole app state (see app-state-delta.ts); transports apply it. */
  appStateChanged: AppStateUpdate;
  /** The latest turn has a cached outcome. Refresh an open project drawer. */
  projectCatchUpChanged: {threadId: string};
  projectLinearChanged: {workspaceId: string; groupId: string};
  /** How far a review of a project's threads for its memory is. */
  projectMemoryDiscoveryProgress: ProjectMemoryDiscoveryProgress;
  /** A thread's queued messages changed. */
  queueChanged: {
    threadId: string;
    queued: QueuedMessage[];
    botQueuePaused?: boolean;
    botQueuePauseReason?: BotQueuePauseReason;
  };
  /** Streamed output or completion of an ephemeral `/btw` side question on a thread. */
  btwEvent: BtwEvent;
  /** A model call for a thread was recorded in the usage ledger: what the thread has cost so far. */
  threadSpendChanged: ThreadSpend & {call?: UsageRecord};
  /** The host changed a thread's review: an agent review started, found something, or ended. */
  reviewChanged: {threadId: string; review: ReviewState};
  /** A queued git job ran (or failed): its result, to show like any git action's. */
  gitJobFinished: GitJobOutcome;
  /** Settings changed, from any client or the agent. */
  settingsChanged: AppSettings;
  /** A server's state changed, or catalog results arrived; MCP views and catalogs should be fetched again. */
  mcpChanged: null;
  /** Folders (as for listDir) whose entries changed under the watch `watchFiles` started, or that it can't go on. */
  filesChanged: {dirs: string[]} | {failed: true};
  /** Something git status would show changed in the checkout `watchCheckout` watches. */
  checkoutChanged: null;
  /** Long-term memory or its pending changes changed; Memory views should fetch again. */
  memoryChanged: null;
  scratchpadChanged: ScratchpadChangedEvent;
  /** A view-state value changed from another window or device. */
  viewStateChanged: {key: string; value: unknown};
  /** A bot was made, changed or deleted, or a routine ran; bot views should fetch again. */
  botsChanged: null;
  /** Mods, their groups, status or pause state changed; mods views should fetch again. */
  modsChanged: null;
  /** Mod UI contributions changed; renderer slots should fetch modsUiList again. */
  modsUiChanged: null;
  /** Live event emitted by an active host mod via ctx.emit(event, data). */
  modEvent: ModEventPayload;
  /** A mod asked for a new thread: open that place's new-thread page with the text in its box, unsent. */
  modThreadDraft: ModThreadDraft;
  /** A mod requested a one-shot UI effect (toast notification or navigation). */
  modUiEffect: ModUiEffect;
  /** A mod asked for an interactive user prompt (confirm, pick, or text input). */
  modPromptRequest: ModPromptRequest;
  /** The agent asked to open, move, or close a tab in a thread's split panes. */
  paneCommand: PaneCommand;
  /** A thread's schedule was added, changed, removed or ran; schedule views should fetch again. */
  threadRoutinesChanged: null;
  /** The user asked to see a thread from outside the window (a notification): show it in front of any page. */
  showThread: {threadId: string};
  /** A shell printed something; `end` counts its characters so far, to line up with a snapshot. */
  terminalData: {id: string; data: string; end: number};
  /** A shell exited by itself. */
  terminalExit: {id: string; exitCode: number};
  /** A checkout's tabs changed: one opened, closed, renamed, restarted or ended. */
  tabsChanged: PlaceTabs;
  /** A cloud thread's machine is getting ready ("Starting…", "Cloning…"); cleared when empty or on the thread's next event. */
  cloudProgress: CloudProgressEvent;
  /** The window entered or left full screen; macOS hides the traffic lights there. */
  fullscreenChanged: boolean;
  /**
   * Escape was pressed in a frame that keeps its keys and has no script of ours to pass it on (Chromium's PDF viewer),
   * so the app's own Escape handling doesn't see it.
   */
  frameEscape: null;
  /**
   * Cmd+W (Ctrl+W elsewhere) was pressed anywhere in the window; the page closes the tab in front, or with the chat in
   * front goes to a new thread in the project.
   */
  closeKey: null;
  /** Cmd+N (Ctrl+N elsewhere) was pressed anywhere in the window; the page starts a new thread where the open one is. */
  newKey: null;
  /** Cmd+T (Ctrl+T elsewhere) was pressed anywhere in the window; the page opens the new-artefact tab. */
  newTabKey: null;
  /** Cmd+, (Ctrl+, elsewhere) was pressed anywhere in the window; the page opens Settings. */
  settingsKey: null;
  /**
   * Ctrl+Tab, Cmd+Shift+[ / ] (switch tabs), Cmd+1…9 (switch workspaces) or Cmd+[ / ] (Alt+Left / Right elsewhere,
   * back and forward) was pressed anywhere in the window.
   */
  tabKey: TabKeyAction;
  /** A mouse Back or Forward side button was clicked on the app's window; the page steps through visit history. */
  navHistory: 'back' | 'forward';
  /**
   * A browser tab opened, changed or (`closed`) went away; `reveal` when the agent opened something the user should
   * see; `touched` when the user clicked, typed or scrolled in the page themselves; `pressed` too when that was a
   * click or a key, which puts the keyboard in the page.
   */
  browserChanged: {
    tab: BrowserTab;
    reveal?: boolean;
    closed?: boolean;
    touched?: boolean;
    pressed?: boolean;
  };
  /** To the find bar: it was opened, with the query to show and search for. */
  findShow: {query: string};
  /** To the find bar: where the search stands, after each search or step. */
  findResult: FindResult;
  /** To the window: the find bar drives a search in the code editor it was opened from. */
  findEditor: FindEditorCommand;
  /** An update check started, found something, made progress, finished downloading or failed. */
  updateChanged: UpdateState;
  /** The keep-awake choice changed, or the computer started or stopped being kept awake. */
  keepAwakeChanged: KeepAwakeState;
  /** A theme in the themes folder was added, edited or removed; theme lists should fetch again. */
  themesChanged: null;
  /** An icon theme in the icon-themes folder was added, edited or removed; icon theme lists should fetch again. */
  iconThemesChanged: null;
  /** The user's `keymap.json` was saved, made or removed; the keys should be fetched again. */
  keymapChanged: null;
  /** Desktop cloud account state changed (signed in, signed out, uploading, error). */
  accountChanged: AccountStatus;
  /** A project's scripts, hooks, or running script output changed; Scripts panels for it should refresh. */
  scriptsChanged: {workspaceId: string};
  /** Tasks or source sync state changed; Tasks views should fetch the snapshot again. */
  todosChanged: null;
  /** Main has an Open in Loop link waiting. The signed URL never reaches the page. */
  threadImportRequested: null;
  /** Main has a `werk://mcp/install` deep link waiting for the MCP settings dialog. */
  mcpInstallRequested: null;
  /** Main has a `werk://scratchpad/<pad>/<key>` deep link waiting for the Scratchpad page. */
  scratchpadLinkRequested: null;
  /** The global voice-control shortcut was pressed; the page toggles or starts voice control. */
  voiceToggle: null;
  /** Electron's fallback context-menu event, rendered in the app's own menu style. */
  contextMenu: ContextMenuRequest;
}

/**
 * A change the user's `keymap.json` makes, in the order it applies: keys given to a command, or taken away from one
 * command (from every command when none is named). The host doesn't check the commands; the window does.
 */
export type KeymapOp =
  | {op: 'map'; keys: string; command: string}
  | {op: 'unmap'; keys: string; command?: string};

/** What the user's `keymap.json` asks for. */
export interface UserKeymap {
  /** Where the file is, or would be. */
  path: string;
  /** Empty when there's no file, and when anything in it is wrong: half a keymap is never the one in use. */
  ops: KeymapOp[];
  /** Why the file couldn't be read, with where in it when that's known. */
  error?: string;
}

/** Prefill payload from a `werk://mcp/install` (or legacy `loop://mcp/install`) deep link. */
export interface McpInstallRequest {
  name: string;
  url: string;
}

/** A theme the user added: its folder's name and its `theme.css`, applied over the n8n theme's tokens. */
export interface UserTheme {
  /** The folder's name. */
  id: string;
  /** The folder's name, readable: `my-theme` is "My theme". */
  name: string;
  css: string;
}

/** A declarative file icon pack from `~/.n8n-werk/icon-themes/<id>/`. */
export interface UserIconTheme {
  /** The folder's name. */
  id: string;
  /** Display name from `theme.json`, or the folder's name humanized. */
  name: string;
  /** Validated SVG data URIs keyed by normalized relative asset path. */
  assets: Record<string, string>;
  /** Fallback icon asset keys: `file` is required; `folder` and `folder-open` are optional. */
  icons: {
    file: string;
    folder?: string;
    'folder-open'?: string;
  };
  /** Lowercased exact filename -> asset key. */
  fileNames: Record<string, string>;
  /** Lowercased extension without leading dot (e.g. `ts`, `component.ts`) -> asset key. */
  fileExtensions: Record<string, string>;
}

/** Where a find-in-page search stands: the match picked out (1-based, 0 when none) and how many there are. */
export interface FindResult {
  active: number;
  matches: number;
}

/**
 * A search in the window's code editor: a new query, the next or previous match, or the end of it (`focus`: back to the
 * editor, as when the user closed the bar).
 */
export type FindEditorCommand =
  | {type: 'search'; query: string; matchCase: boolean}
  | {type: 'step'; forward: boolean}
  | {type: 'close'; focus: boolean};

/** What's going on in the host that a restart would cut short. */
export interface RunningWork {
  /** Threads with a turn going; `waiting` when it needs the user's answer before it can go on. */
  agents: {threadId: string; title: string; waiting: boolean}[];
  /** Commands agents left running in the background. */
  commands: number;
  /** Messages waiting for their turn. */
  queued: number;
}

/**
 * The app's own updates. `disabled` in builds that can't update themselves (the dev build); `ready` once a new
 * version has downloaded and installs on restart or the next quit.
 */
/** Where the user triggered the restart to install an update. */
export type UpdateInstallSource = 'navbar' | 'notice' | 'settings';

export interface UpdateState {
  version: string;
  status:
    | 'disabled'
    | 'idle'
    | 'checking'
    | 'latest'
    | 'downloading'
    | 'ready'
    | 'installing'
    | 'error';
  /** The version being downloaded or ready to install. */
  next?: string;
  /** Download progress, 0 to 100. */
  percent?: number;
  /** Why updates are disabled, when status is 'disabled'. */
  disabledReason?: 'dev' | 'not-in-applications' | 'local-build';
  error?: string;
  /**
   * Set while a restart waits for agents to finish: what it still waits for (null when the host can't say), and once
   * nothing is, when it restarts, in ms since the epoch.
   */
  restart?: {work: RunningWork | null; at?: number};
  /** The latest published releases, newest first (at most 5); refreshed on every check. Absent until fetched. */
  releases?: ReleaseInfo[];
}

/** When the desktop app keeps this computer from sleeping (`KeepAwakeMode`), and whether it's doing so now. */
export interface FactoryResetWorktree {
  /** Its repository and branch, e.g. "relay/retry-webhooks". */
  name: string;
  /** Files with uncommitted changes; null when git couldn't say. */
  files: number | null;
}

export interface KeepAwakeState {
  mode: KeepAwakeMode;
  /** Kept awake right now: the mode is `always`, or it's `agents` and an agent is working. */
  active: boolean;
}

/**
 * Whether `boxy` is on PATH as this app's agent CLI: `installed` is a link at `path` to this app's launcher,
 * `other` is anything else there (`target` when it's a link), and `unavailable` says why this app can't install it.
 */
export type CliInstallStatus =
  | {
      state: 'unavailable';
      reason: 'not-mac' | 'not-packaged' | 'not-in-applications';
    }
  | {state: 'missing'; path: string}
  /** `shadowedBy`: another `boxy` earlier on the login shell's PATH, which a new terminal runs instead. */
  | {state: 'installed'; path: string; shadowedBy?: string}
  | {state: 'other'; path: string; target?: string};

/** A published release of the app and its notes (Markdown). */
export interface ReleaseInfo {
  version: string;
  notes: string;
}

/** A built-in browser tab: it belongs to one thread, like an artifact. */
export interface BrowserTab extends BrowserState {
  /** Set on a failed browserNavigate response, not on subsequent tab snapshots. */
  loadFailed?: boolean;
  /** Set on a browserNavigate response whose own redirect chain landed on the current URL. */
  redirected?: boolean;
  /** Starts with `browser:`, so it never clashes with other tab ids. */
  id: string;
  threadId: string;
}

/** A browser tab's current page. */
export interface BrowserState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

type PushName = keyof typeof pushChannels;

type Invokes = typeof invokes;
export type InvokeName = keyof Invokes;
/** Arguments as the handler receives them, after parsing. */
export type InvokeArgs<K extends InvokeName> = z.output<Invokes[K]['args']>;
export type InvokeResult<K extends InvokeName> =
  Invokes[K] extends InvokeDef<z.ZodTuple, infer R> ? R : never;

/** The API the preload script exposes to the renderer as `window.n8nWerk` (with `window.n8nLoop` as a legacy alias). */
export type N8nWerkApi = {
  platform: string;
  /** Coarse OS version (major.minor on macOS, '11'/'10' on Windows, VERSION_ID on Linux). */
  osVersion?: string;
  /** Normalized Linux distribution ID from `/etc/os-release`. */
  osDistro?: string;
  /** Desktop packaging distribution (e.g. 'dmg', 'nsis', 'appimage', 'dev'). */
  distribution?: string;
  /** What this host can do; a client hides features the host can't serve. */
  capabilities: HostCapabilities;
  /** The path of a dropped or picked file, or "" for one with no path, such as a pasted image. */
  pathForFile(file: File): string;
  /** The host is copying the data into its database before it answers, which can take a while on first start. */
  movingData?: boolean;
  /** Whether the desktop app is running as a packaged bundle (`app.isPackaged`). */
  isPackaged?: boolean;
  /** Whether telemetry is disabled by process environment variables (`TELEMETRY_DISABLED`, `DO_NOT_TRACK`, `CI`, etc.). */
  telemetryDisabled?: boolean;
  /** Whether the user-interview webhook (`WERK_INTERVIEW_URL`) is configured and feedback is not disabled. */
  interviewEnabled?: boolean;
} & {
  [K in InvokeName]: (
    ...args: z.input<Invokes[K]['args']>
  ) => Promise<InvokeResult<K>>;
} & {
  [K in PushName as `on${Capitalize<K>}`]: (
    listener: (payload: ViewPushes[K]) => void,
  ) => () => void;
};

/** Pushes as views get them: transports turn the app state's changes back into the whole app state. */
export type ViewPushes = Omit<Pushes, 'appStateChanged'> & {
  appStateChanged: AppState;
};

/** @deprecated Use `N8nWerkApi`. */
export type N8nLoopApi = N8nWerkApi;

/** The members of `N8nWerkApi` that need the user's own machine: native dialogs, terminals, dropped-file paths, dev tools. */
export type LocalApiKey =
  | LocalInvokeName
  | `on${Capitalize<LocalPushName>}`
  | 'pathForFile';

/** What any host serves, local or remote. */
export type PortableApi = Omit<N8nWerkApi, LocalApiKey>;

/** What only a host on the user's machine serves. */
export type LocalApi = Pick<N8nWerkApi, LocalApiKey>;
