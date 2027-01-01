import type {ThreadSummary} from '@n8n-werk/protocol/host-api/types';

import type {ShortcutId} from '../../../shared/shortcuts';

/**
 * What more than one part of the app can do: the command palette, shortcuts, Vim-style keys and voice. Each says in
 * one place whether it can run now and, if not, why, so no part works that out for itself.
 *
 * To add one: name it here (as its shortcut, if it has one), say why it can't run in `whyNot`, and give it what it
 * does in `app.tsx`.
 */
export type AppActionId = Extract<
  ShortcutId,
  | 'new-thread'
  | 'new-sub-thread'
  | 'archive-thread'
  | 'next-needy'
  | 'new-worktree'
  | 'manage-worktrees'
  | 'next-tab'
  | 'prev-tab'
  | 'toggle-terminal'
  | 'split-right'
  | 'split-down'
>;

/** What decides whether an action can run, as the app is right now. */
export interface AppActionFacts {
  /** Whether there's any workspace to start a thread in. */
  hasWorkspaces: boolean;
  /** Whether a workspace is open. */
  hasProject: boolean;
  /** Whether the open workspace is a git repository; undefined until that's known. */
  git: boolean | undefined;
  /** The open thread; undefined on a new thread's page, the Overview and the Board. */
  thread:
    | Pick<ThreadSummary, 'startedBy' | 'archivedAt' | 'privateTo'>
    | undefined;
  /** Whether the open thread is a bot's conversation. */
  inBotChat: boolean;
  /** Whether the open thread works in a bot's own folder, as its conversation does. */
  inBotWorkspace: boolean;
  /** Whether a page such as Settings is in front of the workspace. */
  covered: boolean;
  /** Whether the workspace shows its Overview or Board, which have no thread's tabs. */
  onOverview: boolean;
  /** Whether a thread other than the one in sight needs the user. */
  hasNeedyThread: boolean;
  canNewWorktree: boolean;
  canManageWorktrees: boolean;
  /** Whether terminals can open for this checkout, from here. */
  hasTerminals: boolean;
  /** Whether the thread's tabs are on screen. */
  showsTabs: boolean;
  tabCount: number;
  isMobile: boolean;
}

/** Why the action can't run now, as a sentence for the user; null when it can. */
export function whyNot(id: AppActionId, f: AppActionFacts): string | null {
  switch (id) {
    case 'new-thread':
      return f.hasWorkspaces ? null : 'Add a workspace first.';

    case 'new-sub-thread':
      if (f.inBotChat) return "Not in a bot's conversation.";
      if (!f.thread) return 'Open a thread first.';
      if (f.thread.archivedAt) return 'This thread is archived.';
      if (f.thread.startedBy) return 'This is already a sub-thread.';

      return f.thread.privateTo ? "This is a bot's own thread." : null;

    case 'archive-thread':
      if (f.inBotChat || f.inBotWorkspace)
        return "A bot's threads can't be archived.";
      if (!f.thread) return 'Open a thread first.';

      return f.thread.archivedAt ? 'This thread is archived.' : null;

    case 'next-needy':
      return f.hasNeedyThread ? null : 'No other thread needs you.';

    case 'new-worktree':
      return f.canNewWorktree ? null : whyNoWorktrees(f);

    case 'manage-worktrees':
      return f.canManageWorktrees ? null : whyNoWorktrees(f);

    case 'next-tab':
    case 'prev-tab':
      if (!f.hasProject) return 'Open a workspace first.';
      if (f.covered) return 'Go back to the workspace first.';
      if (f.onOverview) return 'Open a thread first.';

      return f.showsTabs && f.tabCount > 1 ? null : 'Only one tab is open.';

    case 'toggle-terminal':
      if (!f.hasProject) return 'Open a workspace first.';
      if (!f.hasTerminals) return "Terminals can't open here.";

      return f.onOverview ? 'Open a thread first.' : null;

    case 'split-right':
    case 'split-down':
      return f.showsTabs && !f.isMobile
        ? null
        : 'Open a thread on desktop to split panes.';
  }
}

/**
 * Both worktree dialogs belong to the workspace's threads in the sidebar. Settings and other pages show something else
 * there, as do a conversation's own pages, such as Context, and the narrow layout has no such sidebar.
 */
function whyNoWorktrees(f: AppActionFacts): string {
  if (f.inBotWorkspace) return "Not in a bot's workspace.";
  if (!f.hasProject) return 'Open a workspace first.';
  if (f.git === false) return "This workspace isn't a git repository.";

  if (f.isMobile) return 'Worktrees need a wider window.';

  return f.covered
    ? 'Go back to the workspace first.'
    : 'Not available from this page.';
}

interface AppAction {
  /** Why it can't run now, for the user; null when it can. Worked out when asked, as what it depends on moves on. */
  unavailable(): string | null;
  /** Does it, or nothing while it's unavailable. False when it didn't go ahead. */
  run(): boolean;
}

export type AppActions = Readonly<Record<AppActionId, AppAction>>;

/** The actions, from what they depend on and what each one does; one that returns false didn't go ahead after all. */
export function appActions(
  facts: () => AppActionFacts,
  runs: Readonly<Record<AppActionId, () => unknown>>,
): AppActions {
  const entries = (Object.keys(runs) as AppActionId[]).map(id => {
    const unavailable = () => whyNot(id, facts());

    const run = () => unavailable() === null && runs[id]() !== false;

    return [id, {unavailable, run}] as const;
  });

  return Object.fromEntries(entries) as Record<AppActionId, AppAction>;
}
