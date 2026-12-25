import type {
  ModGroup,
  ModPermission,
  ModSettingValue,
  ModSettingView,
  ModView,
} from '@n8n-werk/protocol/host-api/mods';
import {
  CheckIcon,
  ChevronRightIcon,
  FolderOpenIcon,
  MoreHorizontalIcon,
  SparklesIcon,
  Trash2Icon,
} from 'lucide-react';
import {useRef, useState} from 'react';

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
  'threads.prompt': 'Add dynamic context to threads',
  'threads.approvals': 'Answer approval prompts',
  'threads.attachments': 'Save and read thread attachments',
  'agent.tools': 'Register tools that agents can call in threads and bots',
  'bots.read': 'See your bots',
  'bots.events': 'React when bots change',
  'bots.prompt': 'Add instructions to bots',
  'ui.slots': 'Add panels, pages, badges, and commands to Boxy',
  'browser.open':
    'Open local URLs in your signed-in Boxy browser without another prompt',
  'workspace.read': 'Read workspace and thread metadata',
  'mcp.read': 'Read data from connected MCP apps',
  network: 'Connect to the internet',
};

export function ModRightSidebar({
  mod,
  groups,
  paused,
  onToggle,
  onRetry,
  onApprove,
  onChangeGroup,
  onSaveSecrets,
  onSaveSettings,
  onOpenFolder,
  onRemove,
  onAskLoop,
}: {
  mod: ModView;
  groups: readonly ModGroup[];
  paused: boolean;
  onToggle: (enabled: boolean) => Promise<void>;
  /** Resolves to whether the mod works now. */
  onRetry: () => Promise<boolean>;
  onApprove: () => Promise<void>;
  onChangeGroup: (groupId: string) => Promise<void>;
  onSaveSecrets: (secrets: Record<string, string>) => Promise<void>;
  onSaveSettings: (
    settings: Record<string, ModSettingValue | null>,
  ) => Promise<{ok: true} | {ok: false; error: string}>;
  onOpenFolder: () => Promise<void>;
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
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [draftState, setDraftState] = useState<{
    modId: string;
    secrets: Record<string, string>;
    saved: boolean;
  }>({modId: mod.id, secrets: {}, saved: false});

  const [settingDraftState, setSettingDraftState] = useState<{
    modId: string;
    values: Record<string, string>;
    saved: boolean;
    error: string | null;
  }>({modId: mod.id, values: {}, saved: false, error: null});

  const draftSettings =
    settingDraftState.modId === mod.id ? settingDraftState.values : {};

  const settingsSavedNotice =
    settingDraftState.modId === mod.id ? settingDraftState.saved : false;

  const settingsError =
    settingDraftState.modId === mod.id ? settingDraftState.error : null;

  function setDraftSetting(key: string, value: string) {
    setSettingDraftState(prev => ({
      modId: mod.id,
      values: {...(prev.modId === mod.id ? prev.values : {}), [key]: value},
      saved: false,
      error: null,
    }));
  }

  function flashSettingsSaved(targetModId: string) {
    setSettingDraftState(prev => ({
      modId: targetModId,
      values: prev.modId === targetModId ? prev.values : {},
      saved: true,
      error: null,
    }));

    setTimeout(() => {
      setSettingDraftState(prev =>
        prev.modId === targetModId ? {...prev, saved: false} : prev,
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
            modId: mod.id,
            values: prev.modId === mod.id ? prev.values : {},
            saved: false,
            error: `"${spec.label}" must be a valid number.`,
          }));

          return;
        }

        if (spec.min !== undefined && parsed < spec.min) {
          setSettingDraftState(prev => ({
            modId: mod.id,
            values: prev.modId === mod.id ? prev.values : {},
            saved: false,
            error: `"${spec.label}" must be at least ${spec.min}.`,
          }));

          return;
        }

        if (spec.max !== undefined && parsed > spec.max) {
          setSettingDraftState(prev => ({
            modId: mod.id,
            values: prev.modId === mod.id ? prev.values : {},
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
    const targetModId = mod.id;
    const result = await onSaveSettings(patch);

    if (!result.ok) {
      setSettingDraftState(prev => ({
        modId: targetModId,
        values: prev.modId === targetModId ? prev.values : {},
        saved: false,
        error: result.error,
      }));

      return;
    }

    setSettingDraftState({
      modId: targetModId,
      values: {},
      saved: true,
      error: null,
    });

    setTimeout(() => {
      setSettingDraftState(prev =>
        prev.modId === targetModId ? {...prev, saved: false} : prev,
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
    await onSaveSecrets(nonEmpty);
    setDraftState({modId: targetModId, secrets: {}, saved: true});
    setTimeout(() => {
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
              <DropdownMenuItem onClick={() => void onOpenFolder()}>
                <FolderOpenIcon className="size-3.5" />
                Open folder
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => setConfirmRemoveOpen(true)}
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
            <div className="mt-3 flex items-center gap-2">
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
              )}
              <div className="flex items-center justify-between gap-3 type-caption">
                <span className="text-ink">Group</span>
                <SettingsSelect
                  small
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
                (mod.mcp && Object.keys(mod.mcp).length > 0)) && (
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
                        Connected MCP tools (read-only)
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
                              ? 'all read-only tools'
                              : tools.join(', ')}
                          </li>
                        ))}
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
                  <p className="mb-2.5 type-caption font-semibold text-ink">
                    Settings
                  </p>
                  <div className="flex flex-col gap-3">
                    {mod.settings.map(setting => {
                      if (setting.type === 'boolean') {
                        const checked = Boolean(setting.value);

                        return (
                          <div
                            key={setting.key}
                            className="flex items-start justify-between gap-3 type-caption"
                          >
                            <div className="min-w-0 flex-1">
                              <label
                                htmlFor={`mod-setting-${setting.key}`}
                                className="text-ink"
                              >
                                {setting.label}
                              </label>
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
                              onCheckedChange={(v: boolean) => {
                                const targetModId = mod.id;
                                void onSaveSettings({[setting.key]: v}).then(
                                  res => {
                                    if (res.ok) {
                                      flashSettingsSaved(targetModId);
                                    } else {
                                      setSettingDraftState(prev => ({
                                        modId: targetModId,
                                        values:
                                          prev.modId === targetModId
                                            ? prev.values
                                            : {},
                                        saved: false,
                                        error: res.error,
                                      }));
                                    }
                                  },
                                );
                              }}
                            />
                          </div>
                        );
                      }

                      if (setting.type === 'select') {
                        const current =
                          typeof setting.value === 'string'
                            ? setting.value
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
                              <span className="text-ink">{setting.label}</span>
                              <SettingsSelect
                                small
                                label={currentLabel}
                                value={current}
                                options={setting.options}
                                onValueChange={val => {
                                  const targetModId = mod.id;
                                  void onSaveSettings({
                                    [setting.key]: val,
                                  }).then(res => {
                                    if (res.ok) {
                                      flashSettingsSaved(targetModId);
                                    } else {
                                      setSettingDraftState(prev => ({
                                        modId: targetModId,
                                        values:
                                          prev.modId === targetModId
                                            ? prev.values
                                            : {},
                                        saved: false,
                                        error: res.error,
                                      }));
                                    }
                                  });
                                }}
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
                          : setting.value !== undefined
                            ? String(setting.value)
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
                            {setting.isSet && (
                              <button
                                type="button"
                                aria-label={`Reset ${setting.label}`}
                                onClick={() => {
                                  const targetModId = mod.id;
                                  setSettingDraftState(prev => {
                                    if (prev.modId !== mod.id) return prev;
                                    const next = {...prev.values};
                                    delete next[setting.key];

                                    return {
                                      ...prev,
                                      values: next,
                                      error: null,
                                    };
                                  });

                                  void onSaveSettings({
                                    [setting.key]: null,
                                  }).then(res => {
                                    if (res.ok) {
                                      flashSettingsSaved(targetModId);
                                    } else {
                                      setSettingDraftState(prev => ({
                                        modId: targetModId,
                                        values:
                                          prev.modId === targetModId
                                            ? prev.values
                                            : {},
                                        saved: false,
                                        error: res.error,
                                      }));
                                    }
                                  });
                                }}
                                className="cursor-pointer rounded-(--radius-xs) type-caption text-muted-ink underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                              >
                                Reset
                              </button>
                            )}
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

      <Dialog open={confirmRemoveOpen} onOpenChange={setConfirmRemoveOpen}>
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
              onClick={() => setConfirmRemoveOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="bg-error-soft text-error-ink hover:bg-error-soft/80 hover:text-error-ink"
              onClick={() => {
                setConfirmRemoveOpen(false);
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
