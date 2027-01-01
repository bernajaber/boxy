import {APP_TOOLS} from '@n8n-werk/protocol';

import type {ToolProvider} from '../providers.ts';
import type {Tool} from '../tools/define-tool.ts';
import type {Tools} from '../tools/registry.ts';
import type {ToolNamespace} from '../tools/tool-catalog.ts';
import {type SettingsAppToolOptions, settingsAppTool} from './settings-tool.ts';
import {type ThreadStarterHost, threadAppTool} from './thread-tool.ts';
import {
  otherPlaceNotes,
  type WorkspaceHost,
  workspaceAppTool,
} from './workspace-tool.ts';
import {type WorktreeHost, worktreeAppTool} from './worktree-tool.ts';

/** The namespace of the tool catalog holding Boxy's own deferred tools. */
const WERK_NAMESPACE = 'werk';

/** Legacy `loop_*` tool names mapped silently to their `werk_*` counterparts for resumed threads and saved prompts. */
const LEGACY_APP_TOOL_ALIASES: Record<string, string> = {
  loop_mcp: APP_TOOLS.mcp,
  loop_settings: APP_TOOLS.settings,
  loop_worktree: APP_TOOLS.worktree,
  loop_workspace: APP_TOOLS.workspace,
  loop_threads: APP_TOOLS.thread,
  loop_bots: APP_TOOLS.bot,
  loop_board: APP_TOOLS.board,
  loop_mods: 'werk_mods',
};

/** The domains of Boxy's setup a host lets the agent manage, each with what its tool needs. */
export interface AppToolsOptions {
  /** The tool that manages MCP servers, e.g. `mcpAppTool` from @n8n-werk/mcp. Core doesn't know MCP itself. */
  mcp?: Tool;
  /** Only for hosts that keep settings, such as the desktop app. */
  settings?: SettingsAppToolOptions;
  /** Moving the thread into worktrees; only for hosts that make them, and threads in a git project. */
  worktree?: WorktreeHost;
  /**
   * Moving the thread to another project, and noticing (once a thread) that it works in another project or checkout;
   * only for hosts that keep projects, and never for subagents, which work for a thread they can't move.
   */
  workspace?: WorkspaceHost;
  /** Starting other threads; only for hosts that keep threads. */
  threads?: ThreadStarterHost;
  /** Creating and managing bots; provided by the host since core doesn't know bots. */
  bots?: Tool;
  /** Sending threads to and moving threads along a workspace's board; provided by the host. */
  board?: Tool;
  /** Inspecting, reloading on demand, toggling, and testing Boxy mods; provided by the host. */
  mods?: Tool;
  /** Opening, moving, and closing tabs in the thread's split panes; provided by the host. */
  panes?: Tool;
  /** A bot's conversation: the threads it starts are its tasks, which report back to it. */
  threadsReportBack?: boolean;
  /** Whether workspace projects are on; the agent hears nothing of them when absent or false. */
  projects?: boolean;
  /** Which of these changes the user lets run without a card; each asks when absent or false. */
  autoApprove?: {worktree?: () => boolean; threads?: () => boolean};
  /** Require fresh user confirmation (ignoring saved allow rules and Full access) for creation actions. */
  requireConfirmation?: {worktree?: () => boolean; threads?: () => boolean};
}

/**
 * The tools that let the agent manage Boxy itself, and what the system prompt says about them. All of them live in
 * the tool catalog's `loop` namespace so their schemas are only loaded when the agent needs to change app setup.
 */
export function appTools(opts: AppToolsOptions): ToolProvider {
  const deferred: Tools = {};
  if (opts.mcp) deferred[APP_TOOLS.mcp] = opts.mcp;
  if (opts.settings)
    deferred[APP_TOOLS.settings] = settingsAppTool(opts.settings);
  if (opts.worktree)
    deferred[APP_TOOLS.worktree] = worktreeAppTool(opts.worktree, {
      ...(opts.autoApprove?.worktree && {
        autoApprove: opts.autoApprove.worktree,
      }),
      ...(opts.requireConfirmation?.worktree && {
        requireConfirmation: opts.requireConfirmation.worktree,
      }),
      ...(opts.projects && {projects: true}),
    });
  if (opts.workspace)
    deferred[APP_TOOLS.workspace] = workspaceAppTool(opts.workspace);
  if (opts.threads)
    deferred[APP_TOOLS.thread] = threadAppTool(opts.threads, {
      ...(opts.threadsReportBack && {reportsBack: true}),
      ...(opts.autoApprove?.threads && {
        autoApprove: opts.autoApprove.threads,
      }),
      ...(opts.autoApprove?.worktree && {
        autoApproveWorktree: opts.autoApprove.worktree,
      }),
      ...(opts.requireConfirmation?.threads && {
        requireConfirmation: opts.requireConfirmation.threads,
      }),
      ...(opts.projects && {projects: true}),
    });
  if (opts.bots) deferred[APP_TOOLS.bot] = opts.bots;
  if (opts.board) deferred[APP_TOOLS.board] = opts.board;
  if (opts.mods) deferred.werk_mods = opts.mods;
  if (opts.panes) deferred.werk_panes = opts.panes;
  if (Object.keys(deferred).length === 0) return {tools: {}};
  const setupTools = [
    ...(opts.mcp ? [APP_TOOLS.mcp] : []),
    ...(opts.settings ? [APP_TOOLS.settings] : []),
  ];

  const where = setupTools.length
    ? `${setupTools.join(' and ')} (in the tool catalog's ${WERK_NAMESPACE} namespace)`
    : '';

  const projectMoves = opts.projects
    ? ` To move a whole worktree between projects in this workspace, use ${APP_TOOLS.worktree} show then move_to_project, not switch or ${APP_TOOLS.workspace}. This changes project membership only. A new worktree${opts.threads ? ' or thread' : ''} stays in this thread's project unless you pass project to ${APP_TOOLS.worktree} create${opts.threads ? ` or in_project to ${APP_TOOLS.thread} start` : ''}.`
    : '';

  const worktree = opts.worktree
    ? `\n\nWhen work needs its own branch, e.g. a ticket, use a worktree by default unless the user asks for a different Git workflow or has a saved preference. Follow the user's current request first, then their saved preference: if either calls for working directly in the existing checkout, use git switch or git checkout there instead of creating a worktree. Check the checkout's status first and preserve uncommitted work; don't force a switch or discard changes. When using a worktree, move this thread with ${APP_TOOLS.worktree} (in the ${WERK_NAMESPACE} namespace) instead of running git worktree add yourself. Name the branch from what you know about the task. The user approves the worktree move on a card, unless they chose to allow moves without asking.${projectMoves}`
    : '';

  const threads = opts.threadsReportBack
    ? `\n\nTo hand off work that would take more than a minute or so, or any change to code, start a thread for it with ${APP_TOOLS.thread} (in the ${WERK_NAMESPACE} namespace). It starts at once and its answer comes back here as a new message.`
    : opts.threads
      ? `\n\nTo hand work to a new thread that runs on its own beside this one, e.g. separate tasks the user asked for at once, or to message an existing thread, use ${APP_TOOLS.thread} (in the ${WERK_NAMESPACE} namespace). When new work needs its own branch, pass branch (and existing: true if the branch already exists) so the thread starts in a new worktree, rather than telling it to move itself, unless the user's current request or a saved preference calls for working directly in the existing checkout; then leave branch out. The user approves each new thread on a card (unless they chose to start threads without asking), and approves messaging an existing thread. A message starting "[From the thread "<title>" (id <id>)]" was sent by that thread, not typed by the user: do what it asks, and when it wants an answer, message that thread back by its id. When the user asks to be reminded, to come back to this later, or for something to happen here on a schedule, put it on this thread with ${APP_TOOLS.thread} action schedule (e.g. {kind:"once", inMinutes:60}); don't make a bot for it.`
      : '';

  // The renderer opens these in place (components/markdown.tsx), hidden threads included.
  const threadLinks = threads
    ? ` To point the user to a thread, link it by its id as a markdown link, [its title](werk://thread/<id>): clicking it opens the thread, even one that isn't in the sidebar.`
    : '';

  const bots = opts.bots
    ? `\n\nTo inspect, create, or update Boxy bots (including their job, schedules, and triggers), use ${APP_TOOLS.bot} (in the ${WERK_NAMESPACE} namespace): changes are shown to the user on a card they approve. Make a bot only when the user wants an ongoing assistant with a job of its own; a reminder or schedule for this thread's work goes on the thread${opts.threads ? ` with ${APP_TOOLS.thread}` : ''}.`
    : '';

  const board = opts.board
    ? `\n\nTo send this thread (or a new worktree thread) to the workspace's board, move a board thread to another stage, or send it back with a reason, use ${APP_TOOLS.board} (in the ${WERK_NAMESPACE} namespace). Gated stages pause for the user's approval before advancing.`
    : '';

  const panes = opts.panes
    ? `\n\nTo open, move, or close a tab in the thread's split panes (a file, saved page/code-guide artifact, browser tab, or active mod artifact), use werk_panes (in the ${WERK_NAMESPACE} namespace). When the user asks to view or open a file side by side or in a split pane, use werk_panes rather than show_code_guide. Target any pane by its ID from # Workspace layout, or split a new pane beside it. Don't auto-open show_page/show_code_guide cards or edited files unless it is genuinely helpful to the user or they asked for it; keep open tabs tidy and set keep_open: false for temporary working tabs.`
    : '';

  // How each tool is used (the catalog of servers, where config lives) is in its own description.
  const body = `You run inside Boxy. To check or change its setup, or to connect a service, use ${where}: changes are shown to the user as a card they approve. In a thread with Full access (the yolo policy) that isn't doing a bot's work, every change here runs without a card, whatever a tool's description says, except where the user enters a key, signs in, fixes a server or lets saved credentials go somewhere new. Never ask the user to paste API keys or tokens into the chat; the card asks for them and keeps them on this computer.${worktree}${threads}${threadLinks}${bots}${board}${panes}`;

  const summaryParts = [
    ...(opts.mcp ? ['connecting and managing MCP servers'] : []),
    ...(opts.settings
      ? [
          "Boxy's settings: this thread's model, reasoning effort, approval policy, internet access, context limit, subagent model/effort, enabled models and API keys",
        ]
      : []),
    ...(opts.worktree
      ? [
          'moving this thread into a git worktree' +
            (opts.projects ? ' or moving a worktree between projects' : ''),
        ]
      : []),
    ...(opts.workspace
      ? [
          'managing workspaces, their settings, scripts, and hooks, and moving this thread between them',
        ]
      : []),
    ...(opts.threads
      ? ['starting, messaging, updating and scheduling reminders on threads']
      : []),
    ...(opts.bots ? ['creating and managing bots'] : []),
    ...(opts.board
      ? ['sending and moving threads on the workspace board']
      : []),
    ...(opts.mods
      ? [
          opts.threadsReportBack
            ? 'listing installed mods and calling mod RPC methods'
            : 'inspecting, reloading on demand, toggling, and testing mods',
        ]
      : []),
    ...(opts.panes ? ['opening, moving, and closing tabs in split panes'] : []),
  ];

  const namespace: ToolNamespace = {
    name: WERK_NAMESPACE,
    aliases: ['loop'],
    toolAliases: LEGACY_APP_TOOL_ALIASES,
    summary: summaryParts.join('; '),
    tools: deferred,
  };

  return {
    tools: {},
    deferred: [namespace],
    sections: [{slot: 'app', title: "Boxy's own setup", body}],
    ...(opts.workspace && {notes: [otherPlaceNotes(opts.workspace)]}),
  };
}
