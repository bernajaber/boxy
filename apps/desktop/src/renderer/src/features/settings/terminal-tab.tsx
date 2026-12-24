import type {CliInstallStatus} from '@n8n-werk/protocol/host-api/ipc';
import type {
  InstalledFont,
  TerminalShellConfig,
  TerminalShellEnvVar,
} from '@n8n-werk/protocol/host-api/types';
import {PlusIcon, RotateCcwIcon, XIcon} from 'lucide-react';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {SearchSelect, type SearchSelectGroup} from '@/components/search-select';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {useReducedMotion} from '@/lib/accessibility';
import {deferred} from '@/lib/deferred';
import {local} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {refreshTerminalDefaults} from '@/lib/terminal-defaults';
import {
  isDefaultTerminalSettings,
  isTerminalCursorStyle,
  resetTerminalSettings,
  setTerminalSettings,
  type TerminalCursorStyle,
  useTerminalSettings,
} from '@/lib/terminal-settings';

import {
  TerminalAdvanced,
  TerminalClipboardEssentials,
} from './terminal-controls';
import {TerminalKeyBindings} from './terminal-key-bindings';
import {TerminalThemes} from './terminal-themes';

const DEFAULT_SHELL_CONFIG: TerminalShellConfig = {
  shell: '',
  args: '',
  startupCommand: '',
  env: [],
};

const FONT_SIZES = [10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24];

const LINE_HEIGHTS = [1, 1.1, 1.2, 1.35, 1.5, 1.65, 1.8];

const CURSOR_STYLE_OPTIONS: {value: TerminalCursorStyle; label: string}[] = [
  {value: 'block', label: 'Block'},
  {value: 'bar', label: 'Bar'},
  {value: 'underline', label: 'Underline'},
];

const SCROLLBACK_VALUES = [1000, 5000, 10000, 25000, 50000];

const FALLBACK_MONO_FONTS: InstalledFont[] = [
  'Cascadia Code',
  'Consolas',
  'Courier New',
  'Fira Code',
  'JetBrains Mono',
  'Menlo',
  'Monaco',
  'SF Mono',
  'Ubuntu Mono',
].map(family => ({family, monospace: true}));

const WEB_MONO_HINT =
  /\b(mono|code|console|terminal|courier|menlo|monaco|consolas|iosevka|hack|inconsolata|meslo|fantasque|hasklig|victor|hermit|profont|terminus|0xproto|pragmata)\b/i;

interface LocalFontData {
  family: string;
}

async function queryBrowserFonts(): Promise<InstalledFont[]> {
  const query = (
    window as Window & {queryLocalFonts?: () => Promise<LocalFontData[]>}
  ).queryLocalFonts;

  if (typeof query !== 'function') return [];

  try {
    const entries = await query();
    const families = new Set<string>();

    for (const item of entries) {
      const name = item.family?.trim();
      if (name && !name.startsWith('.')) families.add(name);
    }

    return Array.from(families)
      .sort((a, b) => a.localeCompare(b, undefined, {sensitivity: 'base'}))
      .map(family => ({family, monospace: WEB_MONO_HINT.test(family)}));
  } catch {
    return [];
  }
}

const PRESET_SHELLS = [
  {value: '', label: 'System default ($SHELL)'},
  {value: '/bin/zsh', label: '/bin/zsh'},
  {value: '/bin/bash', label: '/bin/bash'},
  {value: '/opt/homebrew/bin/fish', label: '/opt/homebrew/bin/fish'},
  {value: '/opt/homebrew/bin/nu', label: '/opt/homebrew/bin/nu'},
  {value: '__custom__', label: 'Custom path…'},
];

const PRESET_SHELL_VALUES = new Set(
  PRESET_SHELLS.map(o => o.value).filter(v => v !== '__custom__'),
);

function isDefaultShellConfig(cfg: TerminalShellConfig): boolean {
  return (
    cfg.shell === '' &&
    cfg.args === '' &&
    cfg.startupCommand === '' &&
    cfg.env.length === 0
  );
}

interface EnvRow extends TerminalShellEnvVar {
  id: string;
}

let nextEnvId = 1;
const toEnvRows = (env: TerminalShellEnvVar[]): EnvRow[] =>
  env.map(item => ({id: `env-${nextEnvId++}`, ...item}));

const stripEnvIds = (rows: EnvRow[]): TerminalShellEnvVar[] =>
  rows.map(({key, value}) => ({key, value}));

const TerminalSample = deferred(() =>
  import('./terminal-sample').then(m => m.TerminalSample),
);

/** Why this app can't put `werk` on PATH, by `CliInstallStatus` reason. */
const CLI_UNAVAILABLE: Record<
  Extract<CliInstallStatus, {state: 'unavailable'}>['reason'],
  string
> = {
  'not-mac': 'Available in Boxy for macOS.',
  'not-packaged': 'Available in the installed app, not in a dev build.',
  'not-in-applications': 'Move Boxy to Applications to install it.',
};

/** What the Werk CLI row says for `status`. */
function cliDescription(status: CliInstallStatus | null): string {
  switch (status?.state) {
    case 'unavailable':
      return CLI_UNAVAILABLE[status.reason];
    case 'installed':
      return status.shadowedBy
        ? `Installed at ${status.path}, but a new terminal runs ${status.shadowedBy} first.`
        : `Installed at ${status.path}.`;
    case 'other':
      return status.target
        ? `${status.path} points to ${status.target}.`
        : `${status.path} belongs to something else.`;
    default:
      return 'Run Boxy from any terminal as werk.';
  }
}

/** Puts `werk` on PATH as this app's agent CLI, or takes it off; read again when the window regains focus. */
function CliInstallRow({
  api,
}: {
  api: NonNullable<ReturnType<typeof local>>;
}): ReactElement {
  const [status, setStatus] = useState<CliInstallStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(() => {
    void api.cliInstallStatus().then(
      next => mounted.current && setStatus(next),
      (err: unknown) => mounted.current && setError(ipcErrorMessage(err)),
    );
  }, [api]);

  useEffect(() => {
    mounted.current = true;
    refresh();
    window.addEventListener('focus', refresh);

    return () => {
      mounted.current = false;
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);

  const run = async (call: () => Promise<CliInstallStatus>) => {
    setBusy(true);
    setError(null);

    try {
      const next = await call();
      if (mounted.current) setStatus(next);
    } catch (err) {
      if (!mounted.current) return;
      setError(ipcErrorMessage(err));
      refresh();
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const install = () => {
    const replace = status?.state === 'other';

    if (
      replace &&
      !confirm(
        `Replace ${status.path}? It isn't Boxy's. Boxy puts its own werk command there instead.`,
      )
    )
      return;

    void run(() => api.installCli(replace));
  };

  return (
    // After the Environment list, which isn't a row, so the rows' own divider doesn't apply.
    <SettingsRow
      title="Werk CLI"
      className="border-t border-hairline-soft"
      description={
        <>
          {cliDescription(status)}
          {error && (
            <span role="alert" className="mt-1 block text-danger">
              {error}
            </span>
          )}
        </>
      }
    >
      {status?.state === 'installed' && (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => void run(() => api.uninstallCli())}
        >
          Uninstall CLI
        </Button>
      )}
      {(status?.state === 'missing' || status?.state === 'other') && (
        <Button variant="outline" disabled={busy} onClick={install}>
          Install CLI
        </Button>
      )}
    </SettingsRow>
  );
}

export function TerminalTab({blurb}: {blurb: string}): ReactElement {
  const settings = useTerminalSettings();
  const reduced = useReducedMotion();
  useEffect(() => {
    void refreshTerminalDefaults();
  }, []);

  const localApi = local();
  const [shell, setShell] = useState('');
  const [customShell, setCustomShell] = useState(false);
  const [args, setArgs] = useState('');
  const [startupCommand, setStartupCommand] = useState('');
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);
  const [shellLoaded, setShellLoaded] = useState(!localApi);
  const [installedFonts, setInstalledFonts] = useState<InstalledFont[] | null>(
    null,
  );

  const [fontsLoading, setFontsLoading] = useState(Boolean(localApi));

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingConfig = useRef<TerminalShellConfig | null>(null);

  const flushShellSave = useCallback(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }

    const next = pendingConfig.current;
    pendingConfig.current = null;

    if (next && localApi) {
      void localApi.setTerminalShellConfig(next).catch(() => undefined);
    }
  }, [localApi]);

  const scheduleShellSave = useCallback(
    (next: TerminalShellConfig, immediate = false) => {
      if (!localApi) return;
      pendingConfig.current = next;

      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }

      if (immediate) {
        flushShellSave();
      } else {
        saveTimer.current = setTimeout(flushShellSave, 250);
      }
    },
    [flushShellSave, localApi],
  );

  useEffect(() => {
    if (!localApi) return;
    let active = true;

    void localApi
      .terminalShellConfig()
      .then(cfg => {
        if (!active) return;
        setShell(cfg.shell);
        setCustomShell(
          Boolean(cfg.shell) && !PRESET_SHELL_VALUES.has(cfg.shell),
        );

        setArgs(cfg.args);
        setStartupCommand(cfg.startupCommand);
        setEnvRows(toEnvRows(cfg.env));
        setShellLoaded(true);
      })
      .catch(() => {
        if (active) setShellLoaded(true);
      });

    return () => {
      active = false;
      flushShellSave();
    };
  }, [flushShellSave, localApi]);

  useEffect(() => {
    if (!localApi) return;
    let active = true;

    void localApi
      .listInstalledFonts()
      .then(fonts => {
        if (!active) return;
        setInstalledFonts(fonts.length > 0 ? fonts : FALLBACK_MONO_FONTS);
        setFontsLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setInstalledFonts(FALLBACK_MONO_FONTS);
        setFontsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [localApi]);

  const handleFontPickerOpenChange = useCallback(
    (open: boolean) => {
      if (!open || localApi || installedFonts !== null || fontsLoading) return;
      setFontsLoading(true);

      void queryBrowserFonts().then(fonts => {
        setInstalledFonts(fonts.length > 0 ? fonts : FALLBACK_MONO_FONTS);
        setFontsLoading(false);
      });
    },
    [fontsLoading, installedFonts, localApi],
  );

  const fontGroups = useMemo<SearchSelectGroup[]>(() => {
    const fonts = installedFonts ?? [];
    const current = settings.fontFamily.trim();
    const hasCurrent = !current || fonts.some(font => font.family === current);

    const topOptions = [{value: '', label: 'Theme default'}];

    if (!hasCurrent) {
      topOptions.push({value: current, label: current});
    }

    const groups: SearchSelectGroup[] = [{options: topOptions}];
    const mono = fonts.filter(font => font.monospace);
    const other = fonts.filter(font => !font.monospace);

    if (mono.length > 0) {
      groups.push({
        label: 'Monospace',
        options: mono.map(font => ({value: font.family, label: font.family})),
      });
    }

    if (other.length > 0) {
      groups.push({
        label: mono.length > 0 ? 'Other fonts' : 'Installed fonts',
        options: other.map(font => ({value: font.family, label: font.family})),
      });
    }

    return groups;
  }, [installedFonts, settings.fontFamily]);

  const currentShellConfig = useMemo<TerminalShellConfig>(
    () => ({
      shell,
      args,
      startupCommand,
      env: stripEnvIds(envRows),
    }),
    [shell, args, startupCommand, envRows],
  );

  const updateShellConfig = (
    patch: Partial<TerminalShellConfig>,
    immediate = false,
  ) => {
    const next: TerminalShellConfig = {...currentShellConfig, ...patch};
    scheduleShellSave(next, immediate);
  };

  const hasChanges =
    !isDefaultTerminalSettings() ||
    (Boolean(localApi) && !isDefaultShellConfig(currentShellConfig));

  const resetAll = () => {
    resetTerminalSettings();

    if (localApi) {
      setShell('');
      setCustomShell(false);
      setArgs('');
      setStartupCommand('');
      setEnvRows([]);
      scheduleShellSave(DEFAULT_SHELL_CONFIG, true);
    }
  };

  const selectShellValue = customShell ? '__custom__' : shell;

  const sizeValue =
    settings.fontSize === null ? 'default' : String(settings.fontSize);

  const fontSizeOptions = useMemo(() => {
    const sizes =
      settings.fontSize !== null && !FONT_SIZES.includes(settings.fontSize)
        ? [...FONT_SIZES, settings.fontSize].sort((a, b) => a - b)
        : FONT_SIZES;

    return [
      {value: 'default', label: 'Default'},
      ...sizes.map(n => ({value: String(n), label: `${n}px`})),
    ];
  }, [settings.fontSize]);

  const lineHeightValue =
    settings.lineHeight === null ? 'default' : String(settings.lineHeight);

  const lineHeightOptions = useMemo(() => {
    const heights =
      settings.lineHeight !== null &&
      !LINE_HEIGHTS.includes(settings.lineHeight)
        ? [...LINE_HEIGHTS, settings.lineHeight].sort((a, b) => a - b)
        : LINE_HEIGHTS;

    return [
      {value: 'default', label: 'Default'},
      ...heights.map(n => ({value: String(n), label: `${n}×`})),
    ];
  }, [settings.lineHeight]);

  const scrollbackValue = String(settings.scrollback);

  const scrollbackOptions = useMemo(() => {
    const values = SCROLLBACK_VALUES.includes(settings.scrollback)
      ? SCROLLBACK_VALUES
      : [...SCROLLBACK_VALUES, settings.scrollback].sort((a, b) => a - b);

    return values.map(n => ({
      value: String(n),
      label: `${n.toLocaleString()} lines`,
    }));
  }, [settings.scrollback]);

  return (
    <>
      <SettingsHeader title="Terminal" description={blurb}>
        {hasChanges && (
          <Button
            size="sm"
            variant="ghost"
            className="h-8 gap-1.5 text-muted-ink hover:text-ink"
            onClick={resetAll}
          >
            <RotateCcwIcon size={13} />
            Reset
          </Button>
        )}
      </SettingsHeader>

      <SettingsSection
        title="Appearance"
        hint="Updates open terminal tabs live."
      >
        <SettingsCard>
          <TerminalThemes />
          <SettingsRow
            title="Font family"
            description="Any font installed on this computer."
          >
            <SearchSelect
              aria-label="Font family"
              variant="filled"
              align="end"
              look="command"
              value={settings.fontFamily.trim()}
              onValueChange={fontFamily => setTerminalSettings({fontFamily})}
              onOpenChange={handleFontPickerOpenChange}
              groups={fontGroups}
              placeholder="Theme default"
              searchPlaceholder="Search fonts…"
              emptyText={fontsLoading ? 'Loading fonts…' : 'No matching fonts.'}
            />
          </SettingsRow>

          <SettingsRow
            title="Font size & spacing"
            description="Text size and row height."
          >
            <div className="flex items-center gap-2">
              <SettingsSelect
                aria-label="Font size"
                label={
                  fontSizeOptions.find(o => o.value === sizeValue)?.label ??
                  `${settings.fontSize}px`
                }
                value={sizeValue}
                options={fontSizeOptions}
                onValueChange={value => {
                  if (value === 'default')
                    setTerminalSettings({fontSize: null});
                  else setTerminalSettings({fontSize: Number(value)});
                }}
              />
              <SettingsSelect
                aria-label="Line height"
                label={
                  lineHeightOptions.find(o => o.value === lineHeightValue)
                    ?.label ?? `${settings.lineHeight}×`
                }
                value={lineHeightValue}
                options={lineHeightOptions}
                onValueChange={value => {
                  if (value === 'default')
                    setTerminalSettings({lineHeight: null});
                  else setTerminalSettings({lineHeight: Number(value)});
                }}
              />
            </div>
          </SettingsRow>

          <SettingsRow
            title="Font ligatures"
            description="Combine sequences like => and !== when your font supports them."
          >
            <Switch
              aria-label="Font ligatures"
              checked={settings.ligatures}
              onCheckedChange={checked =>
                setTerminalSettings({ligatures: checked})
              }
            />
          </SettingsRow>

          <SettingsRow
            title="Cursor"
            description={
              reduced
                ? 'Reduced motion keeps the cursor still.'
                : 'Style and blink in active tabs.'
            }
          >
            <div className="flex items-center gap-4">
              <SettingsSelect
                aria-label="Cursor style"
                label={
                  CURSOR_STYLE_OPTIONS.find(
                    o => o.value === settings.cursorStyle,
                  )?.label
                }
                value={settings.cursorStyle}
                options={CURSOR_STYLE_OPTIONS}
                onValueChange={value => {
                  if (isTerminalCursorStyle(value))
                    setTerminalSettings({cursorStyle: value});
                }}
              />
              <label
                htmlFor="terminal-cursor-blink"
                className="flex cursor-pointer items-center gap-2 type-small text-muted-ink"
              >
                <span>Blink</span>
                <Switch
                  id="terminal-cursor-blink"
                  aria-label="Cursor blink"
                  disabled={reduced}
                  checked={!reduced && settings.cursorBlink}
                  onCheckedChange={checked =>
                    setTerminalSettings({cursorBlink: checked})
                  }
                />
              </label>
            </div>
          </SettingsRow>

          <TerminalSample />
        </SettingsCard>
      </SettingsSection>

      {localApi && shellLoaded && (
        <SettingsSection
          title="Shell"
          hint="Used when opening new local tabs. Shells always receive TERM_PROGRAM=Boxy."
        >
          <SettingsCard>
            <SettingsRow
              title="Executable"
              description="Which shell to launch for new tabs."
            >
              <div className="flex flex-col items-end gap-2">
                <SettingsSelect
                  aria-label="Shell executable"
                  label={
                    PRESET_SHELLS.find(o => o.value === selectShellValue)?.label
                  }
                  value={selectShellValue}
                  options={PRESET_SHELLS}
                  onValueChange={value => {
                    if (value === '__custom__') {
                      setCustomShell(true);
                    } else {
                      setCustomShell(false);
                      setShell(value);
                      updateShellConfig({shell: value}, true);
                    }
                  }}
                />
                {customShell && (
                  <Input
                    aria-label="Custom shell path"
                    value={shell}
                    onChange={e => {
                      const next = e.target.value;
                      setShell(next);
                      updateShellConfig({shell: next});
                    }}
                    placeholder="/usr/local/bin/zsh"
                    className="w-60 font-mono text-xs"
                  />
                )}
              </div>
            </SettingsRow>

            <SettingsRow
              title="Arguments"
              description="Flags passed on launch. Defaults to -l for a login shell."
            >
              <Input
                aria-label="Shell arguments"
                value={args}
                onChange={e => {
                  const next = e.target.value;
                  setArgs(next);
                  updateShellConfig({args: next});
                }}
                placeholder="-l"
                className="w-40 font-mono text-xs"
              />
            </SettingsRow>

            <SettingsRow
              title="Startup command"
              description="Optional command run once a new shell is ready."
            >
              <Input
                aria-label="Startup command"
                value={startupCommand}
                onChange={e => {
                  const next = e.target.value;
                  setStartupCommand(next);
                  updateShellConfig({startupCommand: next});
                }}
                placeholder="source ~/.config/werk.zsh"
                className="w-60 font-mono text-xs"
              />
            </SettingsRow>

            <div className="flex flex-col gap-3 py-4">
              <div className="flex items-center justify-between gap-4">
                <div className="flex flex-col gap-0.5">
                  <div className="type-small font-medium text-ink">
                    Environment
                  </div>
                  <div className="type-small text-muted-ink">
                    Extra variables passed into every local shell.
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 px-2.5 text-xs"
                  onClick={() => {
                    const next = [
                      ...envRows,
                      {id: `env-${nextEnvId++}`, key: '', value: ''},
                    ];

                    setEnvRows(next);
                    updateShellConfig({env: stripEnvIds(next)}, true);
                  }}
                >
                  <PlusIcon size={12} />
                  Add variable
                </Button>
              </div>

              {envRows.length > 0 && (
                <div className="flex flex-col gap-2">
                  {envRows.map(row => (
                    <div key={row.id} className="flex items-center gap-2">
                      <Input
                        aria-label="Environment variable name"
                        value={row.key}
                        onChange={e => {
                          const next = envRows.map(item =>
                            item.id === row.id
                              ? {...item, key: e.target.value}
                              : item,
                          );

                          setEnvRows(next);
                          updateShellConfig({env: stripEnvIds(next)});
                        }}
                        placeholder="KEY"
                        className="w-44 font-mono text-xs"
                      />
                      <span className="font-mono text-xs text-muted-soft">
                        =
                      </span>
                      <Input
                        aria-label="Environment variable value"
                        value={row.value}
                        onChange={e => {
                          const next = envRows.map(item =>
                            item.id === row.id
                              ? {...item, value: e.target.value}
                              : item,
                          );

                          setEnvRows(next);
                          updateShellConfig({env: stripEnvIds(next)});
                        }}
                        placeholder="value"
                        className="min-w-0 flex-1 font-mono text-xs"
                      />
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="Remove environment variable"
                        className="size-8 shrink-0 text-muted-soft hover:text-ink"
                        onClick={() => {
                          const next = envRows.filter(
                            item => item.id !== row.id,
                          );

                          setEnvRows(next);
                          updateShellConfig({env: stripEnvIds(next)}, true);
                        }}
                      >
                        <XIcon size={14} />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <CliInstallRow api={localApi} />
          </SettingsCard>
        </SettingsSection>
      )}

      <SettingsSection
        title="Behavior"
        hint="Keyboard, clipboard, and scrollback."
      >
        <SettingsCard>
          <SettingsRow
            title="Option key as Meta"
            description="Send Escape sequences with Option on macOS."
          >
            <Switch
              aria-label="Option key as Meta"
              checked={settings.macOptionIsMeta}
              onCheckedChange={checked =>
                setTerminalSettings({macOptionIsMeta: checked})
              }
            />
          </SettingsRow>

          <TerminalClipboardEssentials />
          <SettingsRow title="Scrollback" description="Lines kept per tab.">
            <SettingsSelect
              aria-label="Scrollback"
              label={
                scrollbackOptions.find(o => o.value === scrollbackValue)
                  ?.label ?? `${settings.scrollback.toLocaleString()} lines`
              }
              value={scrollbackValue}
              options={scrollbackOptions}
              onValueChange={value =>
                setTerminalSettings({scrollback: Number(value)})
              }
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <TerminalKeyBindings />
      <TerminalAdvanced />
    </>
  );
}
