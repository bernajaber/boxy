import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mock, test} from 'node:test';

import type {MainWindow} from '../src/main/window.ts';

const url = 'http://localhost:3000/';
let viewCount = 0;
const page = Object.assign(new EventEmitter(), {
  setWindowOpenHandler() {},
  isDestroyed: () => false,
  getURL: () => '',
  getTitle: () => '',
  isLoading: () => true,
  close() {},
  navigationHistory: {canGoBack: () => false, canGoForward: () => false},
  loadURL: () => new Promise<void>(() => {}),
});

const dataDir = '/data/Boxy';
type Ask = (
  request: {url: string},
  answer: (a: {cancel: boolean}) => void,
) => void;

/** What the browser's session asks before a request, with the addresses it asks about. */
let asked: {urls: string[]; ask: Ask} | undefined;

mock.module('electron', {
  namedExports: {
    app: {getPath: () => dataDir},
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler() {},
        webRequest: {
          onBeforeRequest: ({urls}: {urls: string[]}, ask: Ask) =>
            void (asked = {urls, ask}),
        },
        getCacheSize: async () => 0,
      }),
    },
    shell: {},
    WebContentsView: class {
      constructor() {
        viewCount += 1;
      }
      webContents = page;
      getBounds() {
        return {width: 1280};
      }
      setVisible() {}
    },
  },
});

test('navigation timing out is not a failed load, but a main-frame error is', async t => {
  const {AppBrowser} = await import('../src/main/browser.ts');
  const browser = new AppBrowser({push() {}} as unknown as MainWindow);
  const {id} = browser.open('thread');
  t.mock.timers.enable({apis: ['setTimeout']});

  const slow = browser.navigate(id, url);
  t.mock.timers.tick(30_000);
  const tab = await slow;
  assert.equal(tab.loading, true);
  assert.equal(tab.loadFailed, undefined);
  t.mock.method(page, 'getURL', () => url);
  t.mock.method(page, 'isLoading', () => false);
  page.emit('did-stop-loading');
  assert.equal(browser.list()[0]?.url, url);

  const broken = browser.navigate(id, url);
  page.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', url, true);
  assert.equal((await broken).loadFailed, true);
});

test("a page cannot load a file that holds the app's keys", async () => {
  const {AppBrowser} = await import('../src/main/browser.ts');
  const browser = new AppBrowser({push() {}} as unknown as MainWindow);
  void browser.navigate(browser.open('files').id, url);
  assert.deepEqual(asked?.urls, ['file://*/*']);

  const cancelled = (file: string) => {
    let cancel: boolean | undefined;
    asked!.ask({url: `file://${file}`}, answer => (cancel = answer.cancel));

    return cancel;
  };

  assert.equal(cancelled(`${dataDir}/auth.json`), true);
  assert.equal(cancelled(`${dataDir}/worktrees/p/w/repo/index.html`), false);
});

test('loopbackOnly blocks non-loopback redirects while allowing loopback redirects', async t => {
  const {AppBrowser} = await import('../src/main/browser.ts');
  const browser = new AppBrowser({push() {}} as unknown as MainWindow);
  const {id} = browser.open('thread');
  t.mock.method(page, 'getURL', () => '');
  t.mock.method(page, 'isLoading', () => false);

  // Direct non-loopback URL is rejected without loading.
  const directExternal = await browser.navigate(id, 'https://example.com/', {
    loopbackOnly: true,
  });

  assert.equal(directExternal.loadFailed, true);

  // External 302 redirect is prevented and marked failed.
  const extRedirect = browser.navigate(id, url, {loopbackOnly: true});
  let prevented = false;
  page.emit(
    'will-redirect',
    {
      url: 'https://example.com/steal',
      isMainFrame: true,
      preventDefault() {
        prevented = true;
      },
    },
    'https://example.com/steal',
    false,
    true,
  );

  assert.equal(prevented, true);
  assert.equal((await extRedirect).loadFailed, true);

  // Subframe external redirect is ignored; main-frame loopback redirect is allowed.
  const localRedirect = browser.navigate(id, url, {loopbackOnly: true});
  let subPrevented = false;
  page.emit(
    'will-redirect',
    {
      url: 'https://cdn.example.com/widget',
      isMainFrame: false,
      preventDefault() {
        subPrevented = true;
      },
    },
    'https://cdn.example.com/widget',
    false,
    false,
  );

  assert.equal(subPrevented, false);

  let localPrevented = false;
  const landed = 'http://127.0.0.1:3000/dashboard';
  page.emit(
    'will-redirect',
    {
      url: landed,
      isMainFrame: true,
      preventDefault() {
        localPrevented = true;
      },
    },
    landed,
    false,
    true,
  );

  assert.equal(localPrevented, false);
  t.mock.method(page, 'getURL', () => landed);
  page.emit('did-stop-loading');
  const ok = await localRedirect;
  assert.equal(ok.loadFailed, undefined);
  assert.equal(ok.redirected, true);
  assert.equal(ok.url, landed);
});

test('destroying a loading tab during post-dom-ready settle does not call getURL', async t => {
  const {AppBrowser} = await import('../src/main/browser.ts');
  const browser = new AppBrowser({push() {}} as unknown as MainWindow);
  const {id} = browser.open('thread');
  t.mock.timers.enable({apis: ['setTimeout']});

  let destroyed = false;
  t.mock.method(page, 'isDestroyed', () => destroyed);
  t.mock.method(page, 'isLoading', () => true);
  t.mock.method(page, 'getURL', () => {
    if (destroyed) throw new Error('WebContents destroyed');

    return url;
  });

  const nav = browser.navigate(id, url);
  page.emit('dom-ready');
  destroyed = true;
  page.emit('destroyed');
  t.mock.timers.tick(500);
  const tab = await nav;
  assert.equal(tab.loadFailed, true);
});

test('a timed-out loopback load does not block redirects on a later ordinary navigation', async t => {
  const {AppBrowser} = await import('../src/main/browser.ts');
  const browser = new AppBrowser({push() {}} as unknown as MainWindow);
  const {id} = browser.open('thread');
  t.mock.timers.enable({apis: ['setTimeout']});
  t.mock.method(page, 'getURL', () => '');
  t.mock.method(page, 'isLoading', () => true);

  const slowTool = browser.navigate(id, url, {loopbackOnly: true});
  t.mock.timers.tick(30_000);
  const timedOut = await slowTool;
  assert.equal(timedOut.loadFailed, undefined);

  // Starting a normal navigation replaces the timed-out loopback listener.
  const normal = browser.navigate(id, 'http://example.com/');
  let prevented = false;
  page.emit(
    'will-redirect',
    {
      url: 'https://example.com/',
      isMainFrame: true,
      preventDefault() {
        prevented = true;
      },
    },
    'https://example.com/',
    false,
    true,
  );

  assert.equal(prevented, false);
  t.mock.method(page, 'getURL', () => 'https://example.com/');
  t.mock.method(page, 'isLoading', () => false);
  page.emit('did-stop-loading');
  const landed = await normal;
  assert.equal(landed.loadFailed, undefined);
  assert.equal(landed.redirected, true);
  assert.equal(landed.url, 'https://example.com/');
});

test('closing a loading tab rejects its pending load without recreating a browser view', async () => {
  const {AppBrowser} = await import('../src/main/browser.ts');
  const browser = new AppBrowser({push() {}} as unknown as MainWindow);
  const {id} = browser.open('thread');
  const before = viewCount;

  const nav = browser.navigate(id, url);
  assert.equal(viewCount, before + 1);
  browser.close(id);

  const tab = await nav;
  assert.equal(tab.loadFailed, true);
  assert.equal(viewCount, before + 1);
});
