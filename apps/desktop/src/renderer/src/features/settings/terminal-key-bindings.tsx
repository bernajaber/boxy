import type {
  TerminalKeyAction,
  TerminalKeyBinding,
  TerminalKeyModifier,
} from '@n8n-werk/protocol/host-api/types';
import {
  AlertTriangleIcon,
  CheckIcon,
  KeyboardIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  XIcon,
} from 'lucide-react';
import {
  type FormEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useState,
} from 'react';

import {Field, FieldLabel} from '@/components/field';
import {
  SettingsCard,
  SettingsCount,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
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
import {Input} from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {local} from '@/lib/host';
import {IS_MAC} from '@/lib/platform';
import {chordTokens} from '@/lib/shortcut-labels';
import {registerShortcutsCapture} from '@/lib/shortcuts-capture';
import {refreshTerminalDefaults} from '@/lib/terminal-defaults';
import {
  activeTerminalSource,
  setTerminalSettings,
  useTerminalCatalog,
  useTerminalSettings,
} from '@/lib/terminal-settings';
import {cn} from '@/lib/utils';

import {
  findTerminalKeyConflict,
  findWindowReservation,
  keyFromCode,
  normalizeMods,
  previewTerminalKeyBinding,
  sameKeyCombo,
} from '../../../../shared/terminal-keys';
import {Keycaps} from './shortcut-list';

const ACTION_OPTIONS: {value: TerminalKeyAction; label: string}[] = [
  {value: 'escape', label: 'Send escape sequence'},
  {value: 'hex', label: 'Send hex code'},
  {value: 'text', label: 'Send text'},
  {value: 'ignore', label: 'Ignore key'},
];

const ACTION_BADGE: Record<TerminalKeyAction, string> = {
  escape: 'ESC +',
  hex: 'Hex',
  text: 'Text',
  ignore: 'Ignore',
};

const KEY_LABELS: Record<string, string> = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Backspace: '⌫',
  Delete: '⌦',
  Enter: '↵',
  Escape: 'Esc',
  Tab: '⇥',
  ' ': 'Space',
};

function formatKeyTokens(
  key: string,
  mods: readonly TerminalKeyModifier[],
): string[] {
  const keyLabel =
    KEY_LABELS[key] ?? (key.length === 1 ? key.toUpperCase() : key);

  return chordTokens({mods: normalizeMods(mods), label: keyLabel}, IS_MAC);
}

/** The characters of the window shortcuts main sends to the capture handler (Cmd+W/N/T/,). */
const WINDOW_KEYS = new Set(['w', 'n', 't', ',']);

export function TerminalKeyBindings(): ReactElement {
  const settings = useTerminalSettings();
  const catalog = useTerminalCatalog();
  const appearanceSource = activeTerminalSource();
  const effectiveSyncSource =
    settings.keyBindingsSyncSource ?? appearanceSource;

  const [refreshState, setRefreshState] = useState<'idle' | 'loading' | 'done'>(
    'idle',
  );

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [draftKey, setDraftKey] = useState('');
  const [draftCode, setDraftCode] = useState<string | undefined>(undefined);
  const [draftMods, setDraftMods] = useState<TerminalKeyModifier[]>([]);
  const [draftAction, setDraftAction] = useState<TerminalKeyAction>('escape');
  const [draftValue, setDraftValue] = useState('');
  const [draftLabel, setDraftLabel] = useState('');

  useEffect(() => {
    if (!dialogOpen || !recording) return;

    const unregister = registerShortcutsCapture(char => {
      if (!WINDOW_KEYS.has(char)) return;
      setDraftKey(char);
      setDraftCode(undefined);
      setDraftMods([IS_MAC ? 'meta' : 'ctrl']);
      setRecording(false);
    });

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return;
      const mods: TerminalKeyModifier[] = [];
      if (e.ctrlKey) mods.push('ctrl');
      if (e.altKey) mods.push('alt');
      if (e.shiftKey) mods.push('shift');
      if (e.metaKey) mods.push('meta');

      // On macOS, Option+letter produces accented characters (e.g. "∫") or "Dead".
      // Normalize via e.code so deduplication, matching, and display stay consistent.
      const resolvedKey =
        e.altKey || e.key === 'Dead' ? (keyFromCode(e.code) ?? e.key) : e.key;

      setDraftKey(resolvedKey);
      setDraftCode(e.code || undefined);
      setDraftMods(normalizeMods(mods));
      setRecording(false);
    };

    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      unregister();
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [dialogOpen, recording]);

  const syncedSources = useMemo(
    () =>
      catalog.profiles.filter(
        p => p.source && (p.keyBindings?.length ?? 0) > 0,
      ),
    [catalog.profiles],
  );

  const selectValue = useMemo(() => {
    if (settings.keyBindingsSource === 'sync') {
      return effectiveSyncSource ? `sync:${effectiveSyncSource}` : 'sync';
    }

    return settings.keyBindingsSource;
  }, [settings.keyBindingsSource, effectiveSyncSource]);

  const sourceOptions = useMemo(() => {
    const opts: {value: string; label: string; description?: string}[] = [];
    const seen = new Set<string>();

    for (const profile of syncedSources) {
      const name = profile.source!;
      const count = profile.keyBindings?.length ?? 0;
      seen.add(name);
      opts.push({
        value: `sync:${name}`,
        label: `Synced (${name})`,
        description: `${count} ${count === 1 ? 'mapping' : 'mappings'} from ${name}`,
      });
    }

    if (effectiveSyncSource && !seen.has(effectiveSyncSource)) {
      opts.push({
        value: `sync:${effectiveSyncSource}`,
        label: `Synced (${effectiveSyncSource})`,
        description: `No custom key bindings found in ${effectiveSyncSource}`,
      });
    }

    if (opts.length === 0) {
      opts.push({
        value: 'sync',
        label: 'Synced (Automatic)',
        description: 'Inherit custom keys from your detected terminal',
      });
    }

    opts.push(
      {
        value: 'natural',
        label: 'Natural Text Editing',
        description: 'Word & line navigation defaults',
      },
      {
        value: 'standard',
        label: 'Standard (xterm)',
        description: 'No custom overrides',
      },
    );

    if (settings.keyBindingsSource === 'custom') {
      opts.push({
        value: 'custom',
        label: 'Custom',
        description: effectiveSyncSource
          ? `Local overrides over ${effectiveSyncSource}`
          : 'Custom key bindings',
      });
    }

    return opts;
  }, [syncedSources, effectiveSyncSource, settings.keyBindingsSource]);

  const handleSourceChange = (value: string) => {
    if (value.startsWith('sync:')) {
      const sourceName = value.slice(5);
      setTerminalSettings({
        keyBindingsSource: 'sync',
        keyBindingsSyncSource:
          sourceName === appearanceSource ? null : sourceName,
      });

      return;
    }

    if (value === 'sync') {
      setTerminalSettings({
        keyBindingsSource: 'sync',
        keyBindingsSyncSource: null,
      });

      return;
    }

    if (value === 'natural' || value === 'standard') {
      setTerminalSettings({keyBindingsSource: value});
    }
  };

  const handleRefresh = () => {
    setRefreshState('loading');
    void refreshTerminalDefaults().finally(() => {
      setTimeout(() => {
        setRefreshState('done');
        setTimeout(() => setRefreshState('idle'), 1200);
      }, 250);
    });
  };

  const handleDialogOpenChange = (open: boolean) => {
    setDialogOpen(open);
    if (!open) setRecording(false);
  };

  const isDesktop = Boolean(local());

  const conflict = useMemo(() => {
    if (!draftKey) return null;

    return findTerminalKeyConflict(
      {key: draftKey, mods: draftMods},
      settings.keyBindings,
      editingId,
      IS_MAC,
      isDesktop,
    );
  }, [draftKey, draftMods, settings.keyBindings, editingId, isDesktop]);

  const bytePreview = useMemo(
    () => previewTerminalKeyBinding(draftAction, draftValue),
    [draftAction, draftValue],
  );

  const openNew = () => {
    setEditingId(null);
    setDraftKey('');
    setDraftCode(undefined);
    setDraftMods([]);
    setDraftAction('escape');
    setDraftValue('');
    setDraftLabel('');
    setRecording(false);
    setDialogOpen(true);
  };

  const openEdit = (binding: TerminalKeyBinding) => {
    setEditingId(binding.id);
    setDraftKey(binding.key);
    setDraftCode(binding.code);
    setDraftMods(binding.mods);
    setDraftAction(binding.action);
    setDraftValue(binding.value);
    setDraftLabel(binding.label ?? '');
    setRecording(false);
    setDialogOpen(true);
  };

  const handleActionChange = (nextAction: TerminalKeyAction) => {
    if (nextAction === draftAction) return;
    setDraftAction(nextAction);
    setDraftValue('');
  };

  const saveDraft = () => {
    if (!draftKey || !bytePreview.ok || conflict?.scope === 'window') return;
    const normalizedValue =
      draftAction === 'ignore'
        ? ''
        : draftAction === 'hex'
          ? draftValue.trim()
          : draftValue;

    const nextItem: TerminalKeyBinding = {
      id: editingId ?? `custom-${Date.now()}`,
      key: draftKey,
      ...(draftCode ? {code: draftCode} : {}),
      mods: normalizeMods(draftMods),
      action: draftAction,
      value: normalizedValue,
      ...(draftLabel.trim() ? {label: draftLabel.trim()} : {}),
      origin: 'Custom',
    };

    const nextList = editingId
      ? settings.keyBindings
          .filter(
            item => item.id === editingId || !sameKeyCombo(item, nextItem),
          )
          .map(item => (item.id === editingId ? nextItem : item))
      : [
          ...settings.keyBindings.filter(item => !sameKeyCombo(item, nextItem)),
          nextItem,
        ];

    setTerminalSettings({
      keyBindingsSource: 'custom',
      keyBindings: nextList,
    });

    handleDialogOpenChange(false);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    saveDraft();
  };

  const removeBinding = (id: string) => {
    setTerminalSettings({
      keyBindingsSource: 'custom',
      keyBindings: settings.keyBindings.filter(item => item.id !== id),
    });
  };

  const activeCount = settings.keyBindings.filter(
    b => !findWindowReservation(b, IS_MAC, isDesktop),
  ).length;

  const skippedCount = settings.keyBindings.length - activeCount;

  const sourceDescription =
    settings.keyBindingsSource === 'sync' && effectiveSyncSource
      ? `Synced from ${effectiveSyncSource}. Editing any row creates a local override.`
      : settings.keyBindingsSource === 'custom'
        ? effectiveSyncSource
          ? `Customizing ${effectiveSyncSource} mappings with local overrides.`
          : 'Using custom local key bindings.'
        : 'Start from a detected terminal config or built-in preset.';

  const isBlockingConflict = conflict?.scope === 'window';

  return (
    <>
      <SettingsSection
        id="terminal-key-bindings"
        title="Key bindings"
        hint="Synced from your detected terminal app or customized per key."
      >
        <SettingsCard>
          <SettingsRow title="Key source" description={sourceDescription}>
            <div className="flex items-center gap-1.5">
              <SettingsSelect
                aria-label="Key source"
                label={
                  sourceOptions.find(o => o.value === selectValue)?.label ??
                  'Synced'
                }
                value={selectValue}
                options={sourceOptions}
                onValueChange={handleSourceChange}
              />
              {settings.keyBindingsSource === 'sync' && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label={
                          effectiveSyncSource
                            ? `Refresh keys from ${effectiveSyncSource}`
                            : 'Refresh terminal keys'
                        }
                        className="size-8 text-muted-ink hover:text-ink"
                        onClick={handleRefresh}
                      />
                    }
                  >
                    {refreshState === 'done' ? (
                      <CheckIcon size={13} className="text-ink" />
                    ) : (
                      <RefreshCwIcon
                        size={13}
                        className={cn(
                          refreshState === 'loading' && 'animate-spin',
                        )}
                      />
                    )}
                  </TooltipTrigger>
                  <TooltipContent>
                    {refreshState === 'done'
                      ? 'Refreshed'
                      : effectiveSyncSource
                        ? `Re-read ${effectiveSyncSource} config`
                        : 'Re-read terminal configs'}
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
          </SettingsRow>

          <div className="flex flex-col gap-3 border-t border-hairline-soft py-4">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2">
                <div className="type-small font-medium text-ink">Mappings</div>
                <SettingsCount>{activeCount}</SettingsCount>
                {skippedCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-(--radius-xs) bg-warning-soft px-1.5 py-0.5 text-[11px] font-medium text-warning-ink">
                    <AlertTriangleIcon size={11} />
                    {skippedCount} reserved
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {settings.keyBindingsSource === 'custom' &&
                  effectiveSyncSource && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 gap-1.5 px-2.5 text-xs text-muted-ink hover:text-ink"
                      onClick={() =>
                        handleSourceChange(`sync:${effectiveSyncSource}`)
                      }
                    >
                      <RotateCcwIcon size={12} />
                      Reset to {effectiveSyncSource}
                    </Button>
                  )}
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 px-2.5 text-xs"
                  onClick={openNew}
                >
                  <PlusIcon size={12} />
                  Add binding
                </Button>
              </div>
            </div>

            {settings.keyBindings.length === 0 ? (
              <div className="rounded-(--radius-control) border border-dashed border-hairline px-4 py-5 text-center type-small text-muted-ink">
                No custom key bindings. Using xterm defaults.
              </div>
            ) : (
              <div className="divide-y divide-hairline-soft rounded-(--radius-control) border border-hairline bg-surface/50">
                {settings.keyBindings.map(binding => {
                  const reservedBy = findWindowReservation(
                    binding,
                    IS_MAC,
                    isDesktop,
                  );

                  return (
                    <div
                      key={binding.id}
                      className={cn(
                        'group flex items-center gap-3 px-3 py-2 transition-colors hover:bg-floor-hover',
                        reservedBy && 'opacity-60',
                      )}
                    >
                      <div className="min-w-20 shrink-0">
                        <span className="inline-flex shrink-0 items-center gap-1">
                          <Keycaps
                            tokens={formatKeyTokens(binding.key, binding.mods)}
                            size="sm"
                          />
                        </span>
                      </div>

                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="inline-flex shrink-0 items-center rounded-(--radius-xs) bg-surface-soft px-1.5 py-0.5 text-[11px] font-medium text-muted-ink">
                          {ACTION_BADGE[binding.action]}
                        </span>
                        {binding.action !== 'ignore' && (
                          <code className="max-w-[50%] shrink-0 truncate font-mono text-xs text-ink">
                            {binding.value}
                          </code>
                        )}
                        {binding.label && (
                          <span className="min-w-0 truncate type-caption text-muted-soft">
                            {binding.label}
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {reservedBy ? (
                          <span className="inline-flex items-center gap-1 rounded-(--radius-xs) bg-warning-soft px-1.5 py-0.5 text-[11px] text-warning-ink">
                            Skipped · {reservedBy}
                          </span>
                        ) : (
                          settings.keyBindingsSource === 'custom' &&
                          binding.origin && (
                            <span
                              className={cn(
                                'rounded-(--radius-xs) px-1.5 py-0.5 text-[11px]',
                                binding.origin === 'Custom'
                                  ? 'bg-surface-soft font-medium text-ink'
                                  : 'text-muted-soft',
                              )}
                            >
                              {binding.origin}
                            </span>
                          )
                        )}

                        <div className="flex items-center gap-0.5 opacity-60 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={`Edit ${binding.label ?? binding.key}`}
                            className="size-7 text-muted-soft hover:text-ink"
                            onClick={() => openEdit(binding)}
                          >
                            <PencilIcon size={12} />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={`Remove ${binding.label ?? binding.key}`}
                            className="size-7 text-muted-soft hover:text-ink"
                            onClick={() => removeBinding(binding.id)}
                          >
                            <XIcon size={13} />
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </SettingsCard>
      </SettingsSection>

      <Dialog open={dialogOpen} onOpenChange={handleDialogOpenChange}>
        <DialogContent className="sm:max-w-[440px]">
          <form className="contents" onSubmit={handleSubmit}>
            <DialogHeader>
              <DialogTitle>
                {editingId ? 'Edit key binding' : 'Add key binding'}
              </DialogTitle>
              <DialogDescription>
                Intercept a key combination inside focused terminal tabs and
                send a custom sequence to the shell.
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-4 py-1">
              <Field>
                <FieldLabel htmlFor="tkb-shortcut">Shortcut</FieldLabel>
                <button
                  id="tkb-shortcut"
                  type="button"
                  onClick={() => setRecording(r => !r)}
                  className={cn(
                    'flex h-10 w-full items-center justify-between rounded-(--radius-control) border px-3 text-left transition-colors',
                    recording
                      ? 'border-cta bg-cta/8 text-ink ring-2 ring-attention-ring'
                      : 'border-hairline bg-surface hover:border-hairline-strong',
                  )}
                >
                  {recording ? (
                    <span className="flex items-center gap-2 type-small text-ink">
                      <KeyboardIcon size={14} />
                      Press a key combination…
                    </span>
                  ) : draftKey ? (
                    <span className="inline-flex shrink-0 items-center gap-1">
                      <Keycaps
                        tokens={formatKeyTokens(draftKey, draftMods)}
                        size="md"
                      />
                    </span>
                  ) : (
                    <span className="type-small text-muted-soft">
                      Click to record shortcut
                    </span>
                  )}
                  <span className="type-caption text-muted-soft">
                    {recording ? 'Listening' : 'Record'}
                  </span>
                </button>

                {conflict && (
                  <div
                    className={cn(
                      'flex items-start gap-2 rounded-(--radius-control) border px-3 py-2 type-caption text-ink',
                      isBlockingConflict
                        ? 'border-error-ink/20 bg-error-soft'
                        : 'border-warning-ink/25 bg-warning-soft',
                    )}
                  >
                    <AlertTriangleIcon
                      size={14}
                      className={cn(
                        'mt-0.5 shrink-0',
                        isBlockingConflict
                          ? 'text-error-ink'
                          : 'text-warning-ink',
                      )}
                    />
                    <span>
                      {conflict.scope === 'window' && (
                        <>
                          Reserved by window shortcut{' '}
                          <strong>{conflict.label}</strong>.
                        </>
                      )}
                      {conflict.scope === 'app' && (
                        <>
                          Conflicts with Boxy&apos;s{' '}
                          <strong>{conflict.label}</strong> shortcut. Takes
                          priority only when a terminal is focused.
                        </>
                      )}
                      {conflict.scope === 'terminal' && (
                        <>
                          Overrides built-in terminal shortcut{' '}
                          <strong>{conflict.label}</strong>.
                        </>
                      )}
                      {conflict.scope === 'duplicate' && (
                        <>
                          Replaces existing mapping for{' '}
                          <strong>{conflict.label}</strong>.
                        </>
                      )}
                    </span>
                  </div>
                )}
              </Field>

              <Field>
                <FieldLabel htmlFor="tkb-action">Action</FieldLabel>
                <Select
                  value={draftAction}
                  onValueChange={v => {
                    if (v) handleActionChange(v as TerminalKeyAction);
                  }}
                >
                  <SelectTrigger id="tkb-action" className="w-full">
                    <SelectValue>
                      {ACTION_OPTIONS.find(o => o.value === draftAction)?.label}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent align="start">
                    {ACTION_OPTIONS.map(opt => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              {draftAction !== 'ignore' && (
                <Field>
                  <FieldLabel htmlFor="tkb-value">
                    {draftAction === 'escape'
                      ? 'Escape sequence'
                      : draftAction === 'hex'
                        ? 'Hex bytes'
                        : 'Text to send'}
                  </FieldLabel>
                  <Input
                    id="tkb-value"
                    value={draftValue}
                    onChange={e => setDraftValue(e.target.value)}
                    placeholder={
                      draftAction === 'escape'
                        ? 'b'
                        : draftAction === 'hex'
                          ? '0x1b 0x62'
                          : '\\x1b\\r'
                    }
                    className="font-mono text-xs"
                  />
                  <div
                    className={cn(
                      'font-mono text-[11px]',
                      bytePreview.ok ? 'text-muted-soft' : 'text-error-ink',
                    )}
                  >
                    {bytePreview.ok
                      ? `Sends: ${bytePreview.text}`
                      : bytePreview.error}
                  </div>
                </Field>
              )}

              <Field>
                <FieldLabel htmlFor="tkb-label">
                  Label{' '}
                  <span className="font-normal text-muted-soft">
                    (optional)
                  </span>
                </FieldLabel>
                <Input
                  id="tkb-label"
                  value={draftLabel}
                  onChange={e => setDraftLabel(e.target.value)}
                  placeholder="e.g. Word left"
                  className="text-xs"
                />
              </Field>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => handleDialogOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={!draftKey || !bytePreview.ok || isBlockingConflict}
              >
                {editingId ? 'Save changes' : 'Add binding'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
