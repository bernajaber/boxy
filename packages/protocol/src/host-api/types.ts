import type {
  AdapterId,
  ApprovalPolicy,
  Attachment,
  CallCost,
  CloudMachineSize,
  CoreEvent,
  ExternalOrigin,
  MessageIntent,
  ModelCapabilities,
  ModelReasoning,
  NetworkAccess,
  ScriptStep,
  SettingsView,
  StepUsage,
  ThreadPlacementDefault,
  TurnStatus,
  UsageFeature,
} from '../index.ts';

export type {
  CallCost,
  UsageFeature,
  CredentialSummary,
  FavoriteModel,
  ModelCapabilities,
  ModelReasoning,
  ModelSummary,
} from '../index.ts';
import type {ThreadBoardState, WorkspaceBoard} from './board.ts';
import type {WorkspaceHook, WorkspaceScript} from './scripts.ts';
import type {ImportedFrom} from './thread-bundle.ts';
import type {TodoPlainMeta, TodoSourceId} from './todos.ts';
import type {WorkflowStatusType} from './workflow-status.ts';

/** Read-only status of an existing local CLI subscription session (e.g. Claude Code). */
export interface SubscriptionCliStatus {
  email?: string;
  plan?: string;
}

/** Installed vs latest available version of the local Claude Code CLI. */
export interface ClaudeCliUpdateStatus {
  installedVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  /** Set on update responses when a credential's models were refreshed after updating. */
  modelsRefreshed?: boolean;
  /** Error message when model refresh failed after updating the CLI. */
  refreshError?: string;
}

/** Result of starting a two-step ChatGPT subscription sign-in for remote/web hosts. */
export interface ChatGptSignInStart {
  sessionId: string;
  authorizeUrl: string;
}

/** Result of completing a two-step ChatGPT subscription sign-in with a pasted callback URL. */
export type ChatGptSignInCompleteResult =
  | {status: 'connected'; settings: AppSettings}
  | {status: 'retry'; sessionId: string; authorizeUrl: string};

/** A provider Boxy can connect to, for creating credentials. */
export interface ProviderSummary {
  id: string;
  name: string;
  adapter: AdapterId;
  baseURL?: string;
  envKey?: string;
  /** How many of its models Boxy can use, from the models.dev catalog. */
  modelCount: number;
  docUrl?: string;
  /** True for first-class local inference providers (Ollama, LM Studio). */
  local?: boolean;
}

export type AppSettings = SettingsView;

/** A model in the catalog that can be enabled. */
export interface CatalogModelSummary {
  id: string;
  name: string;
  contextWindow: number;
  reasoning: ModelReasoning | null;
  /** USD per million tokens. */
  cost?: {input: number; output: number};
  releaseDate: string;
  /** models.dev id of the lab that made it, for its logo; absent when unknown. */
  lab?: string;
  /** Detected or catalog model capabilities (tools, vision, reasoning, structuredOutput, streaming). */
  capabilities?: ModelCapabilities;
}

export interface CatalogProviderSummary {
  id: string;
  name: string;
  adapter: AdapterId;
  models: CatalogModelSummary[];
}

/** A local inference server (Ollama, LM Studio) probed on this machine. */
export interface DetectedLocalProvider {
  providerId: 'ollama' | 'lmstudio';
  name: string;
  baseURL: string;
  running: boolean;
  modelCount: number;
  models: CatalogModelSummary[];
}

interface SourceBase {
  id: string;
  /** Unique within the project; how the agent refers to it, e.g. "api" in "api/src/index.ts". */
  name: string;
  /** Why the agent can't use it right now, e.g. a folder that was moved. */
  problem: string | null;
}

/**
 * Which repository a folder is a checkout of, independent of where it is on disk, so another host (another machine, a
 * cloud runner) can find or clone the same repository.
 */
export interface RepoIdentity {
  /** The `origin` remote, canonicalised (no credentials, no `.git`), e.g. `github.com/acme/api`; null without one. */
  remote: string | null;
  defaultBranch: string | null;
}

/** A local folder the agent can read and change. */
interface FolderSource extends SourceBase {
  kind: 'folder';
  /** This host's binding: where the folder is on this machine. */
  path: string;
  /** Absent when the folder isn't in a git repository, or hasn't been looked at yet. */
  repo?: RepoIdentity;
}

/**
 * A git repository known by its URL, with no folder on this host. Only cloud threads can work in it: each clones it into
 * its cloud sandbox.
 */
interface RepoSource extends SourceBase {
  kind: 'repo';
  /** Where it's cloned from, as the user gave it. */
  url: string;
  /** The branch threads start from; the repository's default when null. */
  branch: string | null;
  repo?: RepoIdentity;
}

/** Something a project gives the agent to work with. Each kind decides how it reaches the agent. */
export type Source = FolderSource | RepoSource;
export type SourceKind = Source['kind'];

/** In the picker's order: two rows of eight, around the hue wheel, then the neutrals. */
export const WORKSPACE_COLORS = [
  'red',
  'orange',
  'yellow',
  'lime',
  'green',
  'mint',
  'teal',
  'sky',
  'blue',
  'navy',
  'purple',
  'pink',
  'blush',
  'brown',
  'gray',
  'white',
] as const;
export type WorkspaceColor = (typeof WORKSPACE_COLORS)[number];

/** An uploaded project icon is kept inline in workspace.json, so it stays small: about 150 KB once decoded. */
export const MAX_WORKSPACE_IMAGE_CHARS = 200_000;

/** Largest side, in pixels, a raster project icon is scaled down to; keeps tiles sharp on 2x/3x displays. */
export const WORKSPACE_ICON_RASTER_SIZE = 128;

/** Data URLs allowed for a project's custom icon image (PNG, JPEG, WebP, GIF or SVG). */
export const WORKSPACE_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/]+=*$/;

/** What new worktrees copy from the main checkout until the account-wide setting is changed. */
export const DEFAULT_WORKTREE_COPY: readonly string[] = ['.env*'];

/** A project's own patterns for what new worktrees copy: on top of the account-wide ones, or instead of them. */
export interface WorktreeCopy {
  mode: 'add' | 'replace';
  patterns: string[];
}

/**
 * The patterns a project's new worktrees copy: the account-wide ones, with the project's added or in their place. A
 * plain list is how projects saved it before there was an account-wide setting, and replaces it.
 */
export function worktreeCopyPatterns(
  global: readonly string[],
  own: WorktreeCopy | string[] | undefined,
): string[] {
  if (!own) return [...global];
  if (Array.isArray(own)) return own;

  return own.mode === 'add'
    ? [...new Set([...global, ...own.patterns])]
    : own.patterns;
}

/** How a project is shown in the sidebar and title bar. */
export interface WorkspaceIcon {
  /** One of `PROJECT_GLYPHS`, any Lucide icon name in kebab-case, or an emoji; see `isProjectGlyph`. */
  glyph: string;
  color: WorkspaceColor;
  /** An uploaded image as a data URL (PNG, JPEG, WebP, GIF or SVG); shown instead of the glyph when set. */
  image?: string;
  /** Draws the icon on a rounded tile filled with its color, like an app icon. */
  background?: boolean;
}

/** One git repository's checkout inside a worktree. */
export interface WorktreeRepo {
  /** The repository's main checkout. */
  repoRoot: string;
  /** Where this repository's worktree lives on disk. */
  path: string;
  /** The branch checked out in the worktree. */
  branch: string;
  /** The branch the worktree is kept up to date with and lands into, or null when it has none (e.g. it is the default branch). */
  baseBranch: string | null;
  /** The commit the worktree started from; absent in worktrees made before it was recorded. */
  baseCommit?: string;
}

/**
 * A place a project's threads work in, besides Local (the project's own folders): a second checkout of its git
 * folders that Rokura keeps. Threads belong to the place, whatever branch it has checked out.
 */
export interface Worktree {
  id: string;
  /** What the user calls it; its branch until they rename it. */
  name: string;
  createdAt: number;
  /** One per git repository among the project's folders; folders outside git are shared with Local. */
  repos: WorktreeRepo[];
  /** Why threads can't run in it right now, e.g. its folder was deleted. */
  problem: string | null;
  /** Where its checkout is: on this computer, or on the project's cloud machine (paths are inside the machine). */
  placement: Placement;
  /** Created for or attached to the project's board; shown with a Board badge in the sidebar. */
  boardManaged?: boolean;
  /**
   * Made outside Boxy (by hand or another app) and added from disk. Removing it only takes it out of the sidebar:
   * its folder and branch stay.
   */
  adopted?: boolean;
}

/**
 * Where a project's new worktrees on this computer go: in each repository (`<repo>/.worktrees/<branch>`), or in a
 * folder the user picked (`<folder>/<repo>/<branch>`). Absent puts them in the app's data folder.
 */
export type WorktreeLocation = {kind: 'repo'} | {kind: 'folder'; path: string};

/**
 * A project's Cloud: its own checkout and worktrees on one cloud machine per project, which mirrors Local. Null until
 * the user sets it up.
 */
export interface WorkspaceCloud {
  /** `setting-up` while the setup thread is getting the machine ready; `ready` once it has finished. */
  state: 'setting-up' | 'ready';
  /** The thread that set the machine up. */
  setupThreadId: string | null;
  /** Files on this computer, relative to the project's first folder, copied to the machine each time it starts. */
  secretFiles: string[];
}

/** A stage in a cloud sandbox's startup or wake lifecycle. */
export type CloudProgressStage =
  | 'waking'
  | 'creating'
  | 'connecting'
  | 'configuring'
  | 'cloning'
  | 'worktrees'
  | 'secrets';

/** Structured progress pushed while a cloud sandbox is starting, waking, connecting or cloning. */
export interface CloudProgressEvent {
  threadId: string;
  /** Empty string when cleared / finished. */
  message: string;
  stage?: CloudProgressStage;
  detail?: string;
  step?: number;
  totalSteps?: number;
}

/** A local file a cloud machine could take its secrets from. */
export interface SecretFileChoice {
  /** Relative to the project's first folder, or starting with `~/`. */
  path: string;
  /** How many variables it sets. */
  count: number;
  /** It holds something that looks like a live production key. */
  live: boolean;
  /** Git ignores it, so it isn't in the clone. */
  ignored: boolean;
}

/** A read-only snapshot of a single project within a workspace. */
export type ProjectTicketPlan = Pick<
  ProjectBrief,
  'tickets' | 'warnings' | 'projects'
>;

export interface GroupLinearIssues {
  issues: LinearIssue[];
  projects: {
    id: string;
    name: string;
    summary?: string;
    issueIds?: string[];
    initiativeId?: string;
  }[];
  initiatives?: {
    id: string;
    name: string;
    summary?: string;
    projectIds?: string[];
  }[];
  /** Linked IDs Linear has since changed, each paired with the current ID that `issues` uses. */
  aliases?: [string, string][];
}
export interface ProjectLinearView {
  plan: ProjectTicketPlan;
  links: GroupLinearIssues;
  fetchedAt?: number;
  refreshing?: boolean;
  warning?: string;
}

export interface ProjectActivity {
  threadId: string;
  outcome?: {
    title: string;
    detail: string;
    next?: string;
    kind: 'test' | 'change' | 'decision' | 'other';
  };
  question?: {requestId: string; prompt: string; details?: string};
  /** Needs the full thread, including confirmations and multi-question cards. */
  approval?: boolean;
}

export interface ProjectBrief {
  name: string;
  goal: string;
  notes: string;
  memories: string[];
  projects: {id: string; name: string; description?: string}[];
  tickets: ProjectTicket[];
  worktrees: {
    id: string;
    name: string;
    branch: string;
    changes: string[];
    ahead?: number;
  }[];
  threads: {
    id: string;
    title: string;
    issueId?: string;
    worktreeId?: string;
    status: string;
    latest?: string;
  }[];
  warnings: string[];
  summary: string;
}

export interface ProjectTicket {
  issue: LinearIssue;
  branch: string;
  state: 'done' | 'canceled' | 'active' | 'blocked' | 'unknown' | 'ready';
  blockers: string[];
  reason: string;
  /** Read-only revision for detecting changes between review and launch. */
  revision: string;
}

export interface ProjectLaunchResult {
  issueId: string;
  threadId?: string;
  error?: string;
}

export interface WorkspaceGroup {
  icon?: string;
  status?: 'planned' | 'in_progress' | 'paused' | 'completed' | 'canceled';
  priority?: 'urgent' | 'high' | 'medium' | 'low' | 'none';
  targetDate?: string;
  archivedAt?: number;
  leadThreadId?: string;
  id: string;
  name: string;
  description: string;
  worktreeIds: string[];
  taskIds?: string[];
  issueIds: string[];
  linearProjectIds: string[];
  linearInitiativeIds?: string[];
  notes: string;
  /** Off only when the user turned it off: Loop moves linked tickets in Linear as agents work. */
  autoLinearStatus?: boolean;
}

export function projectLeadThreadId(
  workspaceId: string,
  group: Pick<WorkspaceGroup, 'id' | 'leadThreadId'>,
  threads: readonly Pick<
    ThreadSummary,
    'id' | 'workspaceId' | 'workspaceGroupId' | 'pinned' | 'archivedAt'
  >[],
): string | undefined {
  const belongs = (thread: (typeof threads)[number]) =>
    thread.workspaceId === workspaceId &&
    thread.workspaceGroupId === group.id &&
    thread.archivedAt == null;

  return (
    threads.find(thread => belongs(thread) && thread.id === group.leadThreadId)
      ?.id ?? threads.find(thread => belongs(thread) && thread.pinned)?.id
  );
}

export function projectScope(
  group: Pick<WorkspaceGroup, 'status' | 'archivedAt'>,
): 'active' | 'completed' | 'archived' {
  if (group.archivedAt != null) return 'archived';

  return group.status === 'completed' || group.status === 'canceled'
    ? 'completed'
    : 'active';
}

export function projectProgress(
  tickets: readonly {state: string}[],
  tasks: readonly {
    completed: boolean;
    dismissed?: boolean;
    remoteStatus?: {type?: string};
  }[],
): {done: number; total: number} {
  const states = [
    ...tickets.map(ticket => ticket.state),
    ...tasks.map(task =>
      task.remoteStatus?.type === 'canceled'
        ? 'canceled'
        : task.completed || task.dismissed
          ? 'done'
          : 'active',
    ),
  ].filter(state => state !== 'canceled');

  return {
    done: states.filter(state => state === 'done').length,
    total: states.length,
  };
}

/** A folder without a Git checkout hosts project threads directly. */
export function usesWorkspaceThreads(workspace: {
  sources: readonly Pick<Source, 'kind' | 'repo'>[];
  worktrees?: readonly Pick<Worktree, 'id'>[];
}): boolean {
  return (
    !workspace.worktrees?.length &&
    !workspace.sources.some(s => s.kind === 'repo' || s.repo)
  );
}

export interface Workspace {
  /** The implicit 'default' group also contains every worktree not assigned to another group. */
  groups?: WorkspaceGroup[];
  id: string;
  name: string;
  /** In order; the first folder is where shell commands run by default. */
  sources: Source[];
  /** Absent until the user picks one; the default stack icon is shown instead. */
  icon?: WorkspaceIcon;
  worktrees: Worktree[];
  createdAt: number;
  /** Before committing, show which files other threads changed too and ask what to do with them. Off when absent. */
  warnSharedCommits?: boolean;
  /** Its threads neither see long-term memory nor suggest entries for it. On when absent. */
  memoryOff?: boolean;
  /**
   * Gitignore-style patterns for files git ignores (like `.env`) that each new worktree gets a copy of from the main
   * checkout, added to or replacing the account-wide setting. Absent uses the account-wide setting as it is.
   */
  worktreeCopy?: WorktreeCopy;
  /** Where new worktrees on this computer go; absent puts them in the app's data folder. Existing ones stay put. */
  worktreeLocation?: WorktreeLocation;
  /** Per-project override for where new threads run; absent follows the account default. */
  defaultPlacement?: ThreadPlacementDefault;
  /** Per-project override for cloud machine size; absent follows the account default. */
  machineSize?: CloudMachineSize;
  /** Its Cloud place; null until set up. */
  cloud: WorkspaceCloud | null;
  /** Named shell commands that can be run on demand from the Scripts panel. */
  scripts?: WorkspaceScript[];
  /** Lifecycle hooks that run automatically on worktree or agent events. */
  hooks?: WorkspaceHook[];
  /** Custom board stages; defaults to Plan -> Build -> Review -> Ship when absent. */
  board?: WorkspaceBoard;
  /** Set on a bot's backing project; absent on user workspaces. */
  botId?: string;
}

export type ThreadStatus = 'idle' | 'running' | 'waiting';

/** A topic checkpoint in a thread: where the conversation started or shifted to a new topic. */
export interface ThreadTopic {
  id: string;
  label: string;
  /** 0-based turn index (in `turn.started` order) where this topic begins. */
  turnIndex: number;
  /** When the turn started, in ms since the epoch. */
  createdAt: number;
}

/** Where a thread's Linear issue link came from, highest priority first (see `ThreadIssueLink`). */
export type IssueLinkSource = 'user' | 'start' | 'branch' | 'pr' | 'message';

/** Which issue tracker a linked issue belongs to; defaults to 'linear' when omitted in older workspace data. */
export type IssueProvider = 'linear' | 'github' | 'plain';

/** A link from a thread to a task/ticket in any Todo source (Linear, Plain, GitHub, Notion, Gmail, Todoist, Local, etc.). */
export interface ThreadTaskLink {
  source: TodoSourceId;
  /** Source-specific identifier (e.g. `ENG-412`, `T-482`, `th_...`, or a `TodoItem.id`). */
  id: string;
  /** Short display key for compact chips (e.g. `ENG-412`, `T-482`, `#142`). */
  key?: string;
  origin: IssueLinkSource;
  /** When true, the user explicitly unlinked this item so auto-detection won't re-add it. */
  unlinked?: boolean;
}

/** A resolved task/ticket linked to a thread, from any Todo source, for sidebar chips and the right panel. */
export interface LinkedTask {
  source: TodoSourceId;
  /** Matches `ThreadTaskLink.id`. */
  id: string;
  /** Display key shown in chips (e.g. `T-482`, `ENG-412`, `#42`, or short label). */
  key: string;
  title: string;
  url?: string;
  status?: {name: string; type: WorkflowStatusType};
  assignee?: string;
  priority?: string;
  labels?: string[];
  notes?: string;
  plain?: TodoPlainMeta;
}

/**
 * The issue a thread works on. A source only replaces a link from a lower one; `id: null` with source `user`
 * means the user unlinked it, so automatic sources don't link it again.
 */
export interface ThreadIssueLink {
  /** The issue's identifier, like `CET-1296`; null once the user unlinked it. */
  id: string | null;
  source: IssueLinkSource;
  provider?: IssueProvider;
}

/** A workflow status of a Linear team, like In Progress (type `started`). */
export interface LinearStatus {
  name: string;
  /** Linear's status type: `triage`, `backlog`, `unstarted`, `started`, `completed` or `canceled`. */
  type: string;
}

/** A Linear issue as the thread list and Issue tab show it, read through the Linear MCP connection. */
export interface LinearIssue {
  /** Its identifier, like `CET-1296`. */
  id: string;
  provider?: IssueProvider;
  title: string;
  url: string;
  status: LinearStatus;
  team: {key: string; name: string};
  assignee?: string;
  priority?: string;
  labels: string[];
  description?: string;
  attachments?: {title: string; url: string}[];
}

/** The Linear issues and linked tasks a workspace's threads link to, and the statuses of their teams. */
export interface WorkspaceIssues {
  /** By issue identifier. */
  issues: Record<string, LinearIssue>;
  /** By team key, in the team's display order within each status type. */
  statuses: Record<string, LinearStatus[]>;
  /** False when Linear isn't connected (or needs sign-in, or failed): nothing to show, and links were left alone. */
  connected: boolean;
  /** Resolved linked tasks across all Todo sources (Plain, GitHub, Notion, Gmail, Todoist, Local, etc.), keyed by `${source}:${id}`. */
  linkedTasks?: Record<string, LinkedTask>;
}

export interface ThreadSummary {
  id: string;
  workspaceId: string;
  /** Named project for a thread without a worktree. Absent for Default. */
  workspaceGroupId?: string;
  /** The user pinned it: it stays at the top of its project. Any thread may be, several per project. */
  pinned?: boolean;
  /** The worktree the thread works in, or null for Local. */
  worktreeId: string | null;
  /** The branch of the worktree it worked in, when that was removed while the thread was archived. */
  formerBranch?: string;
  /** Where its files and commands are: this computer, or its own cloud sandbox. Fixed when it's created. */
  placement: Placement;
  title: string;
  createdAt: number;
  updatedAt: number;
  status: ThreadStatus;
  /** When the thread was archived, or null; archived threads are hidden from the sidebar. */
  archivedAt: number | null;
  /** A turn finished while the user wasn't looking at the thread, and they haven't opened it since. */
  unread: boolean;
  /** Its turn was cut off because the app quit or crashed while it ran, and the user hasn't opened it since. */
  interrupted: boolean;
  /** Its last turn ended in an error while the user wasn't looking, and they haven't opened it since; `unread` too. */
  failed: boolean;
  /** How the most recent turn ended, when it ended in this host run; used to pick the finish chime. */
  lastTurnStatus?: TurnStatus;
  /** Where it came from, when it was imported from someone's `.loopthread` file (or forked from such a thread). */
  imported?: ImportedFrom;
  /**
   * Set on runs of the automations Loop had before Bots: the automation that started it. Such threads stay out of the
   * project lists; the bot that took the automation over lists them as its earlier runs.
   */
  automationId?: string;
  /** The thread whose changes it reviews, when it's an agent review; such threads stay out of every list. */
  reviewOf?: string;
  /** The thread whose agent started it, when one did. */
  startedBy?: string;
  /**
   * The threads whose messages wait in its queue for its running turn to end, so the card where each sent one can say
   * it hasn't gone out yet. Absent when none do.
   */
  waitingFrom?: string[];
  /**
   * The bot that started it for its own use, not because the user asked: such threads stay out of every list, opened
   * from the bot's conversation, until the user sends one a message and it becomes theirs.
   */
  privateTo?: string;
  /** Bots that currently have feedback queued in this thread's bot queue. Absent when none do. */
  queuedBots?: {botId: string; botName: string}[];
  /** Board stage and gate state when this thread is on its project's board. */
  board?: ThreadBoardState;
  /** Topic checkpoints when a thread has shifted across topics; absent for single-topic threads. */
  topics?: ThreadTopic[];
  /** The Linear issue it works on, or that the user unlinked; absent until one is found. */
  issue?: ThreadIssueLink;
  /** Linked tasks/tickets across all sources (Linear, Plain, GitHub, Notion, Gmail, Todoist, Local). */
  links?: ThreadTaskLink[];
}

export interface AppState {
  workspaces: Workspace[];
  threads: ThreadSummary[];
  activeWorkspaceId: string | null;
  /** Null while a project is selected but its next thread hasn't started yet, or while its Overview or Board is open. */
  activeThreadId: string | null;
  /** The active project's Overview is open: no thread is, not even a blank one. */
  overview?: boolean;
  /** The active project's Board is open: no thread is, not even a blank one. */
  board?: boolean;
  /** Where the blank thread will work: a worktree, or null for Local. Meaningless once a thread is open. */
  activeWorktreeId: string | null;
  /** Where the blank thread will run. Meaningless once a thread is open. */
  activePlacement: Placement;
  /** The thread the blank one will be a sub-thread of, when it's drafted as one. Meaningless once a thread is open. */
  activeDraftParentId?: string | null;
  activeDraftGroupId?: string;
  /** Where new threads can run on this host right now: cloud needs a cloud sandbox set up in settings. */
  placements: Placement[];
  /**
   * Whether this host has a computer of its own that threads can work on. False on a cloud-only server: there each
   * project's main checkout is on its cloud machine, so that is what lists its branches and names its threads.
   */
  local: boolean;
  /** Git changes waiting for their places' threads to finish, in the order they run. */
  gitJobs: GitJob[];
  /** True when `threads` is a capped subset of the workspace's threads. */
  threadsTruncated?: boolean;
  /** Total number of visible threads in the workspace when `threadsTruncated` is true. */
  totalThreadCount?: number;
}

/**
 * A git change asked for while threads in its place were working: it waits for every one of them to finish its turn, so
 * no files change under an agent, then runs. Messages sent to the place's threads meanwhile wait behind it.
 */
export interface GitJob {
  id: string;
  workspaceId: string;
  /** Its place: a worktree, or null for the main checkout on `placement`. */
  worktreeId: string | null;
  placement: Placement;
  /**
   * Other places in the same project/placement this job also touches and waits for (e.g. merging a worktree touches
   * both the worktree and the main checkout).
   */
  also?: (string | null)[];
  kind: 'update' | 'pull' | 'merge';
  /** What it does, e.g. "Git pull", "Git update from main", or "Merge into main". */
  label: string;
  /** Where it runs: the worktree's name, or the main checkout's branch (or project name). */
  place: string;
  /** Its place went quiet and it's running now. */
  running: boolean;
}

/** How a queued git job ended: its result, or why it failed. */
export interface GitJobOutcome {
  job: GitJob;
  result: WorktreeResult | null;
  error: string | null;
}

/** Where a thread's files are and its commands run. */
export type Placement = 'local' | 'cloud';

/** How a place (Local or a worktree) stands: its changes, and how far its branch is from its base branch. */
export interface BranchStatus {
  /** Files with uncommitted changes, across the repositories. */
  dirty: number;
  /** Commits the branch has that its base lacks. */
  ahead: number;
  /** Commits its base has that the branch lacks. */
  behind: number;
  /** Commits on this branch not yet pushed to its remote (`@{u}` or `origin/<branch>`). */
  unpushed?: number;
  /** Commits on the remote default branch not yet in this checkout, when Local is on the default branch. */
  upstreamBehind?: number;
  /** When HEAD was committed (ms since epoch), set when `upstreamBehind` is positive so the UI can show age. */
  headCommitAt?: number;
  /** The worktree's folder is gone from disk. */
  missing: boolean;
  /** Pull request opened from the worktree's branch, when known. */
  pr?: BranchPr | null;
  /** Files git left with conflicts, across the repositories. */
  conflicts: number;
  /** A merge or rebase is in progress, waiting to be finished or aborted, conflicts resolved or not. */
  unfinished: boolean;
  /**
   * True when at least one repository's HEAD has moved past the commit the worktree started on (`baseCommit`). Lets the
   * UI tell a branch whose commits were merged back into its base apart from a brand-new worktree with no commits yet.
   */
  movedFromBase?: boolean;
  /** Each repository's own branch and counts, in the project's order; absent when the place has one or none. */
  repos?: RepoBranchStatus[];
}

/** One repository of a multi-repository place. */
export interface RepoBranchStatus {
  /** Its folder's name, which picks it out in `listLocalBranches` and `checkoutLocal`. */
  name: string;
  /** Null while detached. */
  branch: string | null;
  /** What it is measured against: the default branch for a main checkout, the base it was made from for a worktree. */
  baseBranch: string | null;
  dirty: number;
  ahead: number;
}

/** Whose side, from the user's point of view: their branch is "mine", what is coming in is "theirs". */
type ConflictSide = 'mine' | 'theirs';

/** A file git left with conflicts. */
export interface ConflictFile {
  /** Relative to its checkout. */
  path: string;
  /** The file as it is on disk, markers included; null when it's gone, binary or too large to edit here. */
  text: string | null;
  /** Which side deleted the file, when one did; the other side changed it. */
  deletedBy: ConflictSide | 'both' | null;
}

/** A checkout (main or worktree folder) that has conflicts, or a merge or rebase waiting to be finished. */
export interface ConflictCheckout {
  /** What a resolution addresses the checkout by; opaque, so no host path reaches the client. */
  id: string;
  /** The repository's folder name, to tell checkouts apart in a multi-folder project. */
  name: string;
  /** What is in progress; null when files conflict with nothing to finish, e.g. after a stash was put back. */
  operation: 'merge' | 'rebase' | null;
  files: ConflictFile[];
}

export interface ConflictState {
  checkouts: ConflictCheckout[];
}

export interface WorktreeStatus {
  /** False when none of the project's folders is a git repository, so worktrees aren't offered. */
  git: boolean;
  /** The branch Local has checked out now; null when detached. */
  branch: string | null;
  /** The repository's default branch (main or master), if it can be found. */
  defaultBranch: string | null;
  /** Local's status, measured against the default branch. */
  current: BranchStatus;
  /** By worktree id. */
  worktrees: Record<string, BranchStatus>;
}

/** A branch a new worktree can start from, or be opened on. */
/** A worktree git lists for a project's repository that the sidebar doesn't have: made by hand or by another app. */
export interface OutsideWorktree {
  branch: string;
  path: string;
}

export interface BranchChoice {
  /** As git names it: `feat/x`, or `origin/feat/x` for a remote branch. */
  name: string;
  kind: 'local' | 'remote';
  /** When it was last committed to, in ms. */
  committedAt: number;
  /** Why a worktree can't be opened on it, e.g. Local has it checked out; null when it can. */
  taken: string | null;
  isDefault: boolean;
  /** Where it's checked out, when a worktree Boxy doesn't track has it: it can be added to the sidebar as it is. */
  worktreePath?: string;
}

/** A local branch Local could check out. */
export interface LocalBranch {
  name: string;
  isDefault: boolean;
  /** The worktree that has it checked out, which keeps Local from checking it out too, by name; null when it is free. */
  heldBy: string | null;
}

/** What a merge needs before it can go ahead; the user agrees by running it again with these turned on. */
export interface MergeBlocked {
  /** The worktree has uncommitted changes, which would be committed first. */
  commit: boolean;
  /** Local is on another branch; this is the default branch it would be switched to. */
  switchTo: string | null;
}

export interface WorktreeResult {
  message: string;
  /** Set when nothing was done because the merge needs a go-ahead for something; see `MergeBlocked`. */
  blocked: MergeBlocked | null;
  /** Things that went through but need a look, e.g. a stash that didn't apply cleanly and was kept. */
  warnings: string[];
  /** Files that conflict while updating; the worktree is left mid-merge for the agent or the user to resolve. */
  conflicts: string[];
  /** The worktree that was created, if any. */
  worktreeId: string | null;
  /** Set when nothing ran yet: threads in the place are working, so the change waits for them in the git queue. */
  queued?: {jobId: string; busy: number};
}

/** A message in the conversation as the model receives it. Content is a string or a list of typed parts. */
export interface ContextMessage {
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string | {type: string; [key: string]: unknown}[];
  /** Carries the `STEERED` mark on messages the user steered a running turn with. */
  providerOptions?: Record<string, unknown>;
}

/** Everything the model was sent for a thread: the preamble every request starts with, then the conversation. */
/**
 * Which change to a file to diff: the staged one (HEAD to the index), the rest (the index to disk), or what the branch
 * committed since it left its base (where it left to HEAD).
 */
export type ChangeStage = 'staged' | 'unstaged' | 'branch';

/** A file as it was before the thread and as it is now, for the code review. */
export interface FileDiff {
  /** The file's text at git HEAD (in the index, for an unstaged diff; where the branch left its base, for a branch diff), or empty when git doesn't have it there. */
  original: string;
  /** The file's text on disk now (in the index, for a staged diff; at HEAD, for a branch diff), or empty when it no longer exists. */
  modified: string;
  /** Lines added and removed between the two, as git counts them. */
  additions: number;
  deletions: number;
  /** Set when git sees a binary file: there are no lines to count or show. */
  binary?: boolean;
  /** Set when other threads edited the file too: `modified` then holds only this thread's edits on top of HEAD. */
  othersExcluded?: boolean;
}

/** A subagent's own transcript, as it saved it while it worked. */
export interface AgentTranscript {
  agentId: string;
  agent: string;
  description: string;
  task: string;
  /** `interrupted` when it was running as the app stopped and hasn't been resumed. */
  status:
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'step-limit'
    | 'interrupted'
    | 'context-full';
  events: CoreEvent[];
  usage: {inputTokens: number; outputTokens: number};
}

/** Where a thread's changed files stand in git, across the project's folders. */
export interface GitState {
  /** Changed files that differ from HEAD, so a commit has something to take. */
  uncommitted: number;
  /**
   * The thread's paths, as the agent wrote them, that differ from HEAD: what the changes bar and review show.
   * Paths outside a git repository are always listed, having no commit to compare with.
   */
  uncommittedPaths: string[];
  /** Commits on the current branches that no remote has yet. */
  unpushed: number;
  /** Whether a folder with unpushed commits has a remote to push to. */
  canPush: boolean;
  /** Whether a repository among the project's folders has a remote, so a commit could be pushed right after. */
  hasRemote: boolean;
}

/** The branch a thread works on, for the Changes panel: how it stands against a base, and its latest commits. */
export interface BranchLog {
  /** Null when HEAD is detached. */
  branch: string | null;
  /** The commit HEAD was at when this was read, which the Changes page reviews; null before the first commit. */
  head: string | null;
  /** What it's compared with: the override passed to `getBranchLog`, else the default branch or its remote; null when there is none. */
  base: string | null;
  /** The repository's default branch, regardless of `base`; null when it can't be found. */
  defaultBranch: string | null;
  ahead: number;
  behind: number;
  /** Commits ahead of and behind the branch's upstream; null when it doesn't track one. */
  upstream: {ahead: number; behind: number} | null;
  /** Lines changed since the branch left `base`, uncommitted and untracked files included; null without a base. */
  lines: LineCount | null;
  /** The files committed on the branch since it left `base`, relative to the project's folder; empty without a base. */
  files: {
    path: string;
    status: 'new' | 'modified' | 'deleted';
    /** Null for a binary file. */
    lines: LineCount | null;
  }[];
  /** Newest first. */
  commits: LogCommit[];
}

/** Lines added and removed, as `git diff --numstat` counts them. */
export interface LineCount {
  additions: number;
  deletions: number;
}

export interface LogCommit {
  hash: string;
  subject: string;
  author: string;
  /** Unix seconds. */
  time: number;
  /** The thread's branch and the base when they point at it, like `feat/x` and `origin/main`. */
  refs: string[];
}

/** The GitHub pull request opened from a thread's branch, as `gh` reports it. */
export interface BranchPr {
  number: number;
  title: string;
  url: string;
  state: 'open' | 'draft' | 'merged' | 'closed';
  review?: 'approved' | 'changes' | 'awaiting';
  checks?: 'success' | 'failure' | 'pending';
  /** How the latest run of each check on the head commit ended, when `gh` listed them (not for cloud lookups). */
  checkCounts?: {
    failed: number;
    pending: number;
    passed: number;
    skipped: number;
  };
  /** The names of failed checks, at most a few, when `checkCounts` has failures. */
  failedChecks?: string[];
  /** GitHub login of the PR author, when known. */
  author?: string;
  /** Base branch name the PR targets (e.g. `main`), when known. */
  baseRefName?: string;
  /** Head commit SHA the PR points at, when known. */
  headSha?: string;
  /** Unix ms when GitHub created this PR, when known. */
  createdAt?: number;
  /** Unix ms when the PR was merged or closed, when in a terminal state. */
  closedAt?: number;
  /** Its description, when it has one; issue links are read from it. */
  body?: string;
}

/** An open GitHub pull request listed in the worktree / PR picker. */
export interface PullRequestChoice {
  number: number;
  title: string;
  url: string;
  author: string;
  branch: string;
  base: string;
  additions: number;
  deletions: number;
  /** Unix ms when the PR was last updated. */
  updatedAt: number;
  isDraft: boolean;
  /** True when the signed-in GitHub user was requested to review this PR. */
  reviewRequested: boolean;
  /** True when the signed-in GitHub user authored this PR. */
  authoredByMe: boolean;
  /** Existing worktree id if this PR's branch is already open in a worktree. */
  worktreeId?: string | null;
}

export type PrReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface PostPrReviewResult {
  url?: string;
}

/** Optional scope for diffs and review: compares the branch's commits against `base`. */
export interface DiffScope {
  stage: 'branch';
  base: string;
  /** The commit the branch was read at, so its diffs show what a review of it will be posted against; HEAD if absent. */
  head?: string;
}

/** A file a thread changed that another thread working in the same checkout changed too. */
export interface SharedFile {
  /** As the agent wrote it, like the paths of `GitState`. */
  path: string;
  /** The other threads that edited it. */
  threads: {id: string; title: string}[];
  /**
   * Whether this thread's own edits can be committed without the others'. When false, committing the file takes all
   * of its changes.
   */
  separable: boolean;
}

/** What was staged for the agent to commit. */
export interface AgentStaging {
  /** Paths staged, as the agent wrote them; other staged files, when kept, relative to their repository's top. */
  staged: string[];
  /** Changes staged before, which the agent's commit would take too; set, with nothing staged, until the user chooses. */
  otherStaged: string[];
}

/** A file in the checkout's git index, staged for the next commit. */
export interface StagedChange {
  /** As the thread's change list names it when it's one of them, else relative to the project's folder. */
  path: string;
  status: 'new' | 'modified' | 'deleted';
  /** It has changes that aren't staged too. */
  partial: boolean;
  /** The staged lines; null for a binary file. */
  lines: LineCount | null;
}

/** A change in the checkout that git hasn't staged: an edited, deleted or untracked file. */
export interface UnstagedChange {
  /** As the thread's change list names it when it's one of them, else relative to the project's folder. */
  path: string;
  status: 'new' | 'modified' | 'deleted';
  /** The unstaged lines; null for a binary file, or an untracked one too big to read. */
  lines: LineCount | null;
}

/** A tool as the model sees it. */
export interface ContextTool {
  name: string;
  description: string;
  schema: unknown;
}

export interface ThreadContext {
  system: string;
  /** Sent with every request: Boxy's own tools, the built-in ones, and the two that reach the catalog. */
  tools: (ContextTool & {group: 'built-in' | 'loop' | 'catalog'})[];
  /** Deferred tools by namespace (each MCP server, and Boxy's own), loaded only when the model looks them up. */
  catalog: {
    name: string;
    summary?: string;
    instructions?: string;
    tools: ContextTool[];
  }[];
  messages: ContextMessage[];
  /** Per turn, in order, the provider-reported usage of each model call; null for calls made before it was recorded. */
  usage: (StepUsage | null)[][];
  /** Per turn, in order, what observational memory's Observer (and Reflector) used after or during it. */
  memory: MemoryCall[][];
  /**
   * Per switch to observations (`from` as in its resume mark), the message the model's view started with from there,
   * as sent: the observations, and mid-turn the context and the turn's request, merged with that message. Mid-turn,
   * `during` is how it read while the turn ran and `after` once the next turn started; otherwise they're the same.
   */
  leads?: {from: number; during: ContextMessage; after: ContextMessage}[];
  /** Prices of the model the thread runs on now, or null when they aren't known (e.g. a custom model). */
  pricing: ModelPricing | null;
  /** Prices of the models memory calls ran on, by model id; calls without one ran on the thread's model. */
  memoryPricing: Record<string, ModelPricing | null>;
}

/** One time the Observer wrote observations: its call and the Reflector's, when it ran, summed. */
export interface MemoryCall {
  step: StepUsage;
  /** The model's id; absent when it was the thread's own. */
  model?: string;
  reflected: boolean;
}

/** USD per million tokens. Cache prices are absent when the catalog doesn't list them. */
export interface ModelPricing {
  modelName: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/**
 * Model calls from the usage ledger summed by day, thread, feature and model. Priced when each call ran, at the rates
 * of the model that made it, so the figures don't move when a thread switches model or is forked or deleted.
 */
export interface UsageEntry {
  /** The local calendar day the calls ended on, as YYYY-MM-DD. */
  day: string;
  /** Absent for work that isn't any thread's, such as dreaming or reviewing threads for memory. */
  threadId?: string;
  workspaceId?: string;
  /** The bot it was for (see `UsageRecord.botId`); such calls count under the bot, not its thread's project. */
  botId?: string;
  feature: UsageFeature;
  modelId: string;
  modelName: string;
  usage: StepUsage;
  /** Null when the model has no listed prices; the calls' tokens are then left out of every total. */
  cost: CallCost | null;
  calls: number;
  /** Of `calls`, the ones stopped or failed before their provider reported usage. */
  unreported: number;
  /** Imported from threads' logs from before the ledger: dated by turn or thread, priced at the thread's model. */
  approximate: boolean;
  /** Covered by a subscription plan (Claude / ChatGPT): `cost` is what the calls would have cost at API rates. */
  subscription?: boolean;
}

/** What a thread's own model calls cost so far, from the usage ledger: a fork's copied turns aren't in it. */
export interface ThreadSpend {
  threadId: string;
  /** Token counts across the thread's recorded calls. */
  usage: StepUsage;
  /** USD across the calls with prices, plan calls included at API rates. */
  cost: number;
  /** Of `cost`, what calls covered by a subscription plan would have cost at API rates; absent when none were. */
  planCost?: number;
  calls: number;
  /** Calls on models without listed prices, not in `cost`. */
  unpriced: number;
  /** Calls stopped or failed before their provider reported usage. */
  unreported: number;
  /** Some of `cost` is a lower bound (see `CallCost.estimated`). */
  estimated: boolean;
  /** Some of it was imported from before the ledger (see `UsageEntry.approximate`). */
  approximate: boolean;
}

/** Token use across every thread, by day, for the usage page. */
/**
 * The dev build's switchable data folders (see main/dev-data.ts). `devDataUse` takes a profile id, `'fresh'`,
 * `'clone-stable'` (snapshots the stable app's data into a new profile while stable stays open), null for dev's own
 * folder, or `'stable'` to take over the stable app's folder for this session.
 */
export interface DevDataState {
  /** The saved database picked, or null for dev's own folder. Not in use while `onStable`. */
  active: string | null;
  /** Whether this session took over the stable app's folder from the DEV menu. */
  onStable: boolean;
  /** The stable app's data folder. */
  stablePath: string;
  /** The data folder in use now. */
  path: string;
  profiles: {id: string; name: string; createdAt: number; threads: number}[];
}

/**
 * Recent model calls from the usage ledger summed by hour, thread, feature and model, so the usage page can scope to
 * the last 24 hours or today without multiplying the full daily report.
 */
export interface UsageHourlyEntry {
  /** Start of the hour (`Math.floor(at / 3_600_000) * 3_600_000`) the calls ended in, as epoch ms. */
  hourStartMs: number;
  /** Absent for work that isn't any thread's, such as dreaming or reviewing threads for memory. */
  threadId?: string;
  workspaceId?: string;
  /** The bot it was for (see `UsageRecord.botId`); such calls count under the bot, not its thread's project. */
  botId?: string;
  feature: UsageFeature;
  modelId: string;
  modelName: string;
  usage: StepUsage;
  /** Null when the model has no listed prices; the calls' tokens are then left out of every total. */
  cost: CallCost | null;
  calls: number;
  /** Of `calls`, the ones stopped or failed before their provider reported usage. */
  unreported: number;
  /** Imported from threads' logs from before the ledger: dated by turn or thread, priced at the thread's model. */
  approximate: boolean;
  /** Covered by a subscription plan (Claude / ChatGPT): `cost` is what the calls would have cost at API rates. */
  subscription?: boolean;
}

export interface UsageReport {
  entries: UsageEntry[];
}

export interface UsageHourlyReport {
  entries: UsageHourlyEntry[];
}

/**
 * What a client missed of a thread's events. `resumed` false means the host couldn't pick up exactly at the asked seq
 * (it was merged away when the thread was saved), so `events` is the whole log and replaces what the client holds.
 */
export interface ThreadEventsSince {
  resumed: boolean;
  events: CoreEvent[];
}

/** The agent context for the active project and thread. */
export interface SessionInfo {
  workspaceId: string | null;
  threadId: string | null;
  modelLabel: string | null;
  /** The model this thread runs on, matching `ModelSummary.id`. */
  modelId: string | null;
  /** The context window this thread gets in tokens: the model's, lowered by any cap. */
  contextWindow: number | null;
  /** This thread's own cap, or null when it uses the model's setting. */
  threadContextLimit: number | null;
  /** This thread's own approval policy, kept from when it started, or null when it follows the app's (older threads). */
  threadPolicy: ApprovalPolicy | null;
  /** This thread's own internet access for commands, kept like its policy, or null when it follows the app's. */
  threadNetwork: NetworkAccess | null;
  /** The reasoning effort this thread runs at when it has its own, or null when it follows its model's setting. */
  threadEffort: string | null;
  /** Whether fast mode is enabled on this thread when it has its own setting, or null when it follows its model's. */
  threadFast?: boolean | null;
  /** The model this thread's subagents run on, or null when it follows the app's subagent model. */
  threadSubagentModelId: string | null;
  /** The reasoning effort this thread's subagents run at, or null when they use their model's setting. */
  threadSubagentEffort: string | null;
  /**
   * The thread model's prices now. Only for pricing calls from before costs were recorded with them, which is then
   * approximate. Null when the catalog doesn't list them.
   */
  pricing: ModelPricing | null;
  /** What the thread's own calls cost so far, from the usage ledger; kept current by `threadSpendChanged`. */
  spend: ThreadSpend | null;
  sandbox: string | null;
  /** Why the agent can't run, e.g. a missing API key or source. */
  error: string | null;
  /** Where the fix for `error` lives (`'thread'` when loading the thread itself failed). */
  errorSource: 'workspace' | 'settings' | 'cloud' | 'thread' | null;
  /** The thread's events so far, for rebuilding its transcript. */
  events: CoreEvent[];
  /**
   * Set when only the session's settings changed: `events` is then empty, and a window already showing this thread
   * keeps its transcript instead of rebuilding it. One showing another thread asks for the whole session.
   */
  eventsOmitted?: boolean;
  /** True when older events precede `events[0]` and can be paged in via `getEarlierThreadEvents`. */
  hasEarlierEvents?: boolean;
  /** The `seq` of the earliest event included in `events`, used to page older events. */
  earliestSeq?: number;
  /** Total number of events in the thread when `events` is a tail slice. */
  totalEventCount?: number;
  /** Number of finished turns before `events[0]`, so fork/rewind keep exact host turn indices. */
  omittedFinishedTurns?: number;
  /** Messages waiting for the thread's running turn to finish. */
  queued: QueuedMessage[];
  /** Whether the thread's special bot message queue is currently paused. */
  botQueuePaused?: boolean;
  /** Why the bot message queue is paused, when it is. */
  botQueuePauseReason?: BotQueuePauseReason;
  /**
   * The agent's guess at the user's next message after its last finished turn, offered in the empty composer; null
   * when there's none or suggestions are off.
   */
  promptSuggestion?: string | null;
}

/** A page of older events returned by `getEarlierThreadEvents`. */
export interface EarlierEventsPage {
  events: CoreEvent[];
  hasMore: boolean;
  earliestSeq: number | null;
  totalCount: number;
  omittedFinishedTurns?: number;
}

/** Full input/output/steps fetched on demand when expanding a collapsed tool row whose details were omitted from the tail. */
export interface ToolCallDetail {
  input?: unknown;
  output?: string;
  scriptSteps?: ScriptStep[];
}

/** Why a thread's bot message queue is paused. */
export type BotQueuePauseReason = 'working' | 'typing' | 'manual';

/** A message the user sent while the agent was working, waiting to go out as the next turn. */
export interface QueuedMessage {
  id: string;
  text: string;
  /** Already saved with the thread, so they're ready when the message goes out. */
  attachments: Attachment[];
  intent?: MessageIntent;
  external?: ExternalOrigin;
  /** The user wrote it themselves in the composer (see `turn.started`). */
  typed?: true;
  /** Handed to the running turn to steer it; it leaves the queue once the agent takes it in. */
  steering: boolean;
  /** The running turn is being stopped to send it; it leaves the queue when it goes out. */
  interrupting?: boolean;
  /** Held in the special bot queue rather than the user's own message queue. */
  botQueue?: boolean;
  /** When the message was queued (epoch ms), for ordering and display. */
  queuedAt?: number;
}

/**
 * A tab beside a thread's conversation. Tabs are kept per checkout, the main one or a worktree, and each belongs to the
 * thread it was opened in. Each kind is one case of the union; a browser tab would be the next.
 */
export type ToolTab = TerminalTab;

export interface TerminalTab {
  kind: 'terminal';
  id: string;
  /** The thread it belongs to: its id, or `new:<projectId>` while opened on a new thread's page. */
  owner: string;
  title: string;
  /** The project folder it started in, as the checkout has it. */
  folder: {name: string; path: string};
  /** The shell's id, for its output and input. A restart gives the tab a new one. */
  terminalId: string;
  /** The shell ended by itself; its output stays until the tab is restarted or closed. */
  exited: boolean;
}

/** The tabs of one place: a project's Local (`worktreeId` null) or one of its worktrees. */
export interface PlaceTabs {
  workspaceId: string;
  worktreeId: string | null;
  /** Whose tabs: this computer's (absent or `local`) or the project's cloud machine's. */
  placement?: Placement;
  tabs: ToolTab[];
}

/** What a shell has printed so far. */
export interface TerminalSnapshot {
  data: string;
  /** Characters printed since it started; output pushed with a larger `end` came after this snapshot. */
  end: number;
}

/** One extra environment variable passed into local desktop shells. */
export interface TerminalShellEnvVar {
  key: string;
  value: string;
}

/** A font family installed on this machine. */
export interface InstalledFont {
  family: string;
  monospace: boolean;
}

/** Modifier keys supported by custom terminal key bindings. */
export type TerminalKeyModifier = 'ctrl' | 'alt' | 'shift' | 'meta';

/** Action taken when a custom terminal key binding matches inside a focused terminal. */
export type TerminalKeyAction = 'escape' | 'hex' | 'text' | 'ignore';

/** One custom key-to-sequence mapping for embedded terminal tabs (user-defined or synced from a local terminal). */
export interface TerminalKeyBinding {
  id: string;
  /** KeyboardEvent.key (e.g. 'ArrowLeft', 'Backspace', 'Enter', 'k'). */
  key: string;
  /** Optional physical KeyboardEvent.code fallback (e.g. 'KeyB' on macOS Option dead keys). */
  code?: string;
  mods: TerminalKeyModifier[];
  action: TerminalKeyAction;
  /** Payload interpreted according to `action`: escape suffix, space-separated hex bytes, or text with \x/\u/\r/\n/\t escapes. */
  value: string;
  /** Optional human-readable description shown in Settings. */
  label?: string;
  /** Terminal app this binding was synced from (e.g. 'iTerm2', 'Ghostty'), or 'Custom'. */
  origin?: string;
}

/** Local terminal appearance & behavior. Do not send commands or non-visual profile contents to the renderer. */
export interface TerminalAppearance {
  source?: string;
  paddingX?: number;
  paddingY?: number;
  fontWeight?: number;
  fontWeightBold?: number;
  ligatures?: boolean;
  minimumContrastRatio?: number;
  drawBoldTextInBrightColors?: boolean;
  hidePointer?: boolean;
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  cursorStyle?: 'bar' | 'block' | 'underline';
  cursorBlink?: boolean;
  macOptionIsMeta?: boolean;
  copyOnSelect?: boolean;
  scrollback?: number;
  /** Primary (or dark-mode) color palette. */
  colors?: Record<string, string>;
  /** Separate light-mode color palette when the source terminal defines both. */
  lightColors?: Record<string, string>;
  /** Custom key bindings discovered in the source terminal's config. */
  keyBindings?: TerminalKeyBinding[];
}

/** All terminal appearances discovered on this machine, ordered from best match to fallback. */
export interface TerminalAppearanceCatalog {
  profiles: TerminalAppearance[];
  recommended: string | null;
}

/** Local shell configuration for desktop terminal tabs, persisted on this machine. */
export interface TerminalShellConfig {
  /** Shell executable path; empty string uses the system default ($SHELL / COMSPEC). */
  shell: string;
  /** Arguments passed to the shell; empty string uses the default (`-l` on POSIX). */
  args: string;
  /** Optional command written to the shell once it starts. */
  startupCommand: string;
  /** Extra environment variables merged into every local shell. */
  env: TerminalShellEnvVar[];
}

/**
 * Progress of an ephemeral `/btw` side question on a thread. Never persisted to the thread's log or history;
 * `id` lets the client ignore stale chunks after the user asks a new question or dismisses the card.
 */
export type BtwEvent =
  | {threadId: string; id: string; type: 'delta'; text: string}
  | {threadId: string; id: string; type: 'done'}
  | {threadId: string; id: string; type: 'error'; message: string};

/** Live progress reported during background cloud sync. */
export interface AccountSyncProgress {
  direction: 'upload' | 'download' | 'sync';
  stage: 'preparing' | 'blobs' | 'threads' | 'meta';
  /** Human-readable current step, e.g. "Syncing threads (12 / 48)". */
  label: string;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  /** Number of threads skipped because both sides already had the latest version. */
  alreadySynced?: number;
  /** Thread IDs whose history is currently queued or actively syncing, for subtle per-thread UI indicators. */
  syncingThreadIds?: string[];
}

/** Desktop cloud account state: signed out (local only) or signed in (local-first with live cloud sync). */
export interface AccountStatus {
  /** Whether the desktop is currently signed in to a cloud account. */
  signedIn: boolean;
  /** True when cloud features and sync are active (always true while signed in). */
  cloudActive: boolean;
  /** The configured account server URL (e.g. `http://localhost:4317`). */
  serverUrl: string;
  /** Signed-in user details, when signed in. */
  account?: {
    id: string;
    email: string;
    name: string;
  };
  /** Background cloud sync state while signed in. */
  syncState?: 'idle' | 'syncing' | 'offline' | 'error';
  /** Sign-in or sign-out activity currently in progress, if any. */
  busy?: 'signing-in' | 'uploading' | 'signing-out';
  /** Granular progress while background sync is transferring threads or blobs. */
  syncProgress?: AccountSyncProgress;
  /** Last error from sign-in or sync, if any. */
  error?: string;
  /** Set when the user was signed out unexpectedly (e.g. session revoked or keychain unlock failed), to surface a modal. */
  unexpectedSignOut?: {
    reason: string;
    email?: string;
  };
}

/** Result of syncing local `gh auth token` into settings. */
export interface GhTokenSyncResult {
  status: 'synced' | 'unchanged' | 'missing';
}

/** Current size of local synced blob storage on disk. */
export interface StorageUsage {
  bytes: number;
}

/** Result of optimizing local synced blob storage (preview CAS migration, gzipping logs/patches, GC). */
export interface StorageOptimizeResult {
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  previewsMigrated: number;
  agentsCompressed: number;
  turnsCompressed: number;
  previewAssetsRemoved: number;
  durationMs: number;
}

/** One repository returned from the user's connected GitHub CLI for cloning into a new workspace. */
export interface GitHubRepoSummary {
  fullName: string;
  owner: string;
  name: string;
  url: string;
  isPrivate: boolean;
  updatedAt: string;
}

/** Result of listing GitHub repositories for the New workspace picker, plus default App data locations. */
export interface GitHubReposResult {
  status: 'connected' | 'unauthenticated' | 'missing' | 'error';
  repos: GitHubRepoSummary[];
  /** Default App data directory where cloned repositories are stored. */
  defaultCloneDir: string;
  /** Default App data directory where newly created blank workspace folders are stored. */
  defaultWorkspaceDir: string;
  error?: string;
}
