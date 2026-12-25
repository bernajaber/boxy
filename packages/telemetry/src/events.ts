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
  | 'cloud-server';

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
  sidebar_view?: 'recent' | 'project' | 'bots';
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
    source: 'user' | 'agent' | 'bot' | 'board' | 'import';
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
    source: 'user' | 'bot' | 'agent' | 'schedule' | 'event';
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
  /** A message the user typed and sent from the composer (renderer). */
  message_sent: {
    is_new_thread: boolean;
    has_attachments: boolean;
  };
  turn_steered: {
    mode: 'steer' | 'interrupt' | 'cancel';
  };
  tool_failed: {
    tool_name: string;
    mcp_server?: string;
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
    scope_kind?: 'all' | 'user' | 'project' | 'named-project' | 'system';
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
      | 'rpc';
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

  // Auto-updater
  update_available: {
    version: string;
  };
  update_downloaded: {
    version: string;
  };
  update_installed: {
    version: string;
  };
  update_failed: {
    stage: 'check' | 'download' | 'install';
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
