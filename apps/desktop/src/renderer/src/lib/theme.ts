import type {UserTheme} from '@n8n-werk/protocol/host-api/ipc';

import {host, local} from './host';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ColorMode = 'light' | 'dark';
export type {UserTheme};

/** The app's own theme; every other one is the user's, from `~/.n8n-loop/themes`, layered over it. */
export const BUILT_IN_THEME = 'n8n';

const STORAGE_KEY = 'rokura:theme';
/**
 * Which theme is picked: `n8n` or a user theme's folder name. The host keeps the choice (so the agent can change it
 * too); this copy only lets the window start in it before the host answers.
 */
const THEME_KEY = 'rokura:theme-name';
/** The picked user theme's CSS, so it applies before the host has answered and the window doesn't flash n8n first. */
const THEME_CSS_KEY = 'rokura:theme-css';
let style: HTMLStyleElement | undefined;
const listeners = new Set<() => void>();
const DEFAULT_PREFERENCE: ThemePreference = 'dark';
let preference: ThemePreference = DEFAULT_PREFERENCE;
let themeId = BUILT_IN_THEME;
let themeCss = '';
let userThemes: UserTheme[] = [];
/** Whether the host has listed the themes folder yet: until then a picked theme can't be known to be gone. */
let themesLoaded = false;
let media: MediaQueryList | undefined;
let initialized = false;

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Keep the choice for this session when storage is unavailable.
  }
}

function readPreference(): ThemePreference {
  const value = read(STORAGE_KEY);

  return isThemePreference(value) ? value : DEFAULT_PREFERENCE;
}

function readTheme(): void {
  themeId = read(THEME_KEY) ?? BUILT_IN_THEME;
  themeCss = themeId === BUILT_IN_THEME ? '' : (read(THEME_CSS_KEY) ?? '');
}

/** The one mode a theme comes in, when its CSS says `color-scheme: dark` (or light) rather than both. */
export function themeMode(css: string): ColorMode | null {
  const match = /color-scheme\s*:\s*(light|dark)\s*(?:;|}|!)/.exec(css);

  return match ? (match[1] as ColorMode) : null;
}

export function getThemePreference(): ThemePreference {
  return preference;
}

export function getThemeId(): string {
  return themeId;
}

/** The user's themes the host found, in name order; empty until it answers, and on hosts that can't serve them. */
export function getUserThemes(): UserTheme[] {
  return userThemes;
}

export function getColorMode(): ColorMode {
  const fixed = themeMode(themeCss);
  if (fixed) return fixed;
  if (preference !== 'system') return preference;

  return media?.matches ? 'dark' : 'light';
}

/** CSS updates first, then editors and terminals can read the resolved tokens. */
function updateTheme(): void {
  const root = document.documentElement;
  const mode = getColorMode();
  // User themes override n8n's variables, so n8n's stay underneath for whatever a theme leaves out.
  root.dataset.theme = BUILT_IN_THEME;
  if (themeCss) root.dataset.userTheme = themeId;
  else delete root.dataset.userTheme;
  root.dataset.colorMode = mode;
  root.classList.toggle('dark', mode === 'dark');

  try {
    const source = themeMode(themeCss) ?? preference;
    void local()
      ?.devAppearance(source)
      .catch(() => {});
  } catch {}

  // Unlayered, so it wins over the themes' layered tokens whatever the selectors' specificity.
  // Keep it before `#accessibility-contrast` so Increase contrast overrides user theme tokens too.
  if (themeCss && !style) {
    style = document.createElement('style');
    style.id = 'user-theme';
    const contrast = document.getElementById?.('accessibility-contrast');
    if (contrast) contrast.before(style);
    else document.head.append(style);
  }

  if (style && style.textContent !== themeCss) style.textContent = themeCss;

  for (const listener of listeners) listener();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/**
 * Shows `id` with the CSS the themes folder has for it, and caches both for the next start. A theme that's gone shows
 * as n8n; the host keeps the choice, so it comes back if the folder does.
 */
function show(id: string): void {
  if (id === BUILT_IN_THEME) {
    themeId = id;
    themeCss = '';
  } else if (themesLoaded) {
    const picked = userThemes.find(theme => theme.id === id);
    themeId = picked ? id : BUILT_IN_THEME;
    themeCss = picked?.css ?? '';
  } else {
    // Not listed yet: keep the cached CSS if it's the same theme, and wait for the list.
    if (id !== themeId) themeCss = '';
    themeId = id;
  }

  write(THEME_KEY, themeId);
  write(THEME_CSS_KEY, themeCss || null);
  updateTheme();
}

/** The theme the host says is picked; what the window shows until the themes folder disagrees. */
let chosen: string | undefined;

function takeChoice(id: string | undefined): void {
  if (!id || id === chosen) return;
  chosen = id;
  show(id);
}

/** Takes the host's current list; a picked theme that's gone (or edited) falls back to n8n (or restyles). */
function takeThemes(themes: UserTheme[]): void {
  userThemes = themes;
  themesLoaded = true;
  show(chosen ?? themeId);
}

/** Asks the host for the themes folder again; only a host on this computer has one. */
async function refreshUserThemes(): Promise<void> {
  const api = local();
  if (!api) return;

  try {
    takeThemes(await api.themes());
  } catch {
    // Keep what's applied; the next change or focus tries again.
  }
}

/** Shows the themes folder in Finder, made with an example theme the first time. */
export async function openThemesFolder(): Promise<void> {
  await local()?.openThemes();
  await refreshUserThemes();
}

/** Initialize before React renders. Safe to call from both web entry points. */
export function applyTheme({syncHost = true}: {syncHost?: boolean} = {}): void {
  if (!initialized) {
    initialized = true;
    preference = readPreference();
    readTheme();
    media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', () => {
      if (preference === 'system') updateTheme();
    });

    window.addEventListener('storage', event => {
      if (
        event.key !== STORAGE_KEY &&
        event.key !== THEME_KEY &&
        event.key !== THEME_CSS_KEY &&
        event.key !== null
      )
        return;
      preference = readPreference();
      readTheme();
      updateTheme();
    });

    if (syncHost) {
      // After this call, not while modules load: previews and tests install their host later (see host.ts).
      setTimeout(() => {
        if (!(globalThis.window?.n8nWerk ?? globalThis.window?.n8nLoop)) return;
        host.onSettingsChanged(s => takeChoice(s.theme));
        void host.getSettings().then(
          s => takeChoice(s.theme),
          () => {},
        );

        const api = local();
        if (!api) return;
        api.onThemesChanged(() => void refreshUserThemes());
        window.addEventListener('focus', () => void refreshUserThemes());
        void refreshUserThemes();
      });
    }
  }

  updateTheme();
}

export function setThemePreference(value: ThemePreference): void {
  preference = value;
  write(STORAGE_KEY, value);
  updateTheme();
}

/** Picks `n8n` or one of the user's themes by folder name: shown at once, and kept by the host for every window. */
export function setTheme(id: string): void {
  chosen = id;
  show(id);
  void host.settings({type: 'settings.setTheme', theme: id}).catch(() => {});
}
