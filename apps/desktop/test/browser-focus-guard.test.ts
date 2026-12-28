import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mock, test} from 'node:test';

import type {MainWindow} from '../src/main/window.ts';

class FakeWebContents extends EventEmitter {
  focused = false;
  destroyed = false;
  url = '';
  loading = false;
  onLoadUrl?: (url: string) => Promise<void>;

  setWindowOpenHandler() {}
  isDestroyed() {
    return this.destroyed;
  }
  isFocused() {
    return this.focused;
  }
  focus() {
    this.focused = true;
    this.emit('focus');
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return '';
  }
  isLoading() {
    return this.loading;
  }
  close() {
    this.destroyed = true;
    this.emit('destroyed');
  }
  navigationHistory = {canGoBack: () => false, canGoForward: () => false};
  loadURL(url: string) {
    this.url = url;
    if (this.onLoadUrl) return this.onLoadUrl(url);

    return Promise.resolve();
  }
}

const createdViews: Array<{webContents: FakeWebContents; visible: boolean}> =
  [];

mock.module('electron', {
  namedExports: {
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler() {},
        webRequest: {onBeforeRequest() {}},
        getCacheSize: async () => 0,
      }),
    },
    shell: {},
    WebContentsView: class {
      webContents = new FakeWebContents();
      visible = false;
      bounds = {x: 0, y: 0, width: 1280, height: 800};
      constructor() {
        createdViews.push(this);
      }
      getBounds() {
        return this.bounds;
      }
      setBounds(b: {x: number; y: number; width: number; height: number}) {
        this.bounds = b;
      }
      setBackgroundColor() {}
      setVisible(v: boolean) {
        this.visible = v;
      }
    },
  },
});

function makeMainWindow(
  opts: {windowFocused?: boolean; pageFocused?: boolean} = {},
) {
  let windowFocused = opts.windowFocused ?? true;
  let pageFocused = opts.pageFocused ?? true;
  let focusPageCalls = 0;
  const pageFocusListeners = new Set<() => void>();

  const fakeWin = {
    isDestroyed: () => false,
    isFocused: () => windowFocused,
    contentView: {
      addChildView() {},
      removeChildView() {},
    },
    webContents: {
      isDestroyed: () => false,
      getZoomFactor: () => 1,
    },
  };

  const mainWindow = {
    browserWindow: fakeWin,
    push() {},
    isWindowFocused: () => windowFocused,
    isPageFocused: () => pageFocused,
    onPageFocus(listener: () => void) {
      pageFocusListeners.add(listener);

      return () => {
        pageFocusListeners.delete(listener);
      };
    },
    focusPage() {
      focusPageCalls++;
      pageFocused = true;
      for (const v of createdViews) v.webContents.focused = false;
      for (const listener of pageFocusListeners) listener();
    },
    takeWindowKeys: () => false,
  } as unknown as MainWindow;

  return {
    mainWindow,
    get focusPageCalls() {
      return focusPageCalls;
    },
    setWindowFocused(v: boolean) {
      windowFocused = v;
    },
    setPageFocused(v: boolean) {
      pageFocused = v;

      if (v) {
        for (const listener of pageFocusListeners) listener();
      }
    },
  };
}

test('hidden view stealing focus bounces back to main renderer when window is active', async () => {
  createdViews.length = 0;
  const {AppBrowser} = await import('../src/main/browser.ts');
  const host = makeMainWindow({windowFocused: true, pageFocused: true});
  const browser = new AppBrowser(host.mainWindow);
  const {id} = browser.open('t1');

  // Trigger view creation via hidden setBounds(null) -> place() won't create, so call navigate
  const navPromise = browser.navigate(id, 'https://example.com');
  const view = createdViews[0]!;
  assert.ok(view, 'expected browser view to be created');

  // Simulate Electron stealing focus to the hidden view on loadURL
  view.webContents.focus();
  assert.equal(host.focusPageCalls, 1, 'focus should bounce back to main page');

  // Finish the load
  view.webContents.emit('dom-ready');
  await navPromise;

  // Even after load completes, a hidden view must never hold focus
  view.webContents.focus();
  assert.equal(host.focusPageCalls, 2);

  browser.close(id);
});

test('visible unlocked view allows user click focus, but bounces unsolicited page focus back', async () => {
  createdViews.length = 0;
  const {AppBrowser} = await import('../src/main/browser.ts');
  const host = makeMainWindow({windowFocused: true, pageFocused: true});
  const browser = new AppBrowser(host.mainWindow);
  const {id} = browser.open('t2');

  // Showing from hidden while main page is focused guards against immediate OS/Electron focus theft
  browser.setBounds(id, {x: 400, y: 0, width: 600, height: 600});
  const view = createdViews[0]!;
  assert.ok(view);

  view.webContents.focus();
  assert.equal(
    host.focusPageCalls,
    1,
    'show-from-hidden focus theft must bounce immediately',
  );

  // Wait for show guard to expire, then simulate unsolicited page JS autofocus/focus()
  await new Promise(r => setTimeout(r, 120));
  view.webContents.focus();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(
    host.focusPageCalls,
    2,
    'unsolicited focus in visible view must bounce back',
  );

  assert.equal(view.webContents.isFocused(), false);

  // A stray keystroke during an unconfirmed focus steal must be prevented and restore renderer focus
  view.webContents.focus();
  let prevented = false;
  view.webContents.emit(
    'before-input-event',
    {
      preventDefault: () => {
        prevented = true;
      },
    },
    {type: 'keyDown', key: 'a'},
  );

  assert.equal(prevented, true, 'stray keystroke must not reach page');
  assert.equal(
    host.focusPageCalls,
    3,
    'stray keystroke must immediately restore main renderer focus',
  );

  assert.equal(view.webContents.isFocused(), false);

  // User clicks into visible unlocked view (macOS order: focus arrives just before mouseDown)
  view.webContents.focus();
  view.webContents.emit('input-event', {}, {type: 'mouseDown'});
  await new Promise(r => setTimeout(r, 60));
  assert.equal(
    host.focusPageCalls,
    3,
    'explicit user click must keep focus in browser view',
  );

  assert.equal(view.webContents.isFocused(), true);

  // After the user returns to the main renderer, another unsolicited page focus is blocked again
  host.setPageFocused(true);
  view.webContents.focused = false;
  view.webContents.focus();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(
    host.focusPageCalls,
    4,
    'unsolicited focus after returning to chat must bounce back',
  );

  // User clicks in again, then hiding the view (e.g. popup overlaps it) returns focus to main renderer
  view.webContents.focus();
  view.webContents.emit('before-mouse-event', {}, {type: 'mouseDown'});
  await new Promise(r => setTimeout(r, 60));
  assert.equal(view.webContents.isFocused(), true);
  browser.setBounds(id, null);
  assert.equal(host.focusPageCalls, 5);

  browser.close(id);
});

test('never steals OS focus when the Electron window itself is not focused', async () => {
  createdViews.length = 0;
  const {AppBrowser} = await import('../src/main/browser.ts');
  const host = makeMainWindow({windowFocused: false, pageFocused: false});
  const browser = new AppBrowser(host.mainWindow);
  const {id} = browser.open('t3');

  const navPromise = browser.navigate(id, 'https://example.com');
  const view = createdViews[0]!;
  view.webContents.focus();
  assert.equal(
    host.focusPageCalls,
    0,
    'must not call focusPage when OS window is unfocused',
  );

  view.webContents.emit('dom-ready');
  await navPromise;
  browser.close(id);
});
