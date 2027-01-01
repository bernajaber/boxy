import type {
  ModCommandContribution,
  ModPanelContribution,
  ModRailContribution,
  ModRenderContext,
} from '@n8n-werk/protocol/host-api/mods';
import type {
  AppSettings,
  ThreadSummary,
} from '@n8n-werk/protocol/host-api/types';
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  BotIcon,
  BrainIcon,
  BugIcon,
  CpuIcon,
  FileDiffIcon,
  FileInputIcon,
  FolderGit2Icon,
  FolderIcon,
  GitBranchPlusIcon,
  LifeBuoyIcon,
  LightbulbIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  MicIcon,
  NotebookTextIcon,
  PanelBottomIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PlugIcon,
  PlusIcon,
  SettingsIcon,
  TerminalIcon,
} from 'lucide-react';

import {modIcon, runModAction} from '@/features/mods';
import {
  SETTINGS_TABS,
  type SettingsTabId,
} from '@/features/settings/settings-tabs';
import {shownTabs} from '@/features/settings/shown-tabs';
import {ThreadStatusMark} from '@/features/sidebar/thread-row';
import {local} from '@/lib/host';
import {capitalize} from '@/lib/model-format';
import {shortcutHint} from '@/lib/shortcuts';

import type {PaletteCommand} from './command-palette';
import {explorerCommands, type ProjectFiles} from './explorer-commands';

/** What a thread needs, so typing "waiting" or "running" finds it; empty once it's settled and read. */
function statusWords(t: ThreadSummary) {
  if (t.status === 'waiting') return 'waiting';
  if (t.status === 'running') return 'running working';
  if (t.failed) return 'failed error';
  if (t.interrupted) return 'interrupted';
  if (t.unread) return 'unread';

  return '';
}

/**
 * A thread's row icon: its status mark, as the Threads tab shows it, when it's working or needs you, so the one waiting
 * on you stands out from the finished ones; the plain thread icon otherwise. The mark sits in an icon-sized box, so
 * titles line up whichever a row has.
 */
const threadIcon = (t: ThreadSummary) =>
  statusWords(t) ? (
    <span className="flex size-3.5 shrink-0 items-center justify-center">
      <ThreadStatusMark thread={t} />
    </span>
  ) : (
    <MessageSquareIcon />
  );

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h`;

  return `${Math.round(m / 60 / 24)}d`;
};

/** The palette row that lists every thread, which Cmd+E (Ctrl+E elsewhere) opens straight onto. */
export const THREADS_PAGE = 'threads';

const THREADS_KEY = shortcutHint('switch-thread');
const NEW_THREAD_KEY = shortcutHint('new-thread');
const NEW_SUB_THREAD_KEY = shortcutHint('new-sub-thread');
const ARCHIVE_THREAD_KEY = shortcutHint('archive-thread');
const PREV_TAB_KEY = shortcutHint('prev-tab');
const NEXT_TAB_KEY = shortcutHint('next-tab');

export const SETTINGS_KEY = shortcutHint('settings');

/** Threads listed under each project before the rest fold into a "more" row. */
const THREADS_PER_PROJECT = 4;

type ModelInfo = AppSettings['models'][number];

export interface AppCommandsInput {
  settings: AppSettings | null | undefined;
  /** Settings tabs currently available in Settings (including signed-in Account & Cloud access). */
  availableSettingsTabs?: readonly (typeof SETTINGS_TABS)[number][];
  modelId: string | null | undefined;
  /** The effort the open thread runs at when it has its own, in place of its model's. */
  threadEffort?: string | null;
  /** The open thread's own subagent model, if it has one. */
  threadSubagentModelId?: string | null;
  /** The open thread's own subagent effort, if it has one. */
  threadSubagentEffort?: string | null;
  threads: ThreadSummary[];
  currentThreadId: string | null;
  projectName: (workspaceId: string) => string | undefined;
  /** Which checkout a thread works in, e.g. a worktree's name; undefined when there's only one to tell apart. */
  placeName?: (thread: ThreadSummary) => string | undefined;
  /** Every project, for the switcher. */
  projects?: {id: string; name: string}[];
  currentProjectId?: string | null;
  /** Opens a new thread in another project. */
  switchProject?: (workspaceId: string) => void;
  /** Set when a local thread is open: the file rows show then. */
  files?: ProjectFiles;
  /** Set when the open thread has changes to show. */
  openChanges?: () => void;
  /** Set when a terminal can open here. */
  toggleTerminal?: () => void;
  /** Mod-contributed Command Palette commands, panels, and rail pages. */
  modCommands?: readonly ModCommandContribution[];
  modPanels?: readonly ModPanelContribution[];
  modRailPages?: readonly ModRailContribution[];
  modContext?: ModRenderContext;
  openModPanel?: (modId: string, panelId: string) => void;
  openModRail?: (modId: string, pageId: string) => void;
  /** Set when the open thread has more than one tab to step between. */
  cycleTab?: (step: 1 | -1) => void;
  newThread?: () => void;
  newSubThread?: () => void;
  archiveThread?: () => void;
  /** Set when a thread other than the one in sight needs the user. */
  nextNeedy?: () => void;
  /** Set when the open project is a git repository: picks or names a branch for a new worktree. */
  newWorktree?: () => void;
  /** Set when the open project has git or worktrees: opens the worktree manager. */
  manageWorktrees?: () => void;
  openThread: (id: string) => void;
  toggleSidebar: () => void;
  /** Where the right-hand panel sits; absent when the page has no panel to move. */
  panelDock?: 'right' | 'bottom';
  /** Moves the panel to the page's right or bottom. */
  setPanelDock?: (dock: 'right' | 'bottom') => void;
  /** Absent while the Tasks feature flag is off. */
  openTodos?: () => void;
  openMemory: () => void;
  openScratchpad: () => void;
  /** Absent while the Bots feature flag is off. */
  openBots?: () => void;
  openSettings: (tab?: SettingsTabId) => void;
  selectModel: (id: string) => void;
  setEffort: (modelId: string, effort: string) => void;
  /** Set when a thread is open: null goes back to the app's subagent model. */
  setSubagentModel?: (modelId: string | null) => void;
  /** Set when a thread is open: null goes back to the subagent model's own effort. */
  setSubagentEffort?: (effort: string | null) => void;
  /** Opens the in-app bug report dialog. */
  reportBug?: () => void;
  /** Opens the in-app feature idea dialog. */
  suggestIdea?: () => void;
  /** Set when the open thread can be saved to a file as a problem report. */
  reportProblem?: () => void;
  /** Set when threads can be imported from a file here. */
  importThread?: () => void;
  /** Whether realtime voice control is active. */
  voiceActive?: boolean;
  /** Toggles realtime voice control. */
  toggleVoice?: () => void;
}

/** A row that lists a model's reasoning efforts; none when the model has no levels. */
function effortCommand(
  id: string,
  label: string,
  model: ModelInfo | undefined,
  setEffort: (modelId: string, effort: string) => void,
  /** The level in use when it isn't the model's own, e.g. the thread's. */
  own?: string | null,
): PaletteCommand[] {
  const levels = model?.reasoning?.levels ?? [];
  if (!model || !levels.length) return [];
  const current = own && levels.includes(own) ? own : model.effort;

  return [
    {
      id,
      group: 'Thread',
      label,
      icon: <BrainIcon />,
      keywords: 'thinking',
      meta: capitalize(current ?? ''),
      placeholder: 'Pick an effort…',
      items: () =>
        levels.map(l => ({
          id: l,
          group: 'Effort',
          label: capitalize(l),
          meta: l === current ? 'Current' : undefined,
          back: true,
          run: () => setEffort(model.id, l),
        })),
    },
  ];
}

/** Formats a single thread as a top-level search command in the palette (used for both local and host-side search). */
export function threadSearchCommand(
  t: ThreadSummary,
  opts: {
    projectName(id: string): string | undefined;
    placeName?(thread: ThreadSummary): string | undefined;
    openThread(id: string): void;
  },
): PaletteCommand {
  const project = opts.projectName(t.workspaceId) ?? 'Threads';
  const place = opts.placeName?.(t);
  const age = ago(t.updatedAt);
  const where = [project, place].filter(Boolean).join(' / ');

  return {
    id: `find-thread:${t.id}`,
    group: project,
    label: t.title || 'Untitled thread',
    keywords: [where, statusWords(t)].filter(Boolean).join(' '),
    icon: threadIcon(t),
    meta: [place, age].filter(Boolean).join(' · '),
    searchMeta: [where, age].filter(Boolean).join(' · '),
    searchOnly: true,
    run: () => opts.openThread(t.id),
  };
}

/** Everything the Cmd+K palette offers, given what's open now. */
export function appCommands(a: AppCommandsInput): PaletteCommand[] {
  const model = a.settings?.models.find(m => m.id === a.modelId);
  const actions: PaletteCommand[] = [];
  // Each project, found from the top level once something is typed (it's also under "Switch project").
  const projects: PaletteCommand[] = [];

  if (a.toggleVoice)
    actions.push({
      id: 'voice-control',
      group: 'Actions',
      label: a.voiceActive ? 'Stop voice control' : 'Start voice control',
      icon: <MicIcon />,
      keywords: 'voice mic microphone speak realtime audio talk',
      meta: shortcutHint('voice-global'),
      run: a.toggleVoice,
    });

  if (a.newThread)
    actions.push({
      id: 'new',
      group: 'Actions',
      label: 'New thread',
      icon: <PlusIcon />,
      meta: NEW_THREAD_KEY,
      run: a.newThread,
    });

  if (a.newSubThread)
    actions.push({
      id: 'new-sub-thread',
      group: 'Actions',
      label: 'New sub-thread',
      icon: <PlusIcon />,
      keywords: 'subthread child branch',
      meta: NEW_SUB_THREAD_KEY,
      run: a.newSubThread,
    });

  if (a.archiveThread)
    actions.push({
      id: 'archive-thread',
      group: 'Actions',
      label: 'Archive thread',
      icon: <ArchiveIcon />,
      keywords: 'close hide done',
      meta: ARCHIVE_THREAD_KEY,
      run: a.archiveThread,
    });

  if (a.nextNeedy)
    actions.push({
      id: 'next-needy',
      group: 'Actions',
      label: 'Next unread thread',
      icon: <ArrowRightIcon />,
      keywords: 'jump waiting failed attention chime sound',
      meta: shortcutHint('next-needy'),
      run: a.nextNeedy,
    });

  if (a.newWorktree)
    actions.push({
      id: 'worktree',
      group: 'Actions',
      label: 'New worktree…',
      icon: <GitBranchPlusIcon />,
      keywords: 'git branch checkout',
      meta: shortcutHint('new-worktree'),
      run: a.newWorktree,
    });

  if (a.manageWorktrees)
    actions.push({
      id: 'manage-worktrees',
      group: 'Actions',
      label: 'Manage worktrees…',
      icon: <FolderGit2Icon />,
      keywords: 'git branch checkout outside import delete clean',
      meta: shortcutHint('manage-worktrees'),
      run: a.manageWorktrees,
    });

  if (a.switchProject && (a.projects?.length ?? 0) > 1) {
    const current = a.projects!.find(p => p.id === a.currentProjectId);
    actions.push({
      id: 'project',
      group: 'Actions',
      label: 'Switch workspace',
      icon: <FolderIcon />,
      keywords: 'workspace project open change',
      meta: current?.name,
      placeholder: 'Pick a workspace…',
      items: () =>
        a.projects!.map((p, i) => ({
          id: p.id,
          group: 'Workspace',
          label: p.name,
          icon: <FolderIcon />,
          meta:
            p.id === current?.id
              ? 'Current'
              : i < 9
                ? shortcutHint('pick-workspace', String(i + 1))
                : undefined,
          back: true,
          run: () => {
            if (p.id !== current?.id) a.switchProject!(p.id);
          },
        })),
    });

    for (const [i, p] of a.projects!.entries())
      projects.push({
        id: `project:${p.id}`,
        group: 'Workspaces',
        label: p.name,
        icon: <FolderIcon />,
        keywords: 'workspace project',
        meta:
          p.id === current?.id
            ? 'Current workspace'
            : i < 9
              ? shortcutHint('pick-workspace', String(i + 1))
              : 'Workspace',
        searchOnly: true,
        run: () => {
          if (p.id !== current?.id) a.switchProject!(p.id);
        },
      });
  }

  // The open thread's model and subagents: their own group, apart from app-wide actions.
  const thread: PaletteCommand[] = [];

  if (a.settings?.models.length)
    thread.push({
      id: 'model',
      group: 'Thread',
      label: 'Change model',
      icon: <CpuIcon />,
      meta: model?.name,
      placeholder: 'Pick a model…',
      items: () =>
        a.settings!.models.map(m => ({
          id: m.id,
          group: 'Model',
          label: m.name,
          keywords: m.providerName,
          meta: m.id === model?.id ? 'Current' : m.providerName,
          back: true,
          run: () => a.selectModel(m.id),
        })),
    });
  thread.push(
    ...effortCommand(
      'effort',
      'Change reasoning effort',
      model,
      a.setEffort,
      a.threadEffort,
    ),
  );

  if (a.setSubagentModel && a.settings?.models.length) {
    const own = a.settings.models.find(m => m.id === a.threadSubagentModelId);
    const app = a.settings.models.find(
      m => m.id === a.settings!.subagentModelId,
    );

    const fallback = app?.name ?? "Thread's model";

    thread.push({
      id: 'subagent',
      group: 'Thread',
      label: 'Change subagent model',
      icon: <BotIcon />,
      keywords: 'agents delegate',
      meta: own?.name ?? fallback,
      placeholder: 'Pick a subagent model…',
      items: () => [
        {
          id: 'default',
          group: 'Subagent model',
          label: 'App default',
          keywords: fallback,
          meta: own ? fallback : 'Current',
          back: true,
          run: () => a.setSubagentModel!(null),
        },
        ...a.settings!.models.map(m => ({
          id: m.id,
          group: 'Subagent model',
          label: m.name,
          keywords: m.providerName,
          meta: m.id === own?.id ? 'Current' : m.providerName,
          back: true,
          run: () => a.setSubagentModel!(m.id),
        })),
      ],
    });
  }

  // The thread's own effort for its subagents, on the model they run on: the thread's pick, else the app's, else the
  // thread's own model. Only that model's levels are offered; a pick it doesn't offer runs at its own effort.
  if (a.setSubagentEffort && a.settings?.models.length) {
    const runsOn =
      a.settings.models.find(m => m.id === a.threadSubagentModelId) ??
      a.settings.models.find(m => m.id === a.settings!.subagentModelId) ??
      model;

    const levels = runsOn?.reasoning?.levels ?? [];
    const own = levels.find(l => l === a.threadSubagentEffort);
    const modelEffort = capitalize(runsOn?.effort ?? '');

    if (runsOn && levels.length)
      thread.push({
        id: 'subagent-effort',
        group: 'Thread',
        label: 'Change subagent reasoning effort',
        icon: <BrainIcon />,
        keywords: 'thinking agents delegate',
        meta: own ? capitalize(own) : modelEffort,
        placeholder: 'Pick an effort…',
        items: () => [
          {
            id: 'default',
            group: 'Subagent effort',
            label: `${runsOn.name} default`,
            keywords: modelEffort,
            meta: own ? modelEffort : 'Current',
            back: true,
            run: () => a.setSubagentEffort!(null),
          },
          ...levels.map(l => ({
            id: l,
            group: 'Subagent effort',
            label: capitalize(l),
            meta: l === own ? 'Current' : undefined,
            back: true,
            run: () => a.setSubagentEffort!(l),
          })),
        ],
      });
  }

  if (a.cycleTab) {
    const cycle = a.cycleTab;
    actions.push(
      {
        id: 'next-tab',
        group: 'Actions',
        label: 'Next tab',
        icon: <ArrowRightIcon />,
        keywords: 'switch tab strip page chat cycle',
        meta: NEXT_TAB_KEY,
        run: () => cycle(1),
      },
      {
        id: 'prev-tab',
        group: 'Actions',
        label: 'Previous tab',
        icon: <ArrowLeftIcon />,
        keywords: 'switch tab strip page chat cycle',
        meta: PREV_TAB_KEY,
        run: () => cycle(-1),
      },
    );
  }

  if (a.toggleTerminal)
    actions.push({
      id: 'terminal',
      group: 'Actions',
      label: 'Toggle terminal',
      icon: <TerminalIcon />,
      meta: shortcutHint('toggle-terminal'),
      run: a.toggleTerminal,
    });

  if (a.reportBug)
    actions.push({
      id: 'report-bug',
      group: 'Actions',
      label: 'Report a bug…',
      keywords: 'feedback issue broken crash problem',
      icon: <BugIcon />,
      run: a.reportBug,
    });

  if (a.suggestIdea)
    actions.push({
      id: 'suggest-idea',
      group: 'Actions',
      label: 'Suggest an idea…',
      keywords: 'feedback feature request enhancement improvement',
      icon: <LightbulbIcon />,
      run: a.suggestIdea,
    });

  if (a.reportProblem)
    actions.push({
      id: 'report',
      group: 'Actions',
      label: 'Report a problem…',
      keywords: 'bug issue debug export share save file',
      icon: <LifeBuoyIcon />,
      run: a.reportProblem,
    });

  if (a.importThread)
    actions.push({
      id: 'import',
      group: 'Actions',
      label: 'Import thread…',
      keywords: 'open file loopthread',
      icon: <FileInputIcon />,
      run: a.importThread,
    });

  for (const cmd of a.modCommands ?? []) {
    const Icon = modIcon(cmd.icon);
    actions.push({
      id: `mod-cmd:${cmd.modId}:${cmd.id}`,
      group: cmd.group ?? 'Mods',
      label: cmd.title,
      meta: cmd.subtitle ?? cmd.modName,
      keywords: `mod ${cmd.modName} ${cmd.subtitle ?? ''}`,
      icon: <Icon />,
      run: () =>
        void runModAction(
          {modId: cmd.modId, modName: cmd.modName, label: cmd.title},
          {kind: 'command', itemId: cmd.id, context: a.modContext},
        ),
    });
  }

  for (const panel of a.modPanels ?? []) {
    if (!a.openModPanel) continue;
    const Icon = modIcon(panel.icon);
    const open = a.openModPanel;
    actions.push({
      id: `mod-panel:${panel.modId}:${panel.id}`,
      group: 'Mods',
      label: `Open ${panel.title} panel`,
      meta: panel.modName,
      keywords: `mod panel sidebar ${panel.modName} ${panel.title}`,
      icon: <Icon />,
      run: () => open(panel.modId, panel.id),
    });
  }

  for (const page of a.modRailPages ?? []) {
    if (!a.openModRail) continue;
    const Icon = modIcon(page.icon);
    const open = a.openModRail;
    actions.push({
      id: `mod-rail:${page.modId}:${page.id}`,
      group: 'Mods',
      label: `Open ${page.title}`,
      meta: page.modName,
      keywords: `mod page rail ${page.modName} ${page.title}`,
      icon: <Icon />,
      run: () => open(page.modId, page.id),
    });
  }

  actions.push({
    id: 'sidebar',
    group: 'Actions',
    label: 'Toggle sidebar',
    icon: <PanelLeftIcon />,
    meta: shortcutHint('toggle-sidebar'),
    run: a.toggleSidebar,
  });

  const {panelDock, setPanelDock} = a;

  if (panelDock && setPanelDock) {
    const to = panelDock === 'bottom' ? 'right' : 'bottom';
    actions.push({
      id: 'panel-dock',
      group: 'Actions',
      label: to === 'bottom' ? 'Move panel to bottom' : 'Move panel to right',
      icon: to === 'bottom' ? <PanelBottomIcon /> : <PanelRightIcon />,
      keywords: 'dock layout vertical monitor side panel files changes',
      run: () => setPanelDock(to),
    });
  }

  // Threads under their project: the open project first, then the others by their newest thread. A bot's own threads
  // are opened from its conversation.
  const open = a.threads.filter(
    t => !t.archivedAt && !t.privateTo && t.id !== a.currentThreadId,
  );

  const newest = new Map<string, number>();

  for (const t of open)
    newest.set(
      t.workspaceId,
      Math.max(newest.get(t.workspaceId) ?? 0, t.updatedAt),
    );

  const rank = (id: string) =>
    id === a.currentProjectId ? Infinity : (newest.get(id) ?? 0);

  const sorted = open.sort(
    (x, y) =>
      rank(y.workspaceId) - rank(x.workspaceId) ||
      (x.workspaceId < y.workspaceId
        ? -1
        : x.workspaceId > y.workspaceId
          ? 1
          : 0) ||
      y.updatedAt - x.updatedAt,
  );

  const byProject = new Map<string, PaletteCommand[]>();

  for (const t of sorted) {
    const project = a.projectName(t.workspaceId) ?? 'Threads';
    // Where it works, so two threads with the same title in different worktrees can be told apart. The project is
    // the group's heading, so only a search, which drops the headings, needs it on the row.
    const place = a.placeName?.(t);
    const age = ago(t.updatedAt);
    const where = [project, place].filter(Boolean).join(' / ');
    const rows = byProject.get(t.workspaceId) ?? [];
    byProject.set(t.workspaceId, rows);
    rows.push({
      id: `thread:${t.id}`,
      group: project,
      label: t.title || 'Untitled thread',
      keywords: [where, statusWords(t)].filter(Boolean).join(' '),
      icon: threadIcon(t),
      meta: [place, age].filter(Boolean).join(' · '),
      searchMeta: [where, age].filter(Boolean).join(' · '),
      run: () => a.openThread(t.id),
    });
  }

  // A few of each project, so every project shows without scrolling past the open one; the rest are found by typing,
  // or in the project's own list from its last row.
  const threads: PaletteCommand[] = [];

  for (const [workspaceId, rows] of byProject) {
    threads.push(
      ...rows.map((r, i) =>
        i < THREADS_PER_PROJECT ? r : {...r, searchOnly: true},
      ),
    );

    const project = rows[0]?.group;

    if (project && rows.length > THREADS_PER_PROJECT)
      threads.push({
        id: `threads:${workspaceId}`,
        group: project,
        label: `${rows.length - THREADS_PER_PROJECT} more in ${project}…`,
        icon: <MessagesSquareIcon />,
        placeholder: `Search threads in ${project}…`,
        items: () => rows,
      });
  }

  // Each thread, also found from the top level once something is typed, without opening "Threads…" first.
  const threadMatches = [...byProject.values()]
    .flat()
    .map((t): PaletteCommand => ({
      ...t,
      id: `find-${t.id}`,
      searchOnly: true,
    }));

  const pages: PaletteCommand[] = [
    {
      id: THREADS_PAGE,
      group: 'Go to',
      label: 'Threads…',
      icon: <MessagesSquareIcon />,
      keywords: 'recent history conversations switch',
      meta: THREADS_KEY,
      placeholder: 'Search threads…',
      items: () => threads,
    },
    ...(a.openChanges
      ? [
          {
            id: 'changes',
            group: 'Go to',
            label: 'Changes',
            icon: <FileDiffIcon />,
            run: a.openChanges,
          },
        ]
      : []),
    ...(a.openBots
      ? [
          {
            id: 'bots',
            group: 'Go to',
            label: 'Bots',
            icon: <BotIcon />,
            run: a.openBots,
          },
        ]
      : []),
    ...(a.openTodos
      ? [
          {
            id: 'todos',
            group: 'Go to',
            label: 'Tasks',
            keywords: 'todos checklist linear plain todoist reminders',
            icon: (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <circle
                  cx="8"
                  cy="8"
                  r="5.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <path
                  d="M5.75 8.15L7.3 9.7L10.4 6.4"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ),
            run: a.openTodos,
          },
        ]
      : []),
    {
      id: 'memory',
      group: 'Go to',
      label: 'Memory',
      icon: <BrainIcon />,
      run: a.openMemory,
    },
    {
      id: 'scratchpad',
      group: 'Go to',
      label: 'Scratchpad',
      icon: <NotebookTextIcon />,
      keywords: 'ledger status audit notes pads',
      run: a.openScratchpad,
    },
    {
      id: 'mcp',
      group: 'Go to',
      label: 'MCP servers',
      icon: <PlugIcon />,
      keywords: 'settings',
      run: () => a.openSettings('mcp'),
    },
    {
      id: 'settings',
      group: 'Go to',
      label: 'Settings',
      icon: <SettingsIcon />,
      meta: SETTINGS_KEY,
      run: () => a.openSettings(),
    },
  ];

  // Each settings tab, found by what someone wants to change ("slack", "dark mode", "api key") once they type.
  // A tab behind a feature flag that's off isn't offered unless it is in the caller's available tabs list.
  const flags = a.settings?.featureFlags;
  const visibleSettingsTabs =
    a.availableSettingsTabs ??
    shownTabs(SETTINGS_TABS, id => flags?.[id] ?? false, Boolean(local()));

  const settingsTabs = visibleSettingsTabs.map((tab): PaletteCommand => ({
    id: `settings:${tab.id}`,
    group: 'Settings',
    label: tab.label,
    icon: <tab.icon />,
    keywords: `settings ${tab.keywords}`,
    meta: 'Settings',
    searchOnly: true,
    wholeWords: true,
    run: () => a.openSettings(tab.id),
  }));

  return [
    ...(a.files ? explorerCommands(a.files) : []),
    ...actions,
    ...thread,
    ...pages,
    ...projects,
    ...settingsTabs,
    ...threadMatches,
  ];
}
