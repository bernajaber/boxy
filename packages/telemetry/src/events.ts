/**
 * Strongly typed product analytics event catalog.
 *
 * Every event is metadata-only: never include prompts, code, diffs, repo names,
 * file paths, or secrets. Where applicable, resource creation and action events
 * carry a standardized `source` property so human, agent, and bot activity can
 * be segmented cleanly in any analytics backend.
 */

export type TelemetryRuntime =
  | 'desktop-main'
  | 'desktop-server'
  | 'desktop-renderer'
  | 'web'
  | 'cloud-server'
  | 'cli';

export type TelemetryEnvironment = 'production' | 'development' | 'test';

export type TelemetryDistribution =
  | 'dmg'
  | 'mas'
  | 'nsis'
  | 'msix'
  | 'appimage'
  | 'flatpak'
  | 'snap'
  | 'linux-other'
  | 'dev'
  | 'web';

export interface TelemetrySuperProperties {
  app_version?: string;
  runtime?: TelemetryRuntime;
  platform?: string;
  /** Coarse OS version (major.minor on macOS, '11'/'10' on Windows, VERSION_ID on Linux). */
  os_version?: string;
  /** Normalized Linux distribution ID from `/etc/os-release` (e.g. 'ubuntu', 'fedora', 'arch'). */
  os_distro?: string;
  /** Packaging / distribution channel (e.g. 'dmg', 'nsis', 'appimage', 'dev', 'web'). */
  distribution?: TelemetryDistribution;
  arch?: string;
  env?: TelemetryEnvironment;
  feature_flags?: Record<string, boolean>;
  /** Renderer only: the sidebar view in front, Recent (Home), a project's threads, or Bots. */
  sidebar_view?: 'recent' | 'workspace' | 'project' | 'bots';
  /**
   * Desktop only: the persistent install id (`host_<uuid>`). Sent on every event because
   * `identify()` moves the distinct id to the cloud account, and this is what keeps a signed-in
   * machine's events tied to its install.
   */
  install_id?: string;
}

export interface TelemetryErrorContext {
  error_source:
    | 'react_boundary'
    | 'startup'
    | 'unhandled'
    | 'utility_server'
    | 'updater'
    | 'host_rpc'
    | 'cloud_http'
    | 'model_call'
    | 'tool_execution'
    | 'session_turn'
    | 'ipc';
  handled?: boolean;
  provider?: string;
  model?: string;
  tool_name?: string;
  method?: string;
  status_code?: number;
  exit_code?: number;
}

export interface TelemetryEventMap {
  // Activation & account
  app_opened: {
    is_signed_in: boolean;
    host_mode: 'local-server' | 'in-process' | 'remote-account' | 'web';
    /** Workspaces the user has, without bots' own. Absent on web, and when the host didn't start in time. */
    project_count?: number;
    startup_ms?: number;
  };
  onboarding_started: {
    initial_step: string;
    step_count: number;
  };
  onboarding_step_viewed: {
    step: string;
    step_index: number;
  };
  onboarding_step_completed: {
    step: string;
    skipped?: boolean;
    provider?: string;
    auth_mode?: string;
  };
  onboarding_skipped: {
    at_step: string;
    step_index: number;
    providers_configured_count: number;
    mcp_servers_count: number;
  };
  onboarding_completed: {
    imported_from: string;
    providers_configured_count: number;
    mcp_servers_count: number;
  };
  provider_connected: {
    provider: string;
    /** Whether the credential is a subscription plan (Claude / ChatGPT) or an API key. */
    billing: 'plan' | 'api';
    source: 'user' | 'onboarding' | 'import' | 'agent';
  };
  mcp_server_connected: {
    server_id: string;
    auth_type: string;
    source: 'user' | 'onboarding' | 'import' | 'agent';
  };
  mcp_server_removed: {
    server_id: string;
    source: 'user' | 'agent';
  };
  cloud_signed_in: {
    provider: 'google' | 'local' | 'pairing';
    synced_local_data: boolean;
  };
  cloud_signed_out: {
    unexpected: boolean;
  };

  // Workspace & projects
  project_created: {
    source: 'user' | 'onboarding' | 'import';
    has_git_repo: boolean;
    placement: 'local' | 'cloud';
  };
  // Core agent & threads
  thread_created: {
    source:
      | 'user'
      | 'agent'
      | 'bot'
      | 'board'
      | 'import'
      | 'cli'
      | 'mod'
      | 'system';
    has_worktree: boolean;
    is_cloud_sandbox: boolean;
  };
  turn_started: {
    provider: string;
    model: string;
    effort?: string;
    /** Effective context cap in tokens for this turn (model's window lowered by model/thread cap). */
    context_limit?: number;
    /** Model's full native context window in tokens. */
    context_window?: number;
    has_attachments: boolean;
    is_bot: boolean;
    thread_type: 'standard' | 'bot' | 'board' | 'review';
    source:
      | 'user'
      | 'bot'
      | 'agent'
      | 'schedule'
      | 'trigger'
      | 'board'
      | 'system'
      | 'cli'
      | 'mod';
  };
  turn_completed: {
    provider: string;
    model: string;
    outcome: 'completed' | 'cancelled' | 'error';
    duration_ms: number;
    time_to_first_token_ms?: number;
    tool_call_count: number;
    input_tokens?: number;
    output_tokens?: number;
    /** At API rates; for `billing: 'plan'` it's what the turn would have cost, not a charge. */
    cost_usd?: number;
    /** Whether the turn ran on a subscription plan (Claude / ChatGPT) or an API key. */
    billing: 'plan' | 'api';
    is_bot: boolean;
  };
  /** Any message accepted by the host into a thread (user-driven or automated). */
  message_sent: {
    source:
      | 'user'
      | 'bot'
      | 'agent'
      | 'schedule'
      | 'trigger'
      | 'board'
      | 'system'
      | 'cli'
      | 'mod';
    delivery: 'send' | 'queue' | 'steer' | 'interrupt' | 'edit' | 'btw';
    input_method: 'composer_typed' | 'ui_action' | 'cli' | 'automated';
    thread_type: 'standard' | 'bot' | 'board' | 'review';
    intent_kind:
      | 'none'
      | 'commit'
      | 'resolve'
      | 'resume'
      | 'routine'
      | 'trigger'
      | 'bot'
      | 'bot-reply'
      | 'task'
      | 'thread'
      | 'task-reply'
      | 'board';
    is_new_thread: boolean;
    has_attachments: boolean;
  };
  turn_steered: {
    mode: 'steer' | 'interrupt' | 'cancel';
  };
  tool_called: {
    /** Allowlisted built-in tool name, `'mcp_tool'`, `'mod_tool'`, or `'unknown'`. Never raw custom/private names. */
    tool_name: string;
    tool_category: 'builtin' | 'mcp' | 'mod' | 'unknown';
    /** How the tool was invoked: directly by the model, via `call_tool`, or via `call()` inside `run_script`. */
    invocation: 'direct' | 'call_tool' | 'run_script';
    /** Curated MCP catalog server ID, or `'custom'` for user-defined servers. Omitted for non-MCP tools. */
    mcp_server?: string;
    outcome: 'ok' | 'error' | 'denied';
    /** Classified error bucket when `outcome === 'error'`. */
    error_type?: 'tool_error' | 'parse_error' | 'unknown_tool' | 'exception';
    duration_ms?: number;
    /** Public model provider ID (omitted for subagents, which may run on a different model). */
    provider?: string;
    /** Public model ID (omitted for subagents, which may run on a different model). */
    model?: string;
    is_bot: boolean;
    is_subagent: boolean;
    /** Total operations executed inside a `run_script` run (`fs.*`, `sh`, `call`, etc.), when > 0. */
    script_step_count?: number;
    /** Number of catalog/MCP `call(...)` invocations inside a `run_script` run, when > 0. */
    script_call_tool_count?: number;
  };
  tool_failed: {
    tool_name: string;
    tool_category?: 'builtin' | 'mcp' | 'mod' | 'unknown';
    invocation?: 'direct' | 'call_tool' | 'run_script';
    mcp_server?: string;
    provider?: string;
    model?: string;
    error_type: 'tool_error' | 'parse_error' | 'unknown_tool' | 'exception';
  };
  approval_responded: {
    decision: 'approve' | 'deny' | 'always';
    tool_name: string;
  };
  subagent_spawned: {
    custom_model: boolean;
  };

  // Git, worktrees & code review
  worktree_created: {
    kind: 'local' | 'cloud';
    source: 'user' | 'agent' | 'bot' | 'board' | 'import';
  };
  worktree_merged: {
    source: 'user';
  };
  commit_created: {
    generated_message: boolean;
    source: 'user' | 'agent';
  };
  pr_created: {
    is_draft: boolean;
    source: 'user' | 'agent';
  };
  agent_review_started: {
    mode: 'review' | 'guide';
  };
  conflict_resolved: {
    resolution: 'manual' | 'agent';
  };

  // Bots, routines & board
  bot_created: {
    has_routines: boolean;
    has_triggers: boolean;
    mcp_count: number;
    source: 'user' | 'agent' | 'bot';
  };
  routine_triggered: {
    trigger_type: 'schedule' | 'event';
  };
  board_thread_moved: {
    to_stage: string;
    source: 'user' | 'agent' | 'bot';
  };

  // Workspace features
  artifact_shown: {
    kind: 'page' | 'prototype' | 'code_guide' | 'view';
    source: 'agent';
  };
  terminal_opened: {
    kind: 'local' | 'cloud';
    source: 'user';
  };
  browser_opened: {
    source: 'user' | 'agent' | 'mod';
  };
  skill_used: {
    kind: 'built-in' | 'project' | 'learned' | 'mcp' | 'runner';
  };
  skill_created: {
    source: 'user' | 'agent' | 'skill_pass';
  };
  skill_updated: {
    source: 'user' | 'agent' | 'skill_pass';
  };
  memory_updated: {
    action: 'remember' | 'update' | 'forget' | 'dream' | 'cleanup';
    source: 'user' | 'agent' | 'dream' | 'observer' | 'watch';
    scope_kind?:
      | 'user'
      | 'workspace'
      | 'project'
      | 'group'
      | 'repo'
      | 'system'
      | 'team'
      | 'org';
    auto_saved?: boolean;
  };
  memory_searched: {
    action: 'search' | 'open' | 'sql';
    scope_kind?:
      | 'all'
      | 'user'
      | 'workspace'
      | 'project'
      | 'named-project'
      | 'system';
    result_count: number;
    thread_hit_count?: number;
  };
  memory_proposal_responded: {
    decision: 'approve' | 'reject' | 'undo' | 'revert' | 'not_relevant';
  };
  memory_page_viewed: {
    view:
      | 'pending'
      | 'user'
      | 'workspace'
      | 'project'
      | 'group'
      | 'repo'
      | 'system'
      | 'team'
      | 'org';
  };
  /** Periodic/startup metadata-only count of memory entries and creators (no entry text, topics, or names). */
  memory_snapshot: {
    active_count: number;
    stale_count: number;
    pending_proposals: number;
    by_scope_user: number;
    by_scope_project: number;
    by_scope_system: number;
    by_scope_other: number;
    created_by_user: number;
    created_by_agent: number;
    created_by_tool: number;
    created_by_dream: number;
    created_by_other: number;
    core_count: number;
    goal_count: number;
  };
  command_palette_used: {
    mode: 'commands' | 'files';
  };
  feature_flag_changed: {
    flag: string;
    enabled: boolean;
  };

  // Voice control
  voice_mode_toggled: {
    enabled: boolean;
    provider: string;
    model: string;
    is_default_model: boolean;
    input_mode: 'live' | 'ptt';
    spoken_replies: boolean;
  };
  voice_model_changed: {
    provider: string;
    model: string;
    previous_provider?: string;
    previous_model?: string;
  };
  voice_session_started: {
    provider: 'openai' | 'google' | 'xai';
    model: string;
    input_mode: 'vad' | 'ptt';
    spoken_replies: boolean;
  };
  voice_session_ended: {
    provider: 'openai' | 'google' | 'xai';
    model: string;
    input_mode: 'vad' | 'ptt';
    spoken_replies: boolean;
    duration_ms: number;
    turn_count: number;
    tool_call_count: number;
    outcome: 'completed' | 'error' | 'mic_denied';
  };

  // Todos, mods, comments, scripts, issues, scratchpad, sessions/bundles, bots, pages
  todo_action: {
    action:
      | 'created'
      | 'updated'
      | 'deleted'
      | 'synced'
      | 'run_in_loop'
      | 'replied'
      | 'comment_posted'
      | 'moved'
      | 'unlinked'
      | 'source_updated';
    source?: string;
  };
  mod_action: {
    action:
      | 'enabled'
      | 'disabled'
      | 'approved'
      | 'removed'
      | 'paused'
      | 'resumed'
      | 'group_created'
      | 'group_toggled'
      | 'group_deleted'
      | 'ui_action'
      | 'rpc'
      | 'exported'
      | 'imported';
  };
  comment_created: {
    kind: 'page' | 'quote' | 'diff';
    action: 'add' | 'reply' | 'resolve' | 'reopen';
  };
  workspace_script_used: {
    kind: 'script' | 'hook';
    action: 'created' | 'updated' | 'deleted' | 'run' | 'stopped';
  };
  linear_issue_used: {
    action: 'list_project' | 'list_recent' | 'linked' | 'unlinked';
  };
  scratchpad_used: {
    action:
      | 'list_pads'
      | 'create_pad'
      | 'delete_pad'
      | 'list_keys'
      | 'read'
      | 'write'
      | 'upsert'
      | 'append'
      | 'delete';
    source: 'user' | 'agent';
  };
  agent_session_imported: {
    agent: string;
  };
  thread_bundle_used: {
    action: 'exported' | 'imported';
    source?: 'file' | 'devhub';
  };
  bot_interacted: {
    action:
      | 'message_sent'
      | 'handoff'
      | 'handoff_reply'
      | 'trigger_fired'
      | 'drafted'
      | 'deleted'
      | 'muted'
      | 'unmuted';
    trigger_kind?: string;
  };
  usage_page_viewed: Record<string, never>;
  context_page_viewed: {
    turn_count: number;
  };
  /** User changed how a workspace's Threads list is grouped (Worktree/Threads, Issue status, PR status). */
  sidebar_group_by_changed: {
    group_by: 'worktree' | 'threads' | 'issue_status' | 'pr_status';
    previous_group_by: 'worktree' | 'threads' | 'issue_status' | 'pr_status';
    placement: 'local' | 'cloud';
    is_git: boolean;
    source: 'header' | 'menu';
  };
  /** User clicked an item in the left icon rail. Workspace clicks also include the workspace's default sidebar state. */
  rail_item_clicked: {
    item:
      | 'bots'
      | 'home'
      | 'workspace'
      | 'overflow'
      | 'new_workspace'
      | 'todos'
      | 'memory'
      | 'scratchpad'
      | 'mod'
      | 'keep_awake'
      | 'settings'
      | 'account';
    already_active?: boolean;
    /** Workspace rail item only: whether the workspace opens on Local or Cloud. */
    placement?: 'local' | 'cloud';
    /** Workspace rail item only: the effective Threads list grouping when opened. */
    group_by?: 'worktree' | 'threads' | 'issue_status' | 'pr_status';
    /** Workspace rail item only: whether the sidebar Bots section is currently expanded. */
    bots_expanded?: boolean;
  };

  // Auto-updater
  update_available: {
    version: string;
  };
  update_downloaded: {
    version: string;
  };
  update_installed: {
    version: string;
    /** Where the user triggered the restart to install the update. */
    source?: 'navbar' | 'notice' | 'settings';
    /** `'now'` for "Restart now"; `'idle'` for "Restart when done" (or immediate restart when already idle). */
    mode?: 'now' | 'idle';
  };
  update_failed: {
    stage: 'check' | 'download' | 'install';
  };
  /** User clicked the update button in the title bar to view release notes and restart options. */
  update_button_clicked: {
    version: string;
    /** Published releases behind the ready update, when known from the release feed. */
    releases_behind?: number;
    /** True when the user is further behind than the release feed covers (e.g. `5+ behind`). */
    releases_behind_capped?: boolean;
  };
  /** User dismissed the ready-to-install update notice without restarting. */
  update_notice_dismissed: {
    version: string;
  };
  // User interview sign-up. Sent unlinked, see `isUnlinkedEvent`.
  user_interview_prompt_shown: Record<string, never>;
  user_interview_prompt_dismissed: {
    /** `closed` is the notice's X, or clearing all notices. */
    how: 'no_thanks' | 'closed';
  };
  /** The sign-up form was opened; from `prompt`, by clicking Sign up on the notice. */
  user_interview_form_opened: {
    source: 'prompt' | 'feedback';
  };
  user_interview_form_completed: {
    source: 'prompt' | 'feedback';
  };
  /** The form was closed or left without signing up. Quitting the app with it open sends nothing. */
  user_interview_form_abandoned: {
    source: 'prompt' | 'feedback';
    submit_failed: boolean;
  };
}

/**
 * Events that must not be traceable to an install, account or session: a sign-up's time would otherwise match a
 * person's name and email to their usage. They need a random UUID of their own as `distinctId`, and keep only what
 * `unlinkProperties` allows.
 */
export function isUnlinkedEvent(event: string): boolean {
  return event.startsWith('user_interview_');
}

export type TelemetryEventName = keyof TelemetryEventMap;
