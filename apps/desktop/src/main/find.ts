import type {
  FindResult,
  InvokeName,
  Pushes,
} from '@n8n-werk/protocol/host-api/ipc';
import {pushChannels} from '@n8n-werk/protocol/host-api/ipc-channels';
import {
  type BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
  WebContentsView,
} from 'electron';

import type {AppBrowser} from './browser';
import {type FindKey, findBarBounds} from './find-keys';
import {
  isRendererUrl,
  loadRendererPage,
  type MainWindow,
  PRELOAD,
} from './window';

/** The calls the find bar's own page may make; it gets nothing else. */
const BAR_CALLS: ReadonlySet<InvokeName> = new Set([
  'findQuery',
  'findStep',
  'findClose',
]);

/**
 * Find in page, as in Chrome: Chromium's own search (`findInPage`) over the app window or a browser tab, driven by a
 * small bar.
 *
 * The bar is its own page, in a view laid over the window, not part of the page it searches: Chromium's find matches
 * text in inputs too, so a bar inside the app would count its own query as a match, and picking out a match would
 * take the focus out of the bar.
 *
 * Opened from a code editor, the bar searches it instead, through Monaco's own find in the window's renderer: Monaco
 * only draws the lines on screen, so Chromium's find would miss the rest of the file.
 */
export class AppFind {
  private bar: WebContentsView | null = null;
  /** The window the bar was added to; macOS can close the window and open a new one. */
  private host: BrowserWindow | null = null;
  /** Resolves once the bar's page has loaded and can take pushes. */
  private loaded: Promise<void> = Promise.resolve();
  private open = false;
  /** The browser tab searched, or null for the app window. */
  private target: string | null = null;
  /** The window's focused code editor is searched, not its page. */
  private editor = false;
  private query = '';
  private matchCase = false;
  /** The latest search, so results of earlier ones (fast typing, another target) are dropped. */
  private latest: {contents: WebContents; id: number} | null = null;
  private readonly watched = new WeakSet<WebContents>();

  constructor(
    private readonly window: MainWindow,
    private readonly browser: AppBrowser,
  ) {
    browser.onFindKey = (id, key) => this.onBrowserKey(id, key);

    browser.onPlaced = (id, bounds) => {
      if (!this.open || this.target !== id) return;
      // The tab went out of view: the search goes with it, as Chrome's bar goes with its tab.
      if (bounds) this.place();
      else this.close();
    };
  }

  /** What the IPC adapter lets through from the bar's page. */
  isBarCall = (e: IpcMainInvokeEvent, name: InvokeName): boolean => {
    const wc = this.bar?.webContents;
    if (!wc || wc.isDestroyed() || e.sender !== wc) return false;
    if (e.senderFrame !== wc.mainFrame || !BAR_CALLS.has(name)) return false;

    return isRendererUrl(e.senderFrame.url);
  };

  /**
   * Shows the bar over the window (null) or a browser tab, with the selected text or the last query; `editor` searches
   * the window's focused code editor instead of its page.
   */
  async show(
    target: string | null,
    seed: string,
    editor = false,
  ): Promise<void> {
    if (target && !this.browser.boundsOf(target)) return;
    const inEditor = target === null && editor;
    if (this.open && (this.target !== target || this.editor !== inEditor))
      this.stop('clearSelection');
    const bar = this.ensureBar();
    if (!bar) return;

    this.open = true;
    this.target = target;
    this.editor = inEditor;
    this.tellPage();
    this.place();
    bar.setVisible(true);
    bar.webContents.focus();
    const query = seed.trim() && !seed.includes('\n') ? seed : this.query;
    await this.loaded;
    // Closed again while the page loaded.
    if (!this.open) return;
    this.send('findShow', {query});
  }

  /** A new search from the top; an empty query clears the highlights. */
  search(query: string, matchCase: boolean): void {
    this.query = query;
    this.matchCase = matchCase;
    this.find(true, true);
  }

  /** The next or previous match of the current search. */
  step(forward: boolean): void {
    if (!this.open || !this.query) return;
    this.find(false, forward);
  }

  /**
   * Searches the window again after it changed what it shows, while the bar is open over it. A search in a code editor
   * becomes one of the page: the editor went out of view with what the window showed.
   */
  refresh(): void {
    if (!this.open || this.target !== null) return;

    if (this.editor) {
      this.stop('clearSelection');
      this.editor = false;
    }

    this.tellPage();
    if (this.query) this.find(true, true);
  }

  /** Where the search in the window's code editor stands, for the bar. */
  editorResult(result: FindResult): void {
    if (this.open && this.editor) this.send('findResult', result);
  }

  /** Hides the bar and gives the focus back to the page searched, keeping the current match selected. */
  close(): void {
    if (!this.open) return;
    const page = this.contents();
    const editor = this.editor;
    const target = this.target;
    const barHadFocus = Boolean(
      this.bar?.webContents &&
      !this.bar.webContents.isDestroyed() &&
      this.bar.webContents.isFocused(),
    );

    if (!editor) this.stop('keepSelection');
    this.open = false;
    this.editor = false;
    this.bar?.setVisible(false);

    if (barHadFocus && this.window.isWindowFocused()) {
      if (target && !this.browser.boundsOf(target)) {
        this.window.focusPage();
      } else {
        page?.focus();
      }
    }

    // After the window has the focus, so the editor can take it back inside it; it keeps the match selected.
    if (editor) this.window.push('findEditor', {type: 'close', focus: true});
    this.tellPage();
  }

  dispose(): void {
    const bar = this.bar;
    this.bar = null;
    this.open = false;
    if (!bar) return;
    if (this.host && !this.host.isDestroyed())
      this.host.contentView.removeChildView(bar);
    if (!bar.webContents.isDestroyed()) bar.webContents.close();
  }

  private onBrowserKey(id: string, key: FindKey): boolean {
    if (key === 'open') {
      void this.show(id, '', false);

      return true;
    }

    // The other keys are find's only while its bar is open over this tab; otherwise they're the page's.
    if (!this.open || this.target !== id) return false;
    if (key === 'close') this.close();
    else this.step(key === 'next');

    return true;
  }

  /**
   * Runs Chromium's find. Note Electron's `findNext` is true for a new search and false for stepping within the current
   * one, the reverse of what the name suggests.
   */
  private find(newSearch: boolean, forward: boolean): void {
    if (this.editor) {
      this.window.push(
        'findEditor',
        newSearch
          ? {type: 'search', query: this.query, matchCase: this.matchCase}
          : {type: 'step', forward},
      );

      return;
    }

    const page = this.contents();

    if (!page) {
      this.latest = null;
      this.send('findResult', {active: 0, matches: 0});

      return;
    }

    if (!this.query) {
      page.stopFindInPage('clearSelection');
      this.latest = null;
      this.send('findResult', {active: 0, matches: 0});

      return;
    }

    this.watch(page);

    try {
      const id = page.findInPage(this.query, {
        forward,
        findNext: newSearch,
        matchCase: this.matchCase,
      });

      this.latest = {contents: page, id};
    } catch {
      this.latest = null;
      this.send('findResult', {active: 0, matches: 0});
    }
  }

  /** Forwards a page's final result for the latest search to the bar. */
  private watch(page: WebContents): void {
    if (this.watched.has(page)) return;
    this.watched.add(page);
    page.on('found-in-page', (_e, result) => {
      const latest = this.latest;
      if (!result.finalUpdate || latest?.contents !== page) return;
      if (result.requestId !== latest.id) return;
      this.send('findResult', {
        active: result.activeMatchOrdinal,
        matches: result.matches,
      });
    });
  }

  /** Tells the window whether its page is searched: its diffs then draw every line, as Chromium only finds those. */
  private tellPage(): void {
    this.window.push('findEditor', {
      type: 'page',
      searching: this.open && this.target === null && !this.editor,
    });
  }

  private stop(action: 'clearSelection' | 'keepSelection'): void {
    this.latest = null;

    if (this.editor) {
      this.window.push('findEditor', {type: 'close', focus: false});

      return;
    }

    const page = this.contents();

    try {
      page?.stopFindInPage(action);
    } catch {
      // The page went away; nothing to clear.
    }
  }

  /** The page searched: the browser tab's, or the app window's. */
  private contents(): WebContents | null {
    if (this.target) return this.browser.contents(this.target);
    const wc = this.window.browserWindow?.webContents;

    return wc && !wc.isDestroyed() ? wc : null;
  }

  /** Puts the bar at the top right of what it searches, above every other view. */
  private place(): void {
    const bar = this.bar;
    const win = this.host;
    if (!bar || !win || win.isDestroyed()) return;
    const [width = 0, height = 0] = win.getContentSize();
    const zoom = win.webContents.isDestroyed()
      ? 1
      : win.webContents.getZoomFactor();

    if (!bar.webContents.isDestroyed()) bar.webContents.setZoomFactor(zoom);
    const tab = this.target ? this.browser.boundsOf(this.target) : null;
    bar.setBounds(findBarBounds({width, height}, tab, zoom));
    // Views added since (a browser tab's page, its agent veil) would sit above it.
    win.contentView.addChildView(bar);
  }

  /** The bar's view, made on first use in the window it shows over. */
  private ensureBar(): WebContentsView | null {
    const win = this.window.browserWindow;
    if (!win || win.isDestroyed()) return null;
    if (this.bar && !this.bar.webContents.isDestroyed() && this.host === win)
      return this.bar;
    this.dispose();

    const bar = new WebContentsView({
      webPreferences: {
        preload: PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    bar.setBackgroundColor('#00000000');
    bar.setVisible(false);
    const wc = bar.webContents;
    wc.setWindowOpenHandler(() => ({action: 'deny'}));
    wc.on('will-navigate', e => e.preventDefault());
    this.loaded = new Promise(resolve => {
      wc.once('did-finish-load', () => resolve());
      wc.once('destroyed', () => resolve());
    });

    loadRendererPage(wc, 'find.html');
    win.contentView.addChildView(bar);
    win.on('resize', () => {
      if (this.open && this.host === win) this.place();
    });

    this.host = win;
    this.bar = bar;

    return bar;
  }

  private send<K extends 'findShow' | 'findResult'>(
    name: K,
    payload: Pushes[K],
  ): void {
    const wc = this.bar?.webContents;
    if (wc && !wc.isDestroyed()) wc.send(pushChannels[name], payload);
  }
}
