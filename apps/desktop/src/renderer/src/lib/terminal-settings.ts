import type {
  TerminalAppearance,
  TerminalAppearanceCatalog,
  TerminalKeyBinding,
} from '@n8n-werk/protocol/host-api/types';
import {useSyncExternalStore} from 'react';

import {
  NATURAL_TEXT_EDITING_BINDINGS,
  type TerminalKeySource,
  normalizeTerminalKeyBindings,
} from '../../../shared/terminal-keys';
import {
  isTerminalTheme,
  PALETTE_KEYS,
  type TerminalTheme,
} from '../../../shared/terminal-themes';

export type TerminalCursorStyle = 'bar' | 'block' | 'underline';

function normalizeColors(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object') return null;
  const colors: Record<string, string> = {};

  for (const [name, value] of Object.entries(raw)) {
    if (
      PALETTE_KEYS.has(name) &&
      typeof value === 'string' &&
      /^#[0-9a-f]{6}$/i.test(value)
    )
      colors[name] = value.toLowerCase();
  }

  return Object.keys(colors).length ? colors : null;
}

/** Device-local appearance and behavior settings for embedded xterm terminals. */
export interface TerminalSettings {
  /** Which detected local terminal to inherit defaults from: `'auto'`, `'none'`, or a source name. */
  syncSource: string;
  theme: TerminalTheme;
  lightTheme: TerminalTheme | null;
  /** Primary (or dark-mode) synced palette. Memory-only; never persisted in localStorage. */
  colors: Record<string, string> | null;
  /** Separate light-mode synced palette, when available. Memory-only. */
  lightColors: Record<string, string> | null;
  /** Custom font family (e.g. a Nerd Font); empty string follows the active theme. */
  fontFamily: string;
  /** Font size in px (supports 0.5px increments); null follows the active theme. */
  fontSize: number | null;
  /** Row height multiplier; null follows the active theme. */
  lineHeight: number | null;
  /** Enable OpenType coding ligatures (e.g. =>, !==) when the chosen font supports them. */
  ligatures: boolean;
  fontWeight: number | null;
  fontWeightBold: number;
  paddingX: number;
  paddingY: number;
  minimumContrastRatio: number | null;
  drawBoldTextInBrightColors: boolean;
  gpuAcceleration: boolean;
  inlineImages: boolean;
  copyOnSelect: boolean;
  trimGutter: boolean;
  rightClickPaste: boolean;
  allowOsc52: boolean;
  hidePointer: boolean;
  scrollOnUserInput: boolean;
  scrollSensitivity: number;
  fastScrollSensitivity: number;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
  macOptionIsMeta: boolean;
  scrollback: number;
  /** Where terminal key bindings come from: synced from a local terminal, a built-in preset, or custom overrides. */
  keyBindingsSource: TerminalKeySource;
  /** Optional terminal app name to sync key bindings from independently of appearance `syncSource`. */
  keyBindingsSyncSource: string | null;
  /** Active key-to-sequence bindings evaluated inside focused terminal tabs. */
  keyBindings: TerminalKeyBinding[];
}

const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  syncSource: 'auto',
  theme: 'auto',
  lightTheme: null,
  colors: null,
  lightColors: null,
  fontFamily: '',
  fontSize: null,
  lineHeight: null,
  ligatures: true,
  fontWeight: null,
  fontWeightBold: 700,
  paddingX: 16,
  paddingY: 12,
  minimumContrastRatio: null,
  drawBoldTextInBrightColors: true,
  gpuAcceleration: true,
  inlineImages: true,
  copyOnSelect: false,
  trimGutter: true,
  rightClickPaste: false,
  allowOsc52: true,
  hidePointer: false,
  scrollOnUserInput: true,
  scrollSensitivity: 1.15,
  fastScrollSensitivity: 5,
  cursorStyle: 'block',
  cursorBlink: true,
  macOptionIsMeta: true,
  scrollback: 10_000,
  keyBindingsSource: 'sync',
  keyBindingsSyncSource: null,
  keyBindings: [],
};

const ADVANCED_KEYS: (keyof TerminalSettings)[] = [
  'fontWeight',
  'fontWeightBold',
  'paddingX',
  'paddingY',
  'minimumContrastRatio',
  'drawBoldTextInBrightColors',
  'gpuAcceleration',
  'inlineImages',
  'trimGutter',
  'allowOsc52',
  'scrollSensitivity',
  'fastScrollSensitivity',
  'scrollOnUserInput',
  'hidePointer',
];

const STORAGE_KEY = 'rokura:terminal-settings';

/**
 * Bundled Symbols Nerd Font Mono family name (loaded via `@font-face` in `styles/fonts.css`).
 * Appended as a fallback in every terminal font stack so Powerline/Starship/git/file glyphs
 * render reliably even when the user's chosen font is not Nerd Font patched.
 */
export const NERD_FONT_FALLBACK = '"Symbols Nerd Font Mono"';

export function isTerminalCursorStyle(
  value: unknown,
): value is TerminalCursorStyle {
  return value === 'bar' || value === 'block' || value === 'underline';
}

function isTerminalKeySource(value: unknown): value is TerminalKeySource {
  return (
    value === 'sync' ||
    value === 'natural' ||
    value === 'standard' ||
    value === 'custom'
  );
}

function appendNerdFontFallback(stack: string): string {
  if (/symbols\s+nerd\s+font/i.test(stack)) return stack;

  const parts = stack
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);

  if (parts.length === 0) return `${NERD_FONT_FALLBACK}, monospace`;

  const genericIdx = parts.findIndex(
    part => part.toLowerCase() === 'monospace',
  );

  if (genericIdx >= 0) {
    parts.splice(genericIdx, 0, NERD_FONT_FALLBACK);

    return parts.join(', ');
  }

  return `${parts.join(', ')}, ${NERD_FONT_FALLBACK}`;
}

/**
 * Resolves the xterm `fontFamily` CSS stack from the user's chosen font family and the theme's
 * fallback stack. Always guarantees the bundled Symbols Nerd Font Mono fallback is present.
 */
export function resolveTerminalFontFamily(
  customFamily: string,
  fallback: string,
): string {
  const trimmed = customFamily.trim();
  if (!trimmed) return appendNerdFontFallback(fallback);

  if (
    trimmed.includes(',') ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return appendNerdFontFallback(`${trimmed}, ${fallback}`);
  }

  const escaped = trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  return appendNerdFontFallback(`"${escaped}", ${fallback}`);
}

function numberInRange<T extends number | null>(
  value: unknown,
  min: number,
  max: number,
  fallback: T,
  precision = 1,
): number | T {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;

  return (
    Math.round(Math.min(max, Math.max(min, value)) * precision) / precision
  );
}

export function normalizeTerminalSettings(
  raw: Record<string, unknown>,
): TerminalSettings {
  const defaults = DEFAULT_TERMINAL_SETTINGS;
  const colors = normalizeColors(raw.colors);
  const lightColors = normalizeColors(raw.lightColors);

  const flag = (key: keyof TerminalSettings) =>
    typeof raw[key] === 'boolean' ? raw[key] : defaults[key] === true;

  const syncSource =
    typeof raw.syncSource === 'string' && raw.syncSource.trim()
      ? raw.syncSource.trim().slice(0, 64)
      : defaults.syncSource;

  return {
    syncSource,
    theme: isTerminalTheme(raw.theme) ? raw.theme : defaults.theme,
    lightTheme: isTerminalTheme(raw.lightTheme) ? raw.lightTheme : null,
    colors,
    lightColors,
    fontFamily:
      typeof raw.fontFamily === 'string'
        ? raw.fontFamily.trim().slice(0, 300)
        : defaults.fontFamily,
    fontSize: numberInRange(raw.fontSize, 10, 24, null, 2),
    lineHeight: numberInRange(raw.lineHeight, 1, 2.2, null, 100),
    fontWeight: numberInRange(raw.fontWeight, 100, 900, null),
    fontWeightBold: numberInRange(
      raw.fontWeightBold,
      100,
      900,
      defaults.fontWeightBold,
    ),
    paddingX: numberInRange(raw.paddingX, 0, 40, defaults.paddingX),
    paddingY: numberInRange(raw.paddingY, 0, 40, defaults.paddingY),
    minimumContrastRatio: numberInRange(
      raw.minimumContrastRatio,
      1,
      21,
      null,
      100,
    ),
    ligatures: flag('ligatures'),
    drawBoldTextInBrightColors: flag('drawBoldTextInBrightColors'),
    gpuAcceleration: flag('gpuAcceleration'),
    inlineImages: flag('inlineImages'),
    cursorStyle: isTerminalCursorStyle(raw.cursorStyle)
      ? raw.cursorStyle
      : defaults.cursorStyle,
    cursorBlink: flag('cursorBlink'),
    macOptionIsMeta: flag('macOptionIsMeta'),
    copyOnSelect: flag('copyOnSelect'),
    trimGutter: flag('trimGutter'),
    rightClickPaste: flag('rightClickPaste'),
    allowOsc52: flag('allowOsc52'),
    hidePointer: flag('hidePointer'),
    scrollOnUserInput: flag('scrollOnUserInput'),
    scrollSensitivity: numberInRange(
      raw.scrollSensitivity,
      0.1,
      10,
      defaults.scrollSensitivity,
      100,
    ),
    fastScrollSensitivity: numberInRange(
      raw.fastScrollSensitivity,
      1,
      20,
      defaults.fastScrollSensitivity,
      100,
    ),
    scrollback: numberInRange(
      raw.scrollback,
      500,
      100_000,
      defaults.scrollback,
    ),
    keyBindingsSource: isTerminalKeySource(raw.keyBindingsSource)
      ? raw.keyBindingsSource
      : defaults.keyBindingsSource,
    keyBindingsSyncSource:
      typeof raw.keyBindingsSyncSource === 'string' &&
      raw.keyBindingsSyncSource.trim()
        ? raw.keyBindingsSyncSource.trim().slice(0, 64)
        : null,
    keyBindings: normalizeTerminalKeyBindings(raw.keyBindings),
  };
}

const EMPTY_CATALOG: TerminalAppearanceCatalog = {
  profiles: [],
  recommended: null,
};

let catalog: TerminalAppearanceCatalog = EMPTY_CATALOG;
let cachedRaw: string | null | undefined;
let storageFailed = false;
let cachedSettings: TerminalSettings = DEFAULT_TERMINAL_SETTINGS;
let cachedOverrides: Partial<TerminalSettings> = {};
const listeners = new Set<() => void>();

function resolveProfileForSource(
  syncSource: string,
): TerminalAppearance | null {
  if (syncSource === 'none') return null;

  if (syncSource === 'auto') {
    if (catalog.recommended) {
      const hit = catalog.profiles.find(p => p.source === catalog.recommended);
      if (hit) return hit;
    }

    return catalog.profiles[0] ?? null;
  }

  return catalog.profiles.find(p => p.source === syncSource) ?? null;
}

function defaultsForSource(syncSource: string): TerminalSettings {
  const profile = resolveProfileForSource(syncSource);

  return profile
    ? normalizeTerminalSettings({...profile, syncSource})
    : {...DEFAULT_TERMINAL_SETTINGS, syncSource};
}

function isCatalog(
  input: TerminalAppearanceCatalog | TerminalAppearance | null,
): input is TerminalAppearanceCatalog {
  return (
    Boolean(input) &&
    typeof input === 'object' &&
    Array.isArray((input as TerminalAppearanceCatalog).profiles)
  );
}

/** Keep discovered local terminal appearances in memory. Only explicit changes belong in storage. */
export function applyTerminalDefaults(
  input: TerminalAppearanceCatalog | TerminalAppearance | null,
): void {
  if (!input) {
    catalog = EMPTY_CATALOG;
  } else if (isCatalog(input)) {
    catalog = input;
  } else {
    catalog = {
      profiles: [input],
      recommended: input.source ?? null,
    };
  }

  cachedSettings = settingsFor(cachedOverrides);
  for (const listener of listeners) listener();
}

function getTerminalCatalog(): TerminalAppearanceCatalog {
  return catalog;
}

export function useTerminalCatalog(): TerminalAppearanceCatalog {
  return useSyncExternalStore(
    subscribeTerminalSettings,
    getTerminalCatalog,
    () => EMPTY_CATALOG,
  );
}

export function activeTerminalSource(): string | null {
  const settings = getTerminalSettings();
  const profile = resolveProfileForSource(settings.syncSource);

  return profile?.source ?? null;
}

/** Return the normalized key bindings discovered in a specific detected terminal (or the active sync source). */
function syncedKeyBindingsFor(source?: string | null): TerminalKeyBinding[] {
  const profile = source
    ? (catalog.profiles.find(p => p.source === source) ?? null)
    : resolveProfileForSource(getTerminalSettings().syncSource);

  return normalizeTerminalKeyBindings(profile?.keyBindings);
}

function parseOverrides(raw: string | null): Partial<TerminalSettings> {
  if (!raw) return {};

  try {
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};

    // Older versions saved all eight settings, including values left at defaults.
    const legacy =
      !('version' in obj) &&
      Object.keys(obj).length === 8 &&
      'fontFamily' in obj &&
      'scrollback' in obj &&
      'macOptionIsMeta' in obj &&
      'cursorStyle' in obj &&
      'lineHeight' in obj &&
      'fontSize' in obj &&
      'cursorBlink' in obj &&
      'ligatures' in obj;

    if (legacy) {
      return changesFrom(
        normalizeTerminalSettings({...obj}),
        DEFAULT_TERMINAL_SETTINGS,
      );
    }

    const normalized = normalizeTerminalSettings({...obj});
    const cleaned: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(normalized)) {
      if (key === 'colors' || key === 'lightColors') continue;
      if (Object.hasOwn(obj, key)) cleaned[key] = value;
    }

    return cleaned as Partial<TerminalSettings>;
  } catch {
    return {};
  }
}

function readStorage(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function resolveKeyBindingsForSource(
  source: TerminalKeySource,
  baseBindings: TerminalKeyBinding[],
  overrideBindings?: TerminalKeyBinding[],
): TerminalKeyBinding[] {
  if (source === 'sync') return baseBindings;
  if (source === 'natural') return [...NATURAL_TEXT_EDITING_BINDINGS];
  if (source === 'standard') return [];

  return overrideBindings ?? baseBindings;
}

function settingsFor(overrides: Partial<TerminalSettings>): TerminalSettings {
  const syncSource =
    typeof overrides.syncSource === 'string' && overrides.syncSource.trim()
      ? overrides.syncSource.trim()
      : 'auto';

  const base = defaultsForSource(syncSource);
  const keyBindingsSource: TerminalKeySource = isTerminalKeySource(
    overrides.keyBindingsSource,
  )
    ? overrides.keyBindingsSource
    : base.keyBindingsSource;

  const keyBindingsSyncSource =
    typeof overrides.keyBindingsSyncSource === 'string' &&
    overrides.keyBindingsSyncSource.trim()
      ? overrides.keyBindingsSyncSource.trim()
      : null;

  const syncedBaseBindings = keyBindingsSyncSource
    ? syncedKeyBindingsFor(keyBindingsSyncSource)
    : base.keyBindings;

  const keyBindings = resolveKeyBindingsForSource(
    keyBindingsSource,
    syncedBaseBindings,
    overrides.keyBindings,
  );

  return normalizeTerminalSettings({
    ...base,
    ...overrides,
    syncSource,
    keyBindingsSource,
    keyBindingsSyncSource,
    keyBindings,
    colors: base.colors,
    lightColors: base.lightColors,
  });
}

function ensureSynced(): void {
  if (storageFailed) return;
  const raw = readStorage();
  if (raw === cachedRaw) return;
  cachedRaw = raw;
  cachedOverrides = parseOverrides(raw);
  cachedSettings = settingsFor(cachedOverrides);
}

export function getTerminalSettings(): TerminalSettings {
  ensureSynced();

  return cachedSettings;
}

/** Explicit user-only overrides (excluding imported terminal defaults). Used by inline chat terminals. */
export function getExplicitTerminalSettings(): Partial<TerminalSettings> {
  ensureSynced();

  return cachedOverrides;
}

function changesFrom(
  settings: TerminalSettings,
  defaults: TerminalSettings,
): Partial<TerminalSettings> {
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(settings)) {
    if (key === 'colors' || key === 'lightColors') continue;

    if (key === 'syncSource') {
      if (value !== 'auto') out[key] = value;
      continue;
    }

    if (key === 'keyBindings') {
      if (settings.keyBindingsSource === 'custom') {
        out[key] = settings.keyBindings;
      }

      continue;
    }

    if (value !== defaults[key as keyof TerminalSettings]) {
      out[key] = value;
    }
  }

  return out as Partial<TerminalSettings>;
}

export function setTerminalSettings(patch: Partial<TerminalSettings>): void {
  ensureSynced();
  const next = settingsFor({...cachedOverrides, ...patch});
  const base = defaultsForSource(next.syncSource);
  const overrides = {...cachedOverrides};

  // Only an edit to a setting can remove its override. A new profile can have the same value.
  for (const key of Object.keys(patch) as (keyof TerminalSettings)[]) {
    delete overrides[key];
  }

  if (next.keyBindingsSource !== 'custom') {
    delete overrides.keyBindings;
  }

  commit(next, {...overrides, ...changesFrom(next, base)});
}

function commit(
  next: TerminalSettings,
  overrides: Partial<TerminalSettings>,
): void {
  cachedOverrides = overrides;
  cachedSettings = next;

  try {
    if (Object.keys(overrides).length === 0) {
      localStorage.removeItem(STORAGE_KEY);
      cachedRaw = null;
    } else {
      const serialized = JSON.stringify({version: 2, ...overrides});
      localStorage.setItem(STORAGE_KEY, serialized);
      cachedRaw = serialized;
    }

    storageFailed = false;
  } catch {
    // Keep the changes in memory until the next write or a change in another window.
    storageFailed = true;
  }

  for (const listener of listeners) listener();
}

export function resetTerminalSettings(): void {
  commit(defaultsForSource('auto'), {});
}

export function isDefaultTerminalSettings(): boolean {
  return Object.keys(getExplicitTerminalSettings()).length === 0;
}

export function hasAdvancedTerminalOverrides(s: TerminalSettings): boolean {
  const base = defaultsForSource(s.syncSource);

  return ADVANCED_KEYS.some(key => s[key] !== base[key]);
}

function onStorage(event: StorageEvent): void {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  storageFailed = false;
  cachedRaw = undefined;
  for (const listener of listeners) listener();
}

export function subscribeTerminalSettings(listener: () => void): () => void {
  if (!listeners.size) window.addEventListener('storage', onStorage);
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', onStorage);
  };
}

export function useTerminalSettings(): TerminalSettings {
  return useSyncExternalStore(
    subscribeTerminalSettings,
    getTerminalSettings,
    () => DEFAULT_TERMINAL_SETTINGS,
  );
}
