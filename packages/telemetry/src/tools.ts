/**
 * Privacy-safe classification for tool and MCP telemetry.
 *
 * Only allowlisted built-in Boxy tool names and curated public MCP catalog
 * server IDs are ever emitted. Custom/private MCP servers, user-installed mods,
 * and unknown/hallucinated tool names are bucketed so private org, repo, or
 * service names never leave the device.
 */

export type TelemetryToolCategory = 'builtin' | 'mcp' | 'mod' | 'unknown';

export type TelemetryToolInvocation = 'direct' | 'call_tool' | 'run_script';

export interface ClassifiedTelemetryTool {
  /** Allowlisted built-in tool name, `'mcp_tool'`, `'mod_tool'`, or `'unknown'`. */
  tool_name: string;
  tool_category: TelemetryToolCategory;
  /** How the tool was invoked: directly by the model, via `call_tool`, or via `call()` inside `run_script`. */
  invocation: TelemetryToolInvocation;
  /** Curated MCP catalog server ID, or `'custom'` for user-defined servers. Omitted for non-MCP tools. */
  mcp_server?: string;
}

export interface ClassifyToolOptions {
  /** Underlying wrapper tool name when `display()` rewrote `tool` (e.g. `'call_tool'`). */
  via?: string;
  /** Lowercase IDs of curated public MCP catalog servers. Any other MCP server is bucketed as `'custom'`. */
  curatedMcpServers?: ReadonlySet<string>;
}

/** Legacy `loop_*` aliases normalized to their canonical `werk_*` names. */
const LEGACY_BUILTIN_ALIASES: Readonly<Record<string, string>> = {
  loop_mcp: 'werk_mcp',
  loop_settings: 'werk_settings',
  loop_worktree: 'werk_worktree',
  loop_workspace: 'werk_workspace',
  loop_threads: 'werk_threads',
  loop_bots: 'werk_bots',
  loop_board: 'werk_board',
  loop_mods: 'werk_mods',
  loop_panes: 'werk_panes',
};

/** Built-in deferred catalog namespaces (non-MCP). */
const BUILTIN_NAMESPACES: ReadonlySet<string> = new Set([
  'werk',
  'browser',
  'display',
  'mem',
]);

/** Allowlist of built-in Boxy tool names safe to emit verbatim. */
export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Core filesystem, shell, and history tools
  'read_file',
  'list_files',
  'search',
  'edit_file',
  'multi_edit',
  'write_file',
  'run_command',
  'read_history',
  // Harness, catalog, subagent, skill, memory, and collaboration tools
  'run_script',
  'find_tools',
  'call_tool',
  'spawn_agent',
  'ask_user',
  'load_skill',
  'skill',
  'memory',
  'scratchpad',
  'list_comments',
  'reply_to_comment',
  'message_bot',
  'project_brief',
  'report_finding',
  'query',
  // Deferred built-in browser namespace
  'browser_open',
  'browser_read',
  'browser_run',
  'browser_screenshot',
  // Deferred built-in display namespace
  'show_page',
  'show_view',
  'show_code_guide',
  'show_preview',
  'show_canvas',
  // Deferred built-in werk namespace
  'werk_mcp',
  'werk_settings',
  'werk_worktree',
  'werk_workspace',
  'werk_threads',
  'werk_bots',
  'werk_board',
  'werk_mods',
  'werk_panes',
]);

/** Built-in approval action kinds used when an approval request has no associated tool call. */
const APPROVAL_ACTION_KINDS: ReadonlySet<string> = new Set([
  'exec',
  'write',
  'mcp',
  'external',
  'app',
  'question',
]);

/**
 * Normalizes an MCP server identifier to its curated public catalog ID, or
 * `'custom'` for any user-defined/private server.
 */
export function classifyMcpServerId(
  rawServerId: string,
  curatedMcpServers?: ReadonlySet<string>,
): string {
  const normalized = rawServerId.trim().toLowerCase();

  if (normalized && curatedMcpServers?.has(normalized)) {
    return normalized;
  }

  return 'custom';
}

/**
 * Classifies a raw tool name into privacy-safe telemetry dimensions.
 * Never returns arbitrary user-defined, custom-MCP, mod, or hallucinated names.
 */
export function classifyTelemetryTool(
  rawToolName: string,
  options?: ClassifyToolOptions,
): ClassifiedTelemetryTool {
  const trimmed = rawToolName.trim();
  const normalized = LEGACY_BUILTIN_ALIASES[trimmed] ?? trimmed;
  const invocation: TelemetryToolInvocation =
    options?.via === 'call_tool' || normalized === 'call_tool'
      ? 'call_tool'
      : 'direct';

  if (BUILTIN_TOOL_NAMES.has(normalized)) {
    return {
      tool_name: normalized,
      tool_category: 'builtin',
      invocation,
    };
  }

  if (trimmed.startsWith('mcp__')) {
    const parts = trimmed.split('__');
    const mcpServer = classifyMcpServerId(
      parts[1] ?? '',
      options?.curatedMcpServers,
    );

    return {
      tool_name: 'mcp_tool',
      tool_category: 'mcp',
      invocation,
      mcp_server: mcpServer,
    };
  }

  // Mod tools use `${modName} › ${toolName}` as their display name.
  if (trimmed.includes(' › ')) {
    return {
      tool_name: 'mod_tool',
      tool_category: 'mod',
      invocation,
    };
  }

  return {
    tool_name: 'unknown',
    tool_category: 'unknown',
    invocation,
  };
}

/**
 * Classifies a `call(namespace, tool, args)` step recorded inside `run_script`
 * (`subject` formatted as `${namespace}.${toolName}`).
 */
export function classifyScriptCatalogCall(
  subject: string,
  options?: Pick<ClassifyToolOptions, 'curatedMcpServers'>,
): ClassifiedTelemetryTool {
  const dot = subject.indexOf('.');

  if (dot <= 0) {
    return {
      tool_name: 'unknown',
      tool_category: 'unknown',
      invocation: 'run_script',
    };
  }

  const rawNamespace = subject.slice(0, dot).trim().toLowerCase();
  const namespace = rawNamespace === 'loop' ? 'werk' : rawNamespace;
  const rawTool = subject.slice(dot + 1).trim();
  const normalizedTool = LEGACY_BUILTIN_ALIASES[rawTool] ?? rawTool;

  if (namespace.startsWith('mod:')) {
    return {
      tool_name: 'mod_tool',
      tool_category: 'mod',
      invocation: 'run_script',
    };
  }

  if (
    BUILTIN_NAMESPACES.has(namespace) &&
    BUILTIN_TOOL_NAMES.has(normalizedTool)
  ) {
    return {
      tool_name: normalizedTool,
      tool_category: 'builtin',
      invocation: 'run_script',
    };
  }

  return {
    tool_name: 'mcp_tool',
    tool_category: 'mcp',
    invocation: 'run_script',
    mcp_server: classifyMcpServerId(namespace, options?.curatedMcpServers),
  };
}

/**
 * Privacy-safe target name for `approval_responded`. Preserves built-in
 * approval action kinds and allowlisted tool names while bucketing MCP, mod,
 * and unknown names.
 */
export function classifyApprovalTarget(
  rawName: string,
  options?: Pick<ClassifyToolOptions, 'curatedMcpServers'>,
): string {
  const trimmed = rawName.trim();
  if (APPROVAL_ACTION_KINDS.has(trimmed)) return trimmed;

  return classifyTelemetryTool(trimmed, options).tool_name;
}
