import type {ModRailHeaderAction} from '@n8n-werk/protocol/host-api/mods';
import type {Workspace} from '@n8n-werk/protocol/host-api/types';
import {
  BotIcon,
  ChartColumnIcon,
  MessagesSquareIcon,
  CloudIcon,
  FolderPlusIcon,
  GitBranchIcon,
  GitForkIcon,
  NotebookTextIcon,
} from 'lucide-react';
import {createElement, type ComponentProps, type ReactNode} from 'react';

import {BrainIcon, SettingsIcon} from '@/components/icons';
import {useFeatureFlag} from '@/features/feature-flags';
import {modIcon} from '@/features/mods';
import {SETTINGS_TABS, type SettingsTabId} from '@/features/settings';
import {useGroupPage} from '@/features/workspace-groups/state';
import {
  PROJECT_TABS,
  ProjectGlyph,
  type ProjectTabId,
  sourceDetail,
} from '@/features/workspaces';
import {host} from '@/lib/host';
import {showNotice} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {DevDataMenu} from './dev-data-menu';

/** Where you are. Sits in the window's top bar, after its navigation buttons. */
export function Titlebar({
  settingsTab,
  settingsPage,
  settingsSearching = false,
  onSettingsTab,
  projectTab,
  projectSettings,
  creatingProject = false,
  overview = false,
  board = false,
  project,
  place,
  tabs,
  showingUsage = false,
  todos,
  bots,
  threads = false,
  memory,
  scratchpad,
  modPage,
  hub,
  bot,
  onBotsOverview,
  onNewThread,
}: {
  /** A Bots page is open: the page under Bots, and the way back to a bot's conversation. */
  hub?: {
    page?: string;
    onSection: () => void;
    /** The bot the page belongs to, e.g. its settings: a step between Bots and the page, back to its chat. */
    bot?: {name: string; onOpen: () => void};
  } | null;
  /** The Bots overview page is open; the breadcrumb names it. */
  bots?: string | null;
  /** The Overview of every thread is open; the breadcrumb names it. */
  threads?: boolean;
  /** The open thread is a bot's conversation: the breadcrumb names Bots instead of the project. */
  bot?: boolean;
  /** Clicking Bots in a bot's breadcrumb returns to the Bots overview. */
  onBotsOverview?: () => void;
  /** The settings tab being shown, or null outside settings. */
  settingsTab: SettingsTabId | null;
  /** A page under the settings tab, such as a provider; the tab's crumb then leads back to it. */
  settingsPage?: string;
  /** Settings search is open; the breadcrumb shows Settings / Search instead of the underlying tab. */
  settingsSearching?: boolean;
  onSettingsTab?: (tab: SettingsTabId) => void;
  /** The project section being shown, or null outside project editing. */
  projectTab: ProjectTabId | null;
  /** The project being edited, if any. */
  projectSettings: Workspace | undefined;
  /** The new-project form is open; the breadcrumb names it instead of the thread. */
  creatingProject?: boolean;
  /** The project's Overview is open: the breadcrumb ends on it instead of a thread. */
  overview?: boolean;
  /** The project's Board is open: the breadcrumb ends on it instead of a thread. */
  board?: boolean;
  project: Workspace | undefined;
  /**
   * Where the thread works, for a git project: Local's branch, a worktree, or Cloud. Shown after the project name in
   * the same step, which then starts a new thread there. Absent for a project without git, so its path says nothing
   * about branches.
   */
  place?: {
    kind: 'branch' | 'worktree' | 'cloud';
    label: string;
    onNewThread: () => void;
  } | null;
  /** The thread's tabs, which end the breadcrumb after the project name. */
  tabs: ReactNode;
  /** The usage page is open; the breadcrumb names it instead of the thread. */
  showingUsage?: boolean;
  /** The Tasks page is open, at this view; the breadcrumb names it. */
  todos?: string | null;
  /** The Memory page is open, at this section; the breadcrumb names it. */
  memory?: string | null;
  /** The Scratchpad page is open, at this pad; the breadcrumb names it. */
  scratchpad?: string | null;
  /** A mod-contributed rail page is open; the breadcrumb names it. */
  modPage?: {
    modId: string;
    modName: string;
    title: string;
    icon?: string;
    headerActions?: ModRailHeaderAction[];
  } | null;
  /** The breadcrumb's project name opens a new thread in it. */
  onNewThread: () => void;
}) {
  const projectsOn = useFeatureFlag('projects');
  const rawGroupPage = useGroupPage(project?.id);
  const groupPage = projectsOn ? rawGroupPage : null;

  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5">
      {todos ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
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
            <BreadcrumbText>Tasks</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          <BreadcrumbCurrent>{todos}</BreadcrumbCurrent>
        </Breadcrumb>
      ) : bots ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <BotIcon size={14} />
            <BreadcrumbText>Bots</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          <BreadcrumbCurrent>{bots}</BreadcrumbCurrent>
        </Breadcrumb>
      ) : threads ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <MessagesSquareIcon size={14} />
            <BreadcrumbText>Threads</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          <BreadcrumbCurrent>Overview</BreadcrumbCurrent>
        </Breadcrumb>
      ) : memory ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <BrainIcon size={14} />
            <BreadcrumbText>Memory</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          <BreadcrumbCurrent>{memory}</BreadcrumbCurrent>
        </Breadcrumb>
      ) : scratchpad ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <NotebookTextIcon size={14} />
            <BreadcrumbText>Scratchpad</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          <BreadcrumbCurrent>{scratchpad}</BreadcrumbCurrent>
        </Breadcrumb>
      ) : modPage ? (
        <div className="flex items-center gap-2">
          <Breadcrumb>
            <span className={BREADCRUMB_ITEM}>
              {(() => {
                const Icon = modIcon(modPage.icon);

                return <Icon size={14} />;
              })()}
              <BreadcrumbCurrent>{modPage.title}</BreadcrumbCurrent>
            </span>
          </Breadcrumb>
          {modPage.headerActions?.length ? (
            <div className="no-drag flex items-center gap-1">
              {modPage.headerActions.map(action => {
                const actionIconEl = action.icon
                  ? createElement(modIcon(action.icon), {size: 12})
                  : null;

                return (
                  <button
                    key={action.id}
                    type="button"
                    title={action.detail ?? action.label}
                    onClick={() => {
                      void host
                        .modsRpc({
                          id: modPage.modId,
                          method: action.rpcMethod,
                          payload: action.rpcPayload,
                        })
                        .catch((err: unknown) => {
                          showNotice({
                            tone: 'error',
                            title: `${modPage.modName}: action failed`,
                            lines: [
                              err instanceof Error ? err.message : String(err),
                            ],
                          });
                        });
                    }}
                    className="flex h-6 items-center gap-1 rounded-md border border-hairline bg-surface px-2 text-xs text-ink/85 hover:bg-floor-hover hover:text-ink"
                  >
                    {actionIconEl}
                    <span>{action.label}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : hub ? (
        <Breadcrumb>
          {hub.page ? (
            <>
              <button
                type="button"
                className={cn(BREADCRUMB_ITEM, BREADCRUMB_LINK)}
                onClick={hub.onSection}
              >
                <BotIcon size={14} />
                <BreadcrumbText className="text-inherit">Bots</BreadcrumbText>
              </button>
              <BreadcrumbSeparator />
              {hub.bot && (
                <>
                  <button
                    type="button"
                    className={cn(BREADCRUMB_ITEM, BREADCRUMB_LINK)}
                    onClick={hub.bot.onOpen}
                  >
                    <BreadcrumbText className="text-inherit">
                      {hub.bot.name}
                    </BreadcrumbText>
                  </button>
                  <BreadcrumbSeparator />
                </>
              )}
              <BreadcrumbCurrent>{hub.page}</BreadcrumbCurrent>
            </>
          ) : (
            <span className={BREADCRUMB_ITEM}>
              <BotIcon size={14} />
              <BreadcrumbText className="text-ink">Bots</BreadcrumbText>
            </span>
          )}
        </Breadcrumb>
      ) : showingUsage ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <ChartColumnIcon size={14} />
            <BreadcrumbText className="text-ink">Usage</BreadcrumbText>
          </span>
        </Breadcrumb>
      ) : settingsTab ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <SettingsIcon size={14} />
            <BreadcrumbText>Settings</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          {settingsSearching ? (
            <BreadcrumbCurrent>Search</BreadcrumbCurrent>
          ) : settingsPage ? (
            <>
              <button
                type="button"
                className={cn(BREADCRUMB_ITEM, BREADCRUMB_LINK)}
                onClick={() => onSettingsTab?.(settingsTab)}
              >
                <BreadcrumbText className="text-inherit">
                  {SETTINGS_TABS.find(t => t.id === settingsTab)?.label}
                </BreadcrumbText>
              </button>
              <BreadcrumbSeparator />
              <BreadcrumbCurrent>{settingsPage}</BreadcrumbCurrent>
            </>
          ) : (
            <BreadcrumbCurrent>
              {SETTINGS_TABS.find(t => t.id === settingsTab)?.label}
            </BreadcrumbCurrent>
          )}
        </Breadcrumb>
      ) : projectTab ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <ProjectGlyph icon={projectSettings?.icon} size={14} />
            <BreadcrumbText>{projectSettings?.name}</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          <BreadcrumbCurrent>
            {PROJECT_TABS.find(t => t.id === projectTab)?.label}
          </BreadcrumbCurrent>
        </Breadcrumb>
      ) : creatingProject ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <FolderPlusIcon size={14} />
            <BreadcrumbText className="text-ink">New workspace</BreadcrumbText>
          </span>
        </Breadcrumb>
      ) : overview && project ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <ProjectGlyph icon={project.icon} size={14} />
            <BreadcrumbText>{project.name}</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          <BreadcrumbCurrent>
            {groupPage ? 'Projects' : 'Overview'}
          </BreadcrumbCurrent>
        </Breadcrumb>
      ) : board && project ? (
        <Breadcrumb>
          <span className={BREADCRUMB_ITEM}>
            <ProjectGlyph icon={project.icon} size={14} />
            <BreadcrumbText>{project.name}</BreadcrumbText>
          </span>
          <BreadcrumbSeparator />
          <BreadcrumbCurrent>Board</BreadcrumbCurrent>
        </Breadcrumb>
      ) : bot ? (
        <Breadcrumb>
          {onBotsOverview ? (
            <button
              type="button"
              className={cn(BREADCRUMB_ITEM, BREADCRUMB_LINK)}
              onClick={onBotsOverview}
            >
              <BotIcon size={14} />
              <BreadcrumbText className="text-inherit">Bots</BreadcrumbText>
            </button>
          ) : (
            <span className={BREADCRUMB_ITEM}>
              <BotIcon size={14} />
              <BreadcrumbText>Bots</BreadcrumbText>
            </span>
          )}
          <BreadcrumbSeparator />
          {/* A bot's conversation is titled with its name already, so the tabs say it once. */}
          {tabs}
        </Breadcrumb>
      ) : (
        project && (
          <Breadcrumb>
            {/* The project and where it works are one step: both start a new thread in the same place. */}
            <button
              type="button"
              className={cn(
                BREADCRUMB_ITEM,
                BREADCRUMB_LINK,
                'group/place',
                place && 'max-w-[360px] gap-2',
              )}
              onClick={place ? place.onNewThread : onNewThread}
              title={
                place
                  ? `New thread in ${project.name} on ${place.label}`
                  : project.sources.map(s => sourceDetail(s)).join('\n')
              }
            >
              <span className="inline-flex min-w-0 shrink-0 items-center gap-1.5">
                <ProjectGlyph icon={project.icon} size={14} />
                {/* Muted like the inactive tabs beside it, darkening on hover with them. */}
                <BreadcrumbText className="max-w-[160px] text-inherit">
                  {project.name}
                </BreadcrumbText>
              </span>
              {place && (
                // Quieter than the name: a compact mono chip that says where, not what.
                <span className="inline-flex h-5 max-w-[180px] min-w-0 items-center gap-1 rounded-(--radius-xs) border border-hairline-soft bg-surface-soft/60 px-1.5 font-mono text-[11.5px] font-normal text-muted-soft transition-colors duration-(--duration-fast) group-hover/place:border-hairline group-hover/place:text-muted-ink">
                  {place.kind === 'cloud' ? (
                    <CloudIcon size={11.5} />
                  ) : place.kind === 'worktree' ? (
                    <GitForkIcon size={11.5} />
                  ) : (
                    <GitBranchIcon size={11.5} />
                  )}
                  <span className="truncate">{place.label}</span>
                </span>
              )}
            </button>
            <BreadcrumbSeparator />
            {tabs}
          </Breadcrumb>
        )
      )}
      <div className="flex-1" />
      {import.meta.env.DEV && <DevDataMenu />}
    </div>
  );
}

function Breadcrumb({className, ...props}: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-0.5 type-small font-medium [&_svg]:shrink-0',
        className,
      )}
      {...props}
    />
  );
}

const BREADCRUMB_ITEM =
  'inline-flex h-7 max-w-[240px] min-w-0 items-center gap-1.5 rounded-(--radius-sm) px-2 text-muted-ink';

const BREADCRUMB_LINK =
  'cursor-pointer transition-[background-color,color] duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover hover:text-ink [-webkit-app-region:no-drag]';

function BreadcrumbText({className, ...props}: ComponentProps<'span'>) {
  return (
    <span
      dir="auto"
      className={cn('truncate text-body-strong', className)}
      {...props}
    />
  );
}

/** The page you're on: plain ink text, the last step of the path. */
function BreadcrumbCurrent({
  className,
  children,
  ...props
}: ComponentProps<'span'>) {
  return (
    <span className={cn(BREADCRUMB_ITEM, 'text-ink', className)} {...props}>
      <BreadcrumbText className="text-inherit">{children}</BreadcrumbText>
    </span>
  );
}

function BreadcrumbSeparator() {
  return (
    <span aria-hidden className="mx-0.5 shrink-0 text-muted-soft select-none">
      /
    </span>
  );
}
