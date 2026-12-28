import type {BotInput} from '@n8n-werk/protocol/host-api/bots';
import {
  BotIcon,
  BugIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GitBranchIcon,
  InboxIcon,
  Loader2Icon,
  SparklesIcon,
  TerminalIcon,
} from 'lucide-react';
import {type ReactNode, useState} from 'react';

import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {ImportPanel} from '@/features/onboarding/import-panel';
import type {FinishedImport} from '@/features/onboarding/import-step';
import {
  useWslDistros,
  type WslDistroOption,
} from '@/features/workspaces/sources';
import {sortWslDistros} from '@/features/workspaces/wsl-picker-pure';
import {host, local, serverFolders} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {moveTabFocus} from '@/lib/tab-keys';
import {cn} from '@/lib/utils';

type TabId = 'workspace' | 'import' | 'bot';

interface BotStarter {
  id: string;
  name: string;
  detail: string;
  icon: typeof BugIcon;
  draft: BotInput;
}

const BOT_STARTERS: BotStarter[] = [
  {
    id: 'bug-monitor',
    name: 'Bug monitor',
    detail: 'Watch error spikes & Slack bug reports, then draft Linear tickets',
    icon: BugIcon,
    draft: {
      name: 'Bug monitor',
      job: 'You watch PostHog error spikes and Slack bug reports for regressions. Group duplicates, summarize likely impact and repro steps, and ask before filing or escalating Linear tickets.',
      face: 'citrus',
      shape: 'orb',
      mcpServers: ['posthog', 'linear', 'slack'],
      policy: 'ask',
      routines: [
        {
          prompt:
            'Check for new error spikes or bug reports from the last hour. Group duplicates and flag any regressions that need a Linear ticket.',
          schedule: {kind: 'hourly', minute: 0},
          enabled: true,
        },
      ],
    },
  },
  {
    id: 'feedback-triage',
    name: 'Feedback triage',
    detail: 'Pull user feedback from Slack & email and link themes to Linear',
    icon: InboxIcon,
    draft: {
      name: 'Feedback triage',
      job: 'You collect product feedback from Slack channels and Gmail threads. Group recurring themes, link them to existing Linear issues or draft new ones, and ask before posting updates.',
      face: 'lagoon',
      shape: 'cushion',
      mcpServers: ['slack', 'gmail', 'linear'],
      policy: 'ask',
      routines: [
        {
          prompt:
            'Review new customer feedback in Slack and Gmail from the last day. Group recurring themes and map them to Linear issues.',
          schedule: {kind: 'weekdays', time: '09:00'},
          enabled: true,
        },
      ],
    },
  },
  {
    id: 'pr',
    name: 'PR watcher',
    detail: 'Review new pull requests and summarize CI failures',
    icon: GitBranchIcon,
    draft: {
      name: 'PR watcher',
      job: 'You keep an eye on open pull requests and CI checks. When something fails or waits on review, summarize the root cause and link directly to the PR.',
      face: 'iris',
      shape: 'drop',
      mcpServers: ['linear', 'slack'],
      policy: 'auto',
      routines: [
        {
          prompt:
            'Check open PRs waiting for review or failing CI and post a short status summary.',
          schedule: {kind: 'weekdays', time: '10:00'},
          enabled: true,
        },
      ],
    },
  },
];

function TopLuminance() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-0 h-[340px]"
      style={{
        background:
          'radial-gradient(50% 60% at 50% 0%, rgba(255,255,255,0.05) 0%, rgba(255,255,255,0) 100%)',
      }}
    />
  );
}

function WorkspacePanel({
  isLocal,
  busy,
  onOpenFolder,
  wslDistros,
}: {
  isLocal: boolean;
  busy: boolean;
  onOpenFolder: (defaultPath?: string) => void;
  wslDistros: readonly WslDistroOption[];
}) {
  const sortedWsl = sortWslDistros(wslDistros);

  let ctaLabel = isLocal ? 'Choose folder…' : 'New workspace';
  if (busy) ctaLabel = 'Opening workspace…';

  return (
    <div className="flex flex-1 flex-col items-center justify-center text-center">
      <div className="flex size-12 items-center justify-center rounded-xl border border-hairline-soft bg-surface text-ink">
        <FolderPlusIcon className="size-5" />
      </div>
      <div className="mt-4 text-[15px] font-medium text-ink">
        {isLocal ? 'Open a local folder' : 'Create a workspace'}
      </div>
      <p className="mt-1 max-w-[330px] text-[13px] text-muted-soft">
        {isLocal
          ? 'Boxy reads and edits only inside the folders you add. Pick a folder to start your first thread right away.'
          : serverFolders()
            ? 'Add folders on the server, or git repositories. Boxy reads and changes files only inside them.'
            : 'Each thread works on its own copy of your repository in a cloud sandbox, so nothing runs on this device.'}
      </p>
      {isLocal && sortedWsl.length > 0 ? (
        <div className="mt-5 inline-flex items-stretch overflow-hidden rounded-lg bg-ink text-canvas">
          <button
            type="button"
            disabled={busy}
            onClick={() => onOpenFolder()}
            className="inline-flex h-9 cursor-pointer items-center gap-2 px-4 text-[13px] font-medium transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {busy ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : (
              <FolderOpenIcon className="size-3.5" />
            )}
            {ctaLabel}
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  disabled={busy}
                  aria-label="Open a WSL 2 folder"
                  className="inline-flex h-9 cursor-pointer items-center border-l border-canvas/20 px-2.5 transition-opacity hover:opacity-85 disabled:opacity-50"
                />
              }
            >
              <ChevronDownIcon className="size-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[180px]">
              {sortedWsl.map(distro => (
                <DropdownMenuItem
                  key={distro.name}
                  onClick={() => onOpenFolder(distro.rootPath)}
                >
                  <TerminalIcon className="size-3.5 text-muted-soft" />
                  <span className="flex-1">WSL: {distro.name}…</span>
                  {distro.default && (
                    <span className="text-[11px] text-muted-soft">Default</span>
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => onOpenFolder()}
          className="mt-5 inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg bg-ink px-4 text-[13px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy ? (
            <Loader2Icon className="size-3.5 animate-spin" />
          ) : (
            <FolderOpenIcon className="size-3.5" />
          )}
          {ctaLabel}
        </button>
      )}
    </div>
  );
}

function BotPanel({onCreateBot}: {onCreateBot: (draft?: BotInput) => void}) {
  return (
    <div className="flex flex-1 flex-col">
      <div className="text-[14px] font-medium text-ink">
        Start with an autonomous bot
      </div>
      <p className="mt-0.5 text-[12.5px] text-muted-soft">
        Pick a template to customize, or build one from scratch.
      </p>
      <div className="mt-3 divide-y divide-hairline-soft border-y border-hairline-soft">
        {BOT_STARTERS.map(b => {
          const Icon = b.icon;

          return (
            <button
              key={b.id}
              type="button"
              onClick={() => onCreateBot(b.draft)}
              className="-mx-2 flex w-[calc(100%+16px)] cursor-pointer items-center gap-3 rounded-md px-2 py-2.5 text-left transition-colors hover:bg-floor-hover"
            >
              <Icon className="size-4 shrink-0 text-muted-ink" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-ink">{b.name}</div>
                <div className="truncate text-[12px] text-muted-soft">
                  {b.detail}
                </div>
              </div>
              <ChevronRightIcon className="size-3.5 shrink-0 text-muted-soft" />
            </button>
          );
        })}
      </div>
      <div className="mt-3 flex justify-end">
        <button
          type="button"
          onClick={() => onCreateBot(undefined)}
          className="inline-flex cursor-pointer items-center gap-1 text-[12px] font-medium text-muted-soft transition-colors hover:text-ink"
        >
          <SparklesIcon className="size-3.5" />
          Create a custom bot →
        </button>
      </div>
    </div>
  );
}

export function Welcome({
  onCreateProject,
  onCreateBot,
}: {
  onCreateProject: () => void;
  onCreateBot: (draft?: BotInput) => void;
}): ReactNode {
  const isLocal = Boolean(local());
  const [tab, setTab] = useState<TabId>('workspace');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wslDistros = useWslDistros();

  const openFolder = async (defaultPath?: string) => {
    setError(null);
    const api = local();

    if (!api) {
      onCreateProject();

      return;
    }

    setBusy(true);

    try {
      const paths = await api.pickFolders(defaultPath);
      const first = paths?.[0];
      if (!paths || !first) return;
      const name =
        first
          .split(/[\\/]+/)
          .filter(Boolean)
          .pop() ?? 'Workspace';

      await host.createWorkspace({
        name,
        sources: paths.map(path => ({kind: 'folder' as const, path})),
      });
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  /** Starts a thread in an imported workspace, the way opening a folder does. */
  const openImported = async ({selection, result}: FinishedImport) => {
    if (result.projects === 0) return;
    const ws = await host.getAppState();
    const imported =
      ws.workspaces.find(p =>
        p.sources.some(
          s => s.kind === 'folder' && selection.projects.includes(s.path),
        ),
      ) ?? ws.workspaces[0];

    if (!ws.activeWorkspaceId && imported) await host.newThread(imported.id);
  };

  const tabs: {id: TabId; label: string; icon: typeof FolderOpenIcon}[] = [
    {id: 'workspace', label: 'Start with a workspace', icon: FolderOpenIcon},
    ...(isLocal
      ? [
          {
            id: 'import' as const,
            label: 'Import from other tools',
            icon: DownloadIcon,
          },
        ]
      : []),
    {id: 'bot', label: 'Start with a bot', icon: BotIcon},
  ];

  return (
    <div className="relative isolate flex min-h-full w-full flex-col items-center justify-center overflow-y-auto px-6 py-12">
      <TopLuminance />
      <div className="relative z-10 flex w-full max-w-[740px] flex-col items-center animate-in fade-in slide-in-from-bottom-2 duration-200">
        <div className="text-center">
          <h1 className="text-[22px] font-semibold tracking-[-0.025em] text-ink">
            Ready when you are
          </h1>
          <p className="mt-1.5 text-[14px] text-muted-soft">
            {isLocal
              ? 'Choose how you want to begin: a local workspace, an existing setup, or an autonomous bot.'
              : 'Choose how you want to begin: a workspace or an autonomous bot.'}
          </p>
        </div>

        <div className="mt-7 grid w-full grid-cols-1 gap-4 md:grid-cols-[224px_minmax(0,1fr)] md:items-start">
          <div
            role="tablist"
            tabIndex={-1}
            aria-label="Boxy features"
            aria-orientation="vertical"
            onKeyDown={moveTabFocus}
            className="flex flex-col gap-1"
          >
            {tabs.map(t => {
              const Icon = t.icon;
              const isSelected = tab === t.id;

              return (
                <button
                  key={t.id}
                  role="tab"
                  tabIndex={isSelected ? 0 : -1}
                  type="button"
                  aria-selected={isSelected}
                  onClick={() => {
                    setError(null);
                    setTab(t.id);
                  }}
                  className={cn(
                    'flex cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-left transition-colors',
                    isSelected
                      ? 'bg-selected text-ink'
                      : 'text-muted-ink hover:bg-floor-hover hover:text-ink',
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      className={cn(
                        'size-4 shrink-0',
                        isSelected ? 'text-ink' : 'text-muted-soft',
                      )}
                    />
                    <span className="truncate text-[13px] font-medium">
                      {t.label}
                    </span>
                  </span>
                  <ChevronRightIcon
                    className={cn(
                      'size-3.5 shrink-0 text-muted-soft transition-opacity',
                      isSelected ? 'opacity-100' : 'opacity-0',
                    )}
                  />
                </button>
              );
            })}
          </div>

          <div
            key={tab}
            role="tabpanel"
            className="flex min-h-[296px] flex-col justify-between rounded-2xl border border-hairline bg-surface-card/35 p-6 shadow-[0_12px_36px_-18px_rgba(0,0,0,0.28)] animate-in fade-in duration-150"
          >
            {tab === 'workspace' && (
              <WorkspacePanel
                isLocal={isLocal}
                busy={busy}
                onOpenFolder={defaultPath => void openFolder(defaultPath)}
                wslDistros={wslDistros}
              />
            )}

            {tab === 'import' && (
              <ImportPanel
                onImported={openImported}
                emptyAction={
                  <Button variant="outline" onClick={() => setTab('workspace')}>
                    Open a folder instead
                  </Button>
                }
              />
            )}

            {tab === 'bot' && <BotPanel onCreateBot={onCreateBot} />}

            {error && (
              <div className="mt-3 rounded-md bg-error-soft px-3 py-2 text-[12px] text-danger">
                {error}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
