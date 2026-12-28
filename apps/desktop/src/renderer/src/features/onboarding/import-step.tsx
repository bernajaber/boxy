import type {
  ImportAppId,
  ImportResult,
  ImportScan,
  ImportSelection,
} from '@n8n-werk/protocol/host-api/imports';
import {
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  Loader2Icon,
  type LucideIcon,
  MinusIcon,
  PlugIcon,
  SparklesIcon,
} from 'lucide-react';
import {useState} from 'react';
import {
  type SimpleIcon,
  siClaude,
  siClaudecode,
  siCursor,
  siGooglegemini,
  siOpencode,
  siWindsurf,
} from 'simple-icons';

import {McpLogo} from '@/features/mcp/mcp-icons';
import {McpIconsContext, useMcpIcons} from '@/features/mcp/use-mcp-icons';
import {local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';
import {cn} from '@/lib/utils';

import {
  appBreakdown,
  appsWithItems,
  appsWithNewItems,
  chosenItems,
  detectedApps,
  nextSkippedProjects,
  emptyChoices,
  folderHints,
  formatRelativeActivity,
  IMPORT_KINDS,
  type ImportKind,
  importNotice,
  kindPreview,
  newItems,
  shownItems,
  toSelection,
} from './import-choices';

const ICONS: Record<ImportKind, LucideIcon> = {
  connections: PlugIcon,
  projects: FolderIcon,
  skills: SparklesIcon,
};

const KIND_LABELS: Record<ImportKind, string> = {
  connections: 'Connections',
  projects: 'Workspaces',
  skills: 'Skills',
};

const MAX_VISIBLE_APPS = 5;

// Codex has no simple-icons mark, so it borrows OpenAI's from the bundled provider logos.
const OPENAI_LOGO = import.meta.glob<string>(
  '../../assets/provider-logos/openai.svg',
  {eager: true, query: '?url&no-inline', import: 'default'},
)['../../assets/provider-logos/openai.svg'];

const APP_ICONS: Partial<Record<ImportAppId, SimpleIcon>> = {
  'claude-code': siClaudecode,
  'claude-desktop': siClaude,
  cursor: siCursor,
  windsurf: siWindsurf,
  'gemini-cli': siGooglegemini,
  opencode: siOpencode,
};

/** An app's logo in one colour, matching the surrounding text colour. */
function AppLogo({app}: {app: ImportAppId}) {
  const icon = APP_ICONS[app];
  if (icon)
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden
        className="size-3.5 shrink-0"
        fill="currentColor"
      >
        <path d={icon.path} />
      </svg>
    );

  if (app === 'codex' && OPENAI_LOGO) {
    const mask = `url("${OPENAI_LOGO}") center / contain no-repeat`;

    return (
      <span
        aria-hidden
        className="size-3.5 shrink-0 bg-current"
        style={{mask, WebkitMask: mask}}
      />
    );
  }

  if (app === 'vscode')
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden
        className="size-3.5 shrink-0"
        fill="currentColor"
      >
        <path d="M17.5 2.2 9.7 9.6 5.1 6.1 3 7.3v9.4l2.1 1.2 4.6-3.5 7.8 7.4L21 20.1V3.9l-3.5-1.7Zm-.5 4.8v10L12.1 12 17 7Z" />
      </svg>
    );

  if (app === 'kiro')
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden
        className="size-3.5 shrink-0"
        fill="currentColor"
      >
        <path d="M12 2.5C7.3 2.5 4 6 4 10.7v8.6c0 .8.9 1.3 1.6.8l2.5-1.9 2.3 1.8c.5.4 1.2.4 1.7 0l2.3-1.8 2.5 1.9c.7.5 1.6 0 1.6-.8v-8.6C18.5 6 16.7 2.5 12 2.5ZM9.5 11.5a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Zm5 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5Z" />
      </svg>
    );

  if (app === 'orca')
    return (
      <svg
        viewBox="6.67 70.67 318.6 202.67"
        aria-hidden
        className="size-5 shrink-0"
        fill="currentColor"
      >
        <path d="m177.813 248.333c23.823-41.298 40.54-66.846 49.512-75.667 6.817-6.702 10.074-8.737 20.073-12.544 34.578-13.167 61.046-26.788 72.372-37.243 9.629-8.89 9.343-9.012-23.437-9.964-35.717-1.038-43.73.421-62.175 11.323-16.721 9.883-34.201 30.112-42.747 49.471-2.574 5.83-14.813 44.306-27.964 87.908-2.86 9.483-3.025 11.716-.862 11.716.444 0 7.297-11.25 15.228-25zM112.667 240.011C120 239.333 130.5 237.51 136 235.96c5.5-1.55 12.25-3.138 15-3.529 2.75-.391 5-.955 5-1.253 0-.298 2.151-7.585 4.781-16.193 8.492-27.802 12.213-40.416 21.137-71.652 4.819-16.867 11.235-39.185 14.258-49.596 5.128-17.661 5.748-23.07 2.643-23.07-1.849 0-4.07 6.908-16.722 52-21.79 77.659-20.808 74.744-26.848 79.722-7.593 6.258-25.039 14.825-36.109 17.73-17.095 4.487-33.411 3.867-53.117-2.016-18.569-5.544-23.143-5.803-33.64-1.904-5.875 2.182-9.864 5.044-16.717 11.991-4.95 5.019-9 10.029-9 11.134 0 1.752 5.928 2.003 46.333 1.964 25.483-.025 52.333-.6 59.667-1.278zM252.695 104.637c12.183-3.487 15.773-7.896 9.638-11.836-10.193-6.547-36.198-1.773-41.194 7.562-1.256 2.346-.987 3.204 1.684 5.375 2.695 2.191 4.6 2.477 12.539 1.882 5.149-.386 12.949-1.728 17.333-2.983z" />
      </svg>
    );

  if (app === 't3-code')
    return (
      <svg
        viewBox="12 16 104 96"
        aria-hidden
        className="size-3.5 shrink-0"
        fill="currentColor"
      >
        <path d="M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z" />
      </svg>
    );

  return null;
}

type CheckState = 'checked' | 'indeterminate' | 'unchecked';

function CheckBox({
  state,
  onClick,
  disabled,
  ariaLabel,
}: {
  state: CheckState;
  onClick?: () => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const active = state !== 'unchecked';
  const box = (
    <span
      aria-hidden={!onClick}
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors',
        active
          ? 'border-ink bg-ink text-canvas'
          : 'border-hairline-strong bg-transparent',
      )}
    >
      {state === 'checked' && <CheckIcon className="size-2.5 stroke-[2.75]" />}
      {state === 'indeterminate' && (
        <MinusIcon className="size-2.5 stroke-[2.75]" />
      )}
    </span>
  );

  if (!onClick) return box;

  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      aria-pressed={active}
      onClick={onClick}
      className="flex cursor-pointer items-center justify-center rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
    >
      {box}
    </button>
  );
}

/** Scrolls a list into view as it opens; it would otherwise open below the edge. */
const reveal = (list: HTMLElement | null) =>
  list?.scrollIntoView({block: 'nearest'});

/** What an import asked for, from which apps, and what came of it. */
export interface FinishedImport {
  apps: ImportAppId[];
  selection: ImportSelection;
  result: ImportResult;
}

/**
 * Brings over other coding agents' MCP servers, projects and skills. Pick the tools to import from, then toggle or
 * expand any category inline to choose specific items. What n8n Werk already has is listed as added and can't be
 * chosen. Nothing in the other apps changes. Setup, Home and Settings all show this one.
 */
export function ImportPicker({
  scan,
  onImported,
  onSkip,
}: {
  scan: ImportScan;
  onImported: (done: FinishedImport) => Promise<void> | void;
  /** Moves on without importing; when absent, the button waits for a selection. */
  onSkip?: () => Promise<void>;
}) {
  const [choices, setChoices] = useState(emptyChoices);
  const [explicitProjects, setExplicitProjects] = useState<Set<string>>(
    () => new Set(),
  );

  const [showAllApps, setShowAllApps] = useState(false);
  const [openKind, setOpenKind] = useState<ImportKind | null>(null);

  const mcpIcons = useMcpIcons();
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const useful = appsWithNewItems(scan);
  const apps = detectedApps(scan);
  const hints = folderHints(scan.projects);
  const visibleApps = showAllApps ? apps : apps.slice(0, MAX_VISIBLE_APPS);

  const hiddenApps = apps.length - visibleApps.length;
  const hiddenSelected = showAllApps
    ? 0
    : apps.slice(MAX_VISIBLE_APPS).filter(app => choices.apps.has(app.id))
        .length;

  const allSelected =
    useful.size > 0 && [...useful].every(id => choices.apps.has(id));

  let showMoreLabel = 'Show fewer';

  if (!showAllApps) {
    const noun = hiddenApps === 1 ? 'tool' : 'tools';
    showMoreLabel =
      hiddenSelected > 0
        ? `Show ${hiddenApps} more ${noun} (${hiddenSelected} selected)`
        : `Show ${hiddenApps} more ${noun}`;
  }

  const kinds = IMPORT_KINDS.filter(
    k => shownItems(scan, k.id, choices.apps).length > 0,
  );

  const selection = toSelection(scan, choices);
  const totalSelected =
    selection.connections.length +
    selection.projects.length +
    selection.skills.length;

  const toggleApp = (id: ImportAppId) =>
    setChoices(c => {
      const apps = new Set(c.apps);
      if (!apps.delete(id)) apps.add(id);

      return {
        ...c,
        apps,
        skipped: {
          ...c.skipped,
          projects: nextSkippedProjects(
            scan,
            apps,
            c.skipped.projects,
            explicitProjects,
          ),
        },
      };
    });

  const toggleAllApps = () =>
    setChoices(c => {
      const apps = allSelected ? new Set<ImportAppId>() : new Set(useful);

      return {
        ...c,
        apps,
        skipped: {
          ...c.skipped,
          projects: nextSkippedProjects(
            scan,
            apps,
            c.skipped.projects,
            explicitProjects,
          ),
        },
      };
    });

  const toggleItem = (kind: ImportKind, id: string) => {
    if (kind === 'projects') {
      setExplicitProjects(prev => new Set(prev).add(id));
    }

    setChoices(c => {
      const next = new Set(c.skipped[kind]);
      if (next.has(id)) next.delete(id);
      else next.add(id);

      const fresh = newItems(shownItems(scan, kind, c.apps));
      const anyOn = fresh.some(item => !next.has(item.id));

      return {
        ...c,
        skipped: {...c.skipped, [kind]: next},
        kinds: {...c.kinds, [kind]: anyOn},
      };
    });
  };

  const toggleKindAll = (kind: ImportKind) => {
    if (kind === 'projects') {
      const shownIds = newItems(shownItems(scan, 'projects', choices.apps)).map(
        item => item.id,
      );

      setExplicitProjects(prev => new Set([...prev, ...shownIds]));
    }

    setChoices(c => {
      const fresh = newItems(shownItems(scan, kind, c.apps));
      const currentlyOn = c.kinds[kind]
        ? fresh.filter(item => !c.skipped[kind].has(item.id)).length
        : 0;

      const turnOn = currentlyOn === 0;
      const next = new Set(c.skipped[kind]);

      for (const item of fresh) {
        if (turnOn) next.delete(item.id);
        else next.add(item.id);
      }

      return {
        ...c,
        skipped: {...c.skipped, [kind]: next},
        kinds: {...c.kinds, [kind]: turnOn},
      };
    });
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);

    try {
      await work();
    } catch (err) {
      setError(ipcErrorMessage(err));
      setBusy(false);
      setImporting(false);
    }
  };

  const runImport = () =>
    run(async () => {
      setImporting(true);
      const api = local();
      if (!api) return;
      const result = await api.runImport(selection);
      const notice = importNotice(result);
      // Longer than usual when there is something to read or do.
      if (notice)
        showNotice({
          ...notice,
          duration: notice.lines.length > 0 ? 10_000 : undefined,
        });
      await onImported({apps: [...choices.apps].sort(), selection, result});
    });

  let hint = 'Select a tool above to preview what will be imported.';
  if (useful.size === 0)
    hint =
      appsWithItems(scan).size > 0
        ? 'Everything found is already in Boxy.'
        : 'Nothing found that can be imported.';

  let primaryLabel = onSkip ? 'Continue' : 'Import';
  if (totalSelected > 0)
    primaryLabel = `Import ${totalSelected} ${totalSelected === 1 ? 'item' : 'items'}`;

  return (
    <McpIconsContext.Provider value={mcpIcons}>
      <div className="flex flex-col">
        {/* Scrolls on its own, so the button below stays in view however much is open. */}
        <div className="max-h-[max(220px,calc(100dvh-340px))] overflow-y-auto overscroll-contain">
          <div className="flex items-center justify-between text-[12px]">
            <span className="font-medium text-muted-soft">
              Detected tools ({apps.length})
            </span>
            {useful.size > 1 && (
              <button
                type="button"
                disabled={busy}
                onClick={toggleAllApps}
                className="cursor-pointer text-muted-soft transition-colors hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
              >
                {allSelected ? 'Clear all' : 'Select all'}
              </button>
            )}
          </div>
          <div
            role="group"
            aria-label="Apps to import from"
            className="mt-2 overflow-hidden rounded-xl border border-hairline-soft bg-surface/50"
          >
            <div className="divide-y divide-hairline-soft">
              {/* Apps with nothing to bring aren't shown, unless that's because their data couldn't be read. */}
              {visibleApps.map(app => {
                const on = choices.apps.has(app.id);
                const breakdown = appBreakdown(scan, app.id);

                return (
                  <button
                    key={app.id}
                    type="button"
                    aria-pressed={on}
                    disabled={busy || !useful.has(app.id)}
                    onClick={() => toggleApp(app.id)}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-3 px-3.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50',
                      on ? 'bg-ink/[0.04]' : 'hover:bg-floor-hover/60',
                    )}
                  >
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-hairline-soft bg-canvas text-ink">
                      <AppLogo app={app.id} />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-[13px] leading-snug font-medium text-ink">
                        {app.name}
                      </span>
                      <span className="truncate text-[11.5px] text-muted-soft">
                        {breakdown}
                      </span>
                    </span>
                    {useful.has(app.id) && (
                      <CheckBox state={on ? 'checked' : 'unchecked'} />
                    )}
                  </button>
                );
              })}
            </div>
            {apps.length > MAX_VISIBLE_APPS && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setShowAllApps(v => !v)}
                className="flex w-full cursor-pointer items-center justify-center border-t border-hairline-soft py-2 text-[12px] font-medium text-muted-soft transition-colors hover:bg-floor-hover/50 hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
              >
                {showMoreLabel}
              </button>
            )}
          </div>

          <div className="mt-4 flex items-center justify-between text-[12px]">
            <span className="font-medium text-muted-soft">
              What will be imported
            </span>
            {kinds.length > 0 && (
              <span className="text-muted-soft tabular-nums">
                {totalSelected} {totalSelected === 1 ? 'item' : 'items'}
              </span>
            )}
          </div>
          <div className="mt-2 divide-y divide-hairline-soft overflow-hidden rounded-xl border border-hairline-soft bg-surface/50">
            {kinds.length === 0 && (
              <p className="px-3.5 py-5 text-center text-[13px] text-muted-soft">
                {hint}
              </p>
            )}
            {kinds.map(k => {
              const Icon = ICONS[k.id];
              const items = shownItems(scan, k.id, choices.apps);
              const fresh = newItems(items);
              const chosen = choices.kinds[k.id]
                ? chosenItems(scan, k.id, choices)
                : [];

              const isOpen = openKind === k.id;
              let checkState: CheckState = 'indeterminate';
              if (chosen.length === 0) checkState = 'unchecked';
              else if (chosen.length === fresh.length) checkState = 'checked';

              return (
                <div key={k.id}>
                  <div className="flex items-center gap-3 px-3.5 py-2 transition-colors hover:bg-floor-hover/50">
                    <button
                      type="button"
                      disabled={busy}
                      aria-expanded={isOpen}
                      onClick={() => setOpenKind(isOpen ? null : k.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-hairline-soft bg-canvas text-muted-ink">
                        <Icon className="size-3.5" />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex items-center gap-2">
                          <span className="text-[13px] leading-snug font-medium text-ink">
                            {KIND_LABELS[k.id]}
                          </span>
                          {fresh.length > 0 && (
                            <span className="rounded bg-ink/[0.06] px-1.5 py-0.5 text-[11px] font-medium text-muted-ink tabular-nums">
                              {chosen.length === fresh.length
                                ? fresh.length
                                : `${chosen.length} / ${fresh.length}`}
                            </span>
                          )}
                        </span>
                        {!isOpen && (
                          <span className="truncate text-[11.5px] text-muted-soft">
                            {kindPreview(
                              chosen.map(i =>
                                hints.has(i.id)
                                  ? `${hints.get(i.id)}/${i.name}`
                                  : i.name,
                              ),
                              fresh.length,
                              items.length - fresh.length,
                            )}
                          </span>
                        )}
                      </span>
                      <ChevronDownIcon
                        className={cn(
                          'size-4 shrink-0 text-muted-soft transition-transform duration-150',
                          isOpen && 'rotate-180 text-ink',
                        )}
                      />
                    </button>
                    <CheckBox
                      state={checkState}
                      disabled={busy || fresh.length === 0}
                      ariaLabel={`Toggle all ${k.many}`}
                      onClick={() => toggleKindAll(k.id)}
                    />
                  </div>
                  {isOpen && (
                    <div
                      ref={reveal}
                      className="max-h-[156px] divide-y divide-hairline-soft/60 overflow-y-auto border-t border-hairline-soft bg-canvas/40"
                    >
                      {items.map(item => {
                        const checked =
                          !item.existing &&
                          choices.kinds[k.id] &&
                          !choices.skipped[k.id].has(item.id);

                        const activity =
                          k.id === 'projects' && !item.existing
                            ? formatRelativeActivity(item.lastActiveAt)
                            : undefined;

                        return (
                          <button
                            key={item.id}
                            type="button"
                            disabled={busy || item.existing}
                            aria-pressed={item.existing ? undefined : checked}
                            onClick={() => toggleItem(k.id, item.id)}
                            title={item.path}
                            className={cn(
                              'flex w-full items-center gap-3 px-3.5 py-2 text-left text-[12.5px] transition-colors',
                              item.existing
                                ? 'cursor-default opacity-60'
                                : 'cursor-pointer hover:bg-floor-hover/40',
                            )}
                          >
                            <span className="flex size-7 shrink-0 items-center justify-center text-muted-soft">
                              {k.id === 'connections' && (
                                <McpLogo server={item.name} size={14} />
                              )}
                              {k.id === 'projects' && (
                                <FolderIcon className="size-3.5" />
                              )}
                              {k.id === 'skills' && (
                                <SparklesIcon className="size-3.5" />
                              )}
                            </span>
                            <span className="flex min-w-0 flex-1 items-baseline gap-2">
                              <span className="truncate font-medium text-ink">
                                {item.name}
                              </span>
                              {hints.has(item.id) && (
                                <span className="min-w-0 truncate text-[11.5px] text-muted-soft">
                                  {hints.get(item.id)}
                                </span>
                              )}
                            </span>
                            {activity && (
                              <span className="shrink-0 text-[11px] text-muted-soft tabular-nums">
                                {activity}
                              </span>
                            )}
                            {item.existing ? (
                              <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-soft">
                                Added
                                <CheckIcon className="size-3.5" />
                              </span>
                            ) : (
                              <CheckBox
                                state={checked ? 'checked' : 'unchecked'}
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {error && (
          <p className="mt-3 text-center text-[12px] text-error-ink">{error}</p>
        )}
        <div className="mt-4 flex flex-col items-center gap-2.5">
          <button
            type="button"
            disabled={busy || (totalSelected === 0 && !onSkip)}
            onClick={() =>
              void (totalSelected === 0 && onSkip ? run(onSkip) : runImport())
            }
            className="inline-flex h-10 w-[240px] cursor-pointer items-center justify-center gap-2 rounded-lg bg-ink text-[14px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {importing ? (
              <>
                <Loader2Icon className="size-4 animate-spin" /> Importing…
              </>
            ) : (
              primaryLabel
            )}
          </button>
        </div>
      </div>
    </McpIconsContext.Provider>
  );
}

/** The last step of setup when other coding agents are on this computer. */
export function ImportStep({
  scan,
  onFinish,
}: {
  scan: ImportScan;
  /** Ends setup, after an import or without one. */
  onFinish: (
    importedFrom?: string,
    options?: {skipped?: boolean},
  ) => Promise<void>;
}) {
  return (
    <div className="flex flex-1 animate-in flex-col duration-200 fade-in">
      <div className="mb-4 text-center">
        <h1 className="text-[22px] font-semibold tracking-[-0.025em] text-ink">
          Bring your setup with you
        </h1>
        <p className="mt-1.5 text-[14px] text-muted-soft">
          Found existing tools on this computer. Pick what you want to import.
        </p>
      </div>
      <ImportPicker
        scan={scan}
        onImported={({apps}) => onFinish(apps.join(',') || 'none')}
        onSkip={() => onFinish(undefined, {skipped: true})}
      />
    </div>
  );
}
