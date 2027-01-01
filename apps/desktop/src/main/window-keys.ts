import type {TabKeyAction} from '@n8n-werk/protocol/host-api/ipc';

import {type ShortcutId, matchesShortcut, tabSwitch} from '../shared/shortcuts';
import {type KeyInput, fromElectronInput} from './find-keys';

export type WindowKeyPush = 'closeKey' | 'newKey' | 'newTabKey' | 'settingsKey';
type NavDirection = 'back' | 'forward';

/** Mouse event fields `before-mouse-event` delivers (`button` includes `'back'` and `'forward'` at runtime). */
interface MouseInput {
  type: string;
  button?: string;
}

/** The shortcuts main takes from any frame of the window, and the push each sends the page. */
const WINDOW_KEYS: [ShortcutId, WindowKeyPush][] = [
  ['close-tab', 'closeKey'],
  ['new-thread', 'newKey'],
  ['new-tab', 'newTabKey'],
  ['settings', 'settingsKey'],
];

/** Cmd+W, Cmd+N, Cmd+T and Cmd+, on macOS (Ctrl elsewhere), with no other modifier; null for any other key. */
export function windowKeyPush(
  input: KeyInput,
  platform: string,
): WindowKeyPush | null {
  if (input.type !== 'keyDown') return null;
  const press = fromElectronInput(input);
  const env = {mac: platform === 'darwin', local: true};

  return (
    WINDOW_KEYS.find(([id]) => matchesShortcut(id, press, env))?.[1] ?? null
  );
}

/** Tab and workspace switching, and back and forward (shared/shortcuts.ts `tabSwitch`), taken from any frame of the window. */
export function windowTabKey(
  input: KeyInput,
  platform: string,
): TabKeyAction | null {
  if (input.type !== 'keyDown') return null;

  return tabSwitch(fromElectronInput(input), {
    mac: platform === 'darwin',
    local: true,
  });
}

/** Mouse Back and Forward side buttons on press or release; null for every other button or mouse event. */
export function windowMouseNav(input: MouseInput): NavDirection | null {
  if (input.type !== 'mouseDown' && input.type !== 'mouseUp') return null;
  if (input.button === 'back') return 'back';
  if (input.button === 'forward') return 'forward';

  return null;
}
