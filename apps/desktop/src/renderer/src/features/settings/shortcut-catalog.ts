import {
  type KeyChord,
  type KeyPress,
  SHORTCUTS,
  SHORTCUT_IDS,
  type SendKey,
  type ShortcutCategory,
  type ShortcutIconName,
  type ShortcutId,
  chordMatches,
  shortcutKeys,
} from '../../../../shared/shortcuts';
import {chordKeyLabel, chordTokens} from '../../lib/shortcut-labels';
import {
  type KeyboardLayoutMap,
  codeForChar,
  keyLabelAt,
  layoutTypes,
} from './keyboard-layout';
import {eventToKeyId} from './keyboard-map-keys';

export type {ShortcutCategory, ShortcutIconName};

export type ShortcutFilter = 'all' | ShortcutCategory;

type ShortcutModifier = 'primary' | 'ctrl' | 'shift' | 'alt';

export interface ShortcutBinding {
  readonly modifiers: readonly ShortcutModifier[];
  /** Visual keycap id(s) on the keyboard map (e.g. `['k']` or `['1'..'9']`). */
  readonly keyIds: readonly string[];
  /** Human-readable label for the main keycap token, e.g. `'K'`, `'1–9'`, `'`'`, as the user's layout prints it. */
  readonly keyLabel: string;
  /** The chord in the shortcut table this binding shows. */
  readonly chord: KeyChord;
}

export interface ShortcutEntry {
  readonly id: ShortcutId;
  readonly category: ShortcutCategory;
  readonly label: string;
  readonly description: string;
  readonly icon: ShortcutIconName;
  /** Binding on macOS, or `null` when unavailable on macOS. */
  readonly mac: ShortcutBinding | null;
  /** Binding on Windows / Linux, or `null` when unavailable there. */
  readonly win: ShortcutBinding | null;
  /** Other ways to press it, shown after the binding (Ctrl+Tab as well as Cmd+Shift+]). */
  readonly alternates: {
    readonly mac: readonly ShortcutBinding[];
    readonly win: readonly ShortcutBinding[];
  };
  /** Every chord the handler matches, quiet ones included. */
  readonly chords: {
    readonly mac: readonly KeyChord[];
    readonly win: readonly KeyChord[];
  };
}

export interface ShortcutCatalogOptions {
  /** Composer submit preference (`enter` or `mod-enter`). Defaults to `'enter'`. */
  readonly sendKey?: SendKey;
  /** Whether the `voiceControl` feature flag is enabled. Defaults to `false`. */
  readonly voiceControl?: boolean;
  /** Whether running in the local desktop Electron app (`true`) or web build (`false`). Defaults to `true`. */
  readonly local?: boolean;
  /** The user's keyboard layout, which keys and labels follow. Defaults to US QWERTY. */
  readonly layout?: KeyboardLayoutMap | null;
}

export const SHORTCUT_CATEGORIES: readonly {
  id: ShortcutCategory;
  label: string;
}[] = [
  {id: 'navigation', label: 'Navigation'},
  {id: 'tabs', label: 'Tabs & Panes'},
  {id: 'panels', label: 'Panels & Find'},
  {id: 'composer', label: 'Chat & Composer'},
  {id: 'terminal', label: 'Terminal'},
  {id: 'editor', label: 'Files & Artefacts'},
  {id: 'voice', label: 'Voice'},
];

/**
 * The label for a chord's key on the user's layout: a shortcut that checks the typed character shows that character
 * (Cmd+K shows K), and one that checks the physical key shows what that key types on this layout (the web's Alt+W shows
 * Z on AZERTY). If a chord accepts either, the character wins when the layout can type it.
 */
function bindingKeyLabel(
  chord: KeyChord,
  isMac: boolean,
  layout: KeyboardLayoutMap | null,
): string {
  if (chord.label) return chord.label;
  const typed = chord.chars?.find(char => layoutTypes(char, layout));
  if (typed !== undefined)
    return chordKeyLabel({...chord, chars: [typed]}, isMac);
  const code = chord.codes?.[0];

  return (code && keyLabelAt(code, layout)) || chordKeyLabel(chord, isMac);
}

/**
 * A table chord as the map shows it: its modifiers, keycap(s) and key label on `layout`. A character's keycap is the
 * key that types it there; a position's is that key, whatever it prints.
 */
function toBinding(
  chord: KeyChord,
  isMac: boolean,
  layout: KeyboardLayoutMap | null = null,
): ShortcutBinding {
  const modifiers: ShortcutModifier[] = [];

  for (const mod of chord.mods) {
    if (mod === 'shift' || mod === 'alt') modifiers.push(mod);
    else if (mod === (isMac ? 'meta' : 'ctrl')) modifiers.push('primary');
    else if (mod === 'ctrl') modifiers.push('ctrl');
  }

  const keyIds = new Set<string>();

  for (const code of chord.codes ?? []) {
    const id = eventToKeyId({key: '', code});
    if (id) keyIds.add(id);
  }

  // Characters the layout types light the keys that type them. Only when it types none of the chord's characters do
  // they fall back to where US keyboards have them: Zoom in ('=' or '+') on QWERTZ is the + key alone, not the key
  // where US has =, which types ´ there and doesn't zoom.
  const chars = chord.chars ?? [];
  const typed = chars.filter(char => layoutTypes(char, layout));

  for (const key of typed.length > 0 ? typed : chars) {
    const code = codeForChar(key, layout);
    const id =
      (code && eventToKeyId({key: '', code})) || eventToKeyId({key, code: ''});

    if (id) keyIds.add(id);
  }

  return {
    modifiers,
    keyIds: [...keyIds],
    keyLabel: bindingKeyLabel(chord, isMac, layout),
    chord,
  };
}

/**
 * The shortcuts Settings lists, read from the shortcut table (shared/shortcuts.ts) for where Loop runs, the user's
 * send-key preference and active feature flags.
 */
export function buildShortcutEntries(
  options: ShortcutCatalogOptions = {},
): readonly ShortcutEntry[] {
  const context = {
    local: options.local ?? true,
    sendKey: options.sendKey ?? 'enter',
  };

  const entries: ShortcutEntry[] = [];

  for (const id of SHORTCUT_IDS) {
    const def = SHORTCUTS[id];
    if (def.listed === false) continue;
    if (def.flag === 'voiceControl' && !options.voiceControl) continue;
    const keys = shortcutKeys(id, context);
    if (!keys) continue;

    const shown = (isMac: boolean) =>
      (isMac ? keys.mac : keys.win)
        .filter(chord => !chord.quiet)
        .map(chord => toBinding(chord, isMac, options.layout));

    const [mac = null, ...macAlternates] = shown(true);
    const [win = null, ...winAlternates] = shown(false);

    entries.push({
      id,
      category: def.category,
      label: def.label,
      description: def.description,
      icon: def.icon,
      mac,
      win,
      alternates: {mac: macAlternates, win: winAlternates},
      chords: keys,
    });
  }

  return entries;
}

/** Returns the active binding for a shortcut on the selected platform, or `null` if unavailable. */
export function bindingForPlatform(
  entry: ShortcutEntry,
  isMac: boolean,
): ShortcutBinding | null {
  return isMac ? entry.mac : entry.win;
}

/** Every shown binding for a shortcut on the selected platform: its binding, then its alternates. */
function allBindings(
  entry: ShortcutEntry,
  isMac: boolean,
): readonly ShortcutBinding[] {
  const binding = bindingForPlatform(entry, isMac);
  if (!binding) return [];

  return [binding, ...(isMac ? entry.alternates.mac : entry.alternates.win)];
}

/** Filters shortcuts by category and platform availability. */
export function filterShortcuts(
  entries: readonly ShortcutEntry[],
  filter: ShortcutFilter,
  isMac: boolean,
): readonly ShortcutEntry[] {
  return entries.filter(entry => {
    if (!bindingForPlatform(entry, isMac)) return false;

    return filter === 'all' || entry.category === filter;
  });
}

function modifierKeyId(modifier: ShortcutModifier, isMac: boolean): string {
  switch (modifier) {
    case 'primary':
      return isMac ? 'meta-left' : 'ctrl-left';
    case 'ctrl':
      return 'ctrl-left';
    case 'shift':
      return 'shift-left';
    case 'alt':
      return 'alt-left';
  }
}

/** Returns the shortcuts associated with a given keycap id (including modifiers), by any of their bindings. */
export function shortcutsForKey(
  entries: readonly ShortcutEntry[],
  keyId: string,
  isMac: boolean,
  filter: ShortcutFilter = 'all',
): readonly ShortcutEntry[] {
  const visible = filterShortcuts(entries, filter, isMac);
  const anyBinding = (
    entry: ShortcutEntry,
    test: (binding: ShortcutBinding) => boolean,
  ) => allBindings(entry, isMac).some(test);

  if (keyId === 'meta-left' || keyId === 'meta-right') {
    if (!isMac) return [];

    return visible.filter(entry =>
      anyBinding(entry, b => b.modifiers.includes('primary')),
    );
  }

  if (keyId === 'ctrl-left') {
    return visible.filter(entry =>
      anyBinding(entry, b =>
        isMac
          ? b.modifiers.includes('ctrl')
          : b.modifiers.includes('primary') || b.modifiers.includes('ctrl'),
      ),
    );
  }

  if (keyId === 'shift-left' || keyId === 'shift-right') {
    return visible.filter(entry =>
      anyBinding(entry, b => b.modifiers.includes('shift')),
    );
  }

  if (keyId === 'alt-left' || keyId === 'alt-right') {
    return visible.filter(entry =>
      anyBinding(entry, b => b.modifiers.includes('alt')),
    );
  }

  return visible.filter(entry =>
    anyBinding(entry, b => b.keyIds.includes(keyId)),
  );
}

function bindingKeyIds(binding: ShortcutBinding, isMac: boolean): string[] {
  return [
    ...binding.modifiers.map(mod => modifierKeyId(mod, isMac)),
    ...binding.keyIds,
  ];
}

/** Returns every keycap id involved in triggering `entry` (its modifier(s) plus its main key(s)). */
export function activeKeyIdsForShortcut(
  entry: ShortcutEntry,
  isMac: boolean,
): readonly string[] {
  const binding = bindingForPlatform(entry, isMac);

  return binding ? [...new Set(bindingKeyIds(binding, isMac))] : [];
}

/** Every keycap id any of `entry`'s bindings uses, alternates included: the keys that lead to it on the map. */
export function boundKeyIdsForShortcut(
  entry: ShortcutEntry,
  isMac: boolean,
): readonly string[] {
  return [
    ...new Set(
      allBindings(entry, isMac).flatMap(binding =>
        bindingKeyIds(binding, isMac),
      ),
    ),
  ];
}

/** Formats a shortcut as individual keycap tokens for display, e.g. `['⌘', 'K']` or `['Ctrl', 'K']`. */
export function formatShortcutKeys(
  entry: ShortcutEntry,
  isMac: boolean,
): readonly string[] {
  const binding = bindingForPlatform(entry, isMac);

  return binding ? chordTokens(binding.chord, isMac, binding.keyLabel) : [];
}

/** Formats a shortcut's alternates as keycap tokens, e.g. `[['⌃', 'Tab']]` for Next tab on macOS. */
export function formatAlternateKeys(
  entry: ShortcutEntry,
  isMac: boolean,
): readonly (readonly string[])[] {
  if (!bindingForPlatform(entry, isMac)) return [];

  return (isMac ? entry.alternates.mac : entry.alternates.win).map(binding =>
    chordTokens(binding.chord, isMac, binding.keyLabel),
  );
}

/** Returns true when a DOM KeyboardEvent is any entry's shortcut on the given platform, as its handler matches it. */
export function matchesAnyShortcut(
  event: KeyPress,
  entries: readonly ShortcutEntry[],
  isMac: boolean,
): boolean {
  return entries.some(entry =>
    (isMac ? entry.chords.mac : entry.chords.win).some(chord =>
      chordMatches(chord, event),
    ),
  );
}

/** The catalog with the default options. */
export const SHORTCUT_ENTRIES: readonly ShortcutEntry[] =
  buildShortcutEntries();
