import {subscribeAccessibility} from './accessibility';
import {host, local} from './host';
import {getColorMode, subscribeTheme} from './theme';

let canvasCtx: CanvasRenderingContext2D | null | undefined;

/**
 * Resolves any CSS colour (including `oklch(...)` and `color-mix(...)` tokens) to `#rrggbb` hex
 * so Electron's `titleBarOverlay` matches the active theme pixel-for-pixel.
 */
export function resolveCssColorToHex(cssColor: string): string | undefined {
  const trimmed = cssColor.trim();
  if (!trimmed) return undefined;

  if (typeof document === 'undefined') return undefined;

  if (canvasCtx === undefined) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      canvasCtx = canvas.getContext('2d', {willReadFrequently: true});
    } catch {
      canvasCtx = null;
    }
  }

  if (!canvasCtx) return undefined;

  try {
    canvasCtx.clearRect(0, 0, 1, 1);
    canvasCtx.fillStyle = trimmed;
    canvasCtx.fillRect(0, 0, 1, 1);
    const {data} = canvasCtx.getImageData(0, 0, 1, 1);
    const r = data[0] ?? 0;
    const g = data[1] ?? 0;
    const b = data[2] ?? 0;
    const a = data[3] ?? 0;
    if (a === 0) return undefined;

    return '#' + [r, g, b].map(c => c.toString(16).padStart(2, '0')).join('');
  } catch {
    return undefined;
  }
}

/**
 * Pushes the resolved top-bar floor and symbol colours to Electron main so the native
 * Windows/Linux Window Controls Overlay stays in sync with light, dark, and custom themes.
 */
export function syncNativeTitleBarOverlay(
  dark = getColorMode() === 'dark',
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (!(window.n8nWerk ?? window.n8nLoop)) return;
  if (host.platform === 'darwin' || host.platform === 'web') return;
  const api = local();
  if (!api?.setTitleBarOverlay) return;

  const read = () => {
    const style = getComputedStyle(document.documentElement);
    const color = resolveCssColorToHex(style.getPropertyValue('--color-floor'));
    const symbolColor = resolveCssColorToHex(
      style.getPropertyValue('--color-muted') ||
        style.getPropertyValue('--color-ink'),
    );

    void api.setTitleBarOverlay({
      dark,
      ...(color ? {color} : {}),
      ...(symbolColor ? {symbolColor} : {}),
    });
  };

  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(read);
  else read();
}

/**
 * Keeps the native Windows/Linux Window Controls Overlay in sync with theme, Increase Contrast,
 * and keyboard/menu zoom changes (Electron's `zoom-changed` only fires for pinch-zoom).
 * Call only from the main window's entry point — secondary views such as the Find bar must not call it.
 */
export function installTitleBarOverlaySync(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  if (!(window.n8nWerk ?? window.n8nLoop)) return () => {};

  if (host.platform === 'darwin' || host.platform === 'web') return () => {};

  if (!local()?.setTitleBarOverlay) return () => {};

  const sync = () => syncNativeTitleBarOverlay(getColorMode() === 'dark');
  let lastDpr = window.devicePixelRatio;

  const onResize = () => {
    if (window.devicePixelRatio === lastDpr) return;
    lastDpr = window.devicePixelRatio;
    sync();
  };

  sync();
  const offTheme = subscribeTheme(sync);
  const offA11y = subscribeAccessibility(sync);
  window.addEventListener('resize', onResize);

  return () => {
    offTheme();
    offA11y();
    window.removeEventListener('resize', onResize);
  };
}
