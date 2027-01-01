import {runVoiceAppScript} from './voice-script-runner';
import type {
  VoiceAppBridge,
  VoiceApprovalPolicy,
  VoiceBotInfo,
  VoiceInputModePreference,
  VoiceModelInfo,
  VoiceNetworkAccess,
  VoicePanelTab,
  VoiceProjectInfo,
  VoiceSettingsTab,
  VoiceTabInfo,
  VoiceThemePreference,
  VoiceThreadAction,
  VoiceThreadInfo,
  VoiceToolResult,
  VoiceUiAction,
  VoiceView,
} from './voice-types';

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function scoreMatch(candidate: string, query: string): number {
  const c = norm(candidate);
  const q = norm(query);
  if (!q || !c) return 0;
  if (c === q) return 100;
  if (c.startsWith(q)) return 85;
  if (c.includes(q)) return 70;
  const qTokens = q.split(' ').filter(Boolean);
  if (qTokens.length === 0) return 0;
  let hits = 0;

  for (const tok of qTokens) {
    if (c.includes(tok)) hits++;
  }

  if (hits === 0) return 0;

  return Math.round((hits / qTokens.length) * 60);
}

export function findBestByName<T>(
  items: readonly T[],
  query: string,
  getId: (item: T) => string,
  getLabel: (item: T) => string,
): T | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const exactId = items.find(i => getId(i) === trimmed);
  if (exactId) return exactId;

  let best: T | undefined;
  let bestScore = 0;

  for (const item of items) {
    const score = Math.max(
      scoreMatch(getLabel(item), trimmed),
      scoreMatch(getId(item), trimmed),
    );

    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  return bestScore >= 30 ? best : undefined;
}

function suggestNames<T>(
  items: readonly T[],
  query: string,
  getLabel: (item: T) => string,
  limit = 4,
): string[] {
  if (items.length === 0) return [];
  const scored = items
    .map(item => ({
      label: getLabel(item),
      score: scoreMatch(getLabel(item), query),
    }))
    .sort((a, b) => b.score - a.score);

  const positive = scored.filter(s => s.score > 0).slice(0, limit);
  const chosen = positive.length > 0 ? positive : scored.slice(0, limit);

  return chosen.map(s => s.label);
}

const SETTINGS_TAB_ALIASES: Record<string, VoiceSettingsTab> = {
  editor: 'editor',
  general: 'editor',
  appearance: 'editor',
  theme: 'editor',
  accessibility: 'accessibility',
  a11y: 'accessibility',
  terminal: 'terminal',
  shell: 'terminal',
  shortcuts: 'shortcuts',
  keybindings: 'shortcuts',
  hotkeys: 'shortcuts',
  models: 'models',
  model: 'models',
  providers: 'models',
  voice: 'models',
  microphone: 'models',
  mic: 'models',
  speech: 'models',
  agent: 'agent',
  permissions: 'agent',
  approvals: 'agent',
  sandbox: 'agent',
  mcp: 'mcp',
  integrations: 'mcp',
  connections: 'mcp',
  servers: 'mcp',
  skills: 'skills',
  plugins: 'skills',
  mods: 'mods',
  mod: 'mods',
  addons: 'mods',
  extensions: 'mods',
  cloud: 'cloud',
  account: 'cloud',
  sync: 'cloud',
  updates: 'updates',
  about: 'updates',
  version: 'updates',
  flags: 'flags',
  featureflags: 'flags',
  experimental: 'flags',
  labs: 'flags',
  advanced: 'advanced',
  import: 'advanced',
  migrate: 'advanced',
  reset: 'advanced',
  factoryreset: 'advanced',
};

export const SETTINGS_TAB_LABELS: Record<VoiceSettingsTab, string> = {
  editor: 'Editor',
  accessibility: 'Accessibility',
  terminal: 'Terminal',
  shortcuts: 'Shortcuts',
  models: 'Models',
  agent: 'Agent',
  mcp: 'MCP',
  skills: 'Skills',
  mods: 'Mods',
  cloud: 'Account & Cloud',
  updates: 'Updates',
  flags: 'Feature flags',
  advanced: 'Advanced',
};

export function resolveSettingsTab(raw?: string): VoiceSettingsTab | undefined {
  if (!raw) return undefined;
  const key = norm(raw).replace(/\s+/g, '');

  return SETTINGS_TAB_ALIASES[key] ?? SETTINGS_TAB_ALIASES[norm(raw)];
}

function parseBoolArg(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;

  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === 'false' || v === '0' || v === 'no' || v === '') return false;
    if (v === 'true' || v === '1' || v === 'yes') return true;
  }

  return Boolean(raw);
}

function findThread(
  threads: readonly VoiceThreadInfo[],
  threadId?: string,
  query?: string,
): VoiceThreadInfo | undefined {
  if (threadId) {
    const byId = threads.find(t => t.id === threadId);
    if (byId) return byId;
  }

  if (query) {
    return findBestByName(
      threads,
      query,
      t => t.id,
      t => t.title,
    );
  }

  return undefined;
}

function findProject(
  projects: readonly VoiceProjectInfo[],
  query?: string,
): VoiceProjectInfo | undefined {
  if (!query) return undefined;

  return findBestByName(
    projects,
    query,
    p => p.id,
    p => p.name,
  );
}

function findBot(
  bots: readonly VoiceBotInfo[],
  query: string,
): VoiceBotInfo | undefined {
  return findBestByName(
    bots,
    query,
    b => b.id,
    b => b.name,
  );
}

function findModel(
  models: readonly VoiceModelInfo[],
  query: string,
): VoiceModelInfo | undefined {
  return findBestByName(
    models,
    query,
    m => m.id,
    m => m.name,
  );
}

function findTab(
  tabs: readonly VoiceTabInfo[],
  query: string,
): VoiceTabInfo | undefined {
  return findBestByName(
    tabs,
    query,
    t => t.id,
    t => `${t.title} ${t.kind}`,
  );
}

export const VIEW_LABELS: Record<VoiceView, string> = {
  conversation: 'Chat',
  changes: 'Code Review',
  conflicts: 'Conflicts',
  context: 'Context',
  board: 'Board',
  overview: 'Overview',
  bots: 'Bots',
  todos: 'Tasks',
  memory: 'Memory',
  scratchpad: 'Scratchpad',
  settings: 'Settings',
  project: 'Workspace settings',
  usage: 'Usage',
  new_artifact: 'New tab picker',
};

export async function executeVoiceTool(
  name: string,
  rawArgs: Record<string, unknown>,
  bridge: VoiceAppBridge,
): Promise<VoiceToolResult> {
  const snap = bridge.getSnapshot();
  // Context captured when the user started speaking; implicit-target actions
  // (send_message, stop_turn, approvals, manage_thread, etc.) stay anchored to it
  // even if the user navigates to another thread mid-utterance.
  const anchor = bridge.getTurnSnapshot?.() ?? snap;

  switch (name) {
    case 'get_app_state': {
      return {
        ok: true,
        summary: 'Checked Boxy state',
        data: {
          activeWorkspaceId: snap.activeWorkspaceId,
          activeProject: snap.activeProjectName,
          activeThreadId: snap.activeThreadId,
          activeThread: snap.activeThreadTitle,
          activeThreadRunning: snap.activeThreadRunning,
          activeBot: snap.activeBot ?? null,
          activeView: snap.activeView,
          activeViewDetail: snap.activeViewDetail ?? null,
          activeTab: snap.activeTab
            ? {
                id: snap.activeTab.id,
                title: snap.activeTab.title,
                kind: snap.activeTab.kind,
                detail: snap.activeTab.detail,
                unsaved: snap.activeTab.unsaved,
              }
            : null,
          visibleTabs: snap.visibleTabs ?? null,
          activeSelection: snap.activeSelection ?? null,
          composerState: snap.composerState ?? null,
          sidebarOpen: snap.sidebarOpen,
          panelOpen: snap.panelOpen,
          panelTab: snap.panelTab,
          panelDock: snap.panelDock ?? 'right',
          model: snap.modelName ?? snap.modelId,
          effort: snap.effort,
          policy: snap.policy ?? null,
          network: snap.network ?? null,
          changesCount: snap.changesCount ?? 0,
          openTabs: (snap.openTabs ?? []).map(t => ({
            title: t.title,
            kind: t.kind,
            active: t.active,
            detail: t.detail,
            unsaved: t.unsaved,
          })),
          activeThreadContext: snap.activeThreadContext ?? null,
          capabilities: snap.capabilities ?? null,
          waitingThreads: snap.threads
            .filter(t => t.status === 'waiting')
            .map(t => ({id: t.id, title: t.title, project: t.projectName})),
          runningThreads: snap.threads
            .filter(t => t.status === 'running')
            .map(t => ({id: t.id, title: t.title, project: t.projectName})),
          failedThreads: snap.threads
            .filter(t => t.failed)
            .map(t => ({id: t.id, title: t.title, project: t.projectName})),
          pendingApproval: snap.pendingApproval,
        },
      };
    }

    case 'read_thread': {
      if (!bridge.readThread) {
        return {
          ok: false,
          summary: 'Cannot read thread right now',
          detail: 'Thread inspection is not available in this view.',
        };
      }

      const rawLimit =
        typeof rawArgs.limit === 'number' && Number.isFinite(rawArgs.limit)
          ? Math.max(1, Math.min(15, Math.round(rawArgs.limit)))
          : 6;

      const threadIdArg =
        typeof rawArgs.thread_id === 'string' && rawArgs.thread_id.trim()
          ? rawArgs.thread_id.trim()
          : undefined;

      const queryArg =
        typeof rawArgs.query === 'string' && rawArgs.query.trim()
          ? rawArgs.query.trim()
          : undefined;

      let targetThreadId: string | undefined;

      if (threadIdArg || queryArg) {
        const matched = findThread(snap.threads, threadIdArg, queryArg);

        if (!matched) {
          const suggestions = suggestNames(
            snap.threads,
            queryArg ?? threadIdArg ?? '',
            t => t.title,
          );

          return {
            ok: false,
            summary: `Thread not found: ${queryArg ?? threadIdArg}`,
            detail: suggestions.length
              ? `Try: ${suggestions.join(', ')}`
              : undefined,
            data: {suggestions},
          };
        }

        targetThreadId = matched.id;
      } else if (
        anchor.activeThreadId &&
        anchor.activeThreadId !== snap.activeThreadId
      ) {
        targetThreadId = anchor.activeThreadId;
      }

      const info = await bridge.readThread(
        targetThreadId ? {limit: rawLimit, threadId: targetThreadId} : rawLimit,
      );

      return {
        ok: true,
        summary: info.title ? `Read "${info.title}"` : 'Read current thread',
        data: {
          ...(info as unknown as Record<string, unknown>),
          activeView: snap.activeView,
          activeTab: snap.activeTab ?? null,
        },
      };
    }

    case 'read_active_tab': {
      if (!bridge.readActiveTab) {
        return {
          ok: false,
          summary: 'Cannot inspect active tab',
          detail: 'Active tab inspection is not available in this view.',
        };
      }

      const tab =
        typeof rawArgs.tab === 'string' && rawArgs.tab.trim()
          ? rawArgs.tab.trim()
          : undefined;

      return await bridge.readActiveTab(tab ? {tab} : undefined);
    }

    case 'switch_thread': {
      const waiting = Boolean(rawArgs.waiting);
      const unread = Boolean(rawArgs.unread);
      const failed = Boolean(rawArgs.failed);
      const direction =
        rawArgs.direction === 'next' || rawArgs.direction === 'previous'
          ? rawArgs.direction
          : undefined;

      const threadId =
        typeof rawArgs.thread_id === 'string' ? rawArgs.thread_id : undefined;

      const query =
        typeof rawArgs.query === 'string' ? rawArgs.query.trim() : undefined;

      let target: VoiceThreadInfo | undefined;

      if (waiting) {
        target =
          snap.threads.find(
            t => t.status === 'waiting' && t.id !== snap.activeThreadId,
          ) ?? snap.threads.find(t => t.status === 'waiting');

        if (!target) {
          return {
            ok: false,
            summary: 'No threads waiting',
            detail: 'None of your threads are waiting for input right now.',
          };
        }
      } else if (unread) {
        target =
          snap.threads.find(t => t.unread && t.id !== snap.activeThreadId) ??
          snap.threads.find(t => t.unread);

        if (!target) {
          return {
            ok: false,
            summary: 'No unread threads',
            detail: 'All of your threads are caught up.',
          };
        }
      } else if (failed) {
        target =
          snap.threads.find(t => t.failed && t.id !== snap.activeThreadId) ??
          snap.threads.find(t => t.failed);

        if (!target) {
          return {
            ok: false,
            summary: 'No failed threads',
            detail: 'None of your recent threads have failed.',
          };
        }
      } else if (direction) {
        if (snap.threads.length === 0) {
          return {
            ok: false,
            summary: 'No threads available',
            detail: 'There are no threads to switch between yet.',
          };
        }

        const idx = snap.threads.findIndex(t => t.id === snap.activeThreadId);
        const step = direction === 'next' ? 1 : -1;
        const nextIdx =
          idx < 0
            ? 0
            : (idx + step + snap.threads.length) % snap.threads.length;

        target = snap.threads[nextIdx];
      } else {
        target = findThread(snap.threads, threadId, query);

        // Fallback to host-wide search if not found in the recent snapshot.
        const searchTerm = query ?? threadId;

        if (!target && searchTerm && bridge.searchThreads) {
          try {
            const remote = await bridge.searchThreads(searchTerm);
            target = findThread(remote, threadId, query) ?? remote[0];
          } catch {
            // Fall through to helpful error below.
          }
        }

        if (!target) {
          const suggestions = suggestNames(
            snap.threads,
            query ?? threadId ?? '',
            t => t.title,
          );

          return {
            ok: false,
            summary: `Thread not found: ${query ?? threadId ?? 'unknown'}`,
            detail:
              suggestions.length > 0
                ? `Try one of: ${suggestions.join(', ')}`
                : 'No matching threads found.',
            data: {suggestions},
          };
        }
      }

      if (!target) {
        return {ok: false, summary: 'Could not find a thread to open'};
      }

      await bridge.openThread(target.id);

      return {
        ok: true,
        summary: `Switched to ${target.title}`,
        data: {
          threadId: target.id,
          title: target.title,
          project: target.projectName,
          status: target.status,
          failed: Boolean(target.failed),
          unread: Boolean(target.unread),
        },
      };
    }

    case 'search_threads': {
      const query =
        typeof rawArgs.query === 'string' ? rawArgs.query.trim() : '';

      const status =
        typeof rawArgs.status === 'string' ? rawArgs.status : 'all';

      let pool = [...snap.threads];

      if (query && bridge.searchThreads) {
        try {
          const extra = await bridge.searchThreads(query);
          const seen = new Set(pool.map(t => t.id));

          for (const t of extra) {
            if (!seen.has(t.id)) {
              pool.push(t);
              seen.add(t.id);
            }
          }
        } catch {
          // Use local pool only.
        }
      }

      if (status === 'waiting') pool = pool.filter(t => t.status === 'waiting');
      else if (status === 'running')
        pool = pool.filter(t => t.status === 'running');
      else if (status === 'failed') pool = pool.filter(t => t.failed);
      else if (status === 'unread') pool = pool.filter(t => t.unread);

      if (query) {
        pool = pool
          .map(t => ({t, score: scoreMatch(t.title, query)}))
          .filter(x => x.score >= 25)
          .sort((a, b) => b.score - a.score)
          .map(x => x.t);
      }

      const matches = pool.slice(0, 8).map(t => ({
        id: t.id,
        title: t.title,
        project: t.projectName,
        status: t.status,
        unread: t.unread,
        failed: t.failed,
      }));

      return {
        ok: true,
        summary:
          matches.length > 0
            ? `Found ${matches.length} thread${matches.length === 1 ? '' : 's'}`
            : 'No matching threads',
        data: {matches, total: pool.length},
      };
    }

    case 'new_thread': {
      const projectQuery =
        typeof rawArgs.project === 'string' ? rawArgs.project : undefined;

      const freshWorktree = Boolean(rawArgs.fresh_worktree);
      const prompt =
        typeof rawArgs.prompt === 'string' && rawArgs.prompt.trim()
          ? rawArgs.prompt.trim()
          : undefined;

      const project = projectQuery
        ? findProject(snap.projects, projectQuery)
        : undefined;

      if (projectQuery && !project) {
        const available = snap.projects.map(p => p.name);

        return {
          ok: false,
          summary: `Project not found: ${projectQuery}`,
          detail: available.length
            ? `Available projects: ${available.join(', ')}`
            : 'No projects are open.',
          data: {available},
        };
      }

      await bridge.newThread({
        workspaceId: project?.id ?? anchor.activeWorkspaceId ?? undefined,
        freshWorktree,
        prompt,
      });

      const label = freshWorktree ? 'New worktree thread' : 'New thread';
      const where = project ? ` in ${project.name}` : '';

      return {
        ok: true,
        summary: prompt ? `${label}${where} & sent` : `${label}${where}`,
      };
    }

    case 'manage_thread': {
      if (!bridge.manageThread) {
        return {
          ok: false,
          summary: 'Thread management unavailable',
          detail: 'Managing threads is not supported in this view.',
        };
      }

      const action = rawArgs.action as VoiceThreadAction;
      const threadRef =
        typeof rawArgs.thread === 'string' ? rawArgs.thread.trim() : undefined;

      const title =
        typeof rawArgs.title === 'string' ? rawArgs.title.trim() : undefined;

      let targetThreadId = anchor.activeThreadId ?? undefined;
      let targetTitle = anchor.activeThreadTitle ?? 'current thread';

      if (action === 'unarchive' && threadRef) {
        // Always resolve unarchive against archived threads in the host bridge,
        // never against an active thread that happens to share a similar name.
        targetThreadId = threadRef;
        targetTitle = threadRef;
      } else if (action === 'delete' && threadRef) {
        const lower = threadRef.toLowerCase();
        const exactById = snap.threads.find(t => t.id === threadRef);
        const exactByTitle = snap.threads.filter(
          t => t.title.trim().toLowerCase() === lower,
        );

        if (exactById) {
          targetThreadId = exactById.id;
          targetTitle = exactById.title;
        } else if (exactByTitle.length === 1) {
          targetThreadId = exactByTitle[0]!.id;
          targetTitle = exactByTitle[0]!.title;
        } else if (exactByTitle.length > 1) {
          return {
            ok: false,
            summary: `Multiple threads named "${threadRef}"`,
            detail:
              'Switch to the exact thread you want to delete first so I do not delete the wrong one.',
          };
        } else {
          const suggestions = suggestNames(
            snap.threads,
            threadRef,
            t => t.title,
          );

          return {
            ok: false,
            summary: `Exact thread not found: ${threadRef}`,
            detail: suggestions.length
              ? `To delete a thread, name it exactly or switch to it first. Closest: ${suggestions.join(', ')}`
              : 'To delete a thread, name it exactly or switch to it first.',
            data: {suggestions},
          };
        }
      } else if (threadRef) {
        const found = findThread(snap.threads, threadRef, threadRef);

        if (!found) {
          const suggestions = suggestNames(
            snap.threads,
            threadRef,
            t => t.title,
          );

          return {
            ok: false,
            summary: `Thread not found: ${threadRef}`,
            detail: suggestions.length
              ? `Did you mean: ${suggestions.join(', ')}?`
              : undefined,
            data: {suggestions},
          };
        }

        targetThreadId = found.id;
        targetTitle = found.title;
      }

      if (action !== 'import' && !targetThreadId) {
        return {
          ok: false,
          summary: 'No thread open',
          detail: 'Open or name a thread first.',
        };
      }

      if (action === 'rename' && !title) {
        return {
          ok: false,
          summary: 'Missing new title',
          detail: 'Tell me what you want to rename this thread to.',
        };
      }

      if (action === 'delete' && parseBoolArg(rawArgs.confirmed) !== true) {
        return {
          ok: false,
          summary: `Confirm deleting "${targetTitle}"`,
          detail: `Permanent deletion requires confirmation. Ask the user to confirm deleting "${targetTitle}", then call manage_thread again with confirmed: true.`,
        };
      }

      const res = await bridge.manageThread({
        action,
        threadId: targetThreadId,
        title,
      });

      if (res) return res;

      const labels: Record<VoiceThreadAction, string> = {
        rename: `Renamed thread to "${title}"`,
        archive: `Archived "${targetTitle}"`,
        unarchive: `Restored "${targetTitle}"`,
        delete: `Deleted "${targetTitle}"`,
        fork: `Forked "${targetTitle}"`,
        export: `Opened export for "${targetTitle}"`,
        import: 'Opened thread import',
      };

      return {ok: true, summary: labels[action] ?? 'Updated thread'};
    }

    case 'new_worktree': {
      const projectQuery =
        typeof rawArgs.project === 'string' ? rawArgs.project : undefined;

      const project = projectQuery
        ? findProject(snap.projects, projectQuery)
        : undefined;

      if (projectQuery && !project) {
        const available = snap.projects.map(p => p.name);

        return {
          ok: false,
          summary: `Project not found: ${projectQuery}`,
          detail: available.length
            ? `Available projects: ${available.join(', ')}`
            : undefined,
          data: {available},
        };
      }

      if (!project && !anchor.activeWorkspaceId) {
        return {
          ok: false,
          summary: 'No project selected',
          detail: 'Switch to a git project before creating a worktree.',
        };
      }

      if (
        !project &&
        anchor.capabilities &&
        !anchor.capabilities.canNewWorktree
      ) {
        return {
          ok: false,
          summary: 'Worktrees unavailable here',
          detail: `${anchor.activeProjectName ?? 'This project'} is not a git repository.`,
        };
      }

      await bridge.newWorktree(
        project?.id ?? anchor.activeWorkspaceId ?? undefined,
      );

      return {
        ok: true,
        summary: project
          ? `New worktree for ${project.name}`
          : 'Opened new worktree dialog',
      };
    }

    case 'manage_worktrees': {
      if (!bridge.manageWorktrees) {
        return {
          ok: false,
          summary: 'Worktree manager unavailable',
          detail: 'Cannot open the worktree manager from this view.',
        };
      }

      const projectQuery =
        typeof rawArgs.project === 'string' ? rawArgs.project : undefined;

      const project = projectQuery
        ? findProject(snap.projects, projectQuery)
        : undefined;

      if (projectQuery && !project) {
        const available = snap.projects.map(p => p.name);

        return {
          ok: false,
          summary: `Project not found: ${projectQuery}`,
          detail: available.length
            ? `Available projects: ${available.join(', ')}`
            : undefined,
          data: {available},
        };
      }

      if (
        !project &&
        anchor.capabilities &&
        !anchor.capabilities.canManageWorktrees
      ) {
        return {
          ok: false,
          summary: 'Worktrees unavailable here',
          detail: `${anchor.activeProjectName ?? 'This project'} has no git worktrees to manage.`,
        };
      }

      await bridge.manageWorktrees(
        project?.id ?? anchor.activeWorkspaceId ?? undefined,
      );

      return {
        ok: true,
        summary: project
          ? `Opened worktrees for ${project.name}`
          : 'Opened Worktree Manager',
      };
    }

    case 'switch_project': {
      const projectQuery =
        typeof rawArgs.project === 'string' ? rawArgs.project : '';

      const project = findProject(snap.projects, projectQuery);

      if (!project) {
        const available = snap.projects.map(p => p.name);

        return {
          ok: false,
          summary: `Project not found: ${projectQuery}`,
          detail: available.length
            ? `Available projects: ${available.join(', ')}`
            : 'No projects are open.',
          data: {available},
        };
      }

      await bridge.switchProject(project.id);

      return {
        ok: true,
        summary: `Switched to ${project.name}`,
        data: {workspaceId: project.id, name: project.name},
      };
    }

    case 'send_message': {
      const text = typeof rawArgs.text === 'string' ? rawArgs.text.trim() : '';

      if (!text) {
        return {
          ok: false,
          summary: 'Empty message',
          detail: 'Tell me what message you want to send.',
        };
      }

      const threadRef =
        typeof rawArgs.thread === 'string' ? rawArgs.thread : undefined;

      const mode =
        rawArgs.mode === 'steer' || rawArgs.mode === 'queue'
          ? rawArgs.mode
          : undefined;

      const includePendingComments =
        rawArgs.include_pending_comments !== undefined
          ? parseBoolArg(rawArgs.include_pending_comments)
          : undefined;

      const includeDraft =
        rawArgs.include_draft !== undefined
          ? parseBoolArg(rawArgs.include_draft)
          : undefined;

      let targetThreadId: string | undefined;
      let targetLabel = '';
      let anchoredFromSpeech = false;

      if (threadRef) {
        const target = findThread(snap.threads, threadRef, threadRef);

        if (!target) {
          const suggestions = suggestNames(
            snap.threads,
            threadRef,
            t => t.title,
          );

          return {
            ok: false,
            summary: `Thread not found: ${threadRef}`,
            detail: suggestions.length
              ? `Try: ${suggestions.join(', ')}`
              : undefined,
            data: {suggestions},
          };
        }

        targetThreadId = target.id;
        targetLabel = ` to ${target.title}`;
      } else if (
        anchor.activeThreadId &&
        anchor.activeThreadId !== snap.activeThreadId
      ) {
        anchoredFromSpeech = true;
        targetThreadId = anchor.activeThreadId;
        const liveAnchored = snap.threads.find(
          t => t.id === anchor.activeThreadId,
        );

        const title = liveAnchored?.title ?? anchor.activeThreadTitle;
        if (title) targetLabel = ` to ${title}`;
      }

      if (
        (!targetThreadId || anchoredFromSpeech) &&
        anchor.capabilities?.isArchived
      ) {
        return {
          ok: false,
          summary: 'Active thread is archived',
          detail:
            'Unarchive this thread or start a new thread before sending a message.',
        };
      }

      await bridge.sendMessage({
        text,
        threadId: targetThreadId,
        mode,
        ...(includePendingComments !== undefined && {includePendingComments}),
        ...(includeDraft !== undefined && {includeDraft}),
      });

      const targetRunning = targetThreadId
        ? snap.threads.find(t => t.id === targetThreadId)?.status === 'running'
        : anchor.activeThreadRunning;

      const preview = text.length > 42 ? `${text.slice(0, 42)}...` : text;
      const actionVerb = targetRunning
        ? mode === 'steer'
          ? 'Steered Chat'
          : 'Queued in Chat'
        : 'Sent';

      return {
        ok: true,
        summary: `${actionVerb}${targetLabel}: "${preview}"`,
        data: {
          sentToChatThread: true,
          queued: Boolean(targetRunning && mode !== 'steer'),
          steered: Boolean(targetRunning && mode === 'steer'),
          threadId: targetThreadId ?? anchor.activeThreadId,
          threadTitle:
            targetLabel.replace(/^ to /, '') ||
            anchor.activeThreadTitle ||
            'active thread',
          activeView: snap.activeView,
          activeTab: snap.activeTab?.title ?? null,
        },
      };
    }

    case 'run_terminal_command': {
      if (!bridge.runTerminalCommand) {
        return {
          ok: false,
          summary: 'Terminal unavailable',
          detail: 'Terminal command execution is not available in this view.',
        };
      }

      if (anchor.capabilities?.canOpenTerminal === false) {
        return {
          ok: false,
          summary: 'Terminal unavailable',
          detail: 'Open a local project thread to use the terminal.',
        };
      }

      const command =
        typeof rawArgs.command === 'string'
          ? rawArgs.command.replace(/[\r\n]+$/, '')
          : '';

      if (!command.trim()) {
        return {
          ok: false,
          summary: 'Empty command',
          detail: 'Tell me what command to type in the terminal.',
        };
      }

      const submit =
        rawArgs.submit === undefined ? true : parseBoolArg(rawArgs.submit);

      if (!submit && /[\r\n]/.test(command)) {
        return {
          ok: false,
          summary: 'Cannot type multi-line input without running',
          detail:
            'Type-only terminal input cannot contain line breaks because the shell would execute the earlier lines.',
        };
      }

      const tab =
        typeof rawArgs.tab === 'string' && rawArgs.tab.trim()
          ? rawArgs.tab.trim()
          : undefined;

      const newTab = parseBoolArg(rawArgs.new_tab);

      const res = await bridge.runTerminalCommand({
        command,
        submit,
        tab,
        newTab,
        workspaceId: anchor.activeWorkspaceId ?? undefined,
        threadId: anchor.activeThreadId ?? undefined,
        checkoutKey: anchor.activeCheckoutKey ?? undefined,
      });

      if (res) return res;

      const preview =
        command.length > 42 ? `${command.slice(0, 42)}...` : command;

      return {
        ok: true,
        summary: submit
          ? `Ran in terminal: "${preview}"`
          : `Typed in terminal: "${preview}"`,
        data: {
          command,
          submitted: submit,
          tab: tab ?? null,
        },
      };
    }

    case 'stop_turn': {
      const targetThreadId =
        anchor.activeThreadId && anchor.activeThreadId !== snap.activeThreadId
          ? anchor.activeThreadId
          : undefined;

      const targetRunning = targetThreadId
        ? snap.threads.find(t => t.id === targetThreadId)?.status ===
            'running' || anchor.activeThreadRunning
        : anchor.activeThreadRunning;

      if (!targetRunning) {
        return {
          ok: true,
          summary: 'Nothing running',
          detail: 'The current thread is already idle.',
        };
      }

      bridge.stopTurn(targetThreadId);

      const stoppedTitle = targetThreadId
        ? (snap.threads.find(t => t.id === targetThreadId)?.title ??
          anchor.activeThreadTitle)
        : undefined;

      return {
        ok: true,
        summary: stoppedTitle
          ? `Stopped ${stoppedTitle}`
          : 'Stopped running turn',
      };
    }

    case 'respond_to_approval': {
      const pending = anchor.pendingApproval;

      if (!pending || pending.kind === 'question') {
        const waiting = snap.threads
          .filter(t => t.status === 'waiting')
          .map(t => t.title);

        return {
          ok: false,
          summary: 'No pending approval',
          detail: waiting.length
            ? `Nothing pending here, but ${waiting[0]} is waiting.`
            : 'There is no approval waiting in this thread.',
          data: {waitingThreads: waiting},
        };
      }

      const approved = parseBoolArg(rawArgs.approved);
      const note = typeof rawArgs.note === 'string' ? rawArgs.note : undefined;
      const remember = parseBoolArg(rawArgs.remember);
      const targetThreadId =
        anchor.activeThreadId && anchor.activeThreadId !== snap.activeThreadId
          ? anchor.activeThreadId
          : undefined;

      bridge.respondToApproval({
        requestId: pending.id,
        approved,
        note,
        remember,
        ...(targetThreadId ? {threadId: targetThreadId} : {}),
      });

      return {
        ok: true,
        summary: approved ? 'Approved' : 'Rejected',
      };
    }

    case 'answer_question': {
      const pending = anchor.pendingApproval;

      if (!pending || pending.kind !== 'question') {
        return {
          ok: false,
          summary: 'No pending question',
          detail: 'There is no question card waiting in this thread.',
        };
      }

      const skipped = Boolean(rawArgs.skip);
      const answers = Array.isArray(rawArgs.answers)
        ? rawArgs.answers
        : undefined;

      if (!skipped && (!answers || answers.length === 0)) {
        return {
          ok: false,
          summary: 'No answer provided',
          detail: 'Give an answer or say skip.',
        };
      }

      const targetThreadId =
        anchor.activeThreadId && anchor.activeThreadId !== snap.activeThreadId
          ? anchor.activeThreadId
          : undefined;

      bridge.answerQuestion({
        requestId: pending.id,
        answers,
        skipped,
        ...(targetThreadId ? {threadId: targetThreadId} : {}),
      });

      return {
        ok: true,
        summary: skipped ? 'Skipped question' : 'Answered question',
      };
    }

    case 'navigate_view': {
      const view = rawArgs.view as VoiceView;
      const rawSettingsTab =
        typeof rawArgs.settings_tab === 'string'
          ? rawArgs.settings_tab
          : undefined;

      const provider =
        typeof rawArgs.provider === 'string' && rawArgs.provider.trim()
          ? rawArgs.provider.trim()
          : undefined;

      const rawSection =
        typeof rawArgs.section === 'string' && rawArgs.section.trim()
          ? rawArgs.section.trim()
          : undefined;

      const settingsTab =
        resolveSettingsTab(rawSettingsTab) ??
        (view === 'settings' && provider ? 'models' : undefined);

      const availableTabs = snap.availableSettingsTabs;

      if (view === 'settings' && rawSettingsTab && !settingsTab) {
        const tabList = (
          availableTabs ??
          (Object.keys(SETTINGS_TAB_LABELS) as VoiceSettingsTab[])
        ).join(', ');

        return {
          ok: false,
          summary: `Unknown settings tab: ${rawSettingsTab}`,
          detail: `Available tabs: ${tabList}.`,
        };
      }

      const projectQuery =
        typeof rawArgs.project === 'string' ? rawArgs.project : undefined;

      const project = projectQuery
        ? findProject(snap.projects, projectQuery)
        : undefined;

      if (projectQuery && !project) {
        const available = snap.projects.map(p => p.name);

        return {
          ok: false,
          summary: `Project not found: ${projectQuery}`,
          detail: available.length
            ? `Available projects: ${available.join(', ')}`
            : undefined,
          data: {available},
        };
      }

      if (
        (view === 'board' || view === 'overview') &&
        !project &&
        !snap.activeWorkspaceId
      ) {
        return {
          ok: false,
          summary: `Cannot open ${VIEW_LABELS[view]}`,
          detail: 'No project is currently selected.',
        };
      }

      if (
        view === 'changes' &&
        snap.capabilities &&
        !snap.capabilities.canOpenChanges
      ) {
        return {
          ok: false,
          summary: 'No changes to review',
          detail: 'This thread has no uncommitted or branch changes yet.',
        };
      }

      if (
        view === 'conflicts' &&
        snap.capabilities &&
        snap.capabilities.canOpenConflicts === false
      ) {
        return {
          ok: false,
          summary: 'No merge conflicts',
          detail: 'There are no unresolved merge conflicts in this checkout.',
        };
      }

      if (
        view === 'todos' &&
        snap.capabilities &&
        !snap.capabilities.canOpenTodos
      ) {
        return {
          ok: false,
          summary: 'Tasks is disabled',
          detail: 'Enable Tasks under Settings → Feature flags to use it.',
        };
      }

      if (view === 'settings' && settingsTab) {
        if (availableTabs && !availableTabs.includes(settingsTab)) {
          const tabLabel = SETTINGS_TAB_LABELS[settingsTab] ?? settingsTab;
          const detail =
            settingsTab === 'mods'
              ? `Enable ${tabLabel} under Settings → Feature flags to use it.`
              : settingsTab === 'cloud'
                ? `${tabLabel} is currently disabled.`
                : `${tabLabel} is only available in the desktop app.`;

          return {
            ok: false,
            summary: `${tabLabel} settings unavailable`,
            detail,
            data: {availableTabs},
          };
        }

        if (
          settingsTab === 'mods' &&
          snap.capabilities?.canOpenMods === false
        ) {
          return {
            ok: false,
            summary: 'Mods is disabled',
            detail: 'Enable Mods under Settings → Feature flags to use it.',
          };
        }
      }

      const normRawTab = rawSettingsTab ? norm(rawSettingsTab) : '';
      const inferredSection =
        rawSection ??
        (view === 'settings' &&
        settingsTab === 'models' &&
        (normRawTab === 'voice' ||
          normRawTab === 'mic' ||
          normRawTab === 'microphone' ||
          normRawTab === 'speech')
          ? 'Voice control'
          : undefined);

      const navResult = await bridge.navigateView({
        view,
        settingsTab,
        provider,
        section: inferredSection,
        workspaceId: project?.id,
      });

      if (navResult) return navResult;

      const baseLabel = VIEW_LABELS[view] ?? view;
      const tabDisplay = settingsTab
        ? (SETTINGS_TAB_LABELS[settingsTab] ?? settingsTab)
        : undefined;

      const label =
        view === 'settings' && tabDisplay
          ? provider
            ? `Settings (${tabDisplay} · ${provider})`
            : inferredSection
              ? `Settings (${tabDisplay} · ${inferredSection})`
              : `Settings (${tabDisplay})`
          : project
            ? `${baseLabel} for ${project.name}`
            : baseLabel;

      return {ok: true, summary: `Opened ${label}`};
    }

    case 'control_ui': {
      const action = rawArgs.action as VoiceUiAction;
      const url = typeof rawArgs.url === 'string' ? rawArgs.url : undefined;
      const path =
        typeof rawArgs.path === 'string' ? rawArgs.path.trim() : undefined;

      const tab =
        typeof rawArgs.tab === 'string' ? rawArgs.tab.trim() : undefined;

      const panelTab =
        typeof rawArgs.panel_tab === 'string'
          ? (rawArgs.panel_tab as VoicePanelTab)
          : undefined;

      if (action === 'open_file' && !path) {
        return {
          ok: false,
          summary: 'Missing file name',
          detail: 'Tell me which file you want to open.',
        };
      }

      if (action === 'switch_tab') {
        if (!tab) {
          const open = (snap.openTabs ?? []).map(t => t.title);

          return {
            ok: false,
            summary: 'Missing tab name',
            detail: open.length
              ? `Open tabs: Chat, ${open.join(', ')}`
              : 'Only Chat is open right now.',
            data: {openTabs: ['Chat', ...open]},
          };
        }

        if (norm(tab) !== 'chat' && norm(tab) !== 'conversation') {
          const matched = findTab(snap.openTabs ?? [], tab);

          if (!matched) {
            const open = (snap.openTabs ?? []).map(t => t.title);

            return {
              ok: false,
              summary: `Tab not found: ${tab}`,
              detail: open.length
                ? `Open tabs: Chat, ${open.join(', ')}`
                : 'Only Chat is open right now.',
              data: {openTabs: ['Chat', ...open]},
            };
          }
        }
      }

      const res = await bridge.controlUi({action, url, path, tab, panelTab});
      if (res) return res;

      const labels: Record<VoiceUiAction, string> = {
        toggle_sidebar: snap.sidebarOpen ? 'Hid sidebar' : 'Showed sidebar',
        open_sidebar: 'Showed sidebar',
        close_sidebar: 'Hid sidebar',
        toggle_terminal: 'Toggled terminal',
        open_terminal: 'Opened terminal',
        open_browser: url ? `Opened ${url}` : 'Opened browser',
        next_tab: 'Switched to next tab',
        previous_tab: 'Switched to previous tab',
        switch_tab: tab ? `Switched to ${tab}` : 'Switched tab',
        close_tab: tab ? `Closed ${tab}` : 'Closed tab',
        split_right: 'Split pane right',
        split_down: 'Split pane down',
        focus_other_pane: 'Focused other pane',
        go_back: 'Went back',
        go_forward: 'Went forward',
        toggle_panel: snap.panelOpen
          ? 'Closed side panel'
          : 'Opened side panel',
        open_panel: 'Opened side panel',
        close_panel: 'Closed side panel',
        set_panel_tab: panelTab ? `Opened ${panelTab} panel` : 'Switched panel',
        dock_panel_right: 'Docked panel to right',
        dock_panel_bottom: 'Docked panel to bottom',
        open_file: path ? `Opened ${path}` : 'Opened file',
        create_file: 'Opened new file prompt',
        search_files: 'Opened file search',
        open_command_palette: 'Opened command palette',
        close_overlay: 'Closed overlay',
      };

      return {ok: true, summary: labels[action] ?? 'Updated UI'};
    }

    case 'open_bot': {
      const botQuery = typeof rawArgs.bot === 'string' ? rawArgs.bot : '';
      const message =
        typeof rawArgs.message === 'string' && rawArgs.message.trim()
          ? rawArgs.message.trim()
          : undefined;

      const bot = findBot(snap.bots, botQuery);

      if (!bot) {
        const available = snap.bots.map(b => b.name);

        return {
          ok: false,
          summary: `Bot not found: ${botQuery}`,
          detail: available.length
            ? `Available bots: ${available.join(', ')}`
            : 'You do not have any bots set up yet.',
          data: {available},
        };
      }

      await bridge.openBot(bot.id, message);

      return {
        ok: true,
        summary: message ? `Messaged ${bot.name}` : `Opened ${bot.name}`,
      };
    }

    case 'set_model': {
      const modelQuery =
        typeof rawArgs.model === 'string' ? rawArgs.model.trim() : undefined;

      const effort =
        typeof rawArgs.effort === 'string' ? rawArgs.effort.trim() : undefined;

      const subagentModelQuery =
        typeof rawArgs.subagent_model === 'string'
          ? rawArgs.subagent_model.trim()
          : undefined;

      const subagentEffortRaw =
        typeof rawArgs.subagent_effort === 'string'
          ? rawArgs.subagent_effort.trim()
          : undefined;

      let matchedModel: VoiceModelInfo | undefined;

      if (modelQuery) {
        matchedModel = findModel(snap.models, modelQuery);

        if (!matchedModel) {
          const available = snap.models.slice(0, 6).map(m => m.name);

          return {
            ok: false,
            summary: `Model not found: ${modelQuery}`,
            detail: available.length
              ? `Available models: ${available.join(', ')}`
              : 'No models are configured.',
            data: {available},
          };
        }
      }

      let subagentModelId: string | null | undefined;
      let subagentModelLabel: string | undefined;

      if (subagentModelQuery) {
        if (norm(subagentModelQuery) === 'default') {
          subagentModelId = null;
          subagentModelLabel = 'default';
        } else {
          const matchedSub = findModel(snap.models, subagentModelQuery);

          if (!matchedSub) {
            const available = snap.models.slice(0, 6).map(m => m.name);

            return {
              ok: false,
              summary: `Subagent model not found: ${subagentModelQuery}`,
              detail: available.length
                ? `Available models: ${available.join(', ')}`
                : undefined,
              data: {available},
            };
          }

          subagentModelId = matchedSub.id;
          subagentModelLabel = matchedSub.name;
        }
      }

      const subagentEffort =
        subagentEffortRaw !== undefined
          ? norm(subagentEffortRaw) === 'default'
            ? null
            : subagentEffortRaw
          : undefined;

      await bridge.setModel({
        modelId: matchedModel?.id,
        effort,
        subagentModelId,
        subagentEffort,
      });

      const parts: string[] = [];
      if (matchedModel) parts.push(matchedModel.name);
      if (effort) parts.push(`effort ${effort}`);
      if (subagentModelLabel) parts.push(`subagent ${subagentModelLabel}`);

      if (subagentEffort !== undefined) {
        parts.push(`subagent effort ${subagentEffort ?? 'default'}`);
      }

      return {
        ok: true,
        summary: parts.length ? `Set ${parts.join(', ')}` : 'Updated model',
      };
    }

    case 'update_settings': {
      if (!bridge.updateSettings) {
        return {
          ok: false,
          summary: 'Cannot update settings here',
          detail: 'Settings control is unavailable right now.',
        };
      }

      const policy =
        rawArgs.policy === 'read-only' ||
        rawArgs.policy === 'ask' ||
        rawArgs.policy === 'auto' ||
        rawArgs.policy === 'yolo'
          ? (rawArgs.policy as VoiceApprovalPolicy)
          : undefined;

      const network =
        rawArgs.network === 'off' ||
        rawArgs.network === 'git' ||
        rawArgs.network === 'full'
          ? (rawArgs.network as VoiceNetworkAccess)
          : undefined;

      const theme =
        rawArgs.theme === 'light' ||
        rawArgs.theme === 'dark' ||
        rawArgs.theme === 'system'
          ? (rawArgs.theme as VoiceThemePreference)
          : undefined;

      const rawVoiceMode = rawArgs.voice_input_mode ?? rawArgs.voiceInputMode;
      const voiceInputMode: VoiceInputModePreference | undefined =
        rawVoiceMode === 'live' || rawVoiceMode === 'vad'
          ? 'live'
          : rawVoiceMode === 'ptt' || rawVoiceMode === 'space'
            ? 'ptt'
            : undefined;

      const rawSpoken =
        rawArgs.voice_spoken_replies ?? rawArgs.voiceSpokenReplies;

      const voiceSpokenReplies =
        rawSpoken !== undefined ? parseBoolArg(rawSpoken) : undefined;

      const rawFlag = rawArgs.feature_flag ?? rawArgs.featureFlag;
      let featureFlag: {id: string; enabled: boolean} | undefined;

      if (
        rawFlag &&
        typeof rawFlag === 'object' &&
        !Array.isArray(rawFlag) &&
        typeof (rawFlag as {id?: unknown}).id === 'string' &&
        (rawFlag as {id: string}).id.trim()
      ) {
        featureFlag = {
          id: (rawFlag as {id: string}).id.trim(),
          enabled: parseBoolArg((rawFlag as {enabled?: unknown}).enabled),
        };
      }

      if (
        !policy &&
        !network &&
        !theme &&
        !voiceInputMode &&
        voiceSpokenReplies === undefined &&
        !featureFlag
      ) {
        return {
          ok: false,
          summary: 'No setting specified',
          detail:
            'Specify policy, network, theme, voiceInputMode, voiceSpokenReplies, or featureFlag.',
        };
      }

      const res = await bridge.updateSettings({
        policy,
        network,
        theme,
        voiceInputMode,
        voiceSpokenReplies,
        featureFlag,
      });

      if (res) return res;

      const parts: string[] = [];
      if (policy) parts.push(`policy to ${policy}`);
      if (network) parts.push(`network to ${network}`);
      if (theme) parts.push(`theme to ${theme}`);

      if (voiceInputMode) {
        parts.push(
          `voice mode to ${voiceInputMode === 'ptt' ? 'Push-to-Talk' : 'Live'}`,
        );
      }

      if (voiceSpokenReplies !== undefined) {
        parts.push(`spoken replies ${voiceSpokenReplies ? 'on' : 'off'}`);
      }

      if (featureFlag) {
        parts.push(`${featureFlag.id} ${featureFlag.enabled ? 'on' : 'off'}`);
      }

      return {ok: true, summary: `Set ${parts.join(', ')}`};
    }

    case 'run_app_script': {
      const code = typeof rawArgs.code === 'string' ? rawArgs.code : '';
      const title =
        typeof rawArgs.title === 'string' ? rawArgs.title : undefined;

      return runVoiceAppScript({
        title,
        code,
        bridge,
        executeTool: executeVoiceTool,
      });
    }

    case 'end_voice_session': {
      bridge.endVoiceSession();

      return {ok: true, summary: 'Voice control stopped'};
    }

    default:
      return {
        ok: false,
        summary: `Unknown tool: ${name}`,
        detail: 'That voice action is not recognized.',
      };
  }
}
