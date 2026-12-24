import type {TerminalAppearance} from '@n8n-werk/protocol/host-api/types';
import {RefreshCwIcon} from 'lucide-react';
import {
  type ReactElement,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';

import {
  SearchSelect,
  type SearchSelectGroup,
  type SearchSelectOption,
} from '@/components/search-select';
import {SettingsRow} from '@/components/settings-group';
import {
  SettingsSelect,
  type SettingsOption,
} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {Switch} from '@/components/ui/switch';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {local} from '@/lib/host';
import {refreshTerminalDefaults} from '@/lib/terminal-defaults';
import {
  activeTerminalSource,
  setTerminalSettings,
  useTerminalCatalog,
  useTerminalSettings,
} from '@/lib/terminal-settings';
import {getColorMode, subscribeTheme} from '@/lib/theme';

import {
  isLightTerminal,
  isTerminalTheme,
  presetColors,
  TERMINAL_THEMES,
  type TerminalPalette,
} from '../../../../shared/terminal-themes';

function Swatch({theme}: {theme: TerminalPalette}) {
  return (
    <span
      className="inline-flex shrink-0 gap-0.5 rounded-sm border border-hairline px-1 py-1.5"
      style={{backgroundColor: theme.background}}
    >
      {[theme.red, theme.green, theme.yellow, theme.blue].map((color, i) => (
        <span
          key={i}
          className="size-2 rounded-[2px]"
          style={{backgroundColor: color}}
        />
      ))}
    </span>
  );
}

function describeProfile(p: TerminalAppearance): string {
  const parts: string[] = [];

  if (p.fontFamily) {
    const primary = p.fontFamily.split(',')[0]?.replace(/^["']|["']$/g, '');
    if (primary)
      parts.push(p.fontSize ? `${primary} ${p.fontSize}px` : primary);
  } else if (p.fontSize) {
    parts.push(`${p.fontSize}px`);
  }

  if (p.colors && p.lightColors) parts.push('Light & dark colors');
  else if (p.colors) parts.push('Colors');

  return parts.length > 0 ? parts.join(' · ') : 'Default profile';
}

function themeGroups(
  colors: Record<string, string> | null,
  lightColors: Record<string, string> | null,
  mode: 'dark' | 'light',
): SearchSelectGroup[] {
  const autoPalette = presetColors(
    'auto',
    mode === 'light' && lightColors ? lightColors : colors,
    mode,
  );

  const common: SearchSelectOption[] = [
    {
      value: 'auto',
      label: 'Automatic',
      icon: autoPalette ? <Swatch theme={autoPalette} /> : undefined,
    },
    {value: 'loop', label: 'Match Boxy'},
  ];

  const dark: SearchSelectOption[] = [];
  const light: SearchSelectOption[] = [];

  const names: Record<string, string> = {
    ghostty: 'Ghostty Dark',
    tango: 'Tango Light',
  };

  for (const value of Object.keys(TERMINAL_THEMES)) {
    if (!isTerminalTheme(value) || value === 'loop' || value === 'auto')
      continue;
    const theme = presetColors(value, null, mode);
    if (!theme) continue;
    const group = isLightTerminal(theme.background) ? light : dark;
    group.push({
      value,
      label: names[value] ?? value,
      icon: <Swatch theme={theme} />,
    });
  }

  return [
    {options: common},
    {label: 'Dark', options: dark},
    {label: 'Light', options: light},
  ];
}

export function TerminalThemes(): ReactElement {
  const {syncSource, theme, lightTheme, colors, lightColors} =
    useTerminalSettings();

  const catalog = useTerminalCatalog();
  const mode = useSyncExternalStore(subscribeTheme, getColorMode);
  const source = activeTerminalSource();
  const [refreshing, setRefreshing] = useState(false);
  const hasLocal = Boolean(local()?.terminalAppearance);

  const groups = useMemo(
    () => themeGroups(colors, lightColors, mode),
    [colors, lightColors, mode],
  );

  const syncOptions = useMemo<SettingsOption[]>(() => {
    const autoDescription = catalog.recommended
      ? `Matched ${catalog.recommended}`
      : 'No local terminal detected; using Boxy';

    const options: SettingsOption[] = [
      {
        value: 'auto',
        label: catalog.recommended
          ? `Automatic (${catalog.recommended})`
          : 'Automatic',
        description: autoDescription,
      },
    ];

    for (const profile of catalog.profiles) {
      if (!profile.source) continue;
      options.push({
        value: profile.source,
        label: profile.source,
        description: describeProfile(profile),
      });
    }

    if (
      syncSource !== 'auto' &&
      syncSource !== 'none' &&
      !options.some(o => o.value === syncSource)
    ) {
      options.push({
        value: syncSource,
        label: syncSource,
        description: 'Not currently detected',
      });
    }

    options.push({
      value: 'none',
      label: 'None',
      description: 'Use Boxy defaults without syncing external configs',
    });

    return options;
  }, [catalog, syncSource]);

  const syncLabel = (() => {
    if (syncSource === 'none') return 'None';
    if (syncSource !== 'auto') return syncSource;

    return catalog.recommended
      ? `Automatic (${catalog.recommended})`
      : 'Automatic';
  })();

  const autoThemeDescription = (() => {
    if (theme !== 'auto') return undefined;
    if (source && colors && lightColors)
      return `Synced from ${source} (light & dark)`;
    if (source && colors) return `Synced from ${source}`;

    return "Matching Boxy's theme";
  })();

  const handleRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void refreshTerminalDefaults().finally(() => setRefreshing(false));
  };

  const picker = (value: string, light: boolean) => (
    <SearchSelect
      aria-label={light ? 'Light terminal theme' : 'Terminal theme'}
      variant="filled"
      align="end"
      look="command"
      groups={groups}
      value={value}
      searchPlaceholder="Search terminal themes…"
      emptyText="No matching themes."
      onValueChange={name => {
        if (isTerminalTheme(name))
          setTerminalSettings(light ? {lightTheme: name} : {theme: name});
      }}
    />
  );

  return (
    <>
      {hasLocal && (
        <SettingsRow
          title="Sync with terminal"
          description="Inherit colors, font, cursor, and behavior from your local terminal."
        >
          <SettingsSelect
            aria-label="Sync with terminal"
            label={syncLabel}
            value={syncSource}
            options={syncOptions}
            onValueChange={value => setTerminalSettings({syncSource: value})}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Re-sync terminal config"
                  className="size-8 text-muted-ink hover:text-ink"
                  disabled={refreshing}
                  onClick={handleRefresh}
                >
                  <RefreshCwIcon
                    size={14}
                    className={refreshing ? 'animate-spin' : undefined}
                  />
                </Button>
              }
            />
            <TooltipContent>Re-read local terminal configs</TooltipContent>
          </Tooltip>
        </SettingsRow>
      )}
      <SettingsRow
        title={lightTheme ? 'Dark terminal theme' : 'Terminal theme'}
        description={autoThemeDescription}
      >
        {picker(theme, false)}
      </SettingsRow>
      <SettingsRow
        title="Separate light theme"
        description={
          theme === 'auto' && lightColors && !lightTheme
            ? `Automatically using ${source}'s light palette in light mode.`
            : 'Override the palette when Boxy is in light mode.'
        }
      >
        {lightTheme && picker(lightTheme, true)}
        <Switch
          aria-label="Separate light theme"
          checked={lightTheme !== null}
          onCheckedChange={checked =>
            setTerminalSettings({lightTheme: checked ? 'tango' : null})
          }
        />
      </SettingsRow>
    </>
  );
}
