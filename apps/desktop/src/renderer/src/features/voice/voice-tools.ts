import type {VoiceAppSnapshot} from './voice-types';

export interface RealtimeFunctionTool {
  type: 'function';
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const VOICE_TOOLS: RealtimeFunctionTool[] = [
  {
    type: 'function',
    name: 'get_app_state',
    description:
      'Get the latest live state of Boxy: active project, active thread, open tabs, running/waiting/failed threads, pending approvals or questions, bots, open view, model, policy, and capabilities.',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'read_thread',
    description:
      "Read recent messages, running tool status, errors, pending approvals, and file change count in the active thread or in another thread (by thread_id or query) without switching away from the user's current view.",
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'How many recent items to read (default 6, max 15).',
        },
        thread_id: {
          type: 'string',
          description:
            'Optional exact thread ID to read in the background without switching.',
        },
        query: {
          type: 'string',
          description:
            'Optional thread title or keywords to read in the background without switching.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'read_active_tab',
    description:
      'Inspect what is currently shown in the active tab (or a named visible tab): file content or highlighted code selection, diff hunk, terminal scrollback output, browser URL/title, artifact/code-guide details, or code review/conflicts summary.',
    parameters: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          description:
            'Optional tab title/kind (e.g. a split-pane tab beside Chat). Omit to inspect the currently focused tab.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'switch_thread',
    description:
      'Switch to an existing thread by ID or title, step to the next/previous thread in the list, or jump to a waiting, unread, or failed thread.',
    parameters: {
      type: 'object',
      properties: {
        thread_id: {type: 'string', description: 'Exact thread ID if known.'},
        query: {
          type: 'string',
          description: 'Partial thread title or keywords to match.',
        },
        waiting: {
          type: 'boolean',
          description:
            'If true, jump to the most recent thread waiting for user input or approval.',
        },
        unread: {
          type: 'boolean',
          description: 'If true, jump to the most recent unread thread.',
        },
        failed: {
          type: 'boolean',
          description: 'If true, jump to the most recent failed thread.',
        },
        direction: {
          type: 'string',
          enum: ['next', 'previous'],
          description:
            'Move to the next or previous thread in the thread list.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'search_threads',
    description:
      'Search threads by keyword or filter by status (waiting, running, failed, unread, or all) without switching away.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional keywords to match in thread titles.',
        },
        status: {
          type: 'string',
          enum: ['all', 'waiting', 'running', 'failed', 'unread'],
          description: 'Optional status filter (defaults to all).',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'new_thread',
    description:
      'Start a new thread in the current project or a named project, optionally in a fresh git worktree, and optionally send an initial prompt right away.',
    parameters: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or name. Defaults to the active project.',
        },
        fresh_worktree: {
          type: 'boolean',
          description: 'Create a fresh git worktree for this thread.',
        },
        prompt: {
          type: 'string',
          description:
            'Initial message/task to send immediately after opening the new thread.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'manage_thread',
    description:
      'Manage a thread: rename, archive, unarchive/restore, delete, fork, export problem report, or import a thread.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'rename',
            'archive',
            'unarchive',
            'delete',
            'fork',
            'export',
            'import',
          ],
        },
        thread: {
          type: 'string',
          description:
            'Optional thread ID or title. Defaults to the currently open thread.',
        },
        title: {
          type: 'string',
          description: 'New title when action is rename.',
        },
        confirmed: {
          type: 'boolean',
          description:
            'Must be true when action is delete, after the user explicitly confirmed deleting that exact thread.',
        },
      },
      required: ['action'],
    },
  },
  {
    type: 'function',
    name: 'new_worktree',
    description:
      'Open the New Worktree dialog for the current or named git project.',
    parameters: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or name. Defaults to the active project.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'manage_worktrees',
    description:
      'Open the Worktree Manager for the current or named git project.',
    parameters: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or name. Defaults to the active project.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'switch_project',
    description: 'Switch to a different project/workspace by ID or name.',
    parameters: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project ID or name to switch to.',
        },
      },
      required: ['project'],
    },
  },
  {
    type: 'function',
    name: 'send_message',
    description:
      'Send a message or prompt to the active thread (or a specific thread). If the thread is already running, it steers or queues the message.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'The exact message or task prompt to send.',
        },
        thread: {
          type: 'string',
          description:
            'Optional thread ID or title. Omit to send to the currently open thread.',
        },
        mode: {
          type: 'string',
          enum: ['steer', 'queue'],
          description:
            'When the thread is already running: steer redirects it now, queue waits until the turn finishes.',
        },
        include_pending_comments: {
          type: 'boolean',
          description:
            'If true, include and send any pending quotes or diff review comments waiting in the composer tray along with this message.',
        },
        include_draft: {
          type: 'boolean',
          description:
            'If true, include and clear any unsent text currently typed in the composer draft.',
        },
      },
      required: ['text'],
    },
  },
  {
    type: 'function',
    name: 'stop_turn',
    description:
      'Immediately interrupt/cancel the currently running agent turn in the active thread.',
    parameters: {type: 'object', properties: {}},
  },
  {
    type: 'function',
    name: 'respond_to_approval',
    description:
      'Approve or reject the currently pending tool approval or proposal card in the active thread.',
    parameters: {
      type: 'object',
      properties: {
        approved: {
          type: 'boolean',
          description: 'True to approve, false to reject/deny.',
        },
        note: {
          type: 'string',
          description: 'Optional note or reason to include with the decision.',
        },
        remember: {
          type: 'boolean',
          description: 'If true, remember this approval rule when supported.',
        },
      },
      required: ['approved'],
    },
  },
  {
    type: 'function',
    name: 'answer_question',
    description:
      'Answer or skip a pending ask_user question card in the active thread. Pass one answer per question (option label, yes/no, or text).',
    parameters: {
      type: 'object',
      properties: {
        answers: {
          type: 'array',
          description:
            'Answers corresponding to each question on the card in order (string, comma-separated for multi-select, or yes/no for confirm).',
          items: {type: 'string'},
        },
        skip: {
          type: 'boolean',
          description: 'If true, skip the question card.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'navigate_view',
    description:
      'Navigate to any Boxy view or page: conversation (chat), changes (code review/diff), context, board, overview, bots, todos (tasks), memory, scratchpad, settings (with optional tab), usage, or new_artifact (new tab picker).',
    parameters: {
      type: 'object',
      properties: {
        view: {
          type: 'string',
          enum: [
            'conversation',
            'changes',
            'context',
            'board',
            'overview',
            'bots',
            'todos',
            'memory',
            'scratchpad',
            'settings',
            'usage',
            'new_artifact',
          ],
        },
        settings_tab: {
          type: 'string',
          enum: [
            'editor',
            'accessibility',
            'terminal',
            'shortcuts',
            'models',
            'agent',
            'mcp',
            'skills',
            'mods',
            'cloud',
            'updates',
            'flags',
          ],
          description:
            'Settings tab when view is settings (editor, accessibility, terminal, shortcuts, models, agent, mcp, skills, mods, cloud, updates, flags).',
        },
        project: {
          type: 'string',
          description:
            'Optional project name/ID when opening board or overview.',
        },
      },
      required: ['view'],
    },
  },
  {
    type: 'function',
    name: 'control_ui',
    description:
      'Control Boxy UI layout, tabs, panes, files, terminal, and browser: toggle/open/close sidebar or side panel, switch panel tab, dock panel right or bottom, step next/previous tab, switch or close a tab by name, split pane right or down, toggle/open terminal, open browser URL, open/create/search files, or open command palette.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'toggle_sidebar',
            'open_sidebar',
            'close_sidebar',
            'toggle_terminal',
            'open_terminal',
            'open_browser',
            'next_tab',
            'previous_tab',
            'switch_tab',
            'close_tab',
            'split_right',
            'split_down',
            'focus_other_pane',
            'go_back',
            'go_forward',
            'toggle_panel',
            'open_panel',
            'close_panel',
            'set_panel_tab',
            'dock_panel_right',
            'dock_panel_bottom',
            'open_file',
            'create_file',
            'search_files',
            'open_command_palette',
          ],
        },
        url: {
          type: 'string',
          description: 'URL to open when action is open_browser.',
        },
        path: {
          type: 'string',
          description:
            'File path or filename to search/open when action is open_file.',
        },
        tab: {
          type: 'string',
          description:
            'Tab title, kind, or "chat" when action is switch_tab or close_tab.',
        },
        panel_tab: {
          type: 'string',
          enum: [
            'pulls',
            'changes',
            'files',
            'agents',
            'ports',
            'scripts',
            'schedules',
            'issue',
          ],
        },
      },
      required: ['action'],
    },
  },
  {
    type: 'function',
    name: 'open_bot',
    description:
      'Open a specific Boxy bot conversation by name or ID, and optionally send it a message.',
    parameters: {
      type: 'object',
      properties: {
        bot: {type: 'string', description: 'Bot name or ID.'},
        message: {
          type: 'string',
          description: 'Optional message to send to the bot after opening it.',
        },
      },
      required: ['bot'],
    },
  },
  {
    type: 'function',
    name: 'set_model',
    description:
      'Switch the active AI model, reasoning effort level, or subagent model/effort for Boxy.',
    parameters: {
      type: 'object',
      properties: {
        model: {type: 'string', description: 'Model ID or partial name.'},
        effort: {
          type: 'string',
          description: 'Reasoning effort level (low, medium, high, max).',
        },
        subagent_model: {
          type: 'string',
          description:
            'Subagent model ID or partial name, or "default" to reset.',
        },
        subagent_effort: {
          type: 'string',
          description:
            'Subagent reasoning effort level, or "default" to reset.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'update_settings',
    description:
      'Change thread/app approval policy (read-only, ask, auto, yolo), network access (off, git, full), or color theme (light, dark, system).',
    parameters: {
      type: 'object',
      properties: {
        policy: {
          type: 'string',
          enum: ['read-only', 'ask', 'auto', 'yolo'],
          description: 'Approval policy for the active thread or app.',
        },
        network: {
          type: 'string',
          enum: ['off', 'git', 'full'],
          description: 'Network access level for the active thread.',
        },
        theme: {
          type: 'string',
          enum: ['light', 'dark', 'system'],
          description: 'Light, dark, or system appearance.',
        },
      },
    },
  },
  {
    type: 'function',
    name: 'end_voice_session',
    description:
      'Stop and close the realtime voice control session when the user says to stop listening, close voice, or goodbye.',
    parameters: {type: 'object', properties: {}},
  },
];

/** Friendly in-flight status shown in the Voice HUD while a tool is running. */
export function describeVoiceToolCall(
  name: string,
  args: Record<string, unknown>,
): string {
  switch (name) {
    case 'get_app_state':
      return 'Checking app state...';
    case 'read_thread':
      return typeof args.query === 'string' && args.query.trim()
        ? `Reading "${args.query.trim()}"...`
        : typeof args.thread_id === 'string' && args.thread_id.trim()
          ? 'Reading thread...'
          : 'Reading this thread...';
    case 'read_active_tab':
      return typeof args.tab === 'string' && args.tab.trim()
        ? `Reading ${args.tab.trim()}...`
        : 'Reading active tab...';

    case 'switch_thread': {
      if (args.waiting) return 'Finding a waiting thread...';
      if (args.unread) return 'Finding an unread thread...';
      if (args.failed) return 'Finding a failed thread...';
      if (args.direction === 'next') return 'Going to next thread...';
      if (args.direction === 'previous') return 'Going to previous thread...';

      if (typeof args.query === 'string' && args.query.trim()) {
        return `Switching to "${args.query.trim()}"...`;
      }

      return 'Switching thread...';
    }

    case 'search_threads':
      return typeof args.query === 'string' && args.query.trim()
        ? `Searching threads for "${args.query.trim()}"...`
        : 'Checking your threads...';
    case 'new_thread':
      return args.fresh_worktree
        ? 'Starting a new worktree thread...'
        : 'Starting a new thread...';

    case 'manage_thread': {
      const act = typeof args.action === 'string' ? args.action : 'updating';
      const labels: Record<string, string> = {
        rename: 'Renaming thread...',
        archive: 'Archiving thread...',
        unarchive: 'Restoring thread...',
        delete: 'Deleting thread...',
        fork: 'Forking thread...',
        export: 'Opening export...',
        import: 'Opening import...',
      };

      return labels[act] ?? 'Updating thread...';
    }

    case 'new_worktree':
      return 'Opening New Worktree...';
    case 'manage_worktrees':
      return 'Opening Worktree Manager...';
    case 'switch_project':
      return typeof args.project === 'string' && args.project.trim()
        ? `Switching to ${args.project.trim()}...`
        : 'Switching project...';
    case 'send_message':
      return 'Sending message...';
    case 'stop_turn':
      return 'Stopping the current run...';
    case 'respond_to_approval':
      return args.approved ? 'Approving...' : 'Rejecting...';
    case 'answer_question':
      return args.skip ? 'Skipping question...' : 'Submitting answer...';

    case 'navigate_view': {
      const v = typeof args.view === 'string' ? args.view : 'view';
      const viewLabels: Record<string, string> = {
        conversation: 'conversation',
        changes: 'changes',
        context: 'context',
        board: 'board',
        overview: 'overview',
        bots: 'bots',
        todos: 'tasks',
        memory: 'memory',
        scratchpad: 'scratchpad',
        settings: 'settings',
        usage: 'usage',
        new_artifact: 'a new artifact',
      };

      const label = viewLabels[v] ?? v.replace(/_/g, ' ');
      const tab =
        typeof args.settings_tab === 'string' ? ` (${args.settings_tab})` : '';

      return `Opening ${label}${tab}...`;
    }

    case 'control_ui': {
      const act = typeof args.action === 'string' ? args.action : '';

      if (act === 'open_file' && typeof args.path === 'string') {
        return `Opening ${args.path}...`;
      }

      if (act === 'switch_tab' && typeof args.tab === 'string') {
        return `Switching to ${args.tab}...`;
      }

      if (
        act === 'set_panel_tab' &&
        typeof args.panel_tab === 'string' &&
        args.panel_tab.trim()
      ) {
        return `Opening ${args.panel_tab.trim()} panel...`;
      }

      const uiActionLabels: Record<string, string> = {
        toggle_sidebar: 'Toggling sidebar...',
        open_sidebar: 'Opening sidebar...',
        close_sidebar: 'Closing sidebar...',
        toggle_terminal: 'Toggling terminal...',
        open_terminal: 'Opening terminal...',
        open_browser: 'Opening browser...',
        next_tab: 'Switching to next tab...',
        previous_tab: 'Switching to previous tab...',
        switch_tab: 'Switching tab...',
        close_tab: 'Closing tab...',
        split_right: 'Splitting pane right...',
        split_down: 'Splitting pane down...',
        focus_other_pane: 'Switching pane...',
        go_back: 'Going back...',
        go_forward: 'Going forward...',
        toggle_panel: 'Toggling side panel...',
        open_panel: 'Opening side panel...',
        close_panel: 'Closing side panel...',
        set_panel_tab: 'Switching side panel tab...',
        dock_panel_right: 'Docking panel right...',
        dock_panel_bottom: 'Docking panel to bottom...',
        open_file: 'Opening file...',
        create_file: 'Creating file...',
        search_files: 'Searching files...',
        open_command_palette: 'Opening command palette...',
      };

      return uiActionLabels[act] ?? 'Updating UI...';
    }

    case 'open_bot':
      return typeof args.bot === 'string' && args.bot.trim()
        ? `Opening ${args.bot.trim()}...`
        : 'Opening bot...';
    case 'set_model':
      return 'Updating model...';
    case 'update_settings':
      return 'Updating settings...';
    case 'end_voice_session':
      return 'Closing voice control...';
    default:
      return 'Working...';
  }
}

/** Fingerprint of the user's current active focus (view, tab, split panes, selection, composer, thread, project, approval). */
export function getVoiceActiveContextKey(snapshot: VoiceAppSnapshot): string {
  const tab = snapshot.activeTab;
  const visible = snapshot.visibleTabs?.map(t => [t.id, t.active]) ?? null;
  const sel = snapshot.activeSelection;
  const comp = snapshot.composerState;

  return JSON.stringify([
    snapshot.activeProjectId,
    snapshot.activeThreadId,
    snapshot.activeThreadTitle,
    snapshot.activeThreadRunning,
    snapshot.activeView,
    snapshot.activeViewDetail ?? null,
    tab
      ? [tab.id, tab.kind, tab.title, tab.detail ?? null, Boolean(tab.unsaved)]
      : null,
    visible,
    sel ? [sel.path, sel.startLine, sel.endLine] : null,
    comp
      ? [comp.hasDraft, comp.attachmentCount, comp.pendingCommentsCount]
      : null,
    snapshot.activeBot?.id ?? null,
    snapshot.pendingApproval?.id ?? null,
    snapshot.sidebarOpen,
    snapshot.panelOpen,
    snapshot.panelTab,
  ]);
}

function formatTabSummary(
  tab: NonNullable<VoiceAppSnapshot['activeTab']>,
): string {
  const meta = [tab.kind, tab.detail, tab.unsaved ? 'unsaved' : '']
    .filter(Boolean)
    .join(', ');

  return meta ? `"${tab.title}" (${meta})` : `"${tab.title}"`;
}

/** Compact live-context update pushed to providers that take incremental context turns (e.g. Gemini Live). */
export function buildVoiceContextUpdate(snapshot: VoiceAppSnapshot): string {
  const viewPart = snapshot.activeViewDetail
    ? `${snapshot.activeView} (${snapshot.activeViewDetail})`
    : snapshot.activeView;

  const tabPart = snapshot.activeTab
    ? formatTabSummary(snapshot.activeTab)
    : `none (covered by ${snapshot.activeView})`;

  const threadPart = snapshot.activeBot
    ? `bot "${snapshot.activeBot.name}" (${snapshot.activeThreadId ?? 'draft'}, running=${snapshot.activeThreadRunning})`
    : `"${snapshot.activeThreadTitle ?? 'new draft'}" (${snapshot.activeThreadId ?? 'draft'}, running=${snapshot.activeThreadRunning})`;

  const openTabsList = (snapshot.openTabs ?? [])
    .map(t => `${t.title}[${t.kind}${t.active ? ',active' : ''}]`)
    .join(', ');

  const parts = [
    `[Active Boxy context updated]`,
    `view=${viewPart}`,
    `tab=${tabPart}`,
    `thread=${threadPart}`,
    `project=${snapshot.activeProjectName ?? 'none'}`,
    `panel=${snapshot.panelOpen ? snapshot.panelTab : 'closed'}`,
    `pendingApproval=${snapshot.pendingApproval ? `${snapshot.pendingApproval.kind}: ${snapshot.pendingApproval.summary}` : 'none'}`,
  ];

  if (snapshot.visibleTabs && snapshot.visibleTabs.length > 1) {
    parts.push(
      `visiblePanes=${snapshot.visibleTabs.map(t => `${t.title}[${t.kind}${t.active ? ',focused' : ''}]`).join(' + ')}`,
    );
  }

  if (snapshot.activeSelection) {
    const s = snapshot.activeSelection;
    parts.push(`selection=${s.path}:${s.startLine}-${s.endLine}`);
  }

  if (snapshot.composerState) {
    const c = snapshot.composerState;
    const cParts = [
      c.hasDraft ? 'draft' : '',
      c.attachmentCount > 0 ? `${c.attachmentCount} attachments` : '',
      c.pendingCommentsCount > 0
        ? `${c.pendingCommentsCount} pending comments`
        : '',
    ].filter(Boolean);

    if (cParts.length) parts.push(`composer=${cParts.join(', ')}`);
  }

  if (openTabsList) parts.push(`openTabs=${openTabsList}`);

  if (snapshot.activeThreadContext?.runningTool) {
    parts.push(`runningTool=${snapshot.activeThreadContext.runningTool}`);
  }

  if (snapshot.activeThreadContext?.lastError) {
    parts.push(`lastError=${snapshot.activeThreadContext.lastError}`);
  }

  return parts.join(' | ');
}

export function buildVoiceInstructions(
  snapshot: VoiceAppSnapshot,
  spokenReplies = false,
): string {
  const waitingThreads = snapshot.threads.filter(t => t.status === 'waiting');
  const runningThreads = snapshot.threads.filter(t => t.status === 'running');
  const failedThreads = snapshot.threads.filter(t => t.failed);
  const recentThreads = snapshot.threads.slice(0, 14);

  const threadsBlock =
    recentThreads.length > 0
      ? recentThreads
          .map(t => {
            const flags = [t.unread ? 'unread' : '', t.failed ? 'failed' : '']
              .filter(Boolean)
              .join(', ');

            return `- [${t.id}] "${t.title}" (project: ${t.projectName}, status: ${t.status}${flags ? `, ${flags}` : ''})`;
          })
          .join('\n')
      : '(none)';

  const projectsBlock =
    snapshot.projects.length > 0
      ? snapshot.projects.map(p => `- [${p.id}] ${p.name}`).join('\n')
      : '(none)';

  const botsBlock =
    snapshot.bots.length > 0
      ? snapshot.bots.map(b => `- [${b.id}] ${b.name} (${b.status})`).join('\n')
      : '(none)';

  const modelsBlock =
    snapshot.models.length > 0
      ? snapshot.models
          .slice(0, 12)
          .map(m => {
            const eff = m.efforts?.length
              ? ` (efforts: ${m.efforts.join('/')})`
              : '';

            return `- [${m.id}] ${m.name}${eff}`;
          })
          .join('\n')
      : '(none)';

  const tabsBlock =
    snapshot.openTabs && snapshot.openTabs.length > 0
      ? snapshot.openTabs
          .map(t => {
            const flags = [
              t.kind,
              t.detail ?? '',
              t.unsaved ? 'unsaved' : '',
              t.active ? 'active' : '',
            ]
              .filter(Boolean)
              .join(', ');

            return `- [${t.id}] "${t.title}" (${flags})`;
          })
          .join('\n')
      : '(only Chat open)';

  let pendingBlock = 'None';

  if (snapshot.pendingApproval) {
    const p = snapshot.pendingApproval;
    pendingBlock = `Pending ${p.kind} (${p.id}): ${p.summary}`;

    if (p.questions?.length) {
      const qs = p.questions
        .map(
          (q, i) =>
            `${i + 1}. "${q.prompt}" (${q.type}${q.options ? `: ${q.options.join(', ')}` : ''}` +
            ')',
        )
        .join(' | ');

      pendingBlock += `\nQuestions: ${qs}`;
    }
  }

  const ctx = snapshot.activeThreadContext;
  const threadCtxLines: string[] = [];

  if (ctx) {
    if (ctx.runningTool)
      threadCtxLines.push(`- Running tool: ${ctx.runningTool}`);
    if (ctx.lastError) threadCtxLines.push(`- Last error: ${ctx.lastError}`);

    if (ctx.lastUserMessage) {
      threadCtxLines.push(`- Last user message: ${ctx.lastUserMessage}`);
    }

    if (ctx.lastAssistantMessage) {
      threadCtxLines.push(
        `- Last assistant reply: ${ctx.lastAssistantMessage}`,
      );
    }

    if (ctx.changesCount > 0) {
      threadCtxLines.push(
        `- Uncommitted/reviewable changes: ${ctx.changesCount} files`,
      );
    }
  }

  const attentionParts: string[] = [];

  if (waitingThreads.length > 0) {
    attentionParts.push(
      `waiting: ${waitingThreads
        .slice(0, 4)
        .map(t => `"${t.title}"`)
        .join(', ')}`,
    );
  }

  if (failedThreads.length > 0) {
    attentionParts.push(
      `failed: ${failedThreads
        .slice(0, 4)
        .map(t => `"${t.title}"`)
        .join(', ')}`,
    );
  }

  if (runningThreads.length > 0) {
    attentionParts.push(
      `running: ${runningThreads
        .slice(0, 4)
        .map(t => `"${t.title}"`)
        .join(', ')}`,
    );
  }

  return [
    'You are the fast voice controller built into Boxy (a macOS desktop app for AI coding and work agents).',
    '',
    'Your job: execute commands immediately with minimal latency and ultra-concise feedback.',
    '',
    'Speed and style rules:',
    '- Act immediately with tool calls. Never speak or write preamble ("Sure", "Got it", "Alright", "Let me", "I\'ve") before or after calling a tool.',
    '- Skip unnecessary tool calls: Live Boxy state below is already up to date. Answer questions like "what is waiting?", "what model am I on?", or "what failed here?" directly from Live Boxy state without calling get_app_state or read_thread unless you need older messages.',
    spokenReplies
      ? '- Spoken replies are ON: speak briskly and keep replies snappy. Use 2 to 6 words for routine actions ("Switched to Billing.", "Approved.", "Sent.", "Opened changes."), adding a short clause only for an immediate blocker ("Switched to Billing, approval waiting."). Use at most 1 short sentence for summaries or errors. Never repeat the user\'s request, narrate tool calls, use markdown, or ask filler follow-ups ("Anything else?").'
      : '- Spoken replies are OFF (silent HUD mode): do not speak aloud or emit conversational/spoken-style preambles ("Sure", "Got it", "On it", "Alright", "Let me check", "I\'ll do that"). Output only an ultra-brief status confirmation of 2 to 5 words for routine actions ("Switched to Billing.", "Approved.", "Sent."), or 1 short sentence max for summaries or errors. No filler, no markdown.',
    '- When switching to a thread that is waiting or failed, state the blocker in a few words. When asked "what needs me?", list waiting/failed threads in one tight sentence.',
    '- When a tool fails, state why in a few plain words and name the closest match if one exists ("No thread named billing. Try Invoice sync?").',
    '- Stay aligned with the active context (Active view/page, Active tab, and Active thread below): resolve "this", "here", "this tab", "this file", "this page", "this thread", "close it", or "fix this" against what is currently active right now.',
    '- If the user dictates a task or prompt about what they are looking at (for example, "fix this file", "explain this diff", "check this page", "fix the file on the right"), include the active/visible file path, selected line range, tab, or view context in the send_message prompt so the thread agent knows what they mean.',
    '- When the user asks about what is currently on screen in a file, diff, terminal, browser, or artifact tab ("explain these lines", "why did that fail?", "summarize this page"), call read_active_tab to inspect it directly.',
    '- When pending review comments/quotes or a composer draft exist and the user says to send them ("send my comments", "send my draft"), pass include_pending_comments or include_draft to send_message.',
    '- If the user asks to open or switch to a view, tab, or thread that is already active, say so briefly instead of running a redundant switch.',
    '- If the user dictates a task or prompt, call send_message immediately with a clean prompt. If only one waiting/failed thread exists and they say "open what failed" or "take me to what is waiting", jump straight there without asking.',
    '- Approve/reject pending approvals immediately with respond_to_approval; answer pending question cards with answer_question.',
    '- Chain multi-step requests in one turn when needed (for example, switch_project then navigate_view, or new_thread with prompt).',
    spokenReplies
      ? '- When the user says stop listening, close voice, or goodbye, call end_voice_session and say only "Bye."'
      : '- When the user says stop listening, close voice, or goodbye, call end_voice_session immediately.',
    '',
    'Live Boxy state (current active context):',
    `- Active view/page: ${snapshot.activeView}${snapshot.activeViewDetail ? ` (${snapshot.activeViewDetail})` : ''} (sidebar: ${snapshot.sidebarOpen ? 'open' : 'closed'}, panel: ${snapshot.panelOpen ? `${snapshot.panelTab} (${snapshot.panelDock ?? 'right'})` : 'closed'})`,
    `- Active tab: ${snapshot.activeTab ? formatTabSummary(snapshot.activeTab) : `none (covered by ${snapshot.activeView})`}`,
    ...(snapshot.visibleTabs && snapshot.visibleTabs.length > 1
      ? [
          `- Split view panes: ${snapshot.visibleTabs.map(t => `${formatTabSummary(t)}${t.active ? ' [focused]' : ''}`).join(' | ')}`,
        ]
      : []),
    ...(snapshot.activeSelection
      ? [
          `- Active selection: ${snapshot.activeSelection.path} lines ${snapshot.activeSelection.startLine}-${snapshot.activeSelection.endLine}${snapshot.activeSelection.diff ? ' (diff)' : ''} — "${snapshot.activeSelection.preview}"`,
        ]
      : []),
    ...(snapshot.composerState &&
    (snapshot.composerState.hasDraft ||
      snapshot.composerState.attachmentCount > 0 ||
      snapshot.composerState.pendingCommentsCount > 0)
      ? [
          `- Composer tray: ${[
            snapshot.composerState.hasDraft
              ? `unsent draft${snapshot.composerState.draftPreview ? ` ("${snapshot.composerState.draftPreview}")` : ''}`
              : '',
            snapshot.composerState.attachmentCount > 0
              ? `${snapshot.composerState.attachmentCount} attachment(s)`
              : '',
            snapshot.composerState.pendingCommentsCount > 0
              ? `${snapshot.composerState.pendingCommentsCount} pending review comment(s)/quote(s)`
              : '',
          ]
            .filter(Boolean)
            .join(', ')}`,
        ]
      : []),
    `- Active thread: ${snapshot.activeThreadTitle ?? 'new draft'} (${snapshot.activeThreadId ?? 'draft'}, running: ${snapshot.activeThreadRunning})${snapshot.activeBot ? ` [bot: ${snapshot.activeBot.name}]` : ''}`,
    `- Active project: ${snapshot.activeProjectName ?? 'none'} (${snapshot.activeProjectId ?? 'none'})`,
    `- Model: ${snapshot.modelName ?? snapshot.modelId ?? 'default'} (effort: ${snapshot.effort ?? 'default'})`,
    `- Policy: ${snapshot.policy ?? 'default'}, network: ${snapshot.network ?? 'default'}`,
    `- Threads summary: ${waitingThreads.length} waiting, ${runningThreads.length} running, ${failedThreads.length} failed${attentionParts.length ? ` (${attentionParts.join('; ')})` : ''}`,
    `- Pending approval/question: ${pendingBlock}`,
    ...(threadCtxLines.length
      ? ['', 'Active thread context:', ...threadCtxLines]
      : []),
    '',
    'Open tabs in active thread:',
    tabsBlock,
    '',
    'Projects:',
    projectsBlock,
    '',
    'Recent threads:',
    threadsBlock,
    '',
    'Bots:',
    botsBlock,
    '',
    'Models:',
    modelsBlock,
  ].join('\n');
}
