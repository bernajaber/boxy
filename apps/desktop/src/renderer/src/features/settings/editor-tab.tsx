import {API_ROUTES} from '@n8n-werk/protocol/constants';
import {
  CommandIcon,
  CornerDownLeftIcon,
  FileIcon,
  FolderOpenIcon,
  Loader2Icon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  SunIcon,
} from 'lucide-react';
import {useEffect, useState, useSyncExternalStore} from 'react';

import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {Switch} from '@/components/ui/switch';
import {openKeymapFile, useUserKeymap} from '@/features/vim/user-keymap';
import {accountInitial} from '@/lib/account';
import {local} from '@/lib/host';
import {
  BUILT_IN_ICON_THEME,
  type UserIconTheme,
  getIconThemeId,
  getUserIconThemes,
  openIconThemesFolder,
  resolveIconUrl,
  setIconTheme,
  subscribeIconTheme,
} from '@/lib/icon-theme';
import {IS_MAC} from '@/lib/platform';
import {setRailBots, useRailBots} from '@/lib/rail-bots';
import {setRailNames, useRailNames} from '@/lib/rail-names';
import {setRailScratchpad, useRailScratchpad} from '@/lib/rail-scratchpad';
import {isSendKey, sendKeyLabel, setSendKey, useSendKey} from '@/lib/send-key';
import {
  BUILT_IN_THEME,
  type ColorMode,
  getThemeId,
  getThemePreference,
  getUserThemes,
  isThemePreference,
  openThemesFolder,
  setTheme,
  setThemePreference,
  subscribeTheme,
  themeMode,
} from '@/lib/theme';
import {linkTarget, setLinkTarget} from '@/lib/transcript-links';
import {cn} from '@/lib/utils';
import {setVimMode, useVimMode} from '@/lib/vim-mode';
import {markExplicitWebSignOut} from '@/lib/web-session';

const options = [
  {value: 'system', label: 'System', icon: <MonitorIcon size={12} />},
  {value: 'light', label: 'Light', icon: <SunIcon size={12} />},
  {value: 'dark', label: 'Dark', icon: <MoonIcon size={12} />},
];

const linkOptions = [
  {value: 'system', label: 'System browser'},
  {value: 'tab', label: 'Boxy - new tab'},
  {value: 'side', label: 'Boxy - side by side'},
];

const sendKeyOptions = () => {
  const modLabel = sendKeyLabel('mod-enter');

  return [
    {
      value: 'enter',
      label: 'Enter',
      description: 'Press Enter to send, Shift+Enter for a new line.',
      icon: <CornerDownLeftIcon size={12} />,
    },
    {
      value: 'mod-enter',
      label: modLabel,
      description: `Press ${modLabel} to send, Enter for a new line.`,
      icon: <CommandIcon size={12} />,
    },
  ];
};

/** Canvas, panel and accent of n8n's own theme, per mode, for its swatch. */
const N8N_SWATCH: Record<ColorMode, Swatch> = {
  light: {canvas: '#f3f2f0', panel: '#fafaf9', accent: '#ff6d8a'},
  dark: {canvas: '#383838', panel: '#424242', accent: '#ff9db0'},
};

interface Swatch {
  canvas: string;
  panel: string;
  accent: string;
}

/** The first value a theme's CSS gives one of these variables, e.g. `--color-primary`. */
function cssVar(css: string, ...names: string[]): string | undefined {
  for (const name of names) {
    const match = new RegExp(`${name}\\s*:\\s*([^;}]+)`).exec(css);
    if (match) return match[1]!.trim();
  }

  return undefined;
}

/** A user theme's colours, with n8n's (in the mode it shows in) for what it leaves out. */
function swatchOf(css: string, mode: ColorMode): Swatch {
  const base = N8N_SWATCH[mode];

  return {
    canvas: cssVar(css, '--color-canvas') ?? base.canvas,
    panel: cssVar(css, '--color-surface-card', '--color-surface') ?? base.panel,
    accent: cssVar(css, '--color-primary') ?? base.accent,
  };
}

function ThemeSwatch({swatch, dark}: {swatch: Swatch; dark: boolean}) {
  const line = dark ? '#fff' : '#000';

  return (
    <div
      className="relative h-16 w-full overflow-hidden rounded-[6px]"
      style={{background: swatch.canvas}}
    >
      <div
        className="absolute top-2 right-0 bottom-0 left-8 rounded-tl-[5px] p-2"
        style={{background: swatch.panel}}
      >
        <div
          className="h-1.5 w-10 rounded-full opacity-40"
          style={{background: line}}
        />
        <div
          className="mt-1.5 h-1.5 w-16 rounded-full opacity-20"
          style={{background: line}}
        />
        <div
          className="absolute right-2 bottom-2 h-3 w-7 rounded-full"
          style={{background: swatch.accent}}
        />
      </div>
      <div className="absolute top-2 left-2 flex flex-col gap-1.5">
        {[0, 1, 2].map(i => (
          <div
            key={i}
            className="size-1.5 rounded-full opacity-30"
            style={{background: line}}
          />
        ))}
      </div>
    </div>
  );
}

const tile =
  'flex flex-col gap-2 rounded-[9px] p-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary';

function ThemePicker() {
  const themeId = useSyncExternalStore(subscribeTheme, getThemeId);
  const themes = useSyncExternalStore(subscribeTheme, getUserThemes);
  const preference = useSyncExternalStore(subscribeTheme, getThemePreference);
  // n8n's swatch follows the mode the user chose, even while a single-mode theme is picked.
  const n8nMode: ColorMode =
    preference === 'system'
      ? matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light'
      : preference;

  const canAdd = Boolean(local());
  const tiles = [
    {
      id: BUILT_IN_THEME,
      name: 'Boxy',
      swatch: N8N_SWATCH[n8nMode],
      dark: n8nMode === 'dark',
    },
    ...themes.map(theme => {
      const shown = themeMode(theme.css) ?? n8nMode;

      return {
        id: theme.id,
        name: theme.name,
        swatch: swatchOf(theme.css, shown),
        dark: shown === 'dark',
      };
    }),
  ];

  return (
    <div className="flex flex-col gap-3 py-4">
      <div className="flex flex-col gap-0.5">
        <div className="type-small font-medium text-ink">Theme</div>
        <div className="type-small text-muted-ink">
          The app's colours and surfaces.
        </div>
      </div>
      <div className="grid grid-cols-4 gap-3 max-md:grid-cols-2">
        {tiles.map(t => {
          const on = t.id === themeId;

          return (
            <button
              key={t.id}
              type="button"
              aria-pressed={on}
              title={t.name}
              onClick={() => setTheme(t.id)}
              className={cn(
                tile,
                on
                  ? 'ring-2 ring-primary'
                  : 'ring-1 ring-hairline hover:ring-hairline-strong',
              )}
            >
              <ThemeSwatch swatch={t.swatch} dark={t.dark} />
              <span className="type-small truncate px-1 pb-0.5 text-left font-medium text-ink">
                {t.name}
              </span>
            </button>
          );
        })}
        {canAdd && (
          <button
            type="button"
            title="Opens ~/.boxy/themes"
            onClick={() => void openThemesFolder()}
            className={cn(
              tile,
              'ring-1 ring-hairline hover:ring-hairline-strong',
            )}
          >
            <div className="flex h-16 w-full items-center justify-center rounded-[6px] border border-dashed border-hairline-strong text-muted-ink">
              <PlusIcon size={16} />
            </div>
            <div className="type-small px-1 pb-0.5 font-medium text-muted-ink">
              Add your own
            </div>
          </button>
        )}
      </div>
      {canAdd && (
        <div className="type-small text-muted-ink">
          Your themes live in <code className="text-ink">~/.boxy/themes</code>.
          Drop one in, or ask the agent to make one.
        </div>
      )}
    </div>
  );
}

const ICON_PREVIEW_ITEMS: {
  name: string;
  dir: boolean;
  open?: boolean;
  indent?: boolean;
}[] = [
  {name: 'src', dir: true, open: true},
  {name: 'app.ts', dir: false, indent: true},
  {name: 'package.json', dir: false},
];

function IconThemeSwatch({pack}: {pack: UserIconTheme | null}) {
  return (
    <div className="flex h-16 w-full flex-col justify-center gap-1 overflow-hidden rounded-[6px] bg-floor px-2.5 py-1.5">
      {ICON_PREVIEW_ITEMS.map(item => {
        const src = pack
          ? resolveIconUrl(pack, item.name, {dir: item.dir, open: item.open})
          : null;

        return (
          <div
            key={item.name}
            className={cn('flex items-center gap-1.5', item.indent && 'pl-3')}
          >
            {src ? (
              <img
                src={src}
                alt=""
                aria-hidden="true"
                width={12}
                height={12}
                className="size-3 shrink-0 object-contain select-none"
              />
            ) : item.dir ? (
              <FolderOpenIcon size={12} className="shrink-0 text-muted-ink" />
            ) : (
              <FileIcon size={12} className="shrink-0 text-muted-ink" />
            )}
            <span className="truncate font-mono text-[10px] leading-none text-muted-ink">
              {item.name}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function FileIconThemePicker() {
  const iconThemeId = useSyncExternalStore(subscribeIconTheme, getIconThemeId);
  const packs = useSyncExternalStore(subscribeIconTheme, getUserIconThemes);
  const canAdd = Boolean(local());

  const tiles: {id: string; name: string; pack: UserIconTheme | null}[] = [
    {id: BUILT_IN_ICON_THEME, name: 'Default', pack: null},
    ...packs.map(pack => ({id: pack.id, name: pack.name, pack})),
  ];

  return (
    <div className="flex flex-col gap-3 py-4">
      <div className="flex flex-col gap-0.5">
        <div className="type-small font-medium text-ink">File icon theme</div>
        <div className="type-small text-muted-ink">
          Icons for files and folders in the explorer and quick open.
        </div>
      </div>
      <div className="grid grid-cols-4 gap-3 max-md:grid-cols-2">
        {tiles.map(t => {
          const on = t.id === iconThemeId;

          return (
            <button
              key={t.id}
              type="button"
              aria-pressed={on}
              title={t.name}
              onClick={() => setIconTheme(t.id)}
              className={cn(
                tile,
                on
                  ? 'ring-2 ring-primary'
                  : 'ring-1 ring-hairline hover:ring-hairline-strong',
              )}
            >
              <IconThemeSwatch pack={t.pack} />
              <span className="type-small truncate px-1 pb-0.5 text-left font-medium text-ink">
                {t.name}
              </span>
            </button>
          );
        })}
        {canAdd && (
          <button
            type="button"
            title="Opens ~/.boxy/icon-themes"
            onClick={() => void openIconThemesFolder()}
            className={cn(
              tile,
              'ring-1 ring-hairline hover:ring-hairline-strong',
            )}
          >
            <div className="flex h-16 w-full items-center justify-center rounded-[6px] border border-dashed border-hairline-strong text-muted-ink">
              <PlusIcon size={16} />
            </div>
            <div className="type-small px-1 pb-0.5 font-medium text-muted-ink">
              Add your own
            </div>
          </button>
        )}
      </div>
      {canAdd && (
        <div className="type-small text-muted-ink">
          Your icon themes live in{' '}
          <code className="text-ink">~/.boxy/icon-themes</code>. Drop one in, or
          ask the agent to make one.
        </div>
      )}
    </div>
  );
}

/** A tiny drawing of the left rail, with or without a name under each icon. */
function RailSwatch({
  swatch,
  dark,
  names,
}: {
  swatch: Swatch;
  dark: boolean;
  names: boolean;
}) {
  const line = dark ? '#fff' : '#000';

  return (
    <div
      className="relative h-16 w-full overflow-hidden rounded-[6px]"
      style={{background: swatch.canvas}}
    >
      <div
        className={cn(
          'absolute top-2 right-0 bottom-0 rounded-tl-[5px] p-2',
          names ? 'left-10' : 'left-8',
        )}
        style={{background: swatch.panel}}
      >
        <div
          className="h-1.5 w-10 rounded-full opacity-40"
          style={{background: line}}
        />
        <div
          className="mt-1.5 h-1.5 w-16 rounded-full opacity-20"
          style={{background: line}}
        />
      </div>
      <div
        className={cn(
          'absolute top-2 flex flex-col items-center',
          names ? 'left-1 w-8 gap-1' : 'left-2.5 gap-1.5',
        )}
      >
        {[0, 1, 2].map(i => (
          <div key={i} className="flex flex-col items-center gap-0.5">
            <div
              className="size-2.5 rounded-[3px]"
              style={{
                background: i === 0 ? swatch.accent : line,
                opacity: i === 0 ? 1 : 0.3,
              }}
            />
            {names && (
              <div
                className="h-0.5 w-5 rounded-full opacity-40"
                style={{background: line}}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

const railOptions = [
  {names: false, label: 'Icons only'},
  {names: true, label: 'Icons and names'},
];

function RailPicker() {
  const railNames = useRailNames();
  const preference = useSyncExternalStore(subscribeTheme, getThemePreference);
  const dark =
    preference === 'system'
      ? matchMedia('(prefers-color-scheme: dark)').matches
      : preference === 'dark';

  const mode: ColorMode = dark ? 'dark' : 'light';

  return (
    <div className="flex flex-col gap-3 py-4">
      <div className="flex flex-col gap-0.5">
        <div className="type-small font-medium text-ink">Workspace rail</div>
        <div className="type-small text-muted-ink">
          Show just the icons, or each workspace's name under its icon.
        </div>
      </div>
      <div className="grid grid-cols-4 gap-3 max-md:grid-cols-2">
        {railOptions.map(option => {
          const on = option.names === railNames;

          return (
            <button
              key={option.label}
              type="button"
              aria-pressed={on}
              title={option.label}
              onClick={() => setRailNames(option.names)}
              className={cn(
                tile,
                on
                  ? 'ring-2 ring-primary'
                  : 'ring-1 ring-hairline hover:ring-hairline-strong',
              )}
            >
              <RailSwatch
                swatch={N8N_SWATCH[mode]}
                dark={mode === 'dark'}
                names={option.names}
              />
              <span className="type-small truncate px-1 pb-0.5 text-left font-medium text-ink">
                {option.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

const TOKEN_KEY = 'rokura.deviceToken';

interface WebAccount {
  id: string;
  email: string;
  name: string;
}

/** Signed-in account info and Sign out button when running in the web client. */
function WebAccountSection() {
  const [account, setAccount] = useState<WebAccount | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let live = true;
    void fetch(API_ROUTES.me, {credentials: 'same-origin'})
      .then(res => (res.ok ? res.json() : null))
      .then((data: {account?: WebAccount} | null) => {
        if (!live) return;
        setAccount(data?.account ?? null);
        setLoaded(true);
      })
      .catch(() => {
        if (live) setLoaded(true);
      });

    return () => {
      live = false;
    };
  }, []);

  if (!loaded || !account) return null;

  const signOut = async () => {
    setSigningOut(true);
    markExplicitWebSignOut();

    try {
      await fetch(API_ROUTES.signOut, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {'content-type': 'application/json'},
      });
    } finally {
      try {
        localStorage.removeItem(TOKEN_KEY);
      } catch {
        // Ignore storage errors.
      }

      location.reload();
    }
  };

  return (
    <SettingsSection title="Account" hint="Your signed-in cloud account.">
      <SettingsCard>
        <SettingsRow
          icon={
            <span className="flex size-8 items-center justify-center rounded-full border border-hairline bg-floor-hover type-small font-medium text-ink">
              {accountInitial(account)}
            </span>
          }
          title={signingOut ? 'Signing out' : account.name || account.email}
          description={
            signingOut
              ? 'Ending your session on this browser…'
              : account.name
                ? account.email
                : 'Signed in on this browser.'
          }
        >
          {signingOut ? (
            <span className="inline-flex items-center gap-1.5 type-caption text-muted-soft">
              <Loader2Icon size={13} className="animate-spin" />
              Signing out…
            </span>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="h-8 px-3"
              onClick={() => void signOut()}
            >
              <LogOutIcon size={13} />
              Sign out
            </Button>
          )}
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}

export function EditorTab({blurb}: {blurb: string}) {
  const theme = useSyncExternalStore(subscribeTheme, getThemePreference);
  const themeId = useSyncExternalStore(subscribeTheme, getThemeId);
  const themes = useSyncExternalStore(subscribeTheme, getUserThemes);
  const picked = themes.find(t => t.id === themeId);
  const fixed = picked ? themeMode(picked.css) : null;
  const [links, setLinks] = useState(linkTarget);
  const showBots = useRailBots();
  const showScratchpad = useRailScratchpad();
  const sendKey = useSendKey();
  const sendOptions = sendKeyOptions();
  const chosenSendKey = sendOptions.find(option => option.value === sendKey);
  const vimMode = useVimMode();
  const {problems: keymapProblems, path: keymapPath} = useUserKeymap(vimMode);

  return (
    <>
      <SettingsHeader title="Editor" description={blurb} />

      {!local() && <WebAccountSection />}

      <SettingsSection
        title="Appearance"
        hint="How the app's windows and panels look."
      >
        <SettingsCard>
          <ThemePicker />
          <FileIconThemePicker />
          <SettingsRow
            title="Mode"
            description={
              fixed && picked
                ? `${picked.name} only comes in ${fixed}.`
                : 'Light or dark. System follows your device settings.'
            }
          >
            <SettingsSelect
              aria-label="Mode"
              disabled={Boolean(fixed)}
              label={
                options.find(option => option.value === (fixed ?? theme))?.label
              }
              value={fixed ?? theme}
              options={options}
              onValueChange={value => {
                if (isThemePreference(value)) setThemePreference(value);
              }}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Sidebar"
        hint="How the left rail shows your workspaces."
      >
        <SettingsCard>
          <RailPicker />
          <SettingsRow
            title="Show Bots in rail"
            description="Show the Bots overview icon in the left rail for managing your bots and routines."
          >
            <Switch
              aria-label="Show Bots in rail"
              checked={showBots}
              onCheckedChange={setRailBots}
            />
          </SettingsRow>
          <SettingsRow
            title="Show Scratchpad in rail"
            description="Show the Scratchpad icon in the left rail for viewing and editing shared bot pads."
          >
            <Switch
              aria-label="Show Scratchpad in rail"
              checked={showScratchpad}
              onCheckedChange={setRailScratchpad}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Composer"
        hint="How the prompt box behaves when you type and send."
      >
        <SettingsCard>
          <SettingsRow
            title="Send message"
            description={
              chosenSendKey?.description ??
              'Choose which key sends a message from the composer.'
            }
          >
            <SettingsSelect
              aria-label="Send message"
              label={chosenSendKey?.label}
              value={sendKey}
              options={sendOptions}
              onValueChange={value => {
                if (isSendKey(value)) setSendKey(value);
              }}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Keyboard"
        hint="How you move around the app without the mouse."
      >
        <SettingsCard>
          <SettingsRow
            title="Vim-style navigation"
            description={`Esc leaves the composer for normal mode: j and k scroll, H and L switch threads, ${IS_MAC ? 'Ctrl' : 'Alt'}+h/j/k/l move between panes, Space opens a menu of keys, and i goes back to typing.`}
          >
            <Switch
              aria-label="Vim-style navigation"
              checked={vimMode}
              onCheckedChange={setVimMode}
            />
          </SettingsRow>
          {vimMode && local() && (
            <SettingsRow
              title="Your keys"
              description={
                <>
                  A JSON file,{' '}
                  {keymapPath.replace(/^\/(?:Users|home)\/[^/]+/, '~') ||
                    '~/.config/loop/keymap.json'}
                  , that gives commands other keys:{' '}
                  {'"map": {"Space p": "palette.open"}'}. Saving it changes the
                  keys straight away.
                  {keymapProblems.map(problem => (
                    <span key={problem} className="block text-danger">
                      {problem}
                    </span>
                  ))}
                </>
              }
            >
              <Button
                size="sm"
                variant="outline"
                className="h-8 px-3"
                onClick={() => void openKeymapFile()}
              >
                Open keymap.json
              </Button>
            </SettingsRow>
          )}
        </SettingsCard>
      </SettingsSection>

      {local() && (
        <SettingsSection
          title="Transcript"
          hint="How messages look and behave in a thread."
        >
          <SettingsCard>
            <SettingsRow
              title="Open web links in"
              description={`Side by side keeps chat on the left and browser tabs on the right. ${IS_MAC ? 'Cmd' : 'Ctrl'}-click to use your default browser.`}
            >
              <SettingsSelect
                aria-label="Open web links in"
                label={
                  linkOptions.find(option => option.value === links)?.label
                }
                value={links}
                options={linkOptions}
                onValueChange={value => {
                  if (value !== 'system' && value !== 'tab' && value !== 'side')
                    return;
                  setLinkTarget(value);
                  setLinks(value);
                }}
              />
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      )}
    </>
  );
}
