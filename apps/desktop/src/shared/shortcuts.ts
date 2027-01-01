/**
 * Every keyboard shortcut in Boxy, defined once. Main and the page match key presses against this table, and Settings →
 * Keyboard shortcuts lists it, so the page can't miss or misdescribe a shortcut.
 *
 * To add a shortcut:
 * 1. Add an entry to SHORTCUT_DEFS below, under its Settings group: a label, a description, an icon and its keys, e.g.
 *    `cmd(letter('k'))` for Cmd+K on macOS and Ctrl+K elsewhere. Match the character typed (`letter`, `typed`), which
 *    follows the keyboard layout, unless where the key sits matters more than what's printed on it (`at`).
 * 2. In its handler, ask for it by id: `isShortcut('my-id', e)` (lib/shortcuts) in a component, which knows where the
 *    page runs; `matchesShortcut('my-id', e, env)` here in main and in pure functions, which say it in `env`.
 * 3. For a tooltip, `shortcutHint('my-id')` (lib/shortcuts) gives `'⌘K'` or `'Ctrl+K'`.
 *
 * test/shortcuts-table.test.ts fails when an entry has no handler, when a file checks modifier keys without this table,
 * or when page code writes a key symbol like ⌘ itself. Nothing checks that two shortcuts share no keys: Settings →
 * Keyboard shortcuts shows what's taken.
 */

import type {TabKeyAction} from '@n8n-werk/protocol/host-api/ipc';

export type ShortcutCategory =
  | 'navigation'
  | 'tabs'
  | 'panels'
  | 'composer'
  | 'terminal'
  | 'editor'
  | 'voice';

export type ShortcutIconName =
  | 'search'
  | 'threads'
  | 'file-search'
  | 'compose'
  | 'archive'
  | 'settings'
  | 'terminal'
  | 'browser'
  | 'tab-plus'
  | 'close'
  | 'split-right'
  | 'split-down'
  | 'tab-next'
  | 'tab-prev'
  | 'hash'
  | 'panel'
  | 'folder'
  | 'git'
  | 'ports'
  | 'find'
  | 'arrow-down'
  | 'arrow-up'
  | 'arrow-left'
  | 'arrow-right'
  | 'send'
  | 'newline'
  | 'expand'
  | 'undo'
  | 'redo'
  | 'quote'
  | 'comment'
  | 'eraser'
  | 'save'
  | 'copy'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'reorder'
  | 'mic';

export type ShortcutModifier = 'meta' | 'ctrl' | 'alt' | 'shift';

const MODIFIERS: readonly ShortcutModifier[] = ['meta', 'ctrl', 'alt', 'shift'];

/** One way to press a shortcut. */
export interface KeyChord {
  /** Modifiers that must be held. Any other must not be, unless it's in `optional`. */
  readonly mods: readonly ShortcutModifier[];
  /** Modifiers that may be held or not. */
  readonly optional?: readonly ShortcutModifier[];
  /** Matches when the character typed (`KeyboardEvent.key`, exactly) is one of these: follows the keyboard layout. */
  readonly chars?: readonly string[];
  /** Matches when the key's position (`KeyboardEvent.code`) is one of these: the same physical key on every layout. */
  readonly codes?: readonly string[];
  /** Characters that must not match via `codes` (e.g. German `+` sits on `BracketRight`, where `Cmd++` zooms in). */
  readonly excludeChars?: readonly string[];
  /** The key's label when its own name won't do, e.g. `'1–9'`. */
  readonly label?: string;
  /** Matched but never shown: a leniency (Ctrl as well as Cmd), not a way to press it worth listing. */
  readonly quiet?: boolean;
}

/** A shortcut's chords on macOS and elsewhere, the first shown one being how it's listed; none where it's absent. */
export interface ShortcutKeys {
  readonly mac: readonly KeyChord[];
  readonly win: readonly KeyChord[];
}

/** Which key sends a message from the composer: plain Enter, or Cmd/Ctrl+Enter. */
export type SendKey = 'enter' | 'mod-enter';

/** Where Boxy runs and how it's set up, which some shortcuts' keys depend on. */
export interface ShortcutContext {
  /** The desktop app (true) or the web build (false). */
  readonly local: boolean;
  /** The composer's send key preference. */
  readonly sendKey: SendKey;
}

export interface ShortcutEnv extends Partial<ShortcutContext> {
  readonly mac: boolean;
}

export interface ShortcutDef {
  readonly category: ShortcutCategory;
  readonly label: string;
  readonly description: string;
  readonly icon: ShortcutIconName;
  /** Its keys, or a function of the context for keys that depend on it; null where it has none. */
  readonly keys:
    | ShortcutKeys
    | ((context: ShortcutContext) => ShortcutKeys | null);
  /** False to keep it working but out of Settings. */
  readonly listed?: boolean;
  /** Only while this feature flag is on. */
  readonly flag?: 'voiceControl';
  /**
   * Done by the browser, or by many widgets each its own way (Esc closes, Shift+Enter breaks a line), so no handler
   * asks for it here.
   */
  readonly convention?: boolean;
}

/** What a shortcut is matched against: a DOM or React keyboard event, or main's input mapped by `fromElectronInput`. */
export interface KeyPress {
  readonly key: string;
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

type KeySpec = Pick<KeyChord, 'chars' | 'codes' | 'label'>;

/** Keys matched by exactly the character typed: `typed('q')` doesn't match `'Q'`. */
const typed = (...chars: string[]): KeySpec => ({chars});
/** A letter, matched by the character typed in either case. */
const letter = (l: string): KeySpec => ({chars: [l, l.toUpperCase()]});
/** Keys matched by where they sit (`KeyboardEvent.code`), whatever the layout prints on them. */
const at = (...codes: string[]): KeySpec => ({codes});

const both = (...chords: KeyChord[]): ShortcutKeys => ({
  mac: chords,
  win: chords,
});

const either = (...keys: ShortcutKeys[]): ShortcutKeys => ({
  mac: keys.flatMap(k => k.mac),
  win: keys.flatMap(k => k.win),
});

const quietly = (keys: ShortcutKeys): ShortcutKeys => ({
  mac: keys.mac.map(c => ({...c, quiet: true})),
  win: keys.win.map(c => ({...c, quiet: true})),
});

/** Cmd on macOS, Ctrl elsewhere, with `extra` held too and nothing else (but `rest.optional`). */
function cmd(
  key: KeySpec,
  extra: ShortcutModifier[] = [],
  rest: Partial<KeyChord> = {},
): ShortcutKeys {
  return {
    mac: [{mods: ['meta', ...extra], ...key, ...rest}],
    win: [{mods: ['ctrl', ...extra], ...key, ...rest}],
  };
}

/** Cmd or Ctrl (or both) on every platform: the platform's own is shown, the other matched quietly. */
function cmdOrCtrl(
  key: KeySpec,
  extra: ShortcutModifier[] = [],
  optional: ShortcutModifier[] = [],
): ShortcutKeys {
  const meta: KeyChord = {
    mods: ['meta', ...extra],
    optional: ['ctrl', ...optional],
    ...key,
  };

  const ctrl: KeyChord = {
    mods: ['ctrl', ...extra],
    optional: ['meta', ...optional],
    ...key,
  };

  return {
    mac: [meta, {...ctrl, quiet: true}],
    win: [ctrl, {...meta, quiet: true}],
  };
}

/**
 * Cmd+W, Cmd+N and Cmd+T (Shift or not): on desktop they're matched by the character typed. A browser keeps those for
 * itself, so on the web Alt+ stands in (and Cmd+ is taken too, should the browser ever let it through), by the key's
 * position.
 */
function windowKey(
  char: string,
  code: string,
  extra: ShortcutModifier[] = [],
): ShortcutDef['keys'] {
  return ({local}) =>
    local
      ? cmd(letter(char), extra)
      : either(
          both({mods: ['alt', ...extra], ...at(code)}),
          quietly(cmd(at(code), extra)),
        );
}

/** Ctrl+Tab: a browser switches its own tabs on it, so on the web it's only matched, should the browser let it through. */
const browserTab = (local: boolean, keys: ShortcutKeys): ShortcutKeys =>
  local ? keys : quietly(keys);

/** The terminal's own keys: Cmd on macOS (Shift or not), Ctrl+Shift elsewhere (the Windows key or not). */
const terminalKey = (key: KeySpec): ShortcutKeys => ({
  mac: [{mods: ['meta'], optional: ['shift'], ...key}],
  win: [{mods: ['ctrl', 'shift'], optional: ['meta'], ...key}],
});

const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/**
 * Cmd+digit, which picks that place in the app rail. Main also takes the digit typed, so the number pad works; the
 * web's handler only ever took the digit row.
 */
function digitKeys(digits: string[], label: string): ShortcutDef['keys'] {
  const codes = digits.map(d => `Digit${d}`);

  return ({local}) =>
    cmd(local ? {codes, chars: digits, label} : {codes, label});
}

const SHORTCUT_DEFS = {
  // Navigation
  palette: {
    category: 'navigation',
    label: 'Command palette',
    description: 'Jump to threads, actions, or settings from anywhere.',
    icon: 'search',
    keys: cmd(letter('k')),
  },
  'switch-thread': {
    category: 'navigation',
    label: 'Switch thread',
    description: 'Open the command palette directly on the thread switcher.',
    icon: 'threads',
    keys: cmd(letter('e')),
  },
  'next-needy': {
    category: 'navigation',
    label: 'Next unread thread',
    description:
      'Go to the thread that just chimed, or the next one that needs you.',
    icon: 'arrow-right',
    // Off macOS, Ctrl+J is Vim-style navigation's and the shell's newline.
    keys: {
      mac: cmd(letter('j')).mac,
      win: [{mods: ['ctrl', 'alt'], ...letter('j')}],
    },
  },
  'quick-open': {
    category: 'navigation',
    label: 'Quick open file',
    description: 'Find and open a file in the current project by name.',
    icon: 'file-search',
    keys: cmd(letter('p')),
  },
  'new-thread': {
    category: 'navigation',
    label: 'New thread',
    description:
      'Start a fresh thread in the current project, or in a new worktree if Settings says so.',
    icon: 'compose',
    keys: windowKey('n', 'KeyN'),
  },
  'new-sub-thread': {
    category: 'navigation',
    label: 'New sub-thread',
    description: 'Start a sub-thread under the current thread.',
    icon: 'compose',
    keys: windowKey('n', 'KeyN', ['shift']),
  },
  'new-worktree': {
    category: 'navigation',
    label: 'New worktree',
    description: 'Start a new worktree in the current workspace.',
    icon: 'git',
    // Cmd+Shift+N is the sub-thread's. On macOS Option changes the character typed (Option+N is a dead key), so by the
    // key's position. Off macOS, Ctrl+Alt+N starts the NVDA screen reader, so Shift joins it; by the character typed,
    // so AltGr (Ctrl+Alt) typing a letter of its own isn't taken for it.
    keys: {
      mac: cmd(at('KeyN'), ['alt']).mac,
      win: [{mods: ['ctrl', 'alt', 'shift'], ...letter('n')}],
    },
  },
  'manage-worktrees': {
    category: 'navigation',
    label: 'Manage worktrees',
    description: "See, add and clean up the current workspace's worktrees.",
    icon: 'git',
    // A browser closes its window on Cmd+Shift+W, so the web has Alt+Shift+W.
    keys: windowKey('w', 'KeyW', ['shift']),
  },
  'workspace-settings': {
    category: 'navigation',
    label: 'Workspace settings',
    description: "Open the current workspace's settings.",
    icon: 'settings',
    // By the key's position: Shift changes the character typed.
    keys: cmd(at('Comma'), ['shift']),
  },
  'archive-thread': {
    category: 'navigation',
    label: 'Archive thread',
    description: 'Archive the current thread.',
    icon: 'archive',
    keys: cmd(typed('Backspace'), ['shift']),
  },
  'undo-archive': {
    category: 'navigation',
    label: 'Undo archive',
    description: 'Undo the most recent visible thread archive notification.',
    icon: 'undo',
    // On macOS Option changes the character typed, so by the key's position. Elsewhere Ctrl+Alt is AltGr, which types
    // letters of its own (ż on a Polish Z), so by the character typed.
    keys: {
      mac: cmd(at('KeyZ'), ['alt']).mac,
      win: [{mods: ['ctrl', 'alt'], ...letter('z')}],
    },
  },
  settings: {
    category: 'navigation',
    label: 'Open settings',
    description: 'Open Settings on your last visited tab.',
    icon: 'settings',
    keys: cmd(typed(',')),
  },
  'toggle-terminal': {
    category: 'navigation',
    label: 'Toggle terminal',
    description: 'Flip between the conversation and a terminal.',
    icon: 'terminal',
    keys: both({mods: ['ctrl'], optional: ['shift'], ...at('Backquote')}),
  },
  'nav-back': {
    category: 'navigation',
    label: 'Back',
    description: 'Go back to the thread, tab or page you were on before.',
    icon: 'arrow-left',
    keys: ({local}) =>
      local
        ? {
            mac: [{mods: ['meta'], codes: ['BracketLeft'], chars: ['[']}],
            win: [{mods: ['alt'], ...typed('ArrowLeft')}],
          }
        : null,
  },
  'nav-forward': {
    category: 'navigation',
    label: 'Forward',
    description: 'Go forward again after going back.',
    icon: 'arrow-right',
    keys: ({local}) =>
      local
        ? {
            mac: [
              {
                mods: ['meta'],
                codes: ['BracketRight'],
                chars: [']'],
                excludeChars: ['+'],
              },
            ],
            win: [{mods: ['alt'], ...typed('ArrowRight')}],
          }
        : null,
  },

  // Tabs & Panes
  'new-tab': {
    category: 'tabs',
    label: 'New tab',
    description: 'Open the New Artefact tab in the focused pane.',
    icon: 'tab-plus',
    keys: windowKey('t', 'KeyT'),
  },
  'new-browser': {
    category: 'tabs',
    label: 'New browser tab',
    description: 'Open a new built-in browser tab in the focused pane.',
    icon: 'browser',
    keys: ({local}) => (local ? cmd(letter('b'), ['shift']) : null),
  },
  'close-tab': {
    category: 'tabs',
    label: 'Close tab',
    description:
      'Close the active tab or covering view, or start a new thread from chat.',
    icon: 'close',
    keys: windowKey('w', 'KeyW'),
  },
  'split-right': {
    category: 'tabs',
    label: 'Split pane right',
    description: 'Split the focused pane to the right with a new tab.',
    icon: 'split-right',
    keys: cmd(letter('d')),
  },
  'split-down': {
    category: 'tabs',
    label: 'Split pane down',
    description: 'Split the focused pane to the bottom with a new tab.',
    icon: 'split-down',
    keys: cmd(letter('d'), ['shift']),
  },
  'next-tab': {
    category: 'tabs',
    label: 'Next tab',
    description: 'Cycle forward through open tabs in the tab strip.',
    icon: 'tab-next',
    keys: ({local}) =>
      either(
        cmd({codes: ['BracketRight'], chars: [']', '}']}, ['shift']),
        browserTab(local, both({mods: ['ctrl'], ...typed('Tab')})),
      ),
  },
  'prev-tab': {
    category: 'tabs',
    label: 'Previous tab',
    description: 'Cycle backward through open tabs in the tab strip.',
    icon: 'tab-prev',
    keys: ({local}) =>
      either(
        cmd({codes: ['BracketLeft'], chars: ['[', '{']}, ['shift']),
        browserTab(local, both({mods: ['ctrl', 'shift'], ...typed('Tab')})),
      ),
  },
  'pick-workspace': {
    category: 'tabs',
    label: 'Jump to tab 1–8',
    description: 'Switch directly to tabs 1 through 8 (1 is always chat).',
    icon: 'hash',
    keys: digitKeys(DIGITS.slice(0, 8), '1–8'),
  },
  'pick-workspace-9': {
    category: 'tabs',
    label: 'Jump to last tab',
    description: 'Switch directly to the rightmost tab in the tab strip.',
    icon: 'hash',
    keys: digitKeys(['9'], '9'),
  },

  // Panels & Find
  'toggle-sidebar': {
    category: 'panels',
    label: 'Toggle sidebar',
    description: 'Show or hide the left sidebar.',
    icon: 'panel',
    keys: cmd(letter('b')),
  },
  'toggle-panel': {
    category: 'panels',
    label: 'Toggle right panel',
    description: 'Show or hide the right-hand panel.',
    icon: 'panel',
    // Symmetric with Cmd/Ctrl+B for the left sidebar. On macOS Option changes the character typed, so by the key's
    // position. Elsewhere Ctrl+Alt is AltGr, which types letters of its own, so by the character typed.
    keys: {
      mac: cmd(at('KeyB'), ['alt']).mac,
      win: [{mods: ['ctrl', 'alt'], ...letter('b')}],
    },
  },
  'panel-files': {
    category: 'panels',
    label: 'Explorer',
    description: 'Open or toggle the Files tab in the right panel.',
    icon: 'folder',
    keys: cmd(letter('e'), ['shift']),
  },
  'panel-search': {
    category: 'panels',
    label: 'Search in files',
    description: 'Open the right panel to Files and focus content search.',
    icon: 'search',
    keys: cmd(letter('f'), ['shift']),
  },
  'panel-changes': {
    category: 'panels',
    label: 'Source control',
    description: 'Open or toggle the Changes tab in the right panel.',
    icon: 'git',
    // Cmd+Shift+G is find's on macOS (Ctrl+Shift+G elsewhere), so source control takes Ctrl+Shift+G on macOS and
    // Ctrl+Alt+G elsewhere (by the character typed, so AltGr isn't taken for it).
    keys: {
      mac: [{mods: ['ctrl', 'shift'], ...letter('g')}],
      win: [{mods: ['ctrl', 'alt'], ...letter('g')}],
    },
  },
  'panel-ports': {
    category: 'panels',
    label: 'Ports',
    description: 'Open or toggle the Ports tab in the right panel.',
    icon: 'ports',
    keys: cmd(letter('o'), ['shift']),
  },
  find: {
    category: 'panels',
    label: 'Find',
    description: 'Search in the current page, open file, or browser tab.',
    icon: 'find',
    keys: ({local}) => (local ? cmd(letter('f')) : null),
  },
  'find-next': {
    category: 'panels',
    label: 'Find next',
    description: 'Jump to the next search match.',
    icon: 'arrow-down',
    keys: ({local}) =>
      local
        ? {
            mac: cmd(letter('g')).mac,
            win: [...cmd(letter('g')).win, {mods: [], ...typed('F3')}],
          }
        : null,
  },
  'find-prev': {
    category: 'panels',
    label: 'Find previous',
    description: 'Jump to the previous search match.',
    icon: 'arrow-up',
    keys: ({local}) =>
      local
        ? {
            mac: cmd(letter('g'), ['shift']).mac,
            win: [
              ...cmd(letter('g'), ['shift']).win,
              {mods: ['shift'], ...typed('F3')},
            ],
          }
        : null,
  },

  // Chat & Composer
  'send-message': {
    category: 'composer',
    label: 'Send message',
    description: 'Send or queue your message from the composer.',
    icon: 'send',
    keys: ({sendKey}) =>
      sendKey === 'mod-enter'
        ? cmdOrCtrl(typed('Enter'))
        : both({
            mods: [],
            optional: ['meta', 'ctrl', 'alt'],
            ...typed('Enter'),
          }),
  },
  'new-line': {
    category: 'composer',
    label: 'Insert new line',
    description: 'Add a line break inside the composer without sending.',
    icon: 'newline',
    keys: ({sendKey}) =>
      both({mods: sendKey === 'mod-enter' ? [] : ['shift'], ...typed('Enter')}),
    convention: true,
  },
  'accept-suggestion': {
    category: 'composer',
    listed: false,
    label: 'Accept suggestion',
    description: 'Take the suggested prompt shown in an empty composer.',
    icon: 'arrow-right',
    keys: both({mods: [], ...typed('Tab')}, {mods: [], ...typed('ArrowRight')}),
  },
  'focus-composer': {
    category: 'composer',
    label: 'Expand composer',
    description: 'Toggle expanded editor mode for writing longer prompts.',
    icon: 'expand',
    keys: cmdOrCtrl(typed('.'), [], ['shift']),
  },
  'composer-undo': {
    category: 'composer',
    label: 'Undo',
    description: 'Undo the last edit in the composer.',
    icon: 'undo',
    keys: cmdOrCtrl(letter('z')),
  },
  'composer-redo': {
    category: 'composer',
    label: 'Redo',
    description: 'Redo an undone edit in the composer.',
    icon: 'redo',
    keys: either(cmdOrCtrl(letter('z'), ['shift']), {
      mac: [
        {
          mods: ['ctrl'],
          optional: ['meta', 'shift'],
          ...letter('y'),
          quiet: true,
        },
      ],
      win: [{mods: ['ctrl'], optional: ['meta', 'shift'], ...letter('y')}],
    }),
  },
  'quote-selection': {
    category: 'composer',
    label: 'Quote selection',
    description:
      'Quote highlighted text into the composer when the selection pill is visible.',
    icon: 'quote',
    keys: both({mods: [], optional: ['shift'], ...typed('q')}),
  },
  'comment-selection': {
    category: 'composer',
    label: 'Comment on selection',
    description:
      'Attach an inline comment to highlighted text when the selection pill is visible.',
    icon: 'comment',
    keys: both({mods: [], optional: ['shift'], ...typed('c')}),
  },
  'submit-field': {
    category: 'composer',
    label: 'Submit a note',
    description:
      'Commit, send a review note, answer a question, or save a memory, to-do, schedule or export note.',
    icon: 'send',
    keys: cmdOrCtrl(typed('Enter'), [], ['shift', 'alt']),
  },
  dismiss: {
    category: 'composer',
    label: 'Dismiss or return',
    description:
      'Close dialogs, find bar, or expanded composer, or return to chat.',
    icon: 'close',
    keys: both({mods: [], ...typed('Escape')}),
    convention: true,
  },

  // Terminal
  'terminal-clear': {
    category: 'terminal',
    label: 'Clear terminal',
    description: 'Clear the terminal screen and scrollback buffer.',
    icon: 'eraser',
    keys: terminalKey(letter('k')),
  },
  'terminal-search': {
    category: 'terminal',
    label: 'Search terminal',
    description: 'Open the in-terminal search bar.',
    icon: 'find',
    keys: terminalKey(letter('f')),
  },
  'terminal-prev-prompt': {
    category: 'terminal',
    label: 'Previous prompt',
    description: 'Jump to the previous shell prompt (OSC 133).',
    icon: 'arrow-up',
    keys: terminalKey(typed('ArrowUp')),
  },
  'terminal-next-prompt': {
    category: 'terminal',
    label: 'Next prompt',
    description: 'Jump to the next shell prompt (OSC 133).',
    icon: 'arrow-down',
    keys: terminalKey(typed('ArrowDown')),
  },
  'terminal-blur': {
    category: 'terminal',
    label: 'Exit terminal focus',
    description:
      'Blur the terminal so window-wide shortcuts take over (normal buffer).',
    icon: 'close',
    keys: both({mods: [], ...typed('Escape')}),
  },

  // Files & Artefacts
  'save-file': {
    category: 'editor',
    label: 'Save file or artefact',
    description: 'Save edits in the code editor, diff viewer, or artefact.',
    icon: 'save',
    keys: cmd(letter('s')),
  },
  'zoom-in': {
    category: 'editor',
    label: 'Zoom in canvas',
    description: 'Zoom in while viewing an artefact canvas.',
    icon: 'zoom-in',
    keys: cmd(typed('=', '+'), [], {optional: ['shift']}),
  },
  'zoom-out': {
    category: 'editor',
    label: 'Zoom out canvas',
    description: 'Zoom out while viewing an artefact canvas.',
    icon: 'zoom-out',
    keys: cmd(typed('-', '_'), [], {optional: ['shift']}),
  },
  'zoom-reset': {
    category: 'editor',
    label: 'Reset canvas zoom',
    description: 'Reset artefact canvas zoom and pan to default.',
    icon: 'zoom-reset',
    keys: cmd(typed('0'), [], {optional: ['shift']}),
  },
  'artefact-prev-page': {
    category: 'editor',
    label: 'Previous artefact page',
    description: 'Flip to the previous page in a multi-page artefact.',
    icon: 'arrow-left',
    keys: both({mods: [], optional: MODIFIERS, ...typed('ArrowLeft')}),
  },
  'artefact-next-page': {
    category: 'editor',
    label: 'Next artefact page',
    description: 'Flip to the next page in a multi-page artefact.',
    icon: 'arrow-right',
    keys: both({mods: [], optional: MODIFIERS, ...typed('ArrowRight')}),
  },
  'artefact-page': {
    category: 'editor',
    listed: false,
    label: 'Go to artefact page 1–9',
    description: 'Show that page of a multi-page artefact.',
    icon: 'hash',
    keys: both({mods: [], optional: MODIFIERS, chars: DIGITS, label: '1–9'}),
  },
  'artefact-comment': {
    category: 'editor',
    listed: false,
    label: 'Comment on artefact',
    description: 'Turn commenting on or off while viewing an artefact.',
    icon: 'comment',
    // Anything but the platform's Cmd (Ctrl elsewhere) on its own, which is the artefact's own modified keys.
    keys: {
      mac: [
        {mods: [], optional: ['ctrl', 'shift'], ...letter('c')},
        {
          mods: ['meta', 'ctrl'],
          optional: ['shift'],
          ...letter('c'),
          quiet: true,
        },
      ],
      win: [
        {mods: [], optional: ['meta', 'shift'], ...letter('c')},
        {
          mods: ['ctrl', 'meta'],
          optional: ['shift'],
          ...letter('c'),
          quiet: true,
        },
      ],
    },
  },
  'image-copy': {
    category: 'editor',
    listed: false,
    label: 'Copy image',
    description: 'Copy the image open in the image viewer.',
    icon: 'copy',
    keys: cmd(letter('c')),
  },
  'image-save': {
    category: 'editor',
    listed: false,
    label: 'Save image',
    description: 'Save the image open in the image viewer to a file.',
    icon: 'save',
    keys: cmd(letter('s')),
  },
  'reorder-item': {
    category: 'editor',
    label: 'Reorder project, worktree or bot',
    description:
      'Move the focused project in the app rail, worktree in the sidebar, or bot in the bots list.',
    icon: 'reorder',
    keys: both({
      mods: ['alt', 'shift'],
      optional: ['meta', 'ctrl'],
      chars: ['ArrowUp', 'ArrowDown'],
      label: '↑ / ↓',
    }),
  },

  // Voice
  'voice-global': {
    category: 'voice',
    label: 'Wake & toggle voice',
    description:
      'System-wide shortcut to focus Boxy and toggle realtime voice control.',
    icon: 'mic',
    keys: cmd(at('Space'), ['shift']),
    flag: 'voiceControl',
  },
  'voice-toggle': {
    category: 'voice',
    label: 'Toggle voice control',
    description: 'Start or stop realtime voice control inside Boxy.',
    icon: 'mic',
    keys: {
      mac: [{mods: ['meta', 'shift'], optional: ['ctrl'], ...letter('m')}],
      win: [{mods: ['ctrl', 'shift'], optional: ['meta'], ...letter('m')}],
    },
    flag: 'voiceControl',
  },
  'voice-ptt': {
    category: 'voice',
    label: 'Push to talk',
    description: 'Hold Space while voice is active in push-to-talk mode.',
    icon: 'mic',
    keys: both({mods: [], optional: MODIFIERS, ...at('Space')}),
    flag: 'voiceControl',
  },
} satisfies Record<string, ShortcutDef>;

export type ShortcutId = keyof typeof SHORTCUT_DEFS;

/** The table, in the order Settings lists it. */
export const SHORTCUTS: Readonly<Record<ShortcutId, ShortcutDef>> =
  SHORTCUT_DEFS;

export const SHORTCUT_IDS = Object.keys(SHORTCUTS) as ShortcutId[];

/** A shortcut's keys where Boxy runs, or null where it has none. */
export function shortcutKeys(
  id: ShortcutId,
  {local = true, sendKey = 'enter'}: Partial<ShortcutContext> = {},
): ShortcutKeys | null {
  const {keys} = SHORTCUTS[id];

  return typeof keys === 'function' ? keys({local, sendKey}) : keys;
}

/** A shortcut's chords on the given platform, quiet ones included; empty where it has none. */
export function shortcutChords(
  id: ShortcutId,
  env: ShortcutEnv,
): readonly KeyChord[] {
  const keys = shortcutKeys(id, env);
  if (!keys) return [];

  return env.mac ? keys.mac : keys.win;
}

/** Whether a key press is this chord: its modifiers held, no others but optional ones, and its key. */
export function chordMatches(chord: KeyChord, e: KeyPress): boolean {
  const held: Record<ShortcutModifier, boolean> = {
    meta: e.metaKey,
    ctrl: e.ctrlKey,
    alt: e.altKey,
    shift: e.shiftKey,
  };

  for (const mod of MODIFIERS) {
    if (chord.mods.includes(mod)) {
      if (!held[mod]) return false;
    } else if (held[mod] && !chord.optional?.includes(mod)) return false;
  }

  if (chord.excludeChars?.includes(e.key)) return false;

  return Boolean(
    (e.code && chord.codes?.includes(e.code)) || chord.chars?.includes(e.key),
  );
}

/**
 * Whether a key press is the shortcut `id` on the platform `env` names (`local` defaults to the desktop app). For main
 * and pure functions; a component asks `isShortcut` (lib/shortcuts), which fills in where the page runs.
 */
export function matchesShortcut(
  id: ShortcutId,
  e: KeyPress,
  env: ShortcutEnv,
): boolean {
  return shortcutChords(id, env).some(chord => chordMatches(chord, e));
}

/**
 * Where a key press switches to: Ctrl+Tab / Ctrl+Shift+Tab and Cmd+Shift+] / [ (Ctrl elsewhere) the next or previous
 * tab, Cmd+1…9 the workspace in the rail, and on desktop Cmd+[ / ] (Alt+Left / Right elsewhere) back or forward
 * through visit history. Main takes these on desktop, the page on the web.
 */
export function tabSwitch(e: KeyPress, env: ShortcutEnv): TabKeyAction | null {
  // Previous/back before next/forward: on a JIS keyboard the key that types [ sends code BracketRight,
  // so it would match next-tab / nav-forward by its code before prev-tab / nav-back by its character.
  if (matchesShortcut('prev-tab', e, env)) return {kind: 'cycle', step: -1};
  if (matchesShortcut('next-tab', e, env)) return {kind: 'cycle', step: 1};
  if (matchesShortcut('nav-back', e, env))
    return {kind: 'history', direction: 'back'};
  if (matchesShortcut('nav-forward', e, env))
    return {kind: 'history', direction: 'forward'};
  if (
    !matchesShortcut('pick-workspace', e, env) &&
    !matchesShortcut('pick-workspace-9', e, env)
  )
    return null;
  const digit =
    /^Digit([1-9])$/.exec(e.code ?? '')?.[1] ?? /^([1-9])$/.exec(e.key)?.[1];

  return digit ? {kind: 'workspace', index: Number(digit)} : null;
}
