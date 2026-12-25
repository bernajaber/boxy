import {randomUUID} from 'node:crypto';

import type {BrowserControl, BrowserFrame, BrowserPage} from '@n8n-werk/host';
import {
  evaluateExpression,
  findScript,
  isPrivateUrl,
  readScript,
  toUrl,
} from '@n8n-werk/host/desktop';
import type {BrowserState, BrowserTab} from '@n8n-werk/protocol/host-api/ipc';
import {
  app,
  type BrowserWindow,
  type BrowserWindowConstructorOptions,
  session,
  shell,
  type WebContents,
  WebContentsView,
  type WebFrameMain,
} from 'electron';

import {type FindKey, findKey} from './find-keys';
import type {MainWindow} from './window';

/** Sign-ins and cookies persist across launches, apart from the app's own pages. */
const PARTITION = 'persist:rokura-browser';
/** Clear the built-in browser's HTTP cache (never cookies/logins) once it grows past 250 MiB. */
const BROWSER_CACHE_LIMIT_BYTES = 250 * 1024 * 1024;
let browserCacheChecked = false;

function trimBrowserHttpCacheOnce(): void {
  if (browserCacheChecked) return;
  browserCacheChecked = true;
  const ses = session.fromPartition(PARTITION);

  void ses
    .getCacheSize()
    .then(size => {
      if (size > BROWSER_CACHE_LIMIT_BYTES) return ses.clearCache();
    })
    .catch(() => {});
}

/** Longest an agent's action waits for the page it started to load. */
const LOAD_TIMEOUT_MS = 30_000;
/** Extra settle budget after `dom-ready` for fast subresources/SPAs, without blocking on slow trackers. */
const POST_DOM_READY_MS = 400;
/** How long `act()` waits to see if a click or Enter starts a navigation. */
const NAV_DETECT_MS = 80;
/** Default timeout for `waitFor(selector)`. */
const WAIT_FOR_DEFAULT_MS = 5000;
const HOME = 'about:blank';
/** How long the page stays locked after the agent's last action, so it doesn't flicker between steps. */
const AGENT_LINGER_MS = 2500;
/** How wide the chat's peek picture of a page is, in pixels (it shows at about half this, sharp on retina). */
const THUMB_WIDTH = 640;
/** The size a page gets while it has never been shown, so it can still be captured. */
const HIDDEN_BOUNDS = {x: 0, y: 0, width: 1280, height: 800};
/** How many times a capture is tried before the page counts as blank. */
const CAPTURE_ATTEMPTS = 3;
/** Longest an aborted load waits for the page to leave the blank start page. */
const LEAVE_HOME_MS = 5000;

// Laid over the page while the agent drives it: a light veil that takes the user's clicks and keys, with a note why.
const OVERLAY_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; height: 100%; cursor: not-allowed; user-select: none; }
  body { background: rgba(255, 255, 255, 0.35); display: flex; align-items: flex-start; justify-content: center;
    font: 500 12px/1 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
  @media (prefers-color-scheme: dark) { body { background: rgba(0, 0, 0, 0.25); } }
  .pill { margin-top: 12px; display: inline-flex; align-items: center; gap: 6px; padding: 7px 11px; border-radius: 999px;
    background: rgba(24, 24, 27, 0.88); color: #fff; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.18); }
  svg { width: 14px; height: 14px; }
</style></head><body><div class="pill">
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>
  Agent is using the browser
</div></body></html>`;

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The browser built into the app. Like artifacts, its tabs belong to threads, and a thread can have several; each is
 * its own page, sharing the sign-ins. The agent of a thread drives the tab of that thread the user last had in front,
 * with the focus: of two side by side, the one they last chose.
 */
export class AppBrowser {
  private readonly tabs = new Map<string, BrowserTabView>();
  /** Per thread, the tab the agent acts in. */
  private readonly current = new Map<string, string>();
  /** Find's keys pressed in a tab's page, which the app's renderer never sees; true when find used the key. */
  onFindKey: ((id: string, key: FindKey) => boolean) | null = null;
  /** A tab was shown somewhere, hidden (null) or closed (null). */
  onPlaced: ((id: string, bounds: Bounds | null) => void) | null = null;

  constructor(private readonly window: MainWindow) {}

  /** A tab's page, or null when the tab is closed or has no page yet. */
  contents(id: string): WebContents | null {
    return this.tabs.get(id)?.contents() ?? null;
  }

  /** Where a tab's page sits in the window, or null when it's hidden or closed. */
  boundsOf(id: string): Bounds | null {
    return this.tabs.get(id)?.placed() ?? null;
  }

  list(): BrowserTab[] {
    return [...this.tabs.values()].map(t => t.info());
  }

  open(threadId: string): BrowserTab {
    const id = `browser:${randomUUID()}`;
    const tab = new BrowserTabView(
      id,
      threadId,
      this.window,
      (info, how) =>
        this.window.push('browserChanged', {
          tab: info,
          ...(how === 'reveal' ? {reveal: true} : {}),
          ...(how === 'touched' || how === 'pressed' ? {touched: true} : {}),
          ...(how === 'pressed' ? {pressed: true} : {}),
        }),
      key => this.onFindKey?.(id, key) ?? false,
    );

    this.tabs.set(id, tab);
    this.current.set(threadId, id);
    tab.push();
    this.pruneHiddenTabs(threadId);

    return tab.info();
  }

  /** Caps idle hidden Chromium views across background threads so memory/CPU don't grow unbounded. */
  private pruneHiddenTabs(keepThreadId: string): void {
    const MAX_HIDDEN_TABS = 4;
    const hidden = [...this.tabs.values()].filter(
      t =>
        t.threadId !== keepThreadId &&
        !t.placed() &&
        this.current.get(t.threadId) !== t.id &&
        !t.busy(),
    );

    while (hidden.length > MAX_HIDDEN_TABS) {
      const oldest = hidden.shift();
      if (oldest) this.close(oldest.id);
    }
  }

  close(id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.tabs.delete(id);

    if (this.current.get(tab.threadId) === id) {
      const next = [...this.tabs.values()]
        .filter(t => t.threadId === tab.threadId)
        .at(-1);

      if (next) this.current.set(tab.threadId, next.id);
      else this.current.delete(tab.threadId);
    }

    const info = tab.info();
    tab.dispose();
    this.onPlaced?.(id, null);
    this.window.push('browserChanged', {tab: info, closed: true});
  }

  navigate(
    id: string,
    input: string,
    options?: {loopbackOnly?: boolean},
  ): Promise<BrowserTab> {
    return this.get(id).navigate(input, options);
  }

  go(id: string, where: 'back' | 'forward' | 'reload' | 'stop'): BrowserTab {
    return this.get(id).go(where);
  }

  /**
   * Where a tab's page sits, or null when it's hidden. It says nothing of which tab the agent acts in: pages side by
   * side are all placed again whenever the panes change, or a menu opens over one.
   */
  setBounds(id: string, bounds: Bounds | null): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    tab.setBounds(bounds && this.toWindow(bounds));
    this.onPlaced?.(id, tab.placed());
  }

  /** The tab the user brought to the front, or chose among the ones in view, becomes the one the agent acts in. */
  setCurrent(id: string): void {
    const tab = this.tabs.get(id);
    if (tab) this.current.set(tab.threadId, id);
  }

  /** A small picture of a tab's page, for the chat's peek while it's hidden; null when there's nothing to show. */
  thumb(id: string): Promise<string | null> {
    return this.tabs.get(id)?.thumb() ?? Promise.resolve(null);
  }

  dispose(): void {
    for (const tab of this.tabs.values()) tab.dispose();
    this.tabs.clear();
    this.current.clear();
  }

  /** What a thread's agent tools call: its current tab, opened when it has none. */
  readonly control = {
    forThread: (threadId: string): BrowserControl => {
      const tab = () => {
        const id = this.current.get(threadId);
        const found = id ? this.tabs.get(id) : undefined;

        return found ?? this.get(this.open(threadId).id);
      };

      const existing = () => {
        const id = this.current.get(threadId);

        return id ? this.tabs.get(id) : undefined;
      };

      return {
        open: url => tab().control.open(url),
        read: selector => tab().control.read(selector),
        click: target => tab().control.click(target),
        type: (target, text, submit) =>
          tab().control.type(target, text, submit),
        go: where => tab().control.go(where),
        waitFor: (selector, timeoutMs) =>
          tab().control.waitFor(selector, timeoutMs),
        evaluate: (script, frame) => tab().control.evaluate(script, frame),
        frames: () => existing()?.control.frames?.() ?? Promise.resolve([]),
        screenshot: async () =>
          (await existing()?.control.screenshot()) ?? null,
      };
    },
  };

  /**
   * The renderer measures its slot in CSS pixels; the view is placed in the window's points. They differ by the app's
   * zoom (View > Zoom In/Out), so without this a zoomed-out app puts the page past its frame.
   */
  private toWindow(b: Bounds): Bounds {
    const wc = this.window.browserWindow?.webContents;
    const zoom = wc && !wc.isDestroyed() ? wc.getZoomFactor() : 1;
    if (zoom === 1) return b;

    return {
      x: b.x * zoom,
      y: b.y * zoom,
      width: b.width * zoom,
      height: b.height * zoom,
    };
  }

  private get(id: string): BrowserTabView {
    const tab = this.tabs.get(id);
    if (!tab) throw new Error('That browser tab is closed.');

    return tab;
  }
}

/** One browser tab: its page, shown in the window where the renderer's tab sits. */
class BrowserTabView {
  private view: WebContentsView | null = null;
  /** The window the view was added to; macOS can close the window and open a new one. */
  private host: Electron.BrowserWindow | null = null;
  private bounds: Bounds | null = null;
  /** Whether the view has been composited once; until then a hidden capture comes back empty. */
  private painted = false;
  /** Over the page while the agent acts, so the user can't click or type into it. */
  private overlay: WebContentsView | null = null;
  /** True once the overlay has finished loading (or was explicitly handed focus from the page). */
  private overlayAcceptsFocus = false;
  /** Refcount of in-flight programmatic loads/reveals that should not steal focus from the main renderer. */
  private suppressViewFocus = 0;
  /** True only after the user explicitly clicked or typed in this view since the main renderer last had focus. */
  private userFocused = false;
  /** Whether this view was visible on the last `place()` call. */
  private wasPlaced = false;
  /** Deferred focus-theft check for visible views (gives macOS mouseDown a few ms to arrive after native focus). */
  private focusGuardTimer: NodeJS.Timeout | null = null;
  /** Releases the temporary focus guard added when showing a previously hidden view. */
  private showGuardTimer: NodeJS.Timeout | null = null;
  private releaseShowGuard: (() => void) | null = null;
  private unsubPageFocus: (() => void) | null = null;
  /** Agent actions in flight, and the timer that unlocks the page after the last one. */
  private agentActions = 0;
  private unlockTimer: NodeJS.Timeout | null = null;
  /** Monotonic ref counter for this tab; never resets, so refs from earlier pages never collide. */
  private nextRef = 0;
  /** First ref number valid on the current document; anything smaller belongs to a previous page. */
  private pageFirstRef = 1;
  /** Maps numeric ref IDs from subframes to the `WebFrameMain` they came from, so `click`/`type` route there. */
  private readonly refFrames = new Map<number, WebFrameMain>();
  /** Real popup windows opened by the page (e.g. Google Sign-In OAuth popups). */
  private readonly popups = new Set<BrowserWindow>();
  /** Detaches listeners from an in-flight load when superseded or disposed. */
  private cancelPendingLoad: ((err?: Error) => void) | null = null;

  constructor(
    readonly id: string,
    readonly threadId: string,
    private readonly window: MainWindow,
    private readonly onChange: (
      tab: BrowserTab,
      how?: 'reveal' | 'touched' | 'pressed',
    ) => void,
    private readonly onFindKey: (key: FindKey) => boolean,
  ) {
    this.unsubPageFocus =
      this.window.onPageFocus?.(() => {
        this.userFocused = false;
      }) ?? null;
  }

  contents(): WebContents | null {
    const wc = this.view?.webContents;

    return wc && !wc.isDestroyed() ? wc : null;
  }

  /** Where the page shows, or null while it's hidden. */
  placed(): Bounds | null {
    const b = this.bounds;

    return b && b.width >= 1 && b.height >= 1 && this.view ? b : null;
  }

  /** Whether an agent action, navigation, or popup is currently active on this tab. */
  busy(): boolean {
    const wc = this.view?.webContents;

    return (
      this.agentActions > 0 ||
      this.unlockTimer !== null ||
      this.cancelPendingLoad !== null ||
      this.popups.size > 0 ||
      Boolean(wc && !wc.isDestroyed() && wc.isLoading())
    );
  }

  info(): BrowserTab {
    return {id: this.id, threadId: this.threadId, ...this.state()};
  }

  /** The page as the address bar shows it. */
  state(): BrowserState {
    const wc = this.view?.webContents;
    if (!wc || wc.isDestroyed())
      return {
        url: '',
        title: '',
        loading: false,
        canGoBack: false,
        canGoForward: false,
      };
    const url = wc.getURL();

    return {
      url: url === HOME ? '' : url,
      title: wc.getTitle(),
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
    };
  }

  /** Where the tab sits, or null when it's hidden. */
  setBounds(bounds: Bounds | null): void {
    this.bounds = bounds;
    this.place();
  }

  /** Captures the page without showing it, scaled down to a JPEG data URL. */
  async thumb(): Promise<string | null> {
    // The peek is for a page out of sight; capturing one that's on screen makes it blink.
    if (this.placed()) return null;
    const image = await this.capture();

    return image
      ? `data:image/jpeg;base64,${image
          .resize({width: THUMB_WIDTH, quality: 'good'})
          .toJPEG(75)
          .toString('base64')}`
      : null;
  }

  /**
   * Captures the page whether or not the user can see it; null when there's no page or it stays blank. Tries again,
   * parked, when a capture comes back empty: a page just loaded, or a view just remade, may not have painted yet.
   */
  private async capture(): Promise<Electron.NativeImage | null> {
    for (let attempt = 0; attempt < CAPTURE_ATTEMPTS; attempt++) {
      const image = await this.captureOnce(attempt > 0);
      if (image) return image;
      if (!this.contents() || this.contents()?.getURL() === HOME) return null;
    }

    return null;
  }

  private async captureOnce(
    retry: boolean,
  ): Promise<Electron.NativeImage | null> {
    const wc = this.view?.webContents;
    const view = this.view;
    if (!view || !wc || wc.isDestroyed() || wc.getURL() === HOME) return null;
    // A view that has never been composited captures as an empty image, even with stayHidden, and one placed
    // wholly outside the window isn't composited either. So the first time, show it with a single column of pixels
    // inside the window's left edge; once it has painted, hidden captures stay fresh.
    const parked = !this.bounds && (!this.painted || retry);

    if (parked) {
      view.setBounds({...HIDDEN_BOUNDS, x: 1 - HIDDEN_BOUNDS.width});
      view.setVisible(true);
    }

    if (parked || retry)
      await new Promise(r => setTimeout(r, retry ? 250 : 100));

    const image = await wc
      .capturePage(undefined, {stayHidden: true})
      .catch(() => null)
      .finally(() => {
        // The user may have opened the tab while the capture ran.
        if (parked && !this.bounds && !view.webContents?.isDestroyed()) {
          view.setVisible(false);
          view.setBounds(HIDDEN_BOUNDS);
        }
      });

    if (!image || image.isEmpty()) return null;
    this.painted = true;

    return image;
  }

  async navigate(
    input: string,
    options?: {loopbackOnly?: boolean},
  ): Promise<BrowserTab> {
    const target = toUrl(input);

    if (options?.loopbackOnly && !isLoopbackHttpUrl(target)) {
      return {...this.info(), loadFailed: true};
    }

    try {
      const {redirected} = await this.load(target, options);

      return redirected ? {...this.info(), redirected: true} : this.info();
    } catch (error) {
      // The wait expired, but Electron is still navigating. Keep the tab open.
      if (error instanceof BrowserWaitTimeout) return this.info();

      // Keep the browser's error page and signal failure without exposing the URL in an error.
      return {...this.info(), loadFailed: true};
    }
  }

  go(where: 'back' | 'forward' | 'reload' | 'stop'): BrowserTab {
    this.cancelPendingLoad?.();
    const wc = this.ensure().webContents;
    if (where === 'back' && wc.navigationHistory.canGoBack())
      wc.navigationHistory.goBack();
    else if (where === 'forward' && wc.navigationHistory.canGoForward())
      wc.navigationHistory.goForward();
    else if (where === 'reload') wc.reload();
    else if (where === 'stop') wc.stop();

    return this.info();
  }

  dispose(): void {
    this.cancelPendingLoad?.(new Error('Tab closed.'));
    this.clearFocusTimers();
    this.unsubPageFocus?.();
    this.unsubPageFocus = null;
    if (this.unlockTimer) clearTimeout(this.unlockTimer);
    this.unlockTimer = null;
    this.agentActions = 0;
    this.closePopups();
    const view = this.view;
    const viewHadFocus = Boolean(
      view?.webContents &&
      !view.webContents.isDestroyed() &&
      view.webContents.isFocused?.(),
    );

    this.dropOverlay();
    this.view = null;
    if (!view) return;
    if (this.host && !this.host.isDestroyed())
      this.host.contentView.removeChildView(view);
    this.host = null;
    if (view.webContents && !view.webContents.isDestroyed())
      view.webContents.close();
    if (viewHadFocus) this.restorePageFocus();
  }

  private closePopups(): void {
    for (const popup of this.popups) {
      if (!popup.isDestroyed()) popup.close();
    }

    this.popups.clear();
  }

  /**
   * Wires popup handling and navigation guards on a tab or popup WebContents.
   * OAuth popups must not set `parent: this.host` or stay `fullscreenable`: on macOS,
   * attaching a child window or opening a fullscreenable popup from a fullscreen window
   * can merge it into the fullscreen Space and leave the entire Loop window black on `window.close()`.
   */
  private wirePopups(wc: WebContents): void {
    wc.setWindowOpenHandler(({url, disposition, features}) => {
      // Real popups (e.g. OAuth / Google Sign-In) need window.opener and window.close() to work.
      if (
        (disposition === 'new-window' || Boolean(features)) &&
        /^(https?|about):/i.test(url)
      ) {
        const options: BrowserWindowConstructorOptions = {
          width: 520,
          height: 680,
          autoHideMenuBar: true,
          fullscreenable: false,
          backgroundColor: '#ffffff',
          webPreferences: {
            partition: PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        };

        return {
          action: 'allow',
          overrideBrowserWindowOptions: options,
        };
      }

      // Regular target="_blank" links open in place, in the tab that opened them.
      if (/^https?:/i.test(url)) {
        const guarded =
          wc === this.view?.webContents &&
          Boolean(this.window.isPageFocused?.());

        if (guarded) this.suppressViewFocus++;
        void wc
          .loadURL(url)
          .catch(() => undefined)
          .finally(() => {
            if (guarded)
              this.suppressViewFocus = Math.max(0, this.suppressViewFocus - 1);
          });
      }

      return {action: 'deny'};
    });

    wc.on('did-create-window', popup => {
      this.popups.add(popup);
      let wasFocused = false;

      popup.on('close', () => {
        wasFocused = popup.isFocused();
      });

      popup.on('closed', () => {
        this.popups.delete(popup);

        if (
          wasFocused &&
          this.host &&
          !this.host.isDestroyed() &&
          !this.host.isMinimized()
        ) {
          this.host.show();
        }
      });

      this.wirePopups(popup.webContents);
    });

    wc.on('will-navigate', e => {
      if (!/^(https?|about):/i.test(e.url)) {
        e.preventDefault();
        if (/^mailto:/i.test(e.url)) void shell.openExternal(e.url);
      }
    });
  }

  /** What the agent's browser tools call; the page is locked to the user while each runs. */
  readonly control: BrowserControl = Object.fromEntries(
    Object.entries(this.agentControl()).map(([name, fn]) => [
      name,
      (...args: unknown[]) =>
        this.whileAgent(() =>
          (fn as (...a: unknown[]) => Promise<unknown>)(...args),
        ),
    ]),
  ) as unknown as BrowserControl;

  /** Locks the page for the length of an agent action, and a moment after. */
  private async whileAgent<T>(action: () => Promise<T>): Promise<T> {
    const wasActive = this.agentActive;
    if (this.unlockTimer) clearTimeout(this.unlockTimer);
    this.unlockTimer = null;
    this.agentActions++;

    // Bring the tab forward and lay out the lock once when transitioning from idle to active, rather than on every
    // sub-step of a batched `browser_run` script.
    if (!wasActive) {
      this.reveal();
      this.place();
    }

    try {
      return await action();
    } finally {
      this.agentActions--;

      if (this.agentActions === 0) {
        this.unlockTimer = setTimeout(() => {
          this.unlockTimer = null;
          this.place();
        }, AGENT_LINGER_MS);
      }
    }
  }

  private get agentActive(): boolean {
    return this.agentActions > 0 || this.unlockTimer !== null;
  }

  private agentControl(): BrowserControl {
    return {
      open: async url => {
        this.reveal();
        await this.load(toUrl(url));

        return this.page();
      },
      read: async selector => {
        const result = (await this.run(readScript(this.nextRef, selector))) as {
          text: string;
          nextRef: number;
        };

        this.nextRef = result.nextRef;
        const sections: string[] = [];
        if (result.text) sections.push(result.text);

        // Also read child frames (including cross-origin iframes such as embedded artifacts)
        // and remember which frame owns each ref so click/type route there automatically.
        const frames = this.liveFrames();

        for (let i = 1; i < frames.length; i++) {
          const child = frames[i];
          if (!child || child.isDestroyed()) continue;
          const prevRef = this.nextRef;
          const sub = (await this.run(
            readScript(this.nextRef, selector),
            child,
          ).catch(() => null)) as {text: string; nextRef: number} | null;

          if (!sub) continue;

          if (sub.nextRef > prevRef) {
            for (let r = prevRef + 1; r <= sub.nextRef; r++)
              this.refFrames.set(r, child);
            this.nextRef = sub.nextRef;
          }

          if (sub.text.trim()) {
            const label = child.url || child.name || '(embedded)';
            sections.push(`--- iframe [${i}] ${label} ---\n${sub.text}`);
          }
        }

        return {
          page: this.page(),
          text: sections.join('\n\n') || '(The page has no text.)',
        };
      },
      click: async target => {
        const frame = this.frameForTarget(target);
        const script = `(() => { const el = ${findScript(target, this.pageFirstRef, this.nextRef)}; el.focus?.(); el.click(); })()`;
        await this.act(
          frame ? () => this.run(script, frame).then(() => undefined) : script,
        );

        return this.page();
      },
      type: async (target, text, submit) => {
        const frame = this.frameForTarget(target);
        // Set standard form controls directly in one script (no extra IPC round-trips); fall back to
        // insertText for contenteditable elements where synthetic value setters don't apply.
        const needsInsert = (await this.run(
          `(() => {
        const el = ${findScript(target, this.pageFirstRef, this.nextRef)};
        el.focus();
        if (el.isContentEditable) { el.textContent = ''; return true; }
        const val = ${JSON.stringify(text)};
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (!setter) return true;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', {bubbles: true}));
        el.dispatchEvent(new Event('change', {bubbles: true}));
        return false;
      })()`,
          frame,
        )) as boolean;

        const wc = this.ensure().webContents;

        if (needsInsert) {
          await wc.insertText(text);
          await this.run(
            `(() => { const el = document.activeElement; el?.dispatchEvent(new Event('change', {bubbles: true})); })()`,
            frame,
          );
        }

        if (submit) {
          await this.act(async () => {
            const submitted = (await this.run(
              `(() => {
              const el = document.activeElement;
              if (el && el.form && typeof el.form.requestSubmit === 'function') {
                el.form.requestSubmit();
                return true;
              }
              return false;
            })()`,
              frame,
            )) as boolean;

            if (!submitted) {
              wc.sendInputEvent({type: 'keyDown', keyCode: 'Enter'});
              wc.sendInputEvent({type: 'char', keyCode: '\r'});
              wc.sendInputEvent({type: 'keyUp', keyCode: 'Enter'});
            }
          });
        }

        return this.page();
      },
      go: async where => {
        await this.act(async () => void this.go(where));

        return this.page();
      },
      waitFor: async (selector, timeoutMs = WAIT_FOR_DEFAULT_MS) => {
        const ms = Math.max(100, Math.min(timeoutMs, LOAD_TIMEOUT_MS));
        await this.run(`new Promise((resolve, reject) => {
          const sel = ${JSON.stringify(selector)};
          if (document.querySelector(sel)) return resolve(true);
          const obs = new MutationObserver(() => {
            if (document.querySelector(sel)) {
              clearTimeout(timer);
              obs.disconnect();
              resolve(true);
            }
          });
          const timer = setTimeout(() => {
            obs.disconnect();
            reject(new Error('Timed out after ' + ${ms} + 'ms waiting for ' + sel + '.'));
          }, ${ms});
          obs.observe(document.documentElement, {childList: true, subtree: true, attributes: true});
        })`);

        return this.page();
      },
      evaluate: async (script, frame) => {
        const target =
          frame === undefined ? undefined : this.resolveFrame(frame);

        const value = await this.run(evaluateExpression(script), target);

        return value === undefined
          ? 'undefined'
          : JSON.stringify(value, null, 2);
      },
      frames: async (): Promise<BrowserFrame[]> =>
        this.liveFrames().map((f, index) => ({
          index,
          url: f.url,
          name: f.name,
        })),
      screenshot: async () => {
        // The tab comes forward so the user sees what the agent looks at, but the capture doesn't wait on that.
        this.reveal();
        const image = await this.capture();

        return image ? image.toPNG() : null;
      },
    };
  }

  /** The veil over the page, made on first use in the window the page is in. */
  private ensureOverlay(): WebContentsView | null {
    const win = this.host;
    if (!win || win.isDestroyed()) return null;
    if (
      this.overlay &&
      this.overlay.webContents &&
      !this.overlay.webContents.isDestroyed()
    )
      return this.overlay;
    const overlay = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        javascript: false,
      },
    });

    this.overlayAcceptsFocus = false;
    overlay.webContents.on('focus', () => {
      if (this.overlay !== overlay) return;
      if (!this.placed() || !this.overlayAcceptsFocus) this.restorePageFocus();
    });

    overlay.setBackgroundColor('#00000000');
    overlay.setVisible(false);
    // Added after the page, so it sits on top of it.
    win.contentView.addChildView(overlay);
    this.overlay = overlay;
    void overlay.webContents.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`,
    );

    return overlay;
  }

  private dropOverlay(): void {
    const overlay = this.overlay;
    this.overlay = null;
    this.overlayAcceptsFocus = false;
    if (!overlay) return;
    const hadFocus = Boolean(
      overlay.webContents &&
      !overlay.webContents.isDestroyed() &&
      overlay.webContents.isFocused?.(),
    );

    if (this.host && !this.host.isDestroyed())
      this.host.contentView.removeChildView(overlay);
    if (overlay.webContents && !overlay.webContents.isDestroyed())
      overlay.webContents.close();
    if (hadFocus) this.restorePageFocus();
  }

  private page(): BrowserPage {
    const {url, title} = this.state();

    return {url, title};
  }

  /** The view, made the first time it's needed. */
  private ensure(): WebContentsView {
    const win = this.window.browserWindow;
    if (
      this.view &&
      this.view.webContents &&
      !this.view.webContents.isDestroyed() &&
      this.host === win
    )
      return this.view;

    if (this.view) {
      if (this.host && !this.host.isDestroyed())
        this.host.contentView.removeChildView(this.view);
      if (this.view.webContents && !this.view.webContents.isDestroyed())
        this.view.webContents.close();
      this.view = null;
    }

    this.dropOverlay();
    const view = new WebContentsView({
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: true,
      },
    });

    const wc = view.webContents;
    this.wirePopups(wc);

    // Electron's WebContentsView can steal window focus on loadURL, parked capture, or page window.focus().
    // Bounce focus back to the main renderer whenever this view isn't allowed to take it (hidden, agent-driven, or
    // loading in the background), without ever activating the window if the user is in another OS app.
    wc.on('focus', () => {
      if (this.view !== view) return;

      if (this.shouldGuardViewFocus()) {
        this.restorePageFocus();

        return;
      }

      // Even when visible and idle, a page's autofocus / element.focus() / navigation must not
      // steal focus from the main renderer unless the user explicitly clicked into the view.
      // On macOS, native focus can arrive a few ms before the mouseDown input event, so wait
      // briefly for user interaction before restoring focus to the main renderer.
      if (!this.userFocused) {
        if (this.focusGuardTimer) clearTimeout(this.focusGuardTimer);
        this.focusGuardTimer = setTimeout(() => {
          this.focusGuardTimer = null;

          if (
            this.view === view &&
            !this.userFocused &&
            !wc.isDestroyed() &&
            wc.isFocused()
          ) {
            this.restorePageFocus();
          }
        }, 40);
      }
    });

    wc.on('before-mouse-event', (_e, mouse) => {
      if (
        mouse.type === 'mouseDown' &&
        this.agentActions === 0 &&
        !this.agentActive &&
        this.placed()
      ) {
        this.noteUserFocus();
      }
    });

    // If page script calls window.close(), Electron detaches view.webContents; drop the dead view so the tab recovers.
    wc.once('destroyed', () => {
      if (this.view !== view) return;
      if (this.host && !this.host.isDestroyed())
        this.host.contentView.removeChildView(view);
      this.view = null;
      this.dropOverlay();
      this.push();
    });

    // Cmd+F and friends reach the page, not the app's renderer, while it has focus; find takes them here, as Chrome's
    // find bar does over any page.
    wc.on('before-input-event', (e, input) => {
      // A stray keystroke arriving while the user hasn't clicked into this view (e.g. during an unconfirmed
      // focus steal while typing in the composer) must never be eaten by the page or confirm its focus.
      if (
        this.agentActions === 0 &&
        (input.type === 'keyDown' || input.type === 'rawKeyDown') &&
        (this.shouldGuardViewFocus() || !this.userFocused)
      ) {
        e.preventDefault();
        this.clearFocusTimers();
        this.restorePageFocus();

        return;
      }

      const key = findKey(input, process.platform);
      if (key && this.onFindKey(key)) e.preventDefault();
      // What the app's page does with one of its own keys (the picker for a new tab, a new thread, Settings) is
      // typed into next, and this page may stay in view beside it: the keyboard goes back with the key.
      if (this.window.takeWindowKeys(e, input)) this.window.focusPage();
    });

    // The user using the page themselves; the agent's own input events come while it acts, so they don't count.
    // A click or a key puts the keyboard in the page, which the app's window can't see for itself: that's said
    // sooner than a scroll, so the page's pane takes the focus when the keyboard does.
    let lastTouch = 0;
    let lastPress = 0;
    wc.on('input-event', (_e, input) => {
      if (this.agentActions > 0) return;
      if (input.type === 'mouseDown' && !this.agentActive && this.placed())
        this.noteUserFocus();
      if (!/^(mouseDown|keyDown|rawKeyDown|mouseWheel)$/.test(input.type))
        return;
      // Ignore stray key events if the user never clicked into this view.
      if (
        (input.type === 'keyDown' || input.type === 'rawKeyDown') &&
        !this.userFocused
      )
        return;
      const now = Date.now();
      const pressed = input.type !== 'mouseWheel' && now - lastPress >= 250;
      if (!pressed && now - lastTouch < 1000) return;
      lastTouch = now;
      if (pressed) lastPress = now;
      this.push(pressed ? 'pressed' : 'touched');
    });

    wc.on('did-navigate', () => {
      this.pageFirstRef = this.nextRef + 1;
      this.refFrames.clear();
    });

    const changed = () => this.push();
    for (const event of [
      'did-start-loading',
      'did-stop-loading',
      'did-navigate',
      'did-navigate-in-page',
      'page-title-updated',
    ] as const)
      wc.on(event as 'did-stop-loading', changed);

    const browsing = session.fromPartition(PARTITION);
    // Nothing in the browser may ask for the camera, notifications or the like.
    browsing.setPermissionRequestHandler((_wc, permission, done) =>
      done(
        permission === 'clipboard-sanitized-write' ||
          permission === 'fullscreen',
      ),
    );

    // The agent reads what it shows, so the app's own keys and data don't load, in a frame or after a redirect either.
    browsing.webRequest.onBeforeRequest(
      {urls: ['file://*/*']},
      ({url}, answer) =>
        answer({cancel: isPrivateUrl(url, app.getPath('userData'))}),
    );

    trimBrowserHttpCacheOnce();

    view.setVisible(false);
    win?.contentView.addChildView(view);
    this.host = win;
    this.view = view;
    // A new view hasn't been composited, whatever the last one had.
    this.painted = false;
    this.place();

    return view;
  }

  /** True when the embedded page must not take keyboard focus away from the main renderer. */
  private shouldGuardViewFocus(): boolean {
    return !this.placed() || this.agentActive || this.suppressViewFocus > 0;
  }

  /** Marks that the user explicitly interacted with this view and cancels any pending focus guard. */
  private noteUserFocus(): void {
    this.userFocused = true;
    this.suppressViewFocus = 0;
    this.clearFocusTimers();
  }

  private clearFocusTimers(): void {
    if (this.focusGuardTimer) {
      clearTimeout(this.focusGuardTimer);
      this.focusGuardTimer = null;
    }

    if (this.showGuardTimer) {
      clearTimeout(this.showGuardTimer);
      this.showGuardTimer = null;
    }

    const release = this.releaseShowGuard;
    this.releaseShowGuard = null;
    release?.();
  }

  /** Returns keyboard focus to the app's renderer, only if the app window itself is the active OS window. */
  private restorePageFocus(): void {
    if (this.window.isWindowFocused?.()) this.window.focusPage();
  }

  private place(): void {
    const b = this.bounds;
    if (!b && !this.view) return;
    const view = this.ensure();

    if (!b || b.width < 1 || b.height < 1) {
      this.wasPlaced = false;
      this.userFocused = false;
      this.clearFocusTimers();
      const hadFocus =
        Boolean(view.webContents.isFocused?.()) ||
        Boolean(
          this.overlay?.webContents &&
          !this.overlay.webContents.isDestroyed() &&
          this.overlay.webContents.isFocused?.(),
        );

      // A page never shown has no size, so it couldn't be captured for the peek: give it a window's worth.
      if (view.getBounds().width < 1) view.setBounds(HIDDEN_BOUNDS);
      view.setVisible(false);
      this.overlay?.setVisible(false);
      if (hadFocus) this.restorePageFocus();

      return;
    }

    const rect = {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
    };

    const showingFromHidden = !this.wasPlaced;
    this.wasPlaced = true;
    const guardShow =
      showingFromHidden && Boolean(this.window.isPageFocused?.());

    if (guardShow) {
      this.userFocused = false;
      this.clearFocusTimers();
      this.suppressViewFocus++;
      let released = false;

      const release = () => {
        if (released) return;
        released = true;
        this.suppressViewFocus = Math.max(0, this.suppressViewFocus - 1);
      };

      this.releaseShowGuard = release;
      this.showGuardTimer = setTimeout(() => {
        this.showGuardTimer = null;
        this.releaseShowGuard = null;
        release();
      }, 100);
    }

    view.setBounds(rect);
    view.setVisible(true);
    this.painted = true;

    if (this.agentActive) {
      const overlay = this.ensureOverlay();
      overlay?.setBounds(rect);
      overlay?.setVisible(true);

      // Keys go to the veil, not the page, while the agent acts.
      if (overlay && view.webContents.isFocused()) {
        this.overlayAcceptsFocus = true;
        overlay.webContents.focus();
      }
    } else if (this.overlay) {
      this.dropOverlay();
    }
  }

  push(how?: 'reveal' | 'touched' | 'pressed'): void {
    this.onChange(this.info(), how);
  }

  /** Asks the renderer to bring this tab to the front, so the user sees what the agent does. */
  private reveal(): void {
    this.ensure();
    this.push('reveal');
  }

  /** Loads a URL and waits for the DOM to be ready (plus a short settle), failing with the reason when it can't load. */
  private load(
    url: string,
    options?: {loopbackOnly?: boolean},
  ): Promise<{redirected: boolean}> {
    this.cancelPendingLoad?.();
    const wc = this.ensure().webContents;
    const loopbackOnly = Boolean(options?.loopbackOnly);
    const guardFocus = Boolean(this.window.isPageFocused?.());
    let focusGuardReleased = false;

    const releaseFocusGuard = () => {
      if (!guardFocus || focusGuardReleased) return;
      focusGuardReleased = true;
      this.suppressViewFocus = Math.max(0, this.suppressViewFocus - 1);
    };

    if (guardFocus) {
      this.userFocused = false;
      this.suppressViewFocus++;
    }

    return withTimeout(
      new Promise<{redirected: boolean}>((resolve, reject) => {
        let settled = false;
        let postTimer: NodeJS.Timeout | undefined;
        let lastRedirectUrl: string | undefined;

        const finish = (err?: Error, redirected = false) => {
          if (settled) return;
          settled = true;
          releaseFocusGuard();
          if (postTimer) clearTimeout(postTimer);
          if (this.cancelPendingLoad === cancel) this.cancelPendingLoad = null;
          wc.off('dom-ready', onDomReady);
          wc.off('did-stop-loading', onStop);
          wc.off('did-fail-load', onFail);
          wc.off('will-redirect', onRedirect);
          wc.off('destroyed', onDestroyed);
          if (err) reject(err);
          else resolve({redirected});
        };

        const cancel = (err?: Error) => finish(err, false);
        this.cancelPendingLoad = cancel;

        const onDestroyed = () => finish(new Error('Tab closed.'));

        const onRedirect = (
          e: {preventDefault(): void; url?: string; isMainFrame?: boolean},
          redirectUrl?: string,
          _isInPlace?: boolean,
          isMainFrame?: boolean,
        ) => {
          const mainFrame = e.isMainFrame ?? isMainFrame;
          if (mainFrame === false) return;
          const next = e.url ?? redirectUrl ?? '';

          if (loopbackOnly && !isLoopbackHttpUrl(next)) {
            e.preventDefault();
            finish(new Error('Blocked non-loopback redirect.'));

            return;
          }

          if (next) lastRedirectUrl = next;
        };

        const checkLoopback = (cur: string): boolean => {
          if (!loopbackOnly || !cur || cur === HOME || isLoopbackHttpUrl(cur)) {
            return true;
          }

          finish(new Error('Blocked non-loopback navigation.'));

          return false;
        };

        const complete = (cur: string) => {
          if (!checkLoopback(cur)) return;
          finish(
            undefined,
            Boolean(lastRedirectUrl && cur === lastRedirectUrl),
          );
        };

        const onStop = () => {
          if (wc.isDestroyed()) return onDestroyed();
          const cur = wc.getURL();
          if (url !== HOME && (cur === '' || cur === HOME)) return;
          complete(cur);
        };

        const onDomReady = () => {
          if (wc.isDestroyed()) return onDestroyed();
          const cur = wc.getURL();
          if (url !== HOME && (cur === '' || cur === HOME)) return;
          if (!checkLoopback(cur)) return;

          if (!wc.isLoading()) {
            complete(cur);

            return;
          }

          // Let fast subresources/hydration finish, but don't block on slow analytics or third-party iframes.
          if (!postTimer)
            postTimer = setTimeout(() => {
              if (wc.isDestroyed()) return onDestroyed();
              complete(wc.getURL());
            }, POST_DOM_READY_MS);
        };

        const onFail = (
          _e: unknown,
          code: number,
          desc: string,
          validatedUrl: string,
          isMainFrame: boolean,
        ) => {
          // -3 is ERR_ABORTED (e.g. redirect); ignore subframe failures.
          if (!isMainFrame || code === -3) return;
          finish(new Error(`Couldn't load ${validatedUrl || url}: ${desc}`));
        };

        wc.on('dom-ready', onDomReady);
        wc.on('did-stop-loading', onStop);
        wc.on('did-fail-load', onFail);
        wc.on('will-redirect', onRedirect);
        wc.once('destroyed', onDestroyed);

        void wc.loadURL(url).catch((err: Error & {code?: string}) => {
          if (err.code !== 'ERR_ABORTED')
            finish(new Error(`Couldn't load ${url}: ${err.message}`));
        });
      }).then(outcome => {
        if (url !== HOME) this.leaveHome();

        return outcome;
      }),
      `Loading ${url} took over ${LOAD_TIMEOUT_MS / 1000}s; it may still be loading.`,
    ).finally(releaseFocusGuard);
  }

  /**
   * Runs a script in the page, returning its result or throwing the page's actual error message.
   * Electron's executeJavaScript replaces thrown page errors with a generic "Script failed to execute"
   * message, so we catch inside the page and return a tagged error object instead.
   */
  private liveFrames(): WebFrameMain[] {
    const wc = this.ensure().webContents;
    const main = wc.mainFrame;
    if (!main || main.isDestroyed()) return [];

    return main.framesInSubtree.filter(f => !f.isDestroyed());
  }

  private frameForTarget(target: string): WebFrameMain | undefined {
    const trimmed = target.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const frame = this.refFrames.get(Number(trimmed));
    if (!frame || frame.isDestroyed()) return undefined;

    return frame;
  }

  private resolveFrame(frame: number | string): WebFrameMain {
    const frames = this.liveFrames();

    if (typeof frame === 'number') {
      const hit = frames[frame];
      if (!hit || hit.isDestroyed())
        throw new Error(
          `Frame ${frame} not found (available: 0..${Math.max(0, frames.length - 1)}).`,
        );

      return hit;
    }

    const needle = frame.trim();
    if (!needle) throw new Error('Frame selector must be non-empty.');

    // Prefer exact frame name match, then URL substring match (subframes before main frame).
    const subframes = frames.slice(1);
    const hit =
      subframes.find(f => f.name === needle) ??
      frames.find(f => f.name === needle) ??
      subframes.find(f => f.url.includes(needle)) ??
      frames.find(f => f.url.includes(needle));

    if (!hit || hit.isDestroyed())
      throw new Error(
        `No frame matched ${JSON.stringify(needle)}. Available frames: ${frames.map((f, i) => `[${i}] ${f.url || f.name || '(blank)'}`).join(', ') || 'none'}.`,
      );

    return hit;
  }

  private async run(script: string, frame?: WebFrameMain): Promise<unknown> {
    const wc = this.ensure().webContents;
    const wrapped = `(async () => {
      try {
        return { __loopOk: true, value: await (${script}) };
      } catch (e) {
        return { __loopOk: false, message: e instanceof Error ? e.message : String(e) };
      }
    })()`;

    let result: unknown;

    try {
      const exec =
        frame && !frame.isDestroyed()
          ? frame.executeJavaScript(wrapped, true)
          : wc.executeJavaScript(wrapped, true);

      result = await withTimeout(exec, "The page didn't answer within 30s.");
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err));
    }

    if (result && typeof result === 'object' && '__loopOk' in result) {
      const tagged = result as
        | {__loopOk: true; value: unknown}
        | {__loopOk: false; message: string};

      if (!tagged.__loopOk) throw new Error(tagged.message);

      return tagged.value;
    }

    return result;
  }

  /** Does something that may start a navigation, and waits for any it starts to become ready. */
  private async act(what: string | (() => Promise<void>)): Promise<void> {
    const wc = this.ensure().webContents;
    // If the current page is still loading a slow subresource (e.g. an async tracker),
    // ignore that pre-existing load and only treat a *new* navigation as navigated.
    const wasLoading = wc.isLoading();
    let navigated = false;
    let domReady = false;
    let resolveNav: (() => void) | null = null;

    const onStart = () => {
      navigated = true;
      domReady = false;
      resolveNav?.();
    };

    const onDomReady = () => {
      if (navigated) domReady = true;
    };

    wc.on('did-start-loading', onStart);
    wc.on('dom-ready', onDomReady);

    try {
      if (typeof what === 'string') await this.run(what);
      else await what();

      if (!navigated) {
        // Give a click's navigation a brief window to start, resolving immediately if it does.
        await new Promise<void>(resolve => {
          resolveNav = resolve;
          setTimeout(resolve, NAV_DETECT_MS);
        });
      }
    } finally {
      resolveNav = null;
      wc.off('did-start-loading', onStart);
      wc.off('dom-ready', onDomReady);
    }

    if (navigated || (!wasLoading && wc.isLoading()))
      await this.settle(domReady);
  }

  /** Waits, a few seconds at most, for a page still on the blank start page to navigate somewhere. */
  private leaveHome(): Promise<void> {
    const wc = this.ensure().webContents;
    const url = wc.getURL();
    if (url !== '' && url !== HOME) return Promise.resolve();

    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        wc.off('did-navigate', onNavigate);
        resolve();
      };

      // The start page's own navigation may still commit first; only another one counts.
      const onNavigate = (_e: unknown, to: string) => {
        if (to !== HOME) done();
      };

      const timer = setTimeout(done, LEAVE_HOME_MS);
      wc.on('did-navigate', onNavigate);
    });
  }

  /** Waits until the page's DOM is ready (plus a short settle), without blocking on slow trackers. */
  private settle(alreadyDomReady = false): Promise<void> {
    const wc = this.ensure().webContents;
    if (!wc.isLoading()) return Promise.resolve();

    return withTimeout(
      new Promise<void>(resolve => {
        let settled = false;
        let postTimer: NodeJS.Timeout | undefined;

        const finish = () => {
          if (settled) return;
          settled = true;
          if (postTimer) clearTimeout(postTimer);
          wc.off('dom-ready', onDomReady);
          wc.off('did-stop-loading', finish);
          resolve();
        };

        const onDomReady = () => {
          if (!wc.isLoading()) {
            finish();

            return;
          }

          if (!postTimer) postTimer = setTimeout(finish, POST_DOM_READY_MS);
        };

        wc.once('dom-ready', onDomReady);
        wc.once('did-stop-loading', finish);
        if (alreadyDomReady) onDomReady();
      }),
      `The page took over ${LOAD_TIMEOUT_MS / 1000}s to load; it may still be loading.`,
    );
  }
}

class BrowserWaitTimeout extends Error {}

function isLoopbackHttpUrl(input: string): boolean {
  if (!URL.canParse(input)) return false;
  const parsed = new URL(input);

  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    !parsed.username &&
    !parsed.password &&
    (parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]')
  );
}

function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new BrowserWaitTimeout(message)),
        LOAD_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
