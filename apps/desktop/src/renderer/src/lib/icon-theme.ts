import type {UserIconTheme} from '@n8n-werk/protocol/host-api/ipc';
import {useSyncExternalStore} from 'react';

import {host, local} from './host';

export type {UserIconTheme};

/** Werk's built-in icons; every other value is a pack folder name from `~/.n8n-werk/icon-themes`. */
export const BUILT_IN_ICON_THEME = 'default';

const ICON_THEME_KEY = 'rokura:icon-theme-name';

const listeners = new Set<() => void>();
let iconThemeId = BUILT_IN_ICON_THEME;
let userIconThemes: UserIconTheme[] = [];
let loaded = false;
let initialized = false;
/** The pack id the host says is picked; restored automatically if the folder reappears. */
let chosen: string | undefined;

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
    // Storage unavailable.
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function getIconThemeId(): string {
  return iconThemeId;
}

export function getUserIconThemes(): UserIconTheme[] {
  return userIconThemes;
}

function getActiveIconTheme(): UserIconTheme | null {
  if (iconThemeId === BUILT_IN_ICON_THEME) return null;

  return userIconThemes.find(t => t.id === iconThemeId) ?? null;
}

export function subscribeIconTheme(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

function show(id: string): void {
  if (id === BUILT_IN_ICON_THEME) {
    iconThemeId = BUILT_IN_ICON_THEME;
  } else if (loaded) {
    const picked = userIconThemes.find(t => t.id === id);
    iconThemeId = picked ? id : BUILT_IN_ICON_THEME;
  } else {
    iconThemeId = id;
  }

  write(ICON_THEME_KEY, iconThemeId);
  emit();
}

function takeChoice(id: string | undefined): void {
  if (!id || id === chosen) return;
  chosen = id;
  show(id);
}

function takeIconThemes(packs: UserIconTheme[]): void {
  userIconThemes = packs;
  loaded = true;
  show(chosen ?? iconThemeId);
}

async function refreshUserIconThemes(): Promise<void> {
  const api = local();
  if (!api) return;

  try {
    takeIconThemes(await api.iconThemes());
  } catch {
    // Keep what's applied; the next change or focus tries again.
  }
}

/** Shows the icon-themes folder in Finder/file manager, creating it the first time. */
export async function openIconThemesFolder(): Promise<void> {
  await local()?.openIconThemes();
  await refreshUserIconThemes();
}

/** Initialize before React renders. Safe to call from both web entry points. */
export function applyIconTheme({
  syncHost = true,
}: {syncHost?: boolean} = {}): void {
  if (initialized) return;
  initialized = true;
  iconThemeId = read(ICON_THEME_KEY) || BUILT_IN_ICON_THEME;

  window.addEventListener('storage', event => {
    if (event.key !== ICON_THEME_KEY && event.key !== null) return;
    iconThemeId = read(ICON_THEME_KEY) || BUILT_IN_ICON_THEME;
    emit();
  });

  if (syncHost) {
    setTimeout(() => {
      if (!(globalThis.window?.n8nWerk ?? globalThis.window?.n8nLoop)) return;
      host.onSettingsChanged(s => takeChoice(s.iconTheme));
      void host.getSettings().then(
        s => takeChoice(s.iconTheme),
        () => {},
      );

      const api = local();
      if (!api) return;
      api.onIconThemesChanged(() => void refreshUserIconThemes());
      window.addEventListener('focus', () => void refreshUserIconThemes());
      void refreshUserIconThemes();
    });
  }
}

/** Picks `default` or one of the user's icon packs by folder name. */
export function setIconTheme(id: string): void {
  chosen = id;
  show(id);
  void host
    .settings({type: 'settings.setIconTheme', iconTheme: id})
    .catch(() => {});
}

/** Extracts the base filename from a path (handling both `/` and `\\`). */
function baseName(pathOrName: string): string {
  const trimmed = pathOrName.replace(/[\\/]+$/, '');
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));

  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * Resolves a validated SVG data URI from a pack for a file or folder name.
 * Matching order: exact lowercased filename -> longest matching suffix -> generic file/folder fallback.
 */
export function resolveIconUrl(
  pack: UserIconTheme,
  name: string,
  {dir = false, open = false}: {dir?: boolean; open?: boolean} = {},
): string | null {
  if (dir) {
    const key = open
      ? (pack.icons['folder-open'] ?? pack.icons.folder)
      : pack.icons.folder;

    return key ? (pack.assets[key] ?? null) : null;
  }

  const base = baseName(name).toLowerCase();

  if (base) {
    const exact = pack.fileNames[base];
    if (exact && pack.assets[exact]) return pack.assets[exact]!;

    const parts = base.split('.');

    for (let i = 1; i < parts.length; i++) {
      const ext = parts.slice(i).join('.');
      const matched = pack.fileExtensions[ext];
      if (matched && pack.assets[matched]) return pack.assets[matched]!;
    }
  }

  return pack.assets[pack.icons.file] ?? null;
}

/** Subscribes to the active custom icon pack (safe under renderToStaticMarkup). */
export function useActiveIconTheme(): UserIconTheme | null {
  return useSyncExternalStore(
    subscribeIconTheme,
    getActiveIconTheme,
    getActiveIconTheme,
  );
}
