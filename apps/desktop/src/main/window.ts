import {existsSync, realpathSync, statSync} from 'node:fs';
import {extname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

import type {
  ContextMenuAction,
  Pushes,
  TitleBarOverlayAppearance,
} from '@n8n-werk/protocol/host-api/ipc';
import {pushChannels} from '@n8n-werk/protocol/host-api/ipc-channels';
import {PREVIEW_SCHEME} from '@n8n-werk/protocol/host-api/preview';
import {
  BrowserWindow,
  clipboard,
  type IpcMainInvokeEvent,
  nativeTheme,
  shell,
} from 'electron';

import {FrameGestures} from './frame-gestures';
import {rememberWindowBounds, savedWindowBounds} from './window-bounds';
import {syncTitleBarOverlay, windowChromeOptions} from './window-chrome';
import {windowKeyPush, windowMouseNav, windowTabKey} from './window-keys';

/**
 * The mascot app icon, rendered from resources/icon.svg. Resolved from the built main folder:
 * out/main/ for `dev` and `start`, .stable/runs/<id>/out/main/ for `stable`.
 */
export const APP_ICON =
  [
    join(__dirname, '../../resources/icon.png'),
    join(__dirname, '../../../resources/icon.png'),
  ].find(p => existsSync(p)) ?? join(__dirname, '../../resources/icon.png');

/** The preload every page of the app's own renderer gets. */
export const PRELOAD = join(__dirname, '../preload/index.js');

/** Loads one of the renderer's pages: from the dev server in a dev build, from the built files otherwise. */
export function loadRendererPage(
  contents: Electron.WebContents,
  page: 'index.html' | 'find.html',
): void {
  if (process.env.ELECTRON_RENDERER_URL)
    void contents.loadURL(
      new URL(page, `${process.env.ELECTRON_RENDERER_URL}/`).href,
    );
  else void contents.loadFile(join(__dirname, '../renderer', page));
}

function normalizeLocalPath(p: string): string {
  const resolved = resolve(p);
  let real = resolved;

  try {
    real = realpathSync.native(resolved);
  } catch {
    // Inside an .asar archive on Windows, resolve the .asar file itself so 8.3 short paths (RUNNER~1) match long paths.
    const asarIdx = resolved.toLowerCase().indexOf('.asar');

    if (asarIdx !== -1) {
      const asarPath = resolved.slice(0, asarIdx + 5);

      try {
        real = realpathSync.native(asarPath) + resolved.slice(asarIdx + 5);
      } catch {
        // Keep resolved path when archive does not exist on disk.
      }
    }
  }

  return process.platform === 'win32' ? real.toLowerCase() : real;
}

let cachedRendererRoot: string | undefined;
const rendererUrlCache = new Map<string, boolean>();

/** Whether a URL is one of the renderer's own pages. */
export function isRendererUrl(url: string): boolean {
  if (process.env.ELECTRON_RENDERER_URL) {
    try {
      const configured = new URL(process.env.ELECTRON_RENDERER_URL);

      return (
        configured.origin !== 'null' &&
        new URL(url).origin === configured.origin
      );
    } catch {
      return false;
    }
  }

  if (!url.startsWith('file:')) return false;

  const cached = rendererUrlCache.get(url);
  if (cached !== undefined) return cached;

  let ok = false;

  try {
    const target = normalizeLocalPath(fileURLToPath(url));
    cachedRendererRoot ??= normalizeLocalPath(join(__dirname, '../renderer'));
    const root = cachedRendererRoot;

    ok = target === root || target.startsWith(root + sep);
  } catch {
    ok = false;
  }

  if (rendererUrlCache.size >= 64) {
    const oldest = rendererUrlCache.keys().next().value;
    if (oldest !== undefined) rendererUrlCache.delete(oldest);
  }

  rendererUrlCache.set(url, ok);

  return ok;
}

/** Permissions Loop's own renderer pages may request. Everything else (and any other origin) is denied. */
const RENDERER_PERMISSIONS = new Set([
  'clipboard-sanitized-write',
  'clipboard-read',
  'fullscreen',
  'media',
]);

/** Whether a permission request on the main window's session should be granted. */
export function allowRendererPermission(
  permission: string,
  requestingUrl: string,
): boolean {
  return RENDERER_PERMISSIONS.has(permission) && isRendererUrl(requestingUrl);
}

/** Local files a link may open: ones that only get viewed. Scripts, apps and anything executable stay blocked. */
const VIEWABLE = new Set(
  '.html .htm .pdf .png .jpg .jpeg .gif .webp .svg .txt .md .csv .json'.split(
    ' ',
  ),
);

/** Opens a file:// link in its default app when it names an existing, viewable file; otherwise does nothing. */
function openViewableFile(url: string): void {
  let path: string;

  try {
    path = fileURLToPath(url);
  } catch {
    return;
  }

  if (!VIEWABLE.has(extname(path).toLowerCase())) return;
  if (!statSync(path, {throwIfNoEntry: false})?.isFile()) return;
  void shell.openPath(path);
}

/** Chromium's built-in PDF viewer, which a frame showing a PDF attachment navigates into. */
const PDF_VIEWER = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';

/** Whether a frame is Chromium's PDF viewer or inside it (the PDF itself sits in a frame of the viewer's). */
function inPdfViewer(frame: Electron.WebFrameMain | null): boolean {
  for (let f = frame; f; f = f.parent)
    if (f.url.startsWith(PDF_VIEWER)) return true;

  return false;
}

/**
 * werkctl's test instances keep their window hidden so a test never covers the user's work. A hidden window still
 * paints and answers the DevTools protocol (screenshots, screencasts, input), and isn't throttled like a covered one.
 */
export const hiddenWindow = process.env.WERK_HIDE_WINDOW === '1';

/** The app's single window, and the only page allowed to talk to the main process. */
export class MainWindow {
  private win: BrowserWindow | null = null;
  private overlayAppearance: TitleBarOverlayAppearance | null = null;
  private readonly pageFocusListeners = new Set<() => void>();

  /** The user's presses in the frames the page embeds (mod panels). */
  readonly gestures = new FrameGestures();

  /** `preloadArgs` reach the page's preload as `process.argv`, e.g. that the host runs in the local server. */
  constructor(private readonly preloadArgs: string[] = []) {}
  /** Called whenever the window comes to the front (true) or goes to the back or closes (false). */
  onFocusChange: ((focused: boolean) => void) | null = null;
  /** The window closed, whichever one the app has opened. */
  onClosed: (() => void) | null = null;

  get browserWindow(): BrowserWindow | null {
    return this.win;
  }

  /** Whether the window is at the front now, for a host that starts after it last changed. */
  get focused(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isFocused();
  }

  /** On macOS the window may have been closed while the app kept running. */
  show(): void {
    if (!this.win) {
      this.open({reveal: true});

      return;
    }

    if (this.win.isMinimized()) this.win.restore();
    this.win.show();
    this.win.focus();
  }

  open({reveal = false}: {reveal?: boolean} = {}): void {
    // In dev, watch-mode restarts would steal focus on every main/core change, so the window opens in the background.
    const isDev = Boolean(process.env.ELECTRON_RENDERER_URL);
    const saved = savedWindowBounds();
    // Hidden until the page has painted, so the user never sees an empty glass frame.
    const win = new BrowserWindow({
      show: false,
      ...(saved?.bounds ?? {width: 1280, height: 820}),
      minWidth: 800,
      minHeight: 480,
      title: 'Boxy',
      // macOS takes its icon from the dock instead (see index.ts).
      ...(process.platform !== 'darwin' && existsSync(APP_ICON)
        ? {icon: APP_ICON}
        : {}),
      // Platform chrome: macOS inset traffic lights; Windows/Linux hidden title bar + Window Controls Overlay
      // centred in the renderer's 40px top bar (see window-chrome.ts and window-bar.tsx).
      ...windowChromeOptions(
        process.platform,
        nativeTheme.shouldUseDarkColors,
        {
          glass:
            process.env.WERK_GLASS === '1' || process.env.LOOP_GLASS === '1',
        },
      ),
      webPreferences: {
        preload: PRELOAD,
        additionalArguments: this.preloadArgs,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    // Only Loop's main page may use clipboard, fullscreen and voice control, not embedded previews or subframes.
    win.webContents.session.setPermissionRequestHandler(
      (webContents, permission, callback, details) =>
        callback(
          webContents === this.win?.webContents &&
            details.isMainFrame &&
            allowRendererPermission(permission, details.requestingUrl),
        ),
    );

    // Web links not handled by the renderer open in the system browser.
    win.webContents.setWindowOpenHandler(({url}) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      else if (url.startsWith('file:')) openViewableFile(url);

      return {action: 'deny'};
    });

    win.webContents.on('focus', () => {
      for (const listener of this.pageFocusListeners) listener();
    });

    win.webContents.on('will-navigate', e => e.preventDefault());
    // Component previews run agent-written code in frames; they may only show their own page (or a PDF's viewer).
    win.webContents.on('will-frame-navigate', e => {
      if (
        !e.isMainFrame &&
        !e.url.startsWith(`${PREVIEW_SCHEME}:`) &&
        !e.url.startsWith(PDF_VIEWER) &&
        !e.url.startsWith('about:')
      )
        e.preventDefault();
    });

    this.gestures.watch(win.webContents);

    // A focused PDF keeps its keys and runs none of our script, so its Escape never reaches the app; pass it on.
    win.webContents.on('before-input-event', (e, input) => {
      if (
        input.type === 'keyDown' &&
        input.key === 'Escape' &&
        inPdfViewer(win.webContents.focusedFrame)
      )
        this.push('frameEscape', null);
      this.takeWindowKeys(e, input);
    });

    // Mouse Back and Forward step through Loop's visit history like the title-bar arrows. Attached only to the app's
    // own page so an embedded browser tab's native WebContentsView keeps its own page navigation; taking it in main
    // also catches clicks inside preview and PDF frames whose DOM events stay inside their frame.
    win.webContents.on('before-mouse-event', (e, mouse) => {
      const direction = windowMouseNav(mouse);
      if (!direction) return;
      e.preventDefault();
      if (mouse.type !== 'mouseUp') return;
      if (!win.webContents.isFocused()) this.focusPage();
      this.push('navHistory', direction);
    });

    // Fallback context menu whenever the renderer didn't open a specific one (e.g. LinkMenu, FileLink, sidebar);
    // pushed to the renderer so it renders in the app's standard menu style.
    win.webContents.on('context-menu', (_e, params) => {
      const hasItems =
        params.isEditable ||
        params.selectionText.length > 0 ||
        Boolean(params.linkURL) ||
        isDev;

      if (!hasItems) return;
      this.push('contextMenu', {
        x: params.x,
        y: params.y,
        isEditable: params.isEditable,
        selectionText: params.selectionText,
        linkURL: params.linkURL,
        misspelledWord: params.misspelledWord,
        dictionarySuggestions: params.dictionarySuggestions.slice(0, 5),
        editFlags: {
          canUndo: params.editFlags.canUndo,
          canRedo: params.editFlags.canRedo,
          canCut: params.editFlags.canCut,
          canCopy: params.editFlags.canCopy,
          canPaste: params.editFlags.canPaste,
          canSelectAll: params.editFlags.canSelectAll,
        },
        isDev,
      });
    });

    if (process.env.ELECTRON_RENDERER_URL)
      void win.loadURL(process.env.ELECTRON_RENDERER_URL);
    else loadRendererPage(win.webContents, 'index.html');

    win.once('ready-to-show', () => {
      if (hiddenWindow && !reveal) return;
      if (saved?.maximized) win.maximize();
      rememberWindowBounds(win);

      if (reveal) {
        win.show();
        win.focus();
      } else if (isDev) {
        win.showInactive();
      } else {
        win.show();
      }
    });

    win.on('focus', () => this.onFocusChange?.(true));
    win.on('blur', () => this.onFocusChange?.(false));

    const resyncOverlay = () => {
      syncTitleBarOverlay(
        win,
        this.overlayAppearance ?? {dark: nativeTheme.shouldUseDarkColors},
      );
    };

    const onNativeThemeUpdated = () => {
      if (!this.overlayAppearance) resyncOverlay();
    };

    nativeTheme.on('updated', onNativeThemeUpdated);
    win.webContents.on('zoom-changed', resyncOverlay);
    win.on('enter-full-screen', () => this.push('fullscreenChanged', true));
    win.on('leave-full-screen', () => {
      this.push('fullscreenChanged', false);
      resyncOverlay();
    });

    win.on('closed', () => {
      nativeTheme.off('updated', onNativeThemeUpdated);
      this.win = null;
      this.onFocusChange?.(false);
      this.onClosed?.();
    });

    this.win = win;
  }

  /**
   * Cmd+W, Cmd+N, Cmd+T and Cmd+, (Ctrl+ elsewhere) go to the app's page instead of the menu, which would close the
   * window: the page closes a tab, starts a thread, opens a tab or opens Settings. Taken here, in main, because a
   * focused frame or browser tab keeps its keys from the page. True when the key was one of them.
   */
  takeWindowKeys(e: Electron.Event, input: Electron.Input): boolean {
    const push = windowKeyPush(input, process.platform);

    if (push) {
      e.preventDefault();
      if (!input.isAutoRepeat) this.push(push, null);

      return true;
    }

    const tab = windowTabKey(input, process.platform);
    if (!tab) return false;
    e.preventDefault();
    if (!input.isAutoRepeat) this.push('tabKey', tab);

    return true;
  }

  /** Syncs the Windows/Linux Window Controls Overlay to the renderer's active theme. */
  setTitleBarOverlay(appearance: TitleBarOverlayAppearance): void {
    this.overlayAppearance = appearance;
    syncTitleBarOverlay(this.win, appearance);
  }

  /** True when the Electron BrowserWindow itself is the active OS window. */
  isWindowFocused(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isFocused());
  }

  /** True when the app's own renderer (not a child WebContentsView) currently holds keyboard focus. */
  isPageFocused(): boolean {
    return Boolean(
      this.win && !this.win.isDestroyed() && this.win.webContents.isFocused(),
    );
  }

  /** Subscribes to the main renderer's WebContents regaining keyboard focus. */
  onPageFocus(listener: () => void): () => void {
    this.pageFocusListeners.add(listener);

    return () => {
      this.pageFocusListeners.delete(listener);
    };
  }

  /** Gives the keyboard to the app's own page, from a browser tab's page drawn over it. */
  focusPage(): void {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.focus();
  }

  /** Runs an edit/navigation action picked from the renderer's fallback context menu. */
  runContextMenuAction(action: ContextMenuAction): void {
    const contents = this.win?.webContents;
    if (!contents || contents.isDestroyed()) return;

    switch (action.kind) {
      case 'undo':
        contents.undo();
        break;
      case 'redo':
        contents.redo();
        break;
      case 'cut':
        contents.cut();
        break;
      case 'copy':
        contents.copy();
        break;
      case 'paste':
        contents.paste();
        break;
      case 'pasteAndMatchStyle':
        contents.pasteAndMatchStyle();
        break;
      case 'selectAll':
        contents.selectAll();
        break;
      case 'replaceMisspelling':
        contents.replaceMisspelling(action.word);
        break;
      case 'copyLink':
        clipboard.writeText(action.url);
        break;
      case 'inspectElement':
        contents.inspectElement(action.x, action.y);
        break;
    }
  }

  push<K extends keyof Pushes>(name: K, payload: Pushes[K]): void {
    if (this.win && !this.win.isDestroyed())
      this.win.webContents.send(pushChannels[name], payload);
  }

  /** Several session events in one message; the preload hands them to `onEvent` listeners one at a time. */
  pushEvents(events: Pushes['event'][]): void {
    if (this.win && !this.win.isDestroyed())
      this.win.webContents.send(pushChannels.event, events);
  }

  /** Whether an IPC call comes from the app's own page, not from a frame or page that got loaded some other way. */
  isTrustedSender = (e: IpcMainInvokeEvent): boolean => {
    const url = e.senderFrame?.url;
    if (!url || e.senderFrame !== this.win?.webContents.mainFrame) return false;

    return isRendererUrl(url);
  };
}
