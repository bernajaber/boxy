import type {TitleBarOverlayAppearance} from '@n8n-werk/protocol/host-api/ipc';
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  TitleBarOverlayOptions,
} from 'electron';

/** Matches WindowBar's 40px height (`h-10` in renderer/src/app/window-bar.tsx) at 1x zoom. */
export const WINDOW_BAR_HEIGHT = 40;

const HEX_COLOR = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/** Built-in fallback backgrounds matching n8n-dark.css / n8n-light.css `--color-floor`. */
export const DARK_FLOOR_COLOR = '#262626';
export const LIGHT_FLOOR_COLOR = '#f1f0ec';

/** Built-in fallback control symbol colours matching dark/light foreground contrast. */
export const DARK_SYMBOL_COLOR = '#ececec';
export const LIGHT_SYMBOL_COLOR = '#373737';

function validHex(value: string | undefined): string | undefined {
  return value && HEX_COLOR.test(value) ? value : undefined;
}

/**
 * Windows and Linux use Electron's Window Controls Overlay (`titleBarStyle: 'hidden'` + `titleBarOverlay`)
 * so the native minimize/maximize/close controls sit inside the app's own 40px top bar instead of stacking
 * an OS title bar and Electron's default menu bar above it.
 */
export function usesTitleBarOverlay(platform: NodeJS.Platform): boolean {
  return platform !== 'darwin';
}

/**
 * Computes the `titleBarOverlay` options for a given colour mode, zoom factor, and optional theme colours.
 * Scales height with zoom so the native buttons stay aligned with the CSS `h-10` top bar.
 */
export function titleBarOverlayOptions(
  appearance: TitleBarOverlayAppearance,
  zoomFactor = 1,
): TitleBarOverlayOptions {
  const safeZoom =
    Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;

  return {
    color:
      validHex(appearance.color) ??
      (appearance.dark ? DARK_FLOOR_COLOR : LIGHT_FLOOR_COLOR),
    symbolColor:
      validHex(appearance.symbolColor) ??
      (appearance.dark ? DARK_SYMBOL_COLOR : LIGHT_SYMBOL_COLOR),
    height: Math.max(1, Math.round(WINDOW_BAR_HEIGHT * safeZoom)),
  };
}

export type WindowChromeOptions = Pick<
  BrowserWindowConstructorOptions,
  | 'titleBarStyle'
  | 'titleBarOverlay'
  | 'trafficLightPosition'
  | 'autoHideMenuBar'
  | 'backgroundColor'
  | 'vibrancy'
  | 'visualEffectState'
>;

/**
 * Platform window chrome options passed to `new BrowserWindow(...)`.
 * - macOS: hidden title bar with inset traffic lights (optional glass vibrancy experiment).
 * - Windows / Linux: hidden title bar + Window Controls Overlay + auto-hidden menu bar.
 */
export function windowChromeOptions(
  platform: NodeJS.Platform,
  dark: boolean,
  {glass = false}: {glass?: boolean} = {},
): WindowChromeOptions {
  if (platform === 'darwin') {
    return {
      titleBarStyle: 'hidden',
      trafficLightPosition: {x: 16, y: 13},
      ...(glass
        ? {
            vibrancy: 'under-window' as const,
            visualEffectState: 'followWindow' as const,
            backgroundColor: '#00000000',
          }
        : {backgroundColor: dark ? DARK_FLOOR_COLOR : LIGHT_FLOOR_COLOR}),
    };
  }

  return {
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    titleBarOverlay: titleBarOverlayOptions({dark}, 1),
    backgroundColor: dark ? DARK_FLOOR_COLOR : LIGHT_FLOOR_COLOR,
  };
}

/**
 * Updates a live window's Window Controls Overlay to match the active theme and zoom factor.
 * Safe no-op on macOS, destroyed windows, or Electron environments without `setTitleBarOverlay`.
 */
export function syncTitleBarOverlay(
  win: BrowserWindow | null | undefined,
  appearance: TitleBarOverlayAppearance,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!usesTitleBarOverlay(platform)) return;
  if (!win || win.isDestroyed()) return;
  if (typeof win.setTitleBarOverlay !== 'function') return;

  const zoom = win.webContents.getZoomFactor();
  win.setTitleBarOverlay(titleBarOverlayOptions(appearance, zoom));
}
