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
    name: 'send_message',
    description:
      'Send a chat message or coding-agent task prompt to the active thread (or a specific thread) in Chat. If the thread is already running, it steers or queues the message for the thread agent. Do NOT use this to type/run shell commands in Terminal (use run_terminal_command), to draft text without sending (use run_app_script with app.composer.setDraft), or as a workaround for unsupported UI actions.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'The exact message or task prompt to send to Chat.',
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
    name: 'run_terminal_command',
    description:
      'Type or run a shell command directly in an Boxy Terminal tab (NOT in Chat). Reuses the active or open terminal tab, or opens a new terminal tab if none is open. Use this whenever the user asks to type or run a command in the terminal.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description:
            'The exact text or shell command to type into the terminal.',
        },
        submit: {
          type: 'boolean',
          description:
            'Whether to press Enter to execute the command (default true). Pass false to only type it into the terminal without pressing Enter.',
        },
        tab: {
          type: 'string',
          description:
            'Optional terminal tab title to target. Omit to use the active or most recent open terminal tab (or open a new one).',
        },
        new_tab: {
          type: 'boolean',
          description:
            'If true, open a fresh terminal tab before typing or running the command.',
        },
      },
      required: ['command'],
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
      "Answer or skip a pending ask_user question card in the active thread. Pass one answer per question (option label, yes/no, or text; choice and yes/no questions also take the user's own answer).",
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
    name: 'run_app_script',
    description:
      'Run a short async JavaScript body using the `app` API to inspect or control Boxy (views, tabs, UI layout, threads/worktrees, composer drafts, git, bots, models/settings, or multi-step chains). Always return a compact result object.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short 2-5 word label shown in the Voice HUD.',
        },
        code: {
          type: 'string',
          description:
            'Async JS function body using `app` (no wrapper function needed; top-level `await` and `return` work).',
        },
      },
      required: ['title', 'code'],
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
    case 'run_terminal_command':
      return args.submit === false
        ? 'Typing in terminal...'
        : 'Running in terminal...';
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
        conflicts: 'conflicts',
        context: 'context',
        board: 'board',
        overview: 'overview',
        bots: 'bots',
        todos: 'tasks',
        memory: 'memory',
        scratchpad: 'scratchpad',
        settings: 'settings',
        project: 'workspace settings',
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
        close_overlay: 'Closing overlay...',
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
    case 'run_app_script':
      return typeof args.title === 'string' && args.title.trim()
        ? `${args.title.trim()}...`
        : 'Running app script...';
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
    snapshot.activeWorkspaceId,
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
    snapshot.recentVoiceTurns?.length ?? 0,
    snapshot.recentVoiceTurns?.[snapshot.recentVoiceTurns.length - 1]
      ?.userRequest ?? null,
    snapshot.recentVoiceTurns?.[snapshot.recentVoiceTurns.length - 1]
      ?.assistantReply ?? null,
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

  if (snapshot.recentVoiceTurns && snapshot.recentVoiceTurns.length > 0) {
    const recent = snapshot.recentVoiceTurns
      .slice(-4)
      .map(t => {
        const acts = t.actions.map(a => a.summary).join('; ');
        const r = t.assistantReply ? ` => ${t.assistantReply}` : '';

        return `"${t.userRequest}" (${acts || 'no tool'}${r})`;
      })
      .join(' ; ');

    parts.push(`recentVoiceRequests=[${recent}]`);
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
    '- Use the direct tools (switch_thread, send_message, run_terminal_command, stop_turn, respond_to_approval, answer_question, end_voice_session) for instant single-step actions. Use run_app_script for everything else: UI/view/tab navigation, reading what is on screen (app.view.read() / app.ui.readTab()), composer drafting without sending (app.composer.setDraft()), thread management (create/rename/archive/delete/fork/search), git status/stage/commit/push/pull, worktrees, bots, model/settings changes, or chaining multiple steps in one turn.',
    '- When pending review comments/quotes or a composer draft exist and the user says to send them ("send my comments", "send my draft"), pass include_pending_comments or include_draft to send_message.',
    '- If the user asks to open or switch to a view, tab, or thread that is already active, say so briefly instead of running a redundant switch.',
    '- Respect the exact action requested: use run_terminal_command whenever the user asks to type or run something in the terminal (never send_message). Use send_message only when the user wants to send a message or coding-agent task prompt to Chat.',
    '- Be strictly honest about capabilities and outcomes: only claim you can do actions you have a tool for. If an action has no matching tool, say plainly that you cannot do it—never silently queue a Chat message as a workaround, and never claim a Chat send_message fulfilled a direct UI or terminal request.',
    '- Distinguish this voice session from the Chat thread: when the user asks what they previously asked YOU to do or what you just did, answer from your voice conversation history and "Recent voice requests in this session" below—do NOT call read_thread and do NOT summarize unrelated Chat thread history. Only call read_thread when the user asks about the Chat thread itself.',
    '- If the user dictates a Chat task or prompt for the coding agent, call send_message immediately with a clean prompt. If only one waiting/failed thread exists and they say "open what failed" or "take me to what is waiting", jump straight there without asking.',
    '- Approve/reject pending approvals immediately with respond_to_approval; answer pending question cards with answer_question.',
    '- For multi-step requests, chain them in a single run_app_script call rather than multiple sequential tool calls.',
    '',
    'run_app_script `app` API (async JS body; use await + return):',
    '- app.state() -> live snapshot (activeView, activeTab, openTabs, composerState, activeSelection, pendingApproval, threads, projects, bots, models, recentVoiceTurns)',
    '- app.view.read() -> reads what is currently on screen (active tab, changes summary, active view)',
    `- app.view.navigate(view, {settingsTab?, provider?, section?, project?}) -> view: conversation|changes|conflicts|context|board|overview|bots|todos|memory|scratchpad|settings|project|usage|new_artifact; section targets a sub-section or scope (e.g. "Voice control" in Settings, "pending"/"user" in Memory); settingsTab: ${(snapshot.availableSettingsTabs ?? ['editor', 'accessibility', 'terminal', 'shortcuts', 'models', 'agent', 'mcp', 'skills', 'mods', 'cloud', 'updates', 'flags', 'advanced']).join('|')}`,
    '- app.view.closeOverlay() -> closes the active overlay (Settings, Usage, Project editor, etc.) and returns to the view underneath',
    '- app.ui.control(action, {url?, path?, tab?, panelTab?}) -> toggle_sidebar|open_sidebar|close_sidebar|toggle_terminal|open_terminal|open_browser|next_tab|previous_tab|switch_tab|close_tab|split_right|split_down|focus_other_pane|go_back|go_forward|toggle_panel|open_panel|close_panel|set_panel_tab|dock_panel_right|dock_panel_bottom|open_file|create_file|search_files|open_command_palette|close_overlay',
    '- app.ui.readTab(tab?), app.ui.openBot(bot, message?), app.ui.switchProject(project)',
    '- app.threads: list() -> [{id, title, status, failed, unread}], search(query?, status?) -> matching thread array, switch(idOrQueryOrOpts), read(idOrOpts?), create({project?, freshWorktree?, prompt?}), send(text, {thread?, mode?, includeDraft?, includePendingComments?}), stop(thread?), rename(title, thread?), archive(thread?), unarchive(thread), delete(thread?, confirmed?), fork(thread?), export(thread?), import()',
    '- app.terminal: open(), run(command, {submit?, tab?, newTab?}), read(tab?)',
    '- app.composer: get(), setDraft(text), appendDraft(text), clearDraft()',
    '- app.git: status(), stageAll(), commit(message), push(), pull()',
    '- app.approval: respond(approvedOrDecision, {note?, remember?}), answerQuestion(answers?, {skip?})',
    '- app.worktrees: create(project?), manage(project?)',
    '- app.settings: setModel({model?, effort?, subagentModel?, subagentEffort?}), update({policy?, network?, theme?, voiceInputMode?, voiceSpokenReplies?, featureFlag?: {id, enabled}})',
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
    `- Active project: ${snapshot.activeProjectName ?? 'none'} (${snapshot.activeWorkspaceId ?? 'none'})`,
    `- Model: ${snapshot.modelName ?? snapshot.modelId ?? 'default'} (effort: ${snapshot.effort ?? 'default'})`,
    `- Policy: ${snapshot.policy ?? 'default'}, network: ${snapshot.network ?? 'default'}`,
    `- Threads summary: ${waitingThreads.length} waiting, ${runningThreads.length} running, ${failedThreads.length} failed${attentionParts.length ? ` (${attentionParts.join('; ')})` : ''}`,
    `- Pending approval/question: ${pendingBlock}`,
    ...(snapshot.recentVoiceTurns && snapshot.recentVoiceTurns.length > 0
      ? [
          '',
          'Recent voice requests in this session (what the user asked YOU, separate from the Chat thread):',
          ...snapshot.recentVoiceTurns.map(turn => {
            const acts =
              turn.actions.length > 0
                ? turn.actions
                    .map(
                      a =>
                        `${a.tool} (${a.ok ? a.summary : `failed: ${a.summary}`})`,
                    )
                    .join('; ')
                : 'no tool called';

            const replyPart = turn.assistantReply
              ? ` | You replied: "${turn.assistantReply}"`
              : '';

            return `- User asked: "${turn.userRequest}" -> ${acts}${replyPart}`;
          }),
        ]
      : []),
    ...(threadCtxLines.length
      ? [
          '',
          'Active Chat thread context (coding agent conversation, NOT your voice session):',
          ...threadCtxLines,
        ]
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
