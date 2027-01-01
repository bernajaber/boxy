/**
 * Vim-style navigation's commands and the keys each comes with. Shared: the window runs them, and the host names them
 * in the schema it writes beside the user's keymap file.
 */

/**
 * Where a binding applies. `anywhere` also holds while typing in a plain field, so a pane can be left without going
 * to normal mode first; `composer` is insert mode in the composer; the rest are normal mode, by where the keyboard is.
 * `card` is a card waiting for an answer (an approval) with the keyboard on it, but not in its note field: its keys
 * come before the transcript's and normal mode's, so `a` there allows rather than starting a message.
 */
export type VimContext =
  | 'anywhere'
  | 'card'
  | 'composer'
  | 'normal'
  | 'sidebar'
  | 'transcript';

export interface VimBinding {
  /**
   * Each a run of key names separated by spaces, as `keyToken` names them: `j`, `G`, `C-d` (Ctrl), `A-h` (Alt), `g g`,
   * `Space Space`.
   */
  readonly keys: readonly string[];
  readonly when: VimContext;
  /** What it does, for the hint shown while a run of keys is half typed. */
  readonly label: string;
}

/**
 * Every command and its keys, as they are on macOS. The one place bindings are defined: `PLATFORM_KEYS` gives some
 * commands other keys on Windows and Linux, and the user's `keymap.json` changes them from there.
 */
export const DEFAULT_KEYMAP = {
  'mode.normal': {keys: ['Esc', 'j k'], when: 'composer', label: 'Normal mode'},
  'mode.insert': {
    keys: ['i', 'a', 'o', 'A'],
    when: 'normal',
    label: 'Write a message',
  },
  'pane.left': {keys: ['C-h'], when: 'anywhere', label: 'Pane to the left'},
  'pane.down': {keys: ['C-j'], when: 'anywhere', label: 'Pane below'},
  'pane.up': {keys: ['C-k'], when: 'anywhere', label: 'Pane above'},
  'pane.right': {keys: ['C-l'], when: 'anywhere', label: 'Pane to the right'},
  'thread.previous': {
    keys: ['H', 'Space a k'],
    when: 'normal',
    label: 'Previous thread',
  },
  'thread.next': {
    keys: ['L', 'Space a j'],
    when: 'normal',
    label: 'Next thread',
  },
  'thread.new': {keys: ['Space a n'], when: 'normal', label: 'New thread'},
  'thread.switch': {
    keys: ['Space a a'],
    when: 'normal',
    label: 'Switch thread',
  },
  'sidebar.toggle': {
    keys: ['Space a l'],
    when: 'normal',
    label: 'Show or hide the sidebar',
  },
  'palette.open': {
    keys: [':', 'Space Space'],
    when: 'normal',
    label: 'Command palette',
  },
  'tab.next': {keys: ['g t'], when: 'normal', label: 'Next tab'},
  'tab.previous': {keys: ['g T'], when: 'normal', label: 'Previous tab'},
  'worktree.new': {keys: ['Space a w'], when: 'normal', label: 'New worktree'},
  'file.find': {keys: ['Space f f'], when: 'normal', label: 'Find a file'},
  'terminal.toggle': {keys: ['Space ;'], when: 'normal', label: 'Terminal'},
  'sidebar.down': {keys: ['j'], when: 'sidebar', label: 'Next row'},
  'sidebar.up': {keys: ['k'], when: 'sidebar', label: 'Previous row'},
  'sidebar.first': {keys: ['g g'], when: 'sidebar', label: 'First row'},
  'sidebar.last': {keys: ['G'], when: 'sidebar', label: 'Last row'},
  'sidebar.open': {keys: ['Enter', 'l'], when: 'sidebar', label: 'Open'},
  'sidebar.newThread': {keys: ['n'], when: 'sidebar', label: 'New thread'},
  'scroll.down': {keys: ['j'], when: 'transcript', label: 'Scroll down'},
  'scroll.up': {keys: ['k'], when: 'transcript', label: 'Scroll up'},
  'scroll.halfDown': {
    keys: ['C-d'],
    when: 'transcript',
    label: 'Half a page down',
  },
  'scroll.halfUp': {keys: ['C-u'], when: 'transcript', label: 'Half a page up'},
  'scroll.pageDown': {keys: ['C-f'], when: 'transcript', label: 'A page down'},
  'scroll.pageUp': {keys: ['C-b'], when: 'transcript', label: 'A page up'},
  'scroll.top': {keys: ['g g'], when: 'transcript', label: 'Top'},
  'scroll.bottom': {keys: ['G'], when: 'transcript', label: 'Bottom'},
  'card.allow': {keys: ['a'], when: 'card', label: 'Allow'},
  'card.always': {keys: ['A'], when: 'card', label: 'Always allow'},
  'card.reject': {keys: ['r'], when: 'card', label: 'Reject'},
} as const satisfies Record<string, VimBinding>;

export type VimCommand = keyof typeof DEFAULT_KEYMAP;

/**
 * A command a mod adds (`ctx.ui.registerCommand`), by its mod's id and its own: `mod:rig-panel/refresh`. Only the
 * user's `keymap.json` gives one keys; a mod can't take keys itself.
 */
export type ModCommand = `mod:${string}/${string}`;

/** Every command that has keys: the app's own, and the mods' the user gave some to. */
export type VimKeymap = Readonly<Record<VimCommand, VimBinding>> & {
  readonly [id: ModCommand]: VimBinding;
};

/** The platforms keys can differ on, as Node names them; the user's `keymap.json` has a part for each too. */
export type VimPlatform = 'darwin' | 'linux' | 'win32';

/**
 * Off macOS the app's own shortcuts are Ctrl chords (Ctrl+K the palette, Ctrl+D a split, Ctrl+F
 * find), which Vim-style navigation never takes. Panes move with Alt+h/j/k/l instead, as in Zellij and the usual tmux
 * and Neovim setups, and the transcript scrolls with d/u and f/b, as in less and Vimium. Alt is the left one alone:
 * Ctrl+Alt is AltGr on Windows, which types.
 */
const OFF_MAC: Partial<Record<VimCommand, readonly string[]>> = {
  'pane.left': ['A-h'],
  'pane.down': ['A-j'],
  'pane.up': ['A-k'],
  'pane.right': ['A-l'],
  'scroll.halfDown': ['d'],
  'scroll.halfUp': ['u'],
  'scroll.pageDown': ['f'],
  'scroll.pageUp': ['b'],
};

/** The keys a command comes with on one platform instead of its own in `DEFAULT_KEYMAP`. */
export const PLATFORM_KEYS: Readonly<
  Record<VimPlatform, Partial<Record<VimCommand, readonly string[]>>>
> = {darwin: {}, linux: OFF_MAC, win32: OFF_MAC};

/** Every command and its keys on `platform`: `DEFAULT_KEYMAP` itself on macOS. */
export function defaultKeymap(platform: VimPlatform): VimKeymap {
  const own = Object.entries(PLATFORM_KEYS[platform]) as [
    VimCommand,
    readonly string[],
  ][];

  if (own.length === 0) return DEFAULT_KEYMAP;
  const keymap: Record<VimCommand, VimBinding> = {...DEFAULT_KEYMAP};
  for (const [id, keys] of own) keymap[id] = {...keymap[id], keys};

  return keymap;
}
