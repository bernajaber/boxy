import {
  type KeyChord,
  type ShortcutEnv,
  type ShortcutId,
  type ShortcutModifier,
  shortcutChords,
} from '../../../shared/shortcuts';
import {IS_MAC} from './platform';

const KEY_NAMES: Readonly<Record<string, string>> = {
  Enter: 'Enter',
  Escape: 'Esc',
  Tab: 'Tab',
  Backspace: 'Backspace',
  ' ': 'Space',
  Space: 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Backquote: '`',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Semicolon: ';',
  Quote: "'",
};

const MAC_KEY_NAMES: Readonly<Record<string, string>> = {
  Backspace: '⌫',
};

/** The label of a chord's key: `'K'`, `'Enter'`, `'↑'`, or its own `label`. */
export function chordKeyLabel(chord: KeyChord, mac = false): string {
  if (chord.label) return chord.label;
  const macNames = mac ? MAC_KEY_NAMES : undefined;
  const char = chord.chars?.[0];
  if (char !== undefined)
    return macNames?.[char] ?? KEY_NAMES[char] ?? char.toUpperCase();
  const code = chord.codes?.[0] ?? '';

  return (
    macNames?.[code] ?? KEY_NAMES[code] ?? code.replace(/^(Key|Digit)/, '')
  );
}

/** A chord as keycap tokens: `['⇧', '⌘', 'F']` on macOS, `['Ctrl', 'Shift', 'F']` elsewhere. */
export function chordTokens(
  chord: KeyChord,
  mac: boolean,
  keyLabel = chordKeyLabel(chord, mac),
): string[] {
  const has = (mod: ShortcutModifier) => chord.mods.includes(mod);
  const names: [ShortcutModifier, string, string][] = [
    ['ctrl', '⌃', 'Ctrl'],
    ['alt', '⌥', 'Alt'],
    ['shift', '⇧', 'Shift'],
    ['meta', '⌘', 'Win'],
  ];

  return [
    ...names.filter(([mod]) => has(mod)).map(([, m, w]) => (mac ? m : w)),
    keyLabel,
  ];
}

/** `spaced` puts a space between macOS symbols, `'⌘ ↵'` rather than `'⌘↵'`, for hints set in running text. */
interface LabelOptions {
  spaced?: boolean;
}

const joined = (tokens: string[], mac: boolean, {spaced}: LabelOptions = {}) =>
  mac ? tokens.join(spaced ? ' ' : '') : tokens.join('+');

/**
 * A shortcut as a tooltip shows it, `'⇧⌘F'` or `'Ctrl+Shift+F'`; undefined where it has none. `keyLabel` names one key
 * of a range, e.g. `'3'` for Cmd+3 of Cmd+1–9. Components ask `shortcutHint` (lib/shortcuts), which fills in `env`.
 */
export function shortcutLabel(
  id: ShortcutId,
  env: ShortcutEnv,
  keyLabel?: string,
  options?: LabelOptions,
): string | undefined {
  const chord = shortcutChords(id, env).find(c => !c.quiet);
  if (!chord) return undefined;

  return joined(chordTokens(chord, env.mac, keyLabel), env.mac, options);
}

/**
 * Keys that aren't a shortcut in the table, such as the browser's own Cmd+V or a list's Cmd+A, as a hint shows them:
 * `keyHint('V')` is `'⌘V'` on macOS and `'Ctrl+V'` elsewhere. `'mod'` is Cmd on macOS and Ctrl elsewhere.
 */
export function keyHint(
  key: string,
  mods: readonly ('mod' | 'shift' | 'alt')[] = ['mod'],
  options?: LabelOptions,
): string {
  const cmd = IS_MAC ? 'meta' : 'ctrl';
  const chord: KeyChord = {
    mods: mods.map(m => (m === 'mod' ? cmd : m)),
    label: key,
  };

  return joined(chordTokens(chord, IS_MAC), IS_MAC, options);
}
