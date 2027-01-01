import {type KeyPress, matchesShortcut} from '../shared/shortcuts';

/** What a key press means to find: open the bar, go to the next or previous match, or close it. */
export type FindKey = 'open' | 'next' | 'previous' | 'close';

/** The parts of Electron's `Input` that main's shortcuts look at, here and in window-keys.ts. */
export interface KeyInput {
  type: string;
  key: string;
  code?: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
}

/** Main's `before-input-event` input as a key press the shortcut table matches. */
export function fromElectronInput(input: KeyInput): KeyPress {
  return {
    key: input.key,
    code: input.code,
    metaKey: input.meta,
    ctrlKey: input.control,
    altKey: input.alt,
    shiftKey: input.shift,
  };
}

/** Cmd+F, Cmd+G and Cmd+Shift+G on macOS (Ctrl and F3/Shift+F3 elsewhere), and Esc; null for any other key. */
export function findKey(input: KeyInput, platform: string): FindKey | null {
  if (input.type !== 'keyDown') return null;
  if (input.key === 'Escape' && !input.meta && !input.control && !input.alt)
    return 'close';
  const press = fromElectronInput(input);
  const env = {mac: platform === 'darwin', local: true};
  if (matchesShortcut('find', press, env)) return 'open';
  if (matchesShortcut('find-next', press, env)) return 'next';
  if (matchesShortcut('find-prev', press, env)) return 'previous';

  return null;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The find bar's view: the bar plus room around it for its shadow. */
export const FIND_VIEW = {width: 304, height: 52};
/** Where the bar sits over the app window: under its 40px top bar (window-bar.tsx), at the right. */
const WINDOW_TOP = 40;
/** The bar keeps this much from the right edge, as Chrome's does. */
const RIGHT_GAP = 8;

/**
 * Where the find bar's view goes: at the top right of the browser tab it searches, or under the window's top bar.
 * Scales with the window's zoom factor so the bar matches the rest of the UI. Never wider than the space it's in,
 * and never off the window's left edge.
 */
export function findBarBounds(
  window: {width: number; height: number},
  tab: Rect | null,
  zoom = 1,
): Rect {
  const top = WINDOW_TOP * zoom;
  const area = tab ?? {
    x: 0,
    y: top,
    width: window.width,
    height: window.height - top,
  };

  const width = Math.min(FIND_VIEW.width * zoom, area.width);

  return {
    x: Math.max(0, Math.round(area.x + area.width - width - RIGHT_GAP * zoom)),
    y: Math.round(area.y),
    width: Math.round(width),
    height: Math.round(FIND_VIEW.height * zoom),
  };
}
