import {
  type KeyPress,
  type ShortcutId,
  matchesShortcut,
} from '../../../shared/shortcuts';
import {shortcutLabel} from '../lib/shortcut-labels';

/** What a right panel shortcut asks for: show or hide the panel, search the files, or bring a tab to the front. */
export type PanelShortcut = 'toggle' | 'search' | 'files' | 'changes' | 'ports';

/** Where a focused element keeps its keys: a terminal's are the shell's. */
const OWN_KEYS = '.xterm';

const PANEL_SHORTCUTS: Record<PanelShortcut, ShortcutId> = {
  toggle: 'toggle-panel',
  search: 'panel-search',
  files: 'panel-files',
  changes: 'panel-changes',
  ports: 'panel-ports',
};

/**
 * The right panel's shortcuts: Cmd+Option+B (Ctrl+Alt+B elsewhere) shows or hides it, Cmd+Shift+E the files,
 * Cmd+Shift+F a search in them, Ctrl+Shift+G (Ctrl+Alt+G elsewhere) source control and Cmd+Shift+O (Ctrl+Shift+O
 * elsewhere) ports (see shared/shortcuts.ts).
 */
export function panelShortcut(
  e: KeyPress & Pick<KeyboardEvent, 'target'>,
  mac: boolean,
): PanelShortcut | null {
  const target = e.target as {closest?: (s: string) => unknown} | null;
  if (typeof target?.closest === 'function' && target.closest(OWN_KEYS))
    return null;

  for (const [action, id] of Object.entries(PANEL_SHORTCUTS)) {
    if (matchesShortcut(id, e, {mac})) return action as PanelShortcut;
  }

  return null;
}

/** The shortcut's label for a tooltip, or undefined when it has none on this platform. */
export function panelShortcutLabel(
  shortcut: PanelShortcut,
  mac: boolean,
): string | undefined {
  return shortcutLabel(PANEL_SHORTCUTS[shortcut], {mac});
}
