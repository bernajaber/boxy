import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  type KeyboardLayoutMap,
  US_LAYOUT,
  codeForChar,
  layoutFromRows,
  sameLayout,
} from '../src/renderer/src/features/settings/keyboard-layout.ts';
import {
  buildKeyboardRows,
  eventToKeyId,
} from '../src/renderer/src/features/settings/keyboard-map-keys.ts';
import {
  type ShortcutEntry,
  activeKeyIdsForShortcut,
  buildShortcutEntries,
  formatShortcutKeys,
  shortcutsForKey,
} from '../src/renderer/src/features/settings/shortcut-catalog.ts';
import type {ShortcutId} from '../src/shared/shortcuts.ts';

const CODES = [
  ['Backquote', ...[...'1234567890'].map(d => `Digit${d}`), 'Minus', 'Equal'],
  [
    ...[...'QWERTYUIOP'].map(l => `Key${l}`),
    'BracketLeft',
    'BracketRight',
    'Backslash',
  ],
  [...[...'ASDFGHJKL'].map(l => `Key${l}`), 'Semicolon', 'Quote'],
  [...[...'ZXCVBNM'].map(l => `Key${l}`), 'Comma', 'Period', 'Slash'],
];

/** A layout as getLayoutMap gives it: what each key types without modifiers, row by row. */
function layout(...rows: string[]): KeyboardLayoutMap {
  const map = new Map(
    layoutFromRows(CODES.map((codes, i) => [codes, rows[i] ?? ''])),
  );

  // An ISO key the ANSI map has no keycap for.
  map.set('IntlBackslash', '<');

  return map;
}

// macOS French.
const AZERTY = layout(
  '@&é"\'(§è!çà)-',
  'azertyuiop^$`',
  'qsdfghjklmù',
  'wxcvbn,;:=',
);

const QWERTZ = layout(
  '^1234567890ß´',
  'qwertzuiopü+#',
  'asdfghjklöä',
  'yxcvbnm,.-',
);

const DVORAK = layout(
  '`1234567890[]',
  "',.pyfgcrl/=\\",
  'aoeuidhtns-',
  ';qjkxbmwvz',
);

function found<T>(value: T | undefined): T {
  assert.ok(value !== undefined);

  return value;
}

function keyAt(rows: ReturnType<typeof buildKeyboardRows>, id: string) {
  return found(rows.flat().find(key => key.id === id));
}

function entry(
  id: ShortcutId,
  map: KeyboardLayoutMap | null,
  local = true,
): ShortcutEntry {
  return found(
    buildShortcutEntries({layout: map, local}).find(e => e.id === id),
  );
}

/** The keycaps a shortcut lights on macOS, by what they print. */
function lit(
  id: ShortcutId,
  map: KeyboardLayoutMap | null,
  local = true,
): string[] {
  const rows = buildKeyboardRows(true, map);

  return activeKeyIdsForShortcut(entry(id, map, local), true).map(
    keyId => keyAt(rows, keyId).label,
  );
}

test('without a layout, or on US QWERTY, the map is as it always was', () => {
  assert.deepEqual(buildKeyboardRows(true, US_LAYOUT), buildKeyboardRows(true));
  assert.deepEqual(
    buildKeyboardRows(false, US_LAYOUT),
    buildKeyboardRows(false),
  );

  assert.deepEqual(
    buildShortcutEntries({layout: US_LAYOUT}),
    buildShortcutEntries(),
  );

  assert.deepEqual(
    buildShortcutEntries({layout: US_LAYOUT, local: false}),
    buildShortcutEntries({local: false}),
  );
});

test('keycaps print what the layout types, in the same ANSI shape', () => {
  const azerty = buildKeyboardRows(true, AZERTY);
  assert.deepEqual(
    azerty.map(row => row.length),
    buildKeyboardRows(true).map(row => row.length),
  );

  assert.equal(keyAt(azerty, 'q').label, 'A');
  assert.equal(keyAt(azerty, 'w').label, 'Z');
  assert.equal(keyAt(azerty, 'semicolon').label, 'M');
  assert.equal(keyAt(azerty, 'm').label, ',');
  // Digits keep their digit, with what the layout types there underneath.
  assert.equal(keyAt(azerty, '1').label, '1');
  assert.equal(keyAt(azerty, '1').secondary, '&');
  assert.equal(keyAt(buildKeyboardRows(true), '1').secondary, undefined);

  const qwertz = buildKeyboardRows(true, QWERTZ);
  assert.equal(keyAt(qwertz, 'y').label, 'Z');
  assert.equal(keyAt(qwertz, 'z').label, 'Y');
  // ß has a two-letter upper case, so it's printed as is.
  assert.equal(keyAt(qwertz, 'minus').label, 'ß');

  const dvorak = buildKeyboardRows(true, DVORAK);
  assert.equal(keyAt(dvorak, 'q').label, "'");
  assert.equal(keyAt(dvorak, 's').label, 'O');
  // Modifiers and named keys don't change.
  assert.equal(keyAt(dvorak, 'meta-left').label, '⌘');
  assert.equal(keyAt(dvorak, 'enter').label, 'Enter');
});

test('a shortcut matched by the letter typed lights the key printed with that letter', () => {
  // Cmd+W: main takes the character typed, so it's the key printed W on every layout.
  assert.deepEqual(lit('close-tab', null), ['⌘', 'W']);
  assert.deepEqual(lit('close-tab', AZERTY), ['⌘', 'W']);
  assert.equal(entry('close-tab', AZERTY).mac?.keyIds[0], 'z');
  assert.deepEqual(lit('palette', DVORAK), ['⌘', 'K']);
  assert.equal(entry('palette', DVORAK).mac?.keyIds[0], 'v');
  assert.deepEqual(lit('composer-undo', QWERTZ), ['⌘', 'Z']);
  assert.equal(entry('composer-undo', QWERTZ).mac?.keyIds[0], 'y');
  // Switch thread, split panes, and save follow the letter typed on non-QWERTY layouts.
  assert.deepEqual(lit('switch-thread', DVORAK), ['⌘', 'E']);
  assert.equal(entry('switch-thread', DVORAK).mac?.keyIds[0], 'd');
  assert.deepEqual(formatShortcutKeys(entry('switch-thread', DVORAK), true), [
    '⌘',
    'E',
  ]);

  assert.deepEqual(lit('split-right', DVORAK), ['⌘', 'D']);
  assert.deepEqual(lit('save-file', DVORAK), ['⌘', 'S']);
  // Punctuation too: Cmd+, is where AZERTY has M on US keyboards.
  assert.deepEqual(lit('settings', AZERTY), ['⌘', ',']);
  assert.deepEqual(formatShortcutKeys(entry('close-tab', AZERTY), true), [
    '⌘',
    'W',
  ]);
});

test('a shortcut matched by position lights that key and shows what it prints', () => {
  // Cmd+Option+B fires on the key where US keyboards have B: on Dvorak that key types 'x'.
  assert.deepEqual(lit('toggle-panel', DVORAK), ['⌘', '⌥', 'X']);
  assert.deepEqual(formatShortcutKeys(entry('toggle-panel', DVORAK), true), [
    '⌥',
    '⌘',
    'X',
  ]);

  assert.deepEqual(lit('toggle-panel', AZERTY), ['⌘', '⌥', 'B']);
  // The web's Alt+W is by position: Alt+Z on AZERTY.
  assert.deepEqual(lit('close-tab', AZERTY, false), ['⌥', 'Z']);
  assert.deepEqual(lit('toggle-terminal', AZERTY), ['⌃', '@']);
  // Cmd+1–9 stay digits.
  assert.equal(entry('pick-workspace', AZERTY).mac?.keyLabel, '1–8');
  assert.deepEqual(entry('pick-workspace', AZERTY).mac?.keyIds, [
    '1',
    '2',
    '3',
    '4',
    '5',
    '6',
    '7',
    '8',
  ]);
});

test('a chord matched both ways shows the character where the layout types it, else the position', () => {
  // Cmd+Shift+] by ']' or by the key where US keyboards have it.
  assert.equal(entry('next-tab', null).mac?.keyLabel, ']');
  assert.equal(entry('next-tab', AZERTY).mac?.keyLabel, '$');
  assert.deepEqual(entry('next-tab', AZERTY).mac?.keyIds, ['bracket-right']);
  assert.equal(entry('next-tab', DVORAK).mac?.keyLabel, ']');
  assert.deepEqual(entry('next-tab', DVORAK).mac?.keyIds, [
    'bracket-right',
    'equal',
  ]);
});

test('a character no key types without Shift falls back to where US QWERTY has it', () => {
  assert.equal(codeForChar('0', AZERTY), 'Digit0');
  assert.deepEqual(lit('zoom-reset', AZERTY), ['⌘', '0']);
  assert.equal(codeForChar('+', null), 'Equal');
  assert.equal(codeForChar('Enter', AZERTY), undefined);
  // But not when the layout types another character of the same chord.
  assert.deepEqual(lit('zoom-in', QWERTZ), ['⌘', '+']);
  assert.deepEqual(lit('zoom-out', QWERTZ), ['⌘', '-']);
  assert.deepEqual(lit('zoom-out', AZERTY), ['⌘', '-']);
  // A key the ANSI map lacks (ISO's extra key) doesn't count.
  assert.equal(codeForChar('<', AZERTY), 'IntlBackslash');
});

test('pressing a key lights it by position, printed as the layout types it', () => {
  // Pressing the key printed Z on AZERTY sends key 'z' with code KeyW.
  const keyId = eventToKeyId({key: 'z', code: 'KeyW'});
  assert.equal(keyId, 'w');
  assert.equal(
    keyAt(buildKeyboardRows(true, AZERTY), found(keyId ?? undefined)).label,
    'Z',
  );
});

test('a key on the map leads to the shortcuts on it, on the layout', () => {
  const entries = buildShortcutEntries({layout: AZERTY});
  assert.ok(
    shortcutsForKey(entries, 'z', true).some(e => e.id === 'close-tab'),
  );

  assert.ok(
    !shortcutsForKey(entries, 'w', true).some(e => e.id === 'close-tab'),
  );
});

test('sameLayout compares what keys type', () => {
  assert.ok(sameLayout(null, null));
  assert.ok(sameLayout(AZERTY, new Map(AZERTY)));
  assert.ok(!sameLayout(AZERTY, QWERTZ));
  assert.ok(!sameLayout(null, US_LAYOUT));
});
