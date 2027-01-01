import {
  AccessibilityIcon,
  BlocksIcon,
  CloudIcon,
  DownloadIcon,
  FlaskConicalIcon,
  KeyboardIcon,
  MonitorIcon,
  PlugIcon,
  SparklesIcon,
  TerminalIcon,
  WrenchIcon,
} from 'lucide-react';

import {ShieldIcon, SparkIcon} from '@/components/icons';
import {useFeatureFlags} from '@/features/feature-flags';
import {useAccountStatus} from '@/lib/account';
import {local} from '@/lib/host';

import {SETTINGS_TAB_RULES, shownSettingsTabs} from './shown-tabs';

const ruleFor = (id: string) => {
  const rule = SETTINGS_TAB_RULES.find(r => r.id === id);
  if (!rule) throw new Error(`Missing Settings tab rule for ${id}`);

  return {
    ...(rule.localOnly ? {localOnly: rule.localOnly} : {}),
    ...(rule.flag ? {flag: rule.flag} : {}),
  };
};

/**
 * Each tab of Settings; `keywords` are the words someone might type in the palette (Cmd+K) to find it. A tab with a
 * `flag` or `flags` only shows while a matching feature flag is on.
 */
export const SETTINGS_TABS = [
  {
    id: 'editor',
    label: 'Editor',
    icon: MonitorIcon,
    blurb: 'Set how Boxy looks and reads on this device.',
    keywords:
      'appearance theme dark mode light workspace names rail sidebar overview composer send enter cmd shortcut transcript web links browser notifications sound chime audio mute alert finish privacy telemetry analytics crash reports',
  },
  {
    id: 'accessibility',
    label: 'Accessibility',
    icon: AccessibilityIcon,
    blurb:
      'Choose how Boxy shows activity and supports screen readers on this device.',
    keywords:
      'a11y reduced reduce motion animation animations flashing spinner thinking working status words plain off transcript contrast visibility screen reader voiceover terminal announcements progress',
  },
  {
    id: 'terminal',
    label: 'Terminal',
    icon: TerminalIcon,
    blurb: 'Colors, fonts, rendering, and shell settings for terminal tabs.',
    keywords:
      'terminal automatic sync ghostty iterm2 kitty alacritty wezterm warp vscode cursor zed theme colors padding contrast rendering bold weight gpu images clipboard copy paste osc 52 mouse pointer scrolling font nerd font family size line height cursor blink shell zsh bash fish startup command env environment scrollback option meta',
  },
  {
    id: 'shortcuts',
    label: 'Shortcuts',
    icon: KeyboardIcon,
    blurb: 'Press any key or click a keycap to filter shortcuts.',
    keywords:
      'keyboard shortcuts hotkeys keybindings keys cmd ctrl palette panel terminal tabs find composer',
  },
  {
    id: 'models',
    label: 'Models',
    icon: SparkIcon,
    blurb: 'Manage your providers and model settings.',
    keywords:
      'api key provider anthropic openai claude gpt openrouter bifrost gateway ollama lm studio lmstudio vllm local inference reasoning effort context window capabilities vision tools voice mic microphone realtime speech',
  },
  {
    id: 'agent',
    label: 'Agent',
    icon: ShieldIcon,
    blurb: 'Control how Boxy works on your behalf.',
    keywords:
      'approval approve ask first auto permissions sandbox seatbelt network access worktrees subagents bots teams hierarchy depth steps time limit archive retention',
  },
  {
    id: 'mcp',
    label: 'MCP',
    icon: PlugIcon,
    blurb:
      'Add connections to give the agent more tools. Workspaces can add their own or turn these off.',
    keywords:
      'connect connections integrations tools servers slack notion linear github sentry jira google drive',
  },
  {
    id: 'skills',
    label: 'Skills',
    icon: SparklesIcon,
    blurb:
      'Connect Git repositories or local folders to give Boxy reusable instructions and workflows.',
    keywords:
      'skills plugins marketplace git repo repository folder claude codex cursor instructions workflows',
  },
  {
    id: 'mods',
    label: 'Mods',
    icon: BlocksIcon,
    blurb:
      'Extend Boxy with custom panels, rail apps, artefact tabs, MCP integrations, and agent tools.',
    keywords:
      'mods plugins extensions add-ons hooks panels rail artefact tabs mcp tools werkmod import export telegram notifications custom',
    ...ruleFor('mods'),
  },
  {
    id: 'cloud',
    label: 'Account & Cloud',
    icon: CloudIcon,
    blurb:
      'Sign in for cloud sandboxes and sync, or keep everything running locally.',
    keywords:
      'account sign in google cloud sandbox remote api key git token sync',
    ...ruleFor('cloud'),
  },
  {
    id: 'updates',
    label: 'Updates',
    icon: DownloadIcon,
    blurb: 'New versions download in the background and install on restart.',
    keywords: 'version upgrade release install restart',
    ...ruleFor('updates'),
  },
  {
    id: 'flags',
    label: 'Feature flags',
    icon: FlaskConicalIcon,
    blurb: 'Features still being built. They are off until you turn them on.',
    keywords: 'experimental beta labs',
  },
  {
    id: 'advanced',
    label: 'Advanced',
    icon: WrenchIcon,
    blurb: 'Import from other tools, or reset Boxy on this computer.',
    keywords:
      'import migrate bring over claude code codex cursor orca t3 code t3code factory reset clear delete erase wipe all data start over onboarding setup',
    ...ruleFor('advanced'),
  },
] as const;

export type SettingsTabId = (typeof SETTINGS_TABS)[number]['id'];

/**
 * The tabs to offer now: those behind a feature flag that's off (except Account & Cloud while already signed in),
 * or desktop-only on web, are left out.
 */
export function useSettingsTabs(): (typeof SETTINGS_TABS)[number][] {
  const flags = useFeatureFlags();
  const account = useAccountStatus();
  const signedIn = Boolean(account?.signedIn);

  return shownSettingsTabs(SETTINGS_TABS, id => flags.enabled(id), {
    isLocal: Boolean(local()),
    signedIn,
  });
}
