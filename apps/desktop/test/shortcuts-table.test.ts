import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join, relative} from 'node:path';
import {test} from 'node:test';

import {
  DEFAULT_KEYMAP,
  defaultKeymap,
  type VimKeymap,
} from '@n8n-werk/protocol/host-api/vim-keymap';

import {windowKeyPush, windowTabKey} from '../src/main/window-keys.ts';
import {buildShortcutEntries} from '../src/renderer/src/features/settings/shortcut-catalog.ts';
import {keyToken} from '../src/renderer/src/features/vim/keys.ts';
import {shortcutLabel} from '../src/renderer/src/lib/shortcut-labels.ts';
import {
  type KeyPress,
  SHORTCUTS,
  SHORTCUT_IDS,
  chordMatches,
  matchesShortcut,
  shortcutChords,
  shortcutKeys,
  tabSwitch,
} from '../src/shared/shortcuts.ts';

const SRC = join(import.meta.dirname, '..', 'src');

/** Files that check modifier keys without the shortcut table, and why that's fine. Keep it short. */
const NOT_SHORTCUTS: Record<string, string> = {
  'renderer/src/components/mermaid-diagram.tsx':
    'A pinch arrives as a wheel with ctrlKey; plain +, - and 0 zoom the focused diagram.',
  'renderer/src/lib/web-links.ts': 'a modified click opens a link elsewhere',
  'renderer/src/features/sidebar/pr-mark.tsx':
    'a modified click opens the PR on GitHub instead of in-app',
  'renderer/src/features/terminal/terminal-links.ts':
    'Cmd/Ctrl-click opens a terminal link',
  'renderer/src/features/terminal/command-terminal.tsx':
    'Ctrl-click is a context click on macOS, not a text selection',
  'renderer/src/features/explorer/content-search.tsx':
    'Cmd/Ctrl-click opens a match to the side',
  'renderer/src/features/artifacts/project-tree.tsx':
    'Cmd/Ctrl with click or Enter opens a file to the side',
  'renderer/src/features/sidebar/branch-picker.tsx':
    "Cmd/Ctrl with Enter picks the row's other action",
  'renderer/src/lib/tab-keys.ts':
    'arrow keys in a tab list step aside for modified presses',
  'renderer/src/features/sidebar/thread-nav.ts':
    'arrow keys in the sidebar thread list step aside for modified presses',
  'renderer/src/features/command-palette/command-palette.tsx':
    "Ctrl+N/P move in the palette's list",
  'renderer/src/features/sidebar/new-worktree-dialog.tsx':
    "Ctrl+N/P move in the dialog's list",
  'renderer/src/features/sidebar/manage-worktrees-dialog.tsx':
    "Ctrl+N/P and Cmd+A in the dialog's list",
  'renderer/src/features/onboarding/welcome-step.tsx':
    "onboarding's keys step aside for modified presses",
  'renderer/src/features/onboarding/appearance-step.tsx':
    "onboarding's keys step aside for modified presses",
  'renderer/src/features/onboarding/onboarding.tsx':
    "onboarding's keys step aside for modified presses",
  'renderer/src/features/settings/use-shortcuts-view.ts':
    "the shortcuts page's own key capture",
  'shared/terminal-keys.ts':
    'matches user-defined and synced terminal key bindings',
  'renderer/src/features/settings/terminal-key-bindings.tsx':
    'records user-defined terminal key bindings in Settings',
  'renderer/src/features/mods/mods-tab.tsx':
    "filter '/' steps aside for modified presses and Cmd/Ctrl+Enter submits the New mod dialog",
};

const MODIFIER_CHECK =
  /\b(?:metaKey|ctrlKey|altKey)\b|\binput\.(?:meta|control|alt)\b|\bKeyMod\./;

const TABLE_IMPORT = /from '(?:[./]+\/shared\/shortcuts|@\/lib\/shortcuts)'/;
/** A shortcut id passed to the table's functions, first or second argument. */
const ID_ARGUMENT =
  /\b(?:isShortcut|matchesShortcut|shortcutHint|shortcutLabel|shortcutChords)\(\s*(?:[^,()]+,\s*)?'([a-z0-9-]+)'/g;

/** Files whose job is to draw key symbols: the labels, and the keyboard Settings shows. */
const KEY_SYMBOL_FILES = [
  'renderer/src/lib/shortcut-labels.ts',
  'renderer/src/features/settings/keyboard-map-keys.ts',
];

/** Code without its comments, which may name keys as they like. */
const withoutComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

function sources(): {path: string; text: string}[] {
  return readdirSync(SRC, {recursive: true, encoding: 'utf8'})
    .filter(f => /\.tsx?$/.test(f) && !f.endsWith('.d.ts'))
    .map(f => ({
      path: relative(SRC, join(SRC, f)).split('\\').join('/'),
      text: readFileSync(join(SRC, f), 'utf8'),
    }));
}

const press = (
  key: string,
  code: string,
  mods: Partial<KeyPress> = {},
): KeyPress => ({
  key,
  code,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

test('every file that checks modifier keys goes through the shortcut table, or says why not', () => {
  const files = sources();
  const offenders = files
    .filter(f => MODIFIER_CHECK.test(f.text) && !TABLE_IMPORT.test(f.text))
    .map(f => f.path)
    .filter(path => path !== 'shared/shortcuts.ts' && !(path in NOT_SHORTCUTS));

  assert.deepEqual(
    offenders,
    [],
    'Match shortcuts with matchesShortcut / isShortcut (shared/shortcuts.ts), or add the file to NOT_SHORTCUTS with a reason',
  );

  for (const path of Object.keys(NOT_SHORTCUTS)) {
    const file = files.find(f => f.path === path);
    assert.ok(file, `${path} is on NOT_SHORTCUTS but no longer exists`);
    assert.ok(
      MODIFIER_CHECK.test(file.text) && !TABLE_IMPORT.test(file.text),
      `${path} no longer needs to be on NOT_SHORTCUTS`,
    );
  }
});

test('every shortcut in the table has a handler that asks for it, unless it is a convention', () => {
  const used = new Set<string>();

  for (const {path, text} of sources()) {
    // The table's own helpers that ask for shortcuts, e.g. tabSwitch, after the table itself.
    if (path === 'shared/shortcuts.ts') {
      const helpers = text.slice(
        text.indexOf('satisfies Record<string, ShortcutDef>'),
      );

      for (const [, id] of helpers.matchAll(ID_ARGUMENT)) if (id) used.add(id);
      continue;
    }

    if (path.startsWith('renderer/src/features/settings/')) continue;
    if (!TABLE_IMPORT.test(text)) continue;
    for (const [, id] of text.matchAll(ID_ARGUMENT)) if (id) used.add(id);

    // Tables of ids, e.g. panel-shortcut.ts's PANEL_SHORTCUTS, typed as ShortcutId.
    if (text.includes('ShortcutId')) {
      for (const id of SHORTCUT_IDS) if (text.includes(`'${id}'`)) used.add(id);
    }
  }

  for (const id of SHORTCUT_IDS) {
    if (SHORTCUTS[id].convention) {
      assert.ok(
        !used.has(id),
        `${id} is a convention but a handler asks for it`,
      );
    } else assert.ok(used.has(id), `no handler asks for shortcut ${id}`);
  }
});

test('Settings lists every shortcut in the table where it has keys, unless it says listed: false', () => {
  const listed = new Set(
    buildShortcutEntries({voiceControl: true}).map(e => e.id),
  );

  for (const id of SHORTCUT_IDS) {
    const expected =
      SHORTCUTS[id].listed !== false && shortcutKeys(id) !== null;

    assert.equal(listed.has(id), expected, id);
  }

  assert.equal(
    buildShortcutEntries().some(e => SHORTCUTS[e.id].flag === 'voiceControl'),
    false,
  );
});

test('a chord needs its modifiers, refuses others unless optional, and matches its key by character or position', () => {
  const chord = {
    mods: ['meta'] as const,
    optional: ['shift'] as const,
    chars: ['k', 'K'],
  };

  assert.equal(chordMatches(chord, press('k', 'KeyK', {metaKey: true})), true);
  assert.equal(
    chordMatches(chord, press('K', 'KeyK', {metaKey: true, shiftKey: true})),
    true,
  );

  assert.equal(chordMatches(chord, press('k', 'KeyK')), false);
  assert.equal(
    chordMatches(chord, press('k', 'KeyK', {metaKey: true, altKey: true})),
    false,
  );
  // By character: wherever the layout puts K.

  assert.equal(chordMatches(chord, press('k', 'KeyV', {metaKey: true})), true);
  assert.equal(chordMatches(chord, press('v', 'KeyK', {metaKey: true})), false);

  const byCode = {mods: ['ctrl'] as const, codes: ['Backquote']};
  assert.equal(
    chordMatches(byCode, press('²', 'Backquote', {ctrlKey: true})),
    true,
  );

  assert.equal(
    chordMatches(byCode, press('`', 'IntlBackslash', {ctrlKey: true})),
    false,
  );

  // Exactly the character typed: comment-selection's 'c' isn't 'C'.
  assert.equal(
    matchesShortcut('comment-selection', press('c', 'KeyC'), {mac: true}),
    true,
  );

  assert.equal(
    matchesShortcut('comment-selection', press('C', 'KeyC', {shiftKey: true}), {
      mac: true,
    }),
    false,
  );
});

test('window keys match the character typed on desktop and the key position on the web', () => {
  // AZERTY: the key printed W sits where QWERTY has Z.
  const azertyW = {
    type: 'keyDown',
    key: 'w',
    code: 'KeyZ',
    meta: true,
    control: false,
    alt: false,
    shift: false,
  };

  assert.equal(windowKeyPush(azertyW, 'darwin'), 'closeKey');
  assert.equal(windowKeyPush({...azertyW, shift: true}, 'darwin'), null);
  assert.equal(windowKeyPush({...azertyW, type: 'keyUp'}, 'darwin'), null);
  assert.equal(
    windowKeyPush({...azertyW, key: ',', code: 'KeyM'}, 'darwin'),
    'settingsKey',
  );

  const web = {mac: true, local: false};
  assert.equal(
    matchesShortcut('close-tab', press('z', 'KeyW', {altKey: true}), web),
    true,
  );

  assert.equal(
    matchesShortcut('close-tab', press('w', 'KeyZ', {altKey: true}), web),
    false,
  );

  assert.equal(
    matchesShortcut('close-tab', press('z', 'KeyW', {metaKey: true}), web),
    true,
  );
});

test('Cmd+1–9 takes the digit row on the web and the number pad as well on desktop', () => {
  const numpad3 = {
    type: 'keyDown',
    key: '3',
    code: 'Numpad3',
    meta: true,
    control: false,
    alt: false,
    shift: false,
  };

  assert.deepEqual(windowTabKey(numpad3, 'darwin'), {
    kind: 'workspace',
    index: 3,
  });

  assert.deepEqual(
    windowTabKey({...numpad3, code: 'Digit3', key: '"'}, 'darwin'),
    {kind: 'workspace', index: 3},
  );

  const web = (mac: boolean) => ({mac, local: false});
  assert.equal(
    tabSwitch(press('3', 'Numpad3', {metaKey: true}), web(true)),
    null,
  );

  assert.deepEqual(
    tabSwitch(press('"', 'Digit3', {metaKey: true}), web(true)),
    {kind: 'workspace', index: 3},
  );
});

test('on the web, tabSwitch takes Ctrl+Tab, Cmd+Shift+[ / ] and Cmd+1–9, and leaves Cmd+[ for Back', () => {
  const web = (mac: boolean) => ({mac, local: false});
  assert.deepEqual(tabSwitch(press('Tab', 'Tab', {ctrlKey: true}), web(true)), {
    kind: 'cycle',
    step: 1,
  });

  assert.deepEqual(
    tabSwitch(press('Tab', 'Tab', {ctrlKey: true, shiftKey: true}), web(false)),
    {kind: 'cycle', step: -1},
  );

  assert.deepEqual(
    tabSwitch(
      press('{', 'BracketLeft', {metaKey: true, shiftKey: true}),
      web(true),
    ),
    {kind: 'cycle', step: -1},
  );

  assert.deepEqual(
    tabSwitch(
      press('}', 'BracketRight', {metaKey: true, shiftKey: true}),
      web(true),
    ),
    {kind: 'cycle', step: 1},
  );

  assert.deepEqual(
    tabSwitch(press('2', 'Digit2', {metaKey: true}), web(true)),
    {kind: 'workspace', index: 2},
  );

  assert.deepEqual(
    tabSwitch(press('9', 'Digit9', {ctrlKey: true}), web(false)),
    {kind: 'workspace', index: 9},
  );

  assert.equal(
    tabSwitch(press('[', 'BracketLeft', {metaKey: true}), web(true)),
    null,
  );

  assert.equal(
    tabSwitch(press(']', 'BracketRight', {metaKey: true}), web(true)),
    null,
  );

  assert.equal(
    tabSwitch(press('ArrowLeft', 'ArrowLeft', {altKey: true}), web(false)),
    null,
  );

  assert.equal(
    tabSwitch(press('ArrowRight', 'ArrowRight', {altKey: true}), web(false)),
    null,
  );
});

test('on a JIS keyboard, Cmd+Shift+[ / ] cycles tabs and Cmd+[ / ] navigates history', () => {
  // JIS: the [ key sends code BracketRight, the ] key sends code Backslash.
  const jis = (key: string, code: string, shift = true) => ({
    type: 'keyDown',
    key,
    code,
    meta: true,
    control: false,
    alt: false,
    shift,
  });

  assert.deepEqual(windowTabKey(jis('{', 'BracketRight'), 'darwin'), {
    kind: 'cycle',
    step: -1,
  });

  assert.deepEqual(windowTabKey(jis('}', 'Backslash'), 'darwin'), {
    kind: 'cycle',
    step: 1,
  });

  assert.deepEqual(windowTabKey(jis('[', 'BracketRight', false), 'darwin'), {
    kind: 'history',
    direction: 'back',
  });

  assert.deepEqual(windowTabKey(jis(']', 'Backslash', false), 'darwin'), {
    kind: 'history',
    direction: 'forward',
  });

  const web = {mac: true, local: false};
  assert.deepEqual(
    tabSwitch(press('{', 'BracketRight', {metaKey: true, shiftKey: true}), web),
    {kind: 'cycle', step: -1},
  );
});

test('Settings is Cmd+, on macOS and Ctrl+, elsewhere, by the character typed, with no other modifier', () => {
  const comma = (mods: Partial<KeyPress>, key = ',') =>
    press(key, 'Comma', mods);

  const mac = {mac: true};
  const win = {mac: false};
  assert.equal(matchesShortcut('settings', comma({metaKey: true}), mac), true);
  assert.equal(matchesShortcut('settings', comma({ctrlKey: true}), win), true);
  assert.equal(matchesShortcut('settings', comma({ctrlKey: true}), mac), false);
  assert.equal(matchesShortcut('settings', comma({metaKey: true}), win), false);
  // On AZERTY the Comma key types ";", and the key that types "," is elsewhere.
  assert.equal(
    matchesShortcut('settings', comma({metaKey: true}, ';'), mac),
    false,
  );

  for (const extra of [{altKey: true}, {shiftKey: true}, {ctrlKey: true}])
    assert.equal(
      matchesShortcut('settings', comma({metaKey: true, ...extra}), mac),
      false,
    );
});

test('quick open is Cmd+P on macOS and Ctrl+P elsewhere, with no other modifier', () => {
  const p = (mods: Partial<KeyPress>, key = 'p') => press(key, 'KeyP', mods);
  const mac = {mac: true};
  assert.equal(matchesShortcut('quick-open', p({metaKey: true}), mac), true);
  assert.equal(
    matchesShortcut('quick-open', p({ctrlKey: true}), {mac: false}),
    true,
  );

  assert.equal(matchesShortcut('quick-open', p({ctrlKey: true}), mac), false);
  assert.equal(
    matchesShortcut('quick-open', p({metaKey: true, altKey: true}), mac),
    false,
  );

  assert.equal(
    matchesShortcut('quick-open', p({metaKey: true, shiftKey: true}), mac),
    false,
  );

  assert.equal(
    matchesShortcut('quick-open', p({metaKey: true}, 'k'), mac),
    false,
  );
});

test('page code takes key symbols like ⌘ from the shortcut table, not its own strings', () => {
  const offenders = sources()
    .filter(
      f =>
        f.path.startsWith('renderer/') &&
        !KEY_SYMBOL_FILES.includes(f.path) &&
        /[⌘⌥⌃⇧]/.test(withoutComments(f.text)),
    )
    .map(f => f.path);

  assert.deepEqual(
    offenders,
    [],
    'Show a shortcut with shortcutHint (lib/shortcuts), or another key with keyHint (lib/shortcut-labels)',
  );

  for (const path of KEY_SYMBOL_FILES)
    assert.ok(
      sources().some(f => f.path === path),
      `${path} no longer exists`,
    );
});

test('labels for tooltips come from the table', () => {
  const mac = {mac: true};
  const win = {mac: false};
  assert.equal(shortcutLabel('panel-search', mac), '⇧⌘F');
  assert.equal(shortcutLabel('panel-search', win), 'Ctrl+Shift+F');
  assert.equal(shortcutLabel('panel-changes', mac), '⌃⇧G');
  assert.equal(shortcutLabel('panel-changes', win), 'Ctrl+Alt+G');
  assert.equal(shortcutLabel('panel-ports', mac), '⇧⌘O');
  assert.equal(shortcutLabel('panel-ports', win), 'Ctrl+Shift+O');
  assert.equal(shortcutLabel('toggle-panel', mac), '⌥⌘B');
  assert.equal(shortcutLabel('toggle-panel', win), 'Ctrl+Alt+B');
  assert.equal(shortcutLabel('voice-toggle', mac), '⇧⌘M');
  assert.equal(shortcutLabel('voice-toggle', win), 'Ctrl+Shift+M');
  assert.equal(shortcutLabel('focus-composer', mac), '⌘.');
  assert.equal(shortcutLabel('focus-composer', win), 'Ctrl+.');
  assert.equal(shortcutLabel('archive-thread', mac), '⇧⌘⌫');
  assert.equal(shortcutLabel('archive-thread', win), 'Ctrl+Shift+Backspace');
  assert.equal(shortcutLabel('new-worktree', mac), '⌥⌘N');
  assert.equal(shortcutLabel('new-worktree', win), 'Ctrl+Alt+Shift+N');
  assert.equal(shortcutLabel('next-tab', mac), '⇧⌘]');
  assert.equal(shortcutLabel('nav-back', mac), '⌘[');
  assert.equal(shortcutLabel('nav-forward', mac), '⌘]');
  assert.equal(shortcutLabel('nav-back', win), 'Alt+←');
  assert.equal(shortcutLabel('nav-forward', win), 'Alt+→');
  assert.equal(shortcutLabel('nav-back', {mac: true, local: false}), undefined);
  assert.equal(
    shortcutLabel('nav-forward', {mac: false, local: false}),
    undefined,
  );

  assert.equal(shortcutLabel('toggle-terminal', win), 'Ctrl+`');
  assert.equal(shortcutLabel('close-tab', {mac: true, local: false}), '⌥W');
  assert.equal(shortcutLabel('pick-workspace', win, '3'), 'Ctrl+3');
  assert.equal(
    shortcutLabel('submit-field', {mac: true}, '↵', {spaced: true}),
    '⌘ ↵',
  );

  assert.equal(
    shortcutLabel('submit-field', win, '↵', {spaced: true}),
    'Ctrl+↵',
  );

  assert.equal(shortcutLabel('voice-global', mac), '⇧⌘Space');
  assert.equal(
    shortcutLabel('send-message', {mac: true, sendKey: 'mod-enter'}),
    '⌘Enter',
  );
});

test('focus-composer accepts Shift for layouts like French AZERTY where "." requires Shift', () => {
  assert.ok(
    matchesShortcut('focus-composer', press('.', 'Period', {metaKey: true}), {
      mac: true,
    }),
  );

  assert.ok(
    matchesShortcut(
      'focus-composer',
      press('.', 'Semicolon', {metaKey: true, shiftKey: true}),
      {mac: true},
    ),
  );

  assert.ok(
    matchesShortcut('focus-composer', press('.', 'Period', {ctrlKey: true}), {
      mac: false,
    }),
  );

  assert.ok(
    matchesShortcut(
      'focus-composer',
      press('.', 'Semicolon', {ctrlKey: true, shiftKey: true}),
      {mac: false},
    ),
  );
});

/** The key press a Vim key name stands for, as a US keyboard sends it: `C-d` is Ctrl with the D key. */
function vimPress(token: string): KeyPress {
  const [, mod, shift, name = ''] = /^(?:([CA])-)?(S-)?(.+)$/.exec(token) ?? [];
  const key =
    ({Esc: 'Escape', Space: ' '} as Record<string, string>)[name] ?? name;

  const code = /^[a-z]$/i.test(key)
    ? `Key${key.toUpperCase()}`
    : ({' ': 'Space', ';': 'Semicolon', ':': 'Semicolon'}[key] ?? key);

  return press(key, code, {
    ctrlKey: mod === 'C',
    altKey: mod === 'A',
    shiftKey: Boolean(shift) || /^[A-Z:]$/.test(key),
  });
}

/** Plain keys Vim-style navigation shares with the app on purpose, each only where the other doesn't run. */
const SHARED_VIM_KEYS: Record<string, string[]> = {
  // Escape closes what's open first; only an Escape nothing took leaves the composer.
  Esc: ['dismiss', 'terminal-blur'],
  // Enter opens a sidebar row; it sends a message from the composer.
  Enter: ['send-message'],
  // Space starts the Space menu in normal mode; push to talk is Space while voice is on.
  Space: ['voice-ptt'],
};

/** Each key of the keymap and the app's shortcuts it is, on one platform; none for the shared keys above. */
function vimCollisions(keymap: VimKeymap, mac: boolean): string[] {
  const found: string[] = [];

  for (const [command, binding] of Object.entries(keymap))
    for (const keys of binding.keys)
      for (const token of keys.split(' ')) {
        const e = vimPress(token);
        assert.equal(keyToken(e), token, `${token} is named as it's pressed`);

        for (const local of [true, false])
          for (const id of SHORTCUT_IDS)
            if (
              matchesShortcut(id, e, {mac, local}) &&
              !SHARED_VIM_KEYS[token]?.includes(id)
            )
              found.push(`${command} ${token}: ${id}${local ? '' : ' (web)'}`);
      }

  return [...new Set(found)];
}

test("Vim-style navigation's default keys are none of the app's shortcuts, on each platform", () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const)
    assert.deepEqual(
      vimCollisions(defaultKeymap(platform), platform === 'darwin'),
      [],
      platform,
    );

  // macOS's keys would be the app's off a Mac: what the other platforms' keys are for.
  assert.deepEqual(vimCollisions(DEFAULT_KEYMAP, false), [
    'pane.up C-k: palette',
    'pane.up C-k: palette (web)',
    'scroll.halfDown C-d: split-right',
    'scroll.halfDown C-d: split-right (web)',
    'scroll.pageDown C-f: find',
    'scroll.pageUp C-b: toggle-sidebar',
    'scroll.pageUp C-b: toggle-sidebar (web)',
  ]);
});

/** Keys a browser keeps for itself (a page never sees them), per platform: closing, opening and switching tabs and windows. */
const BROWSER_KEYS: Record<'mac' | 'win', KeyPress[]> = (() => {
  const press = (
    key: string,
    code: string,
    mods: {meta?: boolean; ctrl?: boolean; shift?: boolean},
  ): KeyPress => ({
    key: mods.shift && key.length === 1 ? key.toUpperCase() : key,
    code,
    metaKey: Boolean(mods.meta),
    ctrlKey: Boolean(mods.ctrl),
    altKey: false,
    shiftKey: Boolean(mods.shift),
  });

  const letters = [
    ['w', 'KeyW'],
    ['n', 'KeyN'],
    ['t', 'KeyT'],
  ] as const;

  const each = (mod: 'meta' | 'ctrl', extra: [string, string][]) =>
    [...letters, ...extra].flatMap(([key, code]) => [
      press(key, code, {[mod]: true}),
      press(key, code, {[mod]: true, shift: true}),
    ]);

  return {
    mac: [
      ...each('meta', [['q', 'KeyQ']]),
      press('Tab', 'Tab', {ctrl: true}),
      press('Tab', 'Tab', {ctrl: true, shift: true}),
    ],
    win: [
      ...each('ctrl', [['Tab', 'Tab']]),
      press('F4', 'F4', {ctrl: true}),
      press('PageUp', 'PageUp', {ctrl: true}),
      press('PageDown', 'PageDown', {ctrl: true}),
    ],
  };
})();

test('no shortcut on the web asks for a key the browser keeps for itself', () => {
  const clashes: string[] = [];

  for (const id of SHORTCUT_IDS)
    for (const mac of [true, false])
      for (const chord of shortcutChords(id, {mac, local: false})) {
        // A quiet chord is a leniency, there for a browser that lets the key through.
        if (chord.quiet) continue;
        for (const e of BROWSER_KEYS[mac ? 'mac' : 'win'])
          if (chordMatches(chord, e))
            clashes.push(
              `${id} on ${mac ? 'macOS' : 'Windows/Linux'}: ${e.code}`,
            );
      }

  assert.deepEqual(clashes, []);
});

test('no Ctrl+Alt shortcut off macOS is matched by position, where AltGr types letters', () => {
  // Windows reports AltGr as Ctrl+Alt: AltGr+Z types ż on a Polish layout, which a Ctrl+Alt+Z by position would take.
  const byPosition: string[] = [];
  for (const id of SHORTCUT_IDS)
    for (const local of [true, false])
      for (const chord of shortcutChords(id, {mac: false, local}))
        if (
          chord.mods.includes('ctrl') &&
          chord.mods.includes('alt') &&
          chord.codes?.some(code => /^(Key|Digit)/.test(code))
        )
          byPosition.push(id);

  assert.deepEqual([...new Set(byPosition)], []);
});

test('no two shortcuts share a chord where they both listen', () => {
  // Same chord, same platform, same build: the first handler would swallow the other.
  const seen = new Map<string, string>();
  const dupes: string[] = [];
  const SCOPED = new Set(['terminal', 'editor', 'vim', 'composer']);

  for (const id of SHORTCUT_IDS) {
    if (SCOPED.has(SHORTCUTS[id].category)) continue;

    for (const mac of [true, false])
      for (const local of [true, false])
        for (const chord of shortcutChords(id, {mac, local})) {
          const keys = [
            ...(chord.chars ?? []).map(c => c.toLowerCase()),
            ...(chord.codes ?? []),
          ];

          for (const k of keys) {
            const sig = [mac, local, [...chord.mods].sort().join('+'), k].join(
              ' ',
            );

            const other = seen.get(sig);
            if (other && other !== id) dupes.push(`${other} / ${id}: ${sig}`);
            else seen.set(sig, id);
          }
        }
  }

  assert.deepEqual([...new Set(dupes)], []);
});

test('F3 and Shift+F3 step through find matches on Windows and Linux, not macOS', () => {
  assert.equal(
    matchesShortcut('find-next', press('F3', 'F3'), {mac: false, local: true}),
    true,
  );

  assert.equal(
    matchesShortcut('find-prev', press('F3', 'F3', {shiftKey: true}), {
      mac: false,
      local: true,
    }),
    true,
  );

  assert.equal(
    matchesShortcut('find-next', press('F3', 'F3'), {mac: true, local: true}),
    false,
  );

  assert.equal(
    matchesShortcut('find-prev', press('F3', 'F3', {shiftKey: true}), {
      mac: true,
      local: true,
    }),
    false,
  );
});

test('letter-based shortcuts follow non-QWERTY layouts rather than physical key position', () => {
  // On Dvorak, pressing the physical 'KeyD' key types 'e', 'KeyH' types 'd', 'KeySemicolon' types 's', 'KeyI' types 'c'.
  for (const mac of [true, false]) {
    const mod = mac ? {metaKey: true} : {ctrlKey: true};
    assert.equal(
      matchesShortcut('switch-thread', press('e', 'KeyD', mod), {mac}),
      true,
    );

    assert.equal(
      matchesShortcut('switch-thread', press('.', 'KeyE', mod), {mac}),
      false,
    );

    assert.equal(
      matchesShortcut('split-right', press('d', 'KeyH', mod), {mac}),
      true,
    );

    assert.equal(
      matchesShortcut('split-right', press('e', 'KeyD', mod), {mac}),
      false,
    );

    assert.equal(
      matchesShortcut(
        'split-down',
        press('D', 'KeyH', {...mod, shiftKey: true}),
        {mac},
      ),
      true,
    );

    assert.equal(
      matchesShortcut('save-file', press('s', 'Semicolon', mod), {mac}),
      true,
    );

    assert.equal(
      matchesShortcut('image-copy', press('c', 'KeyI', mod), {mac}),
      true,
    );

    assert.equal(
      matchesShortcut('image-save', press('s', 'Semicolon', mod), {mac}),
      true,
    );
  }
});
