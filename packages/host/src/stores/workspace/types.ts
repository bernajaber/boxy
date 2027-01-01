import type {SessionOptions} from '@n8n-werk/core';
import type {
  ApprovalPolicy,
  CoreEvent,
  NetworkAccess,
} from '@n8n-werk/protocol';
import type {ThreadBoardState} from '@n8n-werk/protocol/host-api/board';
import type {ImportedFrom} from '@n8n-werk/protocol/host-api/thread-bundle';
import type {
  Workspace,
  ProjectActivity,
  ThreadIssueLink,
  ThreadTaskLink,
  ThreadTopic,
} from '@n8n-werk/protocol/host-api/types';
import type {TelemetryEventMap} from '@n8n-werk/telemetry';

import type {StoredSource, StoredWorktree} from '../../sources';

export type History = NonNullable<SessionOptions['history']>;

export type StoredWorkspace = Omit<
  Workspace,
  'sources' | 'worktrees' | 'cloud'
> & {
  sources: StoredSource[];
  /** Absent in projects saved before worktrees existed. */
  worktrees?: StoredWorktree[];
  /** Worktree ids removed on this host without local paths, so sync keeps them hidden on this host. */
  dismissedWorktrees?: string[];
  /** Absent until the project's Cloud is set up. */
  cloud?: StoredCloud;
};

/** A project's Cloud: one machine per project, holding Cloud's checkout and the cloud worktrees. */
export interface StoredCloud {
  state: 'setting-up' | 'ready';
  setupThreadId?: string;
  /** The machine, once it has been made. */
  boxId?: string;
  /** The repository remote the machine was cloned from, so another host can find the machine for the same repo. */
  remote?: string;
  secretFiles: string[];
}

/** A thread as the host works with it; where it works is always set (see StoredThreadMeta for the file). */
export interface ThreadMeta {
  id: string;
  workspaceId: string;
  /** Named project for a thread without a worktree. Absent for Default. */
  workspaceGroupId?: string;
  /** Null for Local. */
  worktreeId: string | null;
  /** The branch of the worktree it worked in, when that was removed while the thread was archived. */
  formerBranch?: string;
  /** Where it runs: this computer, or a cloud machine. */
  placement: 'local' | 'cloud';
  /** The cloud thread's box, once it has one. */
  cloudBoxId?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** The model this thread runs on; absent for threads from before models were per-thread. */
  modelId?: string;
  /**
   * This thread's context window, kept from its model's when it started (or the user's pick for it); absent, on older
   * threads, to follow the model's setting.
   */
  contextLimit?: number;
  /** The model this thread's subagents run on; absent to use the app's subagent model. */
  subagentModelId?: string;
  /** The reasoning effort this thread's subagents run at, in place of their model's setting. */
  subagentEffort?: string;
  archivedAt?: number;
  /** The user pinned it to the top of its project. */
  pinned?: boolean;
  /** A turn finished while the user wasn't looking at the thread, and they haven't opened it since. */
  unread?: boolean;
  /** Start sequence invalidates both cached and in-flight outcomes, including after a rewind. */
  catchUp?: {turn: number; outcome?: ProjectActivity['outcome']};
  /** Its turn was cut off because the app quit or crashed while it ran, and the user hasn't opened it since. */
  interrupted?: boolean;
  /**
   * Its last turn ended in an error (the provider failing, a dropped stream) while the user wasn't looking, and they
   * haven't opened it since. Set with `unread`, so the thread reads as failed rather than finished.
   */
  failed?: boolean;
  /** The thread this one was forked from, if it was. */
  forkedFrom?: string;
  /** How many of its first turns were copied from the thread it was forked from; their usage counts there. */
  inheritedTurns?: number;
  /** Where it came from, when it was imported from someone's export; its first `imported.turns` turns ran there. */
  imported?: ImportedFrom;
  /**
   * The host allowed to run the thread's turns: only it writes the conversation, so one shared store keeps a single
   * writer. Every thread is owned by the host that made (or forked, or imported) it; absent on threads from before this
   * was recorded, which whoever has them owns.
   */
  owner?: {hostId: string; since: number};
  /** The automation that started it, for runs of the automations Loop had before Bots. */
  automationId?: string;
  /** The thread whose agent started it, when one did. */
  startedBy?: string;
  /** A bot's work led to it, directly or through other threads, so Full access still asks before app changes. */
  fromBot?: boolean;
  /** The bot that started it for its own use: hidden from the user's lists until they send it a message. */
  privateTo?: string;
  /** The thread whose changes it reviews, when it's an agent review: hidden from lists, opened from that thread. */
  reviewOf?: string;
  /**
   * What it may do without asking, kept from the app's when it started (or a bot's), so a change in Settings
   * doesn't reach it. Absent on threads from before this was kept, which follow the app's.
   */
  policy?: ApprovalPolicy;
  /** The MCP servers it gets, by name, in place of every enabled one; set on bots' conversations. */
  mcpServers?: string[];
  /** Its model's reasoning effort, kept like `policy`; ignored on a model that doesn't offer it. */
  effort?: string;
  /** Whether fast mode is enabled for this thread; ignored on a model that doesn't offer it. */
  fast?: boolean;
  /** Internet access for its commands, kept like `policy`. */
  network?: NetworkAccess;
  /** Started where nobody answers questions (`loop -p`): it isn't offered `ask_user`, and decides for itself. */
  unattended?: boolean;
  /** Board stage and gate state when this thread is on its project's board. */
  board?: ThreadBoardState;
  /** Topic checkpoints for threads that shifted across topics. */
  topics?: ThreadTopic[];
  /** Number of `turn.started` turns already checked for topic shifts (prevents re-running backfill). */
  topicsCheckedTurns?: number;
  /** The Linear issue it works on, and where that link came from (see issues/issue-link.ts). */
  issue?: ThreadIssueLink;
  /** Linked tasks/tickets across all sources (Linear, Plain, GitHub, Notion, Gmail, Todoist, Local). */
  links?: ThreadTaskLink[];
  /** Linear actions confirmed by MCP for this thread. */
  linearProgress?: {started?: boolean; review?: boolean; completed?: boolean};
}

/**
 * A thread as workspace.json keeps it: Local and this computer are left out, as every thread from before worktrees and
 * cloud machines has them, and older copies of the app read the file the same way.
 */
export type StoredThreadMeta = Omit<ThreadMeta, 'worktreeId' | 'placement'> & {
  worktreeId?: string;
  placement?: 'cloud';
};

/** What a thread keeps of its own when it's made: the settings it runs with, and who started it if not the user. */
export type ThreadRunOptions = Pick<
  ThreadMeta,
  | 'workspaceGroupId'
  | 'pinned'
  | 'automationId'
  | 'startedBy'
  | 'fromBot'
  | 'privateTo'
  | 'reviewOf'
  | 'policy'
  | 'mcpServers'
  | 'effort'
  | 'fast'
  | 'network'
  | 'contextLimit'
  | 'board'
  | 'unattended'
  | 'issue'
  | 'links'
  | 'linearProgress'
> & {
  /** The id to give it, when the caller picked one already; a new one when absent. */
  id?: string;
  /** What started it, for telemetry; the user when absent. Not saved with the thread. */
  source?: ThreadSource;
};

export type ThreadSource = TelemetryEventMap['thread_created']['source'];

export type WorktreeSource = TelemetryEventMap['worktree_created']['source'];

export interface ThreadData {
  history: History;
  events: CoreEvent[];
}

/** What's open: the project, and a thread in it or the blank one and where it will work. */
export interface Selection {
  activeWorkspaceId: string | null;
  activeThreadId: string | null;
  /** Where the blank thread will work, when it isn't Local. */
  draftWorktreeId?: string | null;
  /** Where the blank thread will run, when it isn't this computer. */
  draftPlacement?: 'cloud' | null;
  /** The thread the blank one will be a sub-thread of, when it's drafted as one. */
  draftParentId?: string | null;
  draftGroupId?: string;
  /** The project's Overview is open instead of a thread: no thread, and no blank one either. */
  overview?: true | null;
  /** The project's Board is open instead of a thread: no thread, and no blank one either. */
  board?: true | null;
}

/** workspace.json as it's kept in memory. */
export interface WorkspaceData extends Selection {
  /** See migrations.ts. */
  version: number;
  workspaces: StoredWorkspace[];
  threads: ThreadMeta[];
}
