import type {FeatureFlagId} from '@n8n-werk/protocol';

export type SettingsTabId =
  | 'editor'
  | 'accessibility'
  | 'terminal'
  | 'shortcuts'
  | 'models'
  | 'agent'
  | 'mcp'
  | 'skills'
  | 'mods'
  | 'cloud'
  | 'updates'
  | 'flags'
  | 'advanced';

export interface SettingsTabRule {
  id: SettingsTabId;
  localOnly?: true;
  flag?: FeatureFlagId;
}

/**
 * Single source of truth for Settings tab visibility rules (desktop-only and
 * feature-flagged tabs), shared by the renderer and unit tests.
 */
export const SETTINGS_TAB_RULES: readonly SettingsTabRule[] = [
  {id: 'editor'},
  {id: 'accessibility'},
  {id: 'terminal'},
  {id: 'shortcuts'},
  {id: 'models'},
  {id: 'agent'},
  {id: 'mcp'},
  {id: 'skills'},
  {id: 'mods', flag: 'mods'},
  {id: 'cloud', flag: 'cloud'},
  {id: 'updates', localOnly: true},
  {id: 'flags'},
  {id: 'advanced', localOnly: true},
] as const;

/**
 * The Settings tabs to offer, in the sidebar, the palette and the page itself: one behind a feature flag (or any of
 * `flags`) shows only while a matching flag is on, and a `localOnly` tab shows only on the desktop app.
 */
export function shownTabs<T extends {id: string}>(
  tabs: readonly T[],
  on: (flag: FeatureFlagId) => boolean,
  isLocal = true,
): T[] {
  return tabs.filter(t => {
    if ('localOnly' in t && t.localOnly && !isLocal) return false;
    if ('flag' in t && t.flag) return on(t.flag as FeatureFlagId);

    if ('flags' in t && Array.isArray(t.flags)) {
      return (t.flags as readonly FeatureFlagId[]).some(on);
    }

    return true;
  });
}

export function shownSettingsTabs<T extends {id: string}>(
  tabs: readonly T[],
  on: (flag: FeatureFlagId) => boolean,
  options: {isLocal?: boolean; signedIn?: boolean} = {},
): T[] {
  const {isLocal = true, signedIn = false} = options;

  return shownTabs(tabs, id => on(id) || (id === 'cloud' && signedIn), isLocal);
}

export function tabToOpen<Id extends string>(
  saved: Id,
  shown: readonly {id: string}[],
  fallback: Id,
): Id {
  return shown.some(t => t.id === saved) ? saved : fallback;
}
