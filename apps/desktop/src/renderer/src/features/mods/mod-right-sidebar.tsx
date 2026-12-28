import type {
  ModGroup,
  ModPermission,
  ModSettingValue,
  ModSettingView,
  ModView,
  ModWorkspaceOption,
} from '@n8n-werk/protocol/host-api/mods';
import {
  CheckIcon,
  ChevronRightIcon,
  FolderOpenIcon,
  MoreHorizontalIcon,
  SparklesIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';

import {SettingsSelect} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {cn} from '@/lib/utils';

import {ModCodeViewer} from './mod-code-viewer';

const PERMISSION_LABELS: Record<ModPermission, string> = {
  'threads.events': 'Watch thread activity',
  'threads.deliver': 'Send messages into bot threads',
  'threads.draft': 'Open a new thread with a prompt filled in',
  'threads.create': 'Create and embed native Werk threads owned by this mod',
  'threads.prompt': 'Add dynamic context to threads',
  'threads.approvals': 'Answer approval prompts',
  'threads.attachments': 'Save and read thread attachments',
  'agent.tools': 'Register tools that agents can call in threads and bots',
  'bots.read': 'See your bots',
  'bots.events': 'React when bots change',
  'bots.prompt': 'Add instructions to bots',
  'bots.triggers': 'Emit custom events that bots can subscribe to',
  'ui.slots': 'Add panels, pages, badges, and commands to Boxy',
  'browser.open':
    'Open local URLs in your signed-in Werk browser without another prompt',
  'workspace.read': 'Read workspace and thread metadata',
  'mcp.read': 'Read data from connected MCP apps',
  'mcp.write': 'Run write actions on connected MCP apps (with your approval)',
  'tasks.read': 'Read your tasks across connected sources',
  'tasks.write': 'Create, update, and link tasks to threads',
  network: 'Connect to the internet',
};

export function ModRightSidebar({
  mod,
  groups,
  workspaces = [],
  paused,
  onToggle,
  onChangeWorkspaces,
  onRetry,
  onApprove,
  onChangeGroup,
  onSaveSecrets,
  onSaveSettings,
  onOpenFolder,
  onExport,
  onRemove,
  onAskLoop,
}: {
  mod: ModView;
  groups: readonly ModGroup[];
  workspaces?: readonly ModWorkspaceOption[];
  paused: boolean;
  onToggle: (enabled: boolean) => Promise<void>;
  onChangeWorkspaces: (workspaceIds: string[] | null) => Promise<void>;
  /** Resolves to whether the mod works now. */
  onRetry: () => Promise<boolean>;
  onApprove: () => Promise<void>;
  onChangeGroup: (groupId: string) => Promise<void>;
  onSaveSecrets: (
    secrets: Record<string, string>,
  ) => Promise<{ok: true} | {ok: false; error: string}>;
  onSaveSettings: (
    settings: Record<string, ModSettingValue | null>,
    workspaceId?: string,
  ) => Promise<{ok: true} | {ok: false; error: string}>;
  onOpenFolder: () => Promise<void>;
  onExport?: () => Promise<{ok: true} | {ok: false; error: string}>;
  onRemove: () => Promise<void>;
  onAskLoop: (prompt: string) => void;
}) {
  const [tabState, setTabState] = useState<{
    modId: string;
    tab: 'overview' | 'files';
  }>({modId: mod.id, tab: 'overview'});

  const tab = tabState.modId === mod.id ? tabState.tab : 'overview';
  const setTab = (next: 'overview' | 'files') =>
    setTabState({modId: mod.id, tab: next});

  const [retryState, setRetryState] = useState<{
    modId: string;
    state: 'trying' | 'failed';
  } | null>(null);

  const retry = retryState?.modId === mod.id ? retryState.state : null;
  const [confirmRemoveModId, setConfirmRemoveModId] = useState<string | null>(
    null,
  );

  const confirmRemoveOpen = confirmRemoveModId === mod.id;
  const [pendingWorkspaces, setPendingWorkspaces] = useState<{
    modId: string;
    ids: string[] | null;
  } | null>(null);

  const pendingWorkspacesRef = useRef<{
    modId: string;
    ids: string[] | null;
  } | null>(null);

  const workspaceMutationSeqRef = useRef(0);

  const displayedEnabledWorkspaces =
    pendingWorkspaces?.modId === mod.id
      ? (pendingWorkspaces.ids ?? undefined)
      : mod.enabledWorkspaces;

  function commitWorkspaceChange(nextIds: string[] | null) {
    const targetModId = mod.id;
    const seq = ++workspaceMutationSeqRef.current;
    const nextPending = {modId: targetModId, ids: nextIds};
    pendingWorkspacesRef.current = nextPending;
    setPendingWorkspaces(nextPending);

    void onChangeWorkspaces(nextIds).finally(() => {
      if (workspaceMutationSeqRef.current === seq) {
        pendingWorkspacesRef.current = null;
        setPendingWorkspaces(prev =>
          prev?.modId === targetModId ? null : prev,
        );
      }
    });
  }

  const [exportError, setExportError] = useState<{
    modId: string;
    message: string;
  } | null>(null);

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [draftState, setDraftState] = useState<{
    modId: string;
    secrets: Record<string, string>;
    saved: boolean;
  }>({modId: mod.id, secrets: {}, saved: false});

  const [settingsScopeState, setSettingsScopeState] = useState<{
    modId: string;
    workspaceId: string | null;
  }>({modId: mod.id, workspaceId: null});

  const activeSettingsWorkspaceId =
    settingsScopeState.modId === mod.id &&
    settingsScopeState.workspaceId &&
    workspaces.some(w => w.id === settingsScopeState.workspaceId)
      ? settingsScopeState.workspaceId
      : null;

  const settingsScopeKey = `${mod.id}:${activeSettingsWorkspaceId ?? '__all__'}`;
  const activeScopeKeyRef = useRef(settingsScopeKey);
  const activeModIdRef = useRef(mod.id);

  useEffect(() => {
    activeScopeKeyRef.current = settingsScopeKey;
    activeModIdRef.current = mod.id;
  }, [settingsScopeKey, mod.id]);

  const [settingDraftState, setSettingDraftState] = useState<{
    scopeKey: string;
    values: Record<string, string>;
    saved: boolean;
    error: string | null;
  }>({scopeKey: settingsScopeKey, values: {}, saved: false, error: null});

  const draftSettings =
    settingDraftState.scopeKey === settingsScopeKey
      ? settingDraftState.values
      : {};

  const settingsSavedNotice =
    settingDraftState.scopeKey === settingsScopeKey
      ? settingDraftState.saved
      : false;

  const settingsError =
    settingDraftState.scopeKey === settingsScopeKey
      ? settingDraftState.error
      : null;

  function setDraftSetting(key: string, value: string) {
    setSettingDraftState(prev => ({
      scopeKey: settingsScopeKey,
      values: {
        ...(prev.scopeKey === settingsScopeKey ? prev.values : {}),
        [key]: value,
      },
      saved: false,
      error: null,
    }));
  }

  const settingsSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const secretsSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  useEffect(
    () => () => {
      if (settingsSavedTimerRef.current) {
        clearTimeout(settingsSavedTimerRef.current);
      }

      if (secretsSavedTimerRef.current) {
        clearTimeout(secretsSavedTimerRef.current);
      }
    },
    [],
  );

  function flashSettingsSaved(targetScopeKey: string) {
    if (activeScopeKeyRef.current !== targetScopeKey) return;

    setSettingDraftState(prev => ({
      scopeKey: targetScopeKey,
      values: prev.scopeKey === targetScopeKey ? prev.values : {},
      saved: true,
      error: null,
    }));

    if (settingsSavedTimerRef.current) {
      clearTimeout(settingsSavedTimerRef.current);
    }

    settingsSavedTimerRef.current = setTimeout(() => {
      setSettingDraftState(prev =>
        prev.scopeKey === targetScopeKey ? {...prev, saved: false} : prev,
      );
    }, 1800);
  }

  const hasDraftSettings = Object.keys(draftSettings).length > 0;

  async function saveDraftSettings() {
    if (!hasDraftSettings) return;
    const byKey = new Map<string, ModSettingView>(
      mod.settings.map(s => [s.key, s]),
    );

    const patch: Record<string, ModSettingValue | null> = {};

    for (const [key, raw] of Object.entries(draftSettings)) {
      const spec = byKey.get(key);
      if (!spec) continue;

      if (spec.type === 'number') {
        const trimmed = raw.trim();

        if (trimmed === '') {
          patch[key] = null;
          continue;
        }

        const parsed = Number(trimmed);

        if (!Number.isFinite(parsed)) {
          setSettingDraftState(prev => ({
            scopeKey: settingsScopeKey,
            values: prev.scopeKey === settingsScopeKey ? prev.values : {},
            saved: false,
            error: `"${spec.label}" must be a valid number.`,
          }));

          return;
        }

        if (spec.min !== undefined && parsed < spec.min) {
          setSettingDraftState(prev => ({
            scopeKey: settingsScopeKey,
            values: prev.scopeKey === settingsScopeKey ? prev.values : {},
            saved: false,
            error: `"${spec.label}" must be at least ${spec.min}.`,
          }));

          return;
        }

        if (spec.max !== undefined && parsed > spec.max) {
          setSettingDraftState(prev => ({
            scopeKey: settingsScopeKey,
            values: prev.scopeKey === settingsScopeKey ? prev.values : {},
            saved: false,
            error: `"${spec.label}" must be at most ${spec.max}.`,
          }));

          return;
        }

        patch[key] = parsed;
      } else if (spec.type === 'string') {
        patch[key] = raw;
      }
    }

    if (Object.keys(patch).length === 0) return;
    const targetScopeKey = settingsScopeKey;
    const submitted = {...draftSettings};
    const result = await onSaveSettings(
      patch,
      activeSettingsWorkspaceId ?? undefined,
    );

    if (activeScopeKeyRef.current !== targetScopeKey) return;

    if (!result.ok) {
      setSettingDraftState(prev => ({
        scopeKey: targetScopeKey,
        values: prev.scopeKey === targetScopeKey ? prev.values : {},
        saved: false,
        error: result.error,
      }));

      return;
    }

    setSettingDraftState(prev => {
      const remaining: Record<string, string> = {};

      if (prev.scopeKey === targetScopeKey) {
        for (const [k, v] of Object.entries(prev.values)) {
          if (submitted[k] !== v) remaining[k] = v;
        }
      }

      return {
        scopeKey: targetScopeKey,
        values: remaining,
        saved: true,
        error: null,
      };
    });

    if (settingsSavedTimerRef.current) {
      clearTimeout(settingsSavedTimerRef.current);
    }

    settingsSavedTimerRef.current = setTimeout(() => {
      setSettingDraftState(prev =>
        prev.scopeKey === targetScopeKey ? {...prev, saved: false} : prev,
      );
    }, 1800);
  }

  const draftSecrets = draftState.modId === mod.id ? draftState.secrets : {};
  const savedNotice = draftState.modId === mod.id ? draftState.saved : false;

  function setDraftSecret(key: string, value: string) {
    setDraftState(prev => ({
      modId: mod.id,
      secrets: {...(prev.modId === mod.id ? prev.secrets : {}), [key]: value},
      saved: false,
    }));
  }

  const broken = mod.status === 'error';
  const needsReview = mod.status === 'needs-review';
  const hasDraftSecrets = Object.values(draftSecrets).some(
    v => v.trim().length > 0,
  );

  async function tryAgain() {
    const modId = mod.id;
    setRetryState({modId, state: 'trying'});
    const works = await onRetry();
    setRetryState(prev =>
      prev?.modId !== modId ? prev : works ? null : {modId, state: 'failed'},
    );
  }

  async function saveSecrets() {
    const nonEmpty: Record<string, string> = {};

    for (const [k, v] of Object.entries(draftSecrets)) {
      if (v.trim().length > 0) nonEmpty[k] = v;
    }

    if (Object.keys(nonEmpty).length === 0) return;
    const targetModId = mod.id;
    const res = await onSaveSecrets(nonEmpty);
    if (!res.ok || activeModIdRef.current !== targetModId) return;
    setDraftState(prev => {
      const remaining: Record<string, string> = {};

      if (prev.modId === targetModId) {
        for (const [k, v] of Object.entries(prev.secrets)) {
          if (nonEmpty[k] !== v) remaining[k] = v;
        }
      }

      return {modId: targetModId, secrets: remaining, saved: true};
    });

    if (secretsSavedTimerRef.current) {
      clearTimeout(secretsSavedTimerRef.current);
    }

    secretsSavedTimerRef.current = setTimeout(() => {
      setDraftState(prev =>
        prev.modId === targetModId ? {...prev, saved: false} : prev,
      );
    }, 1800);
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <div className="flex items-center justify-between gap-2 pt-2.5 pr-2.5 pl-4">
        <h3 className="min-w-0 flex-1 truncate type-small font-semibold text-ink">
          {mod.name}
        </h3>
        <div className="flex shrink-0 items-center gap-0.5">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`More actions for ${mod.name}`}
                  className="text-muted-ink hover:text-ink"
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() =>
                  onAskLoop(
                    `Customize the installed mod "${mod.id}" (${mod.name}) in ${mod.folderPath}. First inspect its files and ask me what I'd like to change.`,
                  )
                }
              >
                <SparklesIcon className="size-3.5" />
                Ask Boxy to change it
              </DropdownMenuItem>
              {onExport && mod.status !== 'error' && (
                <DropdownMenuItem
                  onClick={async () => {
                    setExportError(null);
                    const res = await onExport();

                    if (!res.ok) {
                      setExportError({modId: mod.id, message: res.error});
                    }
                  }}
                >
                  <UploadIcon className="size-3.5" />
                  Export…
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => void onOpenFolder()}>
                <FolderOpenIcon className="size-3.5" />
                Open folder
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => setConfirmRemoveModId(mod.id)}
                className="text-error-ink"
              >
                <Trash2Icon className="size-3.5" />
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* One scroll area, so a long error can't squeeze the tabs out when docked at the bottom. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <p className="px-4 pt-0.5 pb-2.5 type-caption text-pretty break-words text-muted-ink">
          {mod.description}
        </p>

        {exportError?.modId === mod.id && (
          <div className="mx-4 mt-1 mb-2 rounded-(--radius-control) border border-error-ink/25 bg-error-soft px-3 py-2 type-caption text-error-ink">
            {exportError.message}
          </div>
        )}

        {/* What needs the user: said once, above every tab. */}
        {(broken || needsReview) && (
          <div className="mx-4 mt-1 mb-2 rounded-(--radius-control) border border-hairline-soft bg-surface p-3">
            <p className="type-small font-medium text-ink">
              {broken
                ? 'This mod isn’t working'
                : `Shared in ${mod.workspaceName ?? 'this workspace'}`}
            </p>
            <p
              role="status"
              className="mt-0.5 type-caption text-pretty text-muted-ink"
            >
              {broken
                ? `${retry === 'failed' ? 'Tried again, but it still fails. ' : ''}Boxy can find out why and repair it.`
                : 'It stays off until you approve it. Check what it can do first.'}
            </p>
            {broken && mod.error && (
              <details key={mod.id} className="group/error mt-1.5 type-caption">
                <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-(--radius-xs) text-muted-ink hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring">
                  Details
                  <ChevronRightIcon
                    size={12}
                    aria-hidden="true"
                    className="transition-transform group-open/error:rotate-90"
                  />
                </summary>
                <p className="mt-1 max-h-40 overflow-y-auto font-mono text-[11px] leading-relaxed break-words text-muted-ink select-text">
                  {mod.error}
                </p>
              </details>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {broken ? (
                <>
                  <Button
                    size="sm"
                    onClick={() =>
                      onAskLoop(
                        `Fix the "${mod.name}" mod in ${mod.folderPath}. It stopped with this error: ${mod.error ?? 'unexpected error'}.`,
                      )
                    }
                  >
                    <SparklesIcon className="size-3.5" />
                    Fix with Boxy
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={retry === 'trying'}
                    onClick={() => void tryAgain()}
                  >
                    {retry === 'trying' ? 'Trying…' : 'Try again'}
                  </Button>
                </>
              ) : (
                <>
                  <Button size="sm" onClick={() => void onApprove()}>
                    Approve and turn on
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setTab('files')}
                  >
                    See files
                  </Button>
                </>
              )}
            </div>
          </div>
        )}

        {/* Tabs */}
        <div
          role="tablist"
          aria-label="Mod details"
          className="sticky top-0 z-10 flex items-center gap-4 border-b border-hairline-soft bg-canvas px-4"
        >
          {(
            [
              ['overview', 'Overview'],
              ['files', 'Files'],
            ] as const
          ).map(([id, label], idx, arr) => (
            <button
              key={id}
              ref={el => {
                tabRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => setTab(id)}
              onKeyDown={e => {
                let nextIdx: number | null = null;
                if (e.key === 'ArrowRight') nextIdx = (idx + 1) % arr.length;
                else if (e.key === 'ArrowLeft')
                  nextIdx = (idx - 1 + arr.length) % arr.length;
                else if (e.key === 'Home') nextIdx = 0;
                else if (e.key === 'End') nextIdx = arr.length - 1;

                if (nextIdx !== null) {
                  e.preventDefault();
                  setTab(arr[nextIdx]![0]);
                  tabRefs.current[nextIdx]?.focus();
                }
              }}
              className={cn(
                'relative cursor-pointer rounded-(--radius-xs) py-2 type-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring',
                tab === id
                  ? 'text-ink after:absolute after:inset-x-0 after:bottom-0 after:h-[2px] after:bg-ink'
                  : 'text-muted-ink hover:text-ink',
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="px-4 py-3.5">
          {tab === 'files' ? (
            <ModCodeViewer files={mod.files} />
          ) : (
            <div className="flex flex-col gap-4">
              {mod.approved && (!broken || mod.enabled) && (
                <>
                  <div className="flex items-center justify-between gap-3 type-caption">
                    <span className="text-ink">
                      {paused
                        ? 'All mods are paused'
                        : mod.enabled
                          ? 'Turned on'
                          : 'Turned off'}
                    </span>
                    <Switch
                      checked={mod.enabled}
                      disabled={paused}
                      aria-label={`Toggle ${mod.name}`}
                      onCheckedChange={(v: boolean) => void onToggle(v)}
                    />
                  </div>
                  <div
                    className="flex flex-col gap-2"
                    data-mod-workspaces-section={mod.id}
                  >
                    <div className="flex items-center justify-between gap-3 type-caption">
                      <span className="text-ink">Workspaces</span>
                      <SettingsSelect
                        small
                        disabled={paused}
                        aria-label={`Workspace scope for ${mod.name}`}
                        label={
                          displayedEnabledWorkspaces === undefined
                            ? 'All workspaces'
                            : 'Selected workspaces'
                        }
                        value={
                          displayedEnabledWorkspaces === undefined
                            ? 'all'
                            : 'selected'
                        }
                        options={[
                          {value: 'all', label: 'All workspaces'},
                          {value: 'selected', label: 'Selected workspaces'},
                        ]}
                        onValueChange={mode =>
                          commitWorkspaceChange(mode === 'all' ? null : [])
                        }
                      />
                    </div>
                    {displayedEnabledWorkspaces !== undefined && (
                      <div className="flex flex-col gap-1.5 rounded-(--radius-control) border border-hairline-soft bg-surface/50 p-2.5">
                        {workspaces.length === 0 ? (
                          <p className="type-caption text-muted-ink">
                            No workspaces available.
                          </p>
                        ) : (
                          <>
                            {workspaces.map(ws => {
                              const checked =
                                displayedEnabledWorkspaces.includes(ws.id);

                              return (
                                <div
                                  key={ws.id}
                                  className="flex items-center justify-between gap-2 type-caption"
                                >
                                  <span className="min-w-0 truncate text-ink">
                                    {ws.name}
                                    {ws.isBot && (
                                      <span className="ml-1.5 text-muted-ink">
                                        Bot
                                      </span>
                                    )}
                                  </span>
                                  <Switch
                                    checked={checked}
                                    disabled={paused}
                                    aria-label={`Enable ${mod.name} in ${ws.name}`}
                                    onCheckedChange={(next: boolean) => {
                                      const liveIds = new Set(
                                        workspaces.map(w => w.id),
                                      );

                                      const base =
                                        pendingWorkspacesRef.current?.modId ===
                                        mod.id
                                          ? (pendingWorkspacesRef.current.ids ??
                                            [])
                                          : (mod.enabledWorkspaces ?? []);

                                      const current = base.filter(id =>
                                        liveIds.has(id),
                                      );

                                      const updated = next
                                        ? [...new Set([...current, ws.id])]
                                        : current.filter(id => id !== ws.id);

                                      commitWorkspaceChange(updated);
                                    }}
                                  />
                                </div>
                              );
                            })}
                            {!workspaces.some(w =>
                              displayedEnabledWorkspaces.includes(w.id),
                            ) && (
                              <p className="pt-0.5 type-caption text-muted-ink">
                                Not running in any workspace yet. Turn on at
                                least one above.
                              </p>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
              <div className="flex items-center justify-between gap-3 type-caption">
                <span className="text-ink">Group</span>
                <SettingsSelect
                  small
                  aria-label={`Group for ${mod.name}`}
                  label={
                    groups.find(g => g.id === mod.groupId)?.name ?? 'General'
                  }
                  value={mod.groupId}
                  options={groups.map(g => ({value: g.id, label: g.name}))}
                  onValueChange={groupId => void onChangeGroup(groupId)}
                />
              </div>

              {/* Permissions */}
              {(mod.permissions.length > 0 ||
                (mod.mcp && Object.keys(mod.mcp).length > 0) ||
                (mod.mcpSlots && mod.mcpSlots.length > 0)) && (
                <div className="border-t border-hairline-soft pt-3.5">
                  <p className="mb-2 type-caption font-semibold text-ink">
                    What it can do
                  </p>
                  <ul className="flex flex-col gap-1.5">
                    {mod.permissions.map(perm => (
                      <li key={perm} className="type-caption text-muted-ink">
                        {PERMISSION_LABELS[perm] ?? perm}
                      </li>
                    ))}
                  </ul>
                  {mod.triggerEvents.length > 0 && (
                    <div className="mt-2.5 flex flex-col gap-1">
                      <p className="type-caption font-medium text-ink">
                        Bot trigger events
                      </p>
                      <ul className="flex flex-col gap-1">
                        {mod.triggerEvents.map(ev => (
                          <li
                            key={ev.id}
                            className="type-caption text-muted-ink"
                          >
                            <span className="font-medium text-ink">
                              {ev.label}
                            </span>
                            <span className="ml-1.5 font-mono text-muted-soft">
                              {ev.id}
                            </span>
                            {ev.description && ` — ${ev.description}`}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {mod.tools.length > 0 && (
                    <div className="mt-2.5 flex flex-col gap-1">
                      <p className="type-caption font-medium text-ink">
                        Agent tools (namespace{' '}
                        <span className="font-mono">mod:{mod.id}</span>)
                      </p>
                      <p className="font-mono type-caption text-muted-ink">
                        {mod.tools.join(', ')}
                      </p>
                    </div>
                  )}
                  {mod.mcp && Object.keys(mod.mcp).length > 0 && (
                    <div className="mt-2.5 flex flex-col gap-1">
                      <p className="type-caption font-medium text-ink">
                        {mod.permissions.includes('mcp.write')
                          ? 'Connected MCP tools (read & approved writes)'
                          : 'Connected MCP tools (read-only)'}
                      </p>
                      <ul className="flex flex-col gap-1">
                        {Object.entries(mod.mcp).map(([server, tools]) => (
                          <li
                            key={server}
                            className="type-caption text-muted-ink"
                          >
                            <span className="font-mono text-ink">{server}</span>
                            {': '}
                            {tools.includes('*')
                              ? mod.permissions.includes('mcp.write')
                                ? 'all tools (writes ask first)'
                                : 'all read-only tools'
                              : tools.join(', ')}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {mod.mcpSlots && mod.mcpSlots.length > 0 && (
                    <div className="mt-2.5 flex flex-col gap-1.5">
                      <p className="type-caption font-medium text-ink">
                        Portable MCP slots
                      </p>
                      <ul className="flex flex-col gap-1.5">
                        {mod.mcpSlots.map(slot => {
                          const bound = slot.boundServers.length > 0;

                          return (
                            <li
                              key={slot.spec.id}
                              className="flex items-start justify-between gap-2 rounded-[5px] border border-hairline-soft bg-surface/50 px-2 py-1.5 type-caption"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-medium text-ink">
                                    {slot.spec.label}
                                  </span>
                                  {slot.spec.write && (
                                    <span className="rounded-[4px] border border-hairline bg-surface-soft px-1 py-0.25 text-[10px] text-muted-ink">
                                      writes ask
                                    </span>
                                  )}
                                </div>
                                {slot.spec.description && (
                                  <p className="mt-0.5 text-[11px] text-muted-ink">
                                    {slot.spec.description}
                                  </p>
                                )}
                              </div>
                              <span
                                className={cn(
                                  'shrink-0 font-mono text-[10.5px]',
                                  bound ? 'text-ink' : 'text-warning-ink',
                                )}
                              >
                                {bound
                                  ? slot.boundServers.join(', ')
                                  : slot.spec.required
                                    ? 'Unbound'
                                    : 'Optional'}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Declarative settings */}
              {mod.settings.length > 0 && (
                <div
                  className="border-t border-hairline-soft pt-3.5"
                  data-mod-settings-section={mod.id}
                >
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <p className="type-caption font-semibold text-ink">
                      Settings
                    </p>
                    {workspaces.length > 0 && (
                      <SettingsSelect
                        small
                        aria-label={`Settings scope for ${mod.name}`}
                        label={
                          activeSettingsWorkspaceId
                            ? (workspaces.find(
                                w => w.id === activeSettingsWorkspaceId,
                              )?.name ?? 'All workspaces')
                            : 'All workspaces'
                        }
                        value={activeSettingsWorkspaceId ?? '__all__'}
                        options={[
                          {value: '__all__', label: 'All workspaces'},
                          ...workspaces.map(w => {
                            const hasOverride = Boolean(
                              mod.workspaceSettings?.[w.id] &&
                              Object.keys(mod.workspaceSettings[w.id]!).length >
                                0,
                            );

                            const baseLabel = w.isBot
                              ? `${w.name} (Bot)`
                              : w.name;

                            return {
                              value: w.id,
                              label: hasOverride
                                ? `${baseLabel} · custom`
                                : baseLabel,
                            };
                          }),
                        ]}
                        onValueChange={val =>
                          setSettingsScopeState({
                            modId: mod.id,
                            workspaceId: val === '__all__' ? null : val,
                          })
                        }
                      />
                    )}
                  </div>
                  <div className="flex flex-col gap-3">
                    {mod.settings.map(setting => {
                      const wsBucket = activeSettingsWorkspaceId
                        ? mod.workspaceSettings?.[activeSettingsWorkspaceId]
                        : undefined;

                      const isWorkspaceOverride = Boolean(
                        wsBucket && Object.hasOwn(wsBucket, setting.key),
                      );

                      const effectiveValue = isWorkspaceOverride
                        ? wsBucket![setting.key]
                        : setting.value;

                      const canReset = activeSettingsWorkspaceId
                        ? isWorkspaceOverride
                        : setting.isSet;

                      const saveImmediate = (
                        val: ModSettingValue | null,
                        clearDraftKey?: string,
                      ) => {
                        const targetScopeKey = settingsScopeKey;
                        void onSaveSettings(
                          {[setting.key]: val},
                          activeSettingsWorkspaceId ?? undefined,
                        ).then(res => {
                          if (activeScopeKeyRef.current !== targetScopeKey) {
                            return;
                          }

                          if (res.ok) {
                            if (clearDraftKey) {
                              setSettingDraftState(prev => {
                                if (prev.scopeKey !== targetScopeKey) {
                                  return prev;
                                }

                                const next = {...prev.values};
                                delete next[clearDraftKey];

                                return {
                                  ...prev,
                                  values: next,
                                  error: null,
                                };
                              });
                            }

                            flashSettingsSaved(targetScopeKey);
                          } else {
                            setSettingDraftState(prev => ({
                              scopeKey: targetScopeKey,
                              values:
                                prev.scopeKey === targetScopeKey
                                  ? prev.values
                                  : {},
                              saved: false,
                              error: res.error,
                            }));
                          }
                        });
                      };

                      const resetButton = canReset ? (
                        <button
                          type="button"
                          aria-label={`Reset ${setting.label}`}
                          onClick={() =>
                            saveImmediate(
                              null,
                              setting.type === 'string' ||
                                setting.type === 'number'
                                ? setting.key
                                : undefined,
                            )
                          }
                          className="cursor-pointer rounded-(--radius-xs) type-caption text-muted-ink underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                        >
                          Reset
                        </button>
                      ) : null;

                      if (setting.type === 'boolean') {
                        const checked = Boolean(effectiveValue);

                        return (
                          <div
                            key={setting.key}
                            className="flex items-start justify-between gap-3 type-caption"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <label
                                  htmlFor={`mod-setting-${setting.key}`}
                                  className="text-ink"
                                >
                                  {setting.label}
                                </label>
                                {resetButton}
                              </div>
                              {setting.description && (
                                <p className="mt-0.5 text-muted-ink">
                                  {setting.description}
                                </p>
                              )}
                            </div>
                            <Switch
                              id={`mod-setting-${setting.key}`}
                              checked={checked}
                              aria-label={setting.label}
                              onCheckedChange={(v: boolean) => saveImmediate(v)}
                            />
                          </div>
                        );
                      }

                      if (setting.type === 'select') {
                        const current =
                          typeof effectiveValue === 'string'
                            ? effectiveValue
                            : (setting.options[0]?.value ?? '');

                        const currentLabel =
                          setting.options.find(o => o.value === current)
                            ?.label ?? current;

                        return (
                          <div
                            key={setting.key}
                            className="flex flex-col gap-1 type-caption"
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex items-center gap-2">
                                <span className="text-ink">
                                  {setting.label}
                                </span>
                                {resetButton}
                              </div>
                              <SettingsSelect
                                small
                                aria-label={setting.label}
                                label={currentLabel}
                                value={current}
                                options={setting.options}
                                onValueChange={val => saveImmediate(val)}
                              />
                            </div>
                            {setting.description && (
                              <p className="text-muted-ink">
                                {setting.description}
                              </p>
                            )}
                          </div>
                        );
                      }

                      const displayed =
                        setting.key in draftSettings
                          ? draftSettings[setting.key]!
                          : effectiveValue !== undefined
                            ? String(effectiveValue)
                            : '';

                      return (
                        <div
                          key={setting.key}
                          className="flex flex-col gap-1 type-caption"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <label
                              htmlFor={`mod-setting-${setting.key}`}
                              className="text-ink"
                            >
                              {setting.label}
                            </label>
                            {resetButton}
                          </div>
                          {setting.description && (
                            <p className="text-muted-ink">
                              {setting.description}
                            </p>
                          )}
                          <Input
                            id={`mod-setting-${setting.key}`}
                            type={setting.type === 'number' ? 'number' : 'text'}
                            min={
                              setting.type === 'number'
                                ? setting.min
                                : undefined
                            }
                            max={
                              setting.type === 'number'
                                ? setting.max
                                : undefined
                            }
                            step={
                              setting.type === 'number'
                                ? setting.step
                                : undefined
                            }
                            value={displayed}
                            onChange={e =>
                              setDraftSetting(setting.key, e.target.value)
                            }
                            onKeyDown={e => {
                              if (e.key === 'Enter' && hasDraftSettings) {
                                e.preventDefault();
                                void saveDraftSettings();
                              }
                            }}
                            placeholder={
                              setting.placeholder ??
                              (setting.default !== undefined
                                ? String(setting.default)
                                : undefined)
                            }
                            className="h-8 type-caption"
                          />
                        </div>
                      );
                    })}
                  </div>
                  {settingsError && (
                    <p
                      role="alert"
                      className="mt-2 type-caption text-error-ink"
                    >
                      {settingsError}
                    </p>
                  )}
                  {(mod.settings.some(
                    s => s.type === 'string' || s.type === 'number',
                  ) ||
                    settingsSavedNotice) && (
                    <div className="mt-2.5 flex items-center gap-2">
                      {mod.settings.some(
                        s => s.type === 'string' || s.type === 'number',
                      ) && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!hasDraftSettings}
                          onClick={() => void saveDraftSettings()}
                        >
                          Save settings
                        </Button>
                      )}
                      {settingsSavedNotice && (
                        <span className="inline-flex items-center gap-1 type-caption text-success-ink">
                          <CheckIcon size={11} />
                          Saved
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Encrypted secrets */}
              {mod.secrets.length > 0 && (
                <div className="border-t border-hairline-soft pt-3.5">
                  <p className="mb-0.5 type-caption font-semibold text-ink">
                    Saved keys
                  </p>
                  <p className="mb-2.5 type-caption text-muted-ink">
                    Stored encrypted on this computer. The agent never sees
                    them.
                  </p>
                  <div className="flex flex-col gap-2">
                    {mod.secrets.map(secret => (
                      <div
                        key={secret.key}
                        className="flex flex-col gap-1 type-caption"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor={`mod-key-${secret.key}`}
                            className="text-ink"
                          >
                            {secret.label}
                          </label>
                          <span className="flex items-center gap-2">
                            <span className="text-muted-ink">
                              {secret.isSet
                                ? 'Saved'
                                : secret.required
                                  ? 'Required'
                                  : 'Not set'}
                            </span>
                            {secret.isSet && (
                              <button
                                type="button"
                                aria-label={`Clear ${secret.label}`}
                                onClick={() =>
                                  void onSaveSecrets({[secret.key]: ''})
                                }
                                className="cursor-pointer rounded-(--radius-xs) type-caption text-muted-ink underline-offset-2 hover:text-error-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                              >
                                Clear
                              </button>
                            )}
                          </span>
                        </div>
                        <Input
                          id={`mod-key-${secret.key}`}
                          type="password"
                          value={draftSecrets[secret.key] ?? ''}
                          onChange={e =>
                            setDraftSecret(secret.key, e.target.value)
                          }
                          placeholder={
                            secret.isSet
                              ? '•••••••• (enter new value to replace)'
                              : (secret.placeholder ?? `Enter ${secret.label}`)
                          }
                          className="h-8 type-caption"
                        />
                      </div>
                    ))}
                  </div>
                  <div className="mt-2.5 flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!hasDraftSecrets}
                      onClick={() => void saveSecrets()}
                    >
                      Save keys
                    </Button>
                    {savedNotice && (
                      <span className="inline-flex items-center gap-1 type-caption text-success-ink">
                        <CheckIcon size={11} />
                        Saved
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {!broken && !needsReview && (
        <div className="border-t border-hairline-soft px-4 py-2.5">
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              onAskLoop(
                `Inspect my "${mod.name}" mod in ${mod.folderPath}, summarize what it currently does, and ask me what I'd like to change.`,
              )
            }
          >
            <SparklesIcon className="size-3.5" />
            Ask Boxy to change it
          </Button>
        </div>
      )}

      <Dialog
        open={confirmRemoveOpen}
        onOpenChange={open => setConfirmRemoveModId(open ? mod.id : null)}
      >
        <DialogContent className="sm:max-w-[420px] gap-4">
          <DialogHeader>
            <DialogTitle>Remove &ldquo;{mod.name}&rdquo;?</DialogTitle>
            <DialogDescription className="break-words">
              {mod.scope === 'workspace'
                ? `This permanently deletes the mod folder from ${mod.workspaceName ?? 'this workspace'} (${mod.folderPath}) and removes any saved keys.`
                : `This permanently deletes the mod folder (${mod.folderPath}) and removes any saved keys.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setConfirmRemoveModId(null)}
            >
              Cancel
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="bg-error-soft text-error-ink hover:bg-error-soft/80 hover:text-error-ink"
              onClick={() => {
                setConfirmRemoveModId(null);
                void onRemove()
                  .then(() => {
                    requestAnimationFrame(() => {
                      const target =
                        document.querySelector<HTMLButtonElement>(
                          '[data-mod-row-id] button',
                        ) ??
                        document.querySelector<HTMLButtonElement>(
                          '[data-mods-new-button]',
                        );

                      target?.focus();
                    });
                  })
                  .catch(() => {
                    // Error notification is handled by useMods().remove.
                  });
              }}
            >
              Remove mod
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
