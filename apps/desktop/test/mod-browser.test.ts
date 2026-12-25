import assert from 'node:assert/strict';
import {test} from 'node:test';

import {modMessageHandler} from '../src/renderer/src/features/mods/mod-bridge.ts';
import {openModTab} from '../src/renderer/src/features/mods/mod-browser.ts';

const url = 'http://127.0.0.1:9876/devtools?session=1';

function fixture() {
  const actions: string[] = [];
  const view = {};
  const tabs: {id: string; url: string; threadId: string}[] = [];

  return {
    actions,
    tabs,
    list: async () => tabs,
    threadId: 'one',
    pending: new Map<string, Promise<string>>(),
    opened: new Map<string, {id: string; url: string}>(),
    current: () => true,
    view: () => view,
    focus: new Map<string, symbol>(),
    open: async () => {
      actions.push('open');

      return 'new';
    },
    select: (id: string) => {
      actions.push('select ' + id);
    },
    close: (id: string) => {
      actions.push('close ' + id);
    },
    navigate: async (id: string, href: string) => {
      actions.push(id + ' ' + href);

      return {url: href};
    },
  };
}

test('a mod opens a local tool, then focuses its exact URL without reloading it', async () => {
  const browser = fixture();
  browser.tabs.push(
    {id: 'other', url: url + '2', threadId: 'one'},
    {id: 'another-thread', url, threadId: 'two'},
  );

  await openModTab(url, browser);
  browser.tabs.push({id: 'new', url, threadId: 'one'});
  await openModTab(url, browser);
  assert.deepEqual(browser.actions, [
    'open',
    'new ' + url,
    'select new',
    'select new',
  ]);
});

test('rejects file, script, credentialed and non-loopback input before creating a tab', async () => {
  const browser = fixture();

  for (const bad of [
    null,
    {},
    'file:///tmp/a',
    'javascript:void(0)',
    'https://localhost.example',
    'http://user@127.0.0.1',
    'https://example.org',
    'about:blank',
  ]) {
    await assert.rejects(openModTab(bad, browser), /loopback/);
  }

  browser.current = () => false;
  await assert.rejects(openModTab(url, browser), /local thread/);
  assert.deepEqual(browser.actions, []);
});

test('a thread change during tab creation discards the blank tab', async () => {
  const browser = fixture();
  browser.current = () => !browser.actions.length;
  await assert.rejects(openModTab(url, browser), /thread changed/);
  assert.deepEqual(browser.actions, ['open', 'close new']);
});

test('concurrent opens share one navigation per thread and normalized URL', async () => {
  const browser = fixture();
  await Promise.all([
    openModTab(url, browser),
    openModTab(url.replace('/devtools', '/./devtools'), {...browser}),
  ]);

  assert.deepEqual(browser.actions, ['open', 'new ' + url, 'select new']);
});

test('a slower tool cannot take focus back from a newer tool in the same thread', async () => {
  const browser = fixture();
  const fast = url + '2';

  await openModTab(url, {
    ...browser,
    open: async () => 'slow',
    navigate: async () => {
      await openModTab(fast, browser);

      return {url};
    },
  });

  assert.deepEqual(browser.actions, ['open', 'new ' + fast, 'select new']);
  assert.equal(browser.focus.size, 0);
});

test('changing the view while a tool loads leaves it open in the background', async () => {
  const browser = fixture();
  const chat = {};

  browser.navigate = async () => {
    browser.view = () => chat;

    return {url};
  };

  await openModTab(url, browser);
  assert.deepEqual(browser.actions, ['open']);
});

test('different threads and different URLs do not share pending requests', async () => {
  const browser = fixture();
  await Promise.all([
    openModTab(url, browser),
    openModTab(url, {...browser, threadId: 'two'}),
    openModTab(url + '2', browser),
  ]);

  assert.equal(browser.actions.filter(action => action === 'open').length, 3);
  assert.equal(
    browser.actions.filter(action => action === 'select new').length,
    2,
  );

  assert.equal(browser.pending.size, 0);
});

test('all waiters see a failed navigation and the next request can retry', async () => {
  const browser = fixture();
  const failing = {...browser, navigate: async () => ({url, loadFailed: true})};
  await Promise.all(
    [openModTab(url, failing), openModTab(url, failing)].map(request =>
      assert.rejects(request, /Could not load/),
    ),
  );

  assert.deepEqual(browser.actions, ['open', 'close new']);
  await openModTab(url, browser);
  assert.deepEqual(browser.actions.slice(-3), [
    'open',
    'new ' + url,
    'select new',
  ]);
});

test('switching threads during the tab lookup prevents focus and creation', async () => {
  const browser = fixture();

  browser.list = async () => {
    browser.current = () => false;

    return [{threadId: 'one', id: 'old', url}];
  };

  await assert.rejects(openModTab(url, browser), /thread changed/);
  assert.deepEqual(browser.actions, []);
});

test('a failed load does not close a tab now showing a different page', async () => {
  const browser = fixture();
  browser.navigate = async () => ({
    url: 'http://localhost/other',
    loadFailed: true,
  });

  await assert.rejects(openModTab(url, browser), /Could not load/);
  assert.deepEqual(browser.actions, ['open']);
});

test('a navigation still loading at the wait limit can be selected', async () => {
  const browser = fixture();

  browser.navigate = async () => {
    assert.deepEqual(browser.actions, ['open']);

    return {url: '', loading: true};
  };

  await openModTab(url, browser);
  assert.deepEqual(browser.actions, ['open', 'select new']);
});

test('switching threads during navigation leaves the loaded tab in its original thread', async () => {
  const browser = fixture();

  browser.navigate = async () => {
    browser.current = () => false;

    return {url};
  };

  await assert.rejects(openModTab(url, browser), /thread changed/);
  assert.deepEqual(browser.actions, ['open']);
});

function panel() {
  const replies: unknown[] = [];
  const frame = {
    postMessage: (reply: unknown) => replies.push(reply),
  } as unknown as Window;

  const browser = fixture();
  const bridge = {
    frame: (): Window | null => frame,
    nonce: 'test',
    modId: 'tools',
    ready: () => {},
    browserOpenModIds: async () => ['tools'],
    openBrowserTab: (input: unknown) => openModTab(input, browser),
    rpc: async (method: string, payload: unknown) => ({method, payload}),
  };

  const handle = modMessageHandler(bridge);
  const send = (data: object = {}, source: Window | null = frame) =>
    handle({
      source,
      data: {
        __loopModNonce: 'test',
        type: 'open-browser-tab',
        reqId: 7,
        payload: url,
        ...data,
      },
    } as MessageEvent);

  return {send, browser, replies, bridge};
}

const reply = {__loopModNonce: 'test', type: 'rpc-res', reqId: 7};

test('a failed navigation reaches the rail frame before it is unmounted', async () => {
  const {send, browser, replies, bridge} = panel();

  browser.select = () => {
    bridge.frame = () => null;
  };

  browser.navigate = async () => ({url, loadFailed: true});

  await send();
  assert.deepEqual(replies, [
    {...reply, ok: false, error: 'Could not load the local tool.'},
  ]);

  assert.deepEqual(browser.actions, ['open', 'close new']);
});

test('the bridge authenticates the frame and rechecks the host grant for every message', async () => {
  const {send, browser, replies, bridge} = panel();
  await send({__loopModNonce: 'stale'});
  await send({}, null);
  assert.deepEqual(replies, []);
  assert.deepEqual(browser.actions, []);
  await send();
  assert.deepEqual(replies, [{...reply, ok: true, value: undefined}]);
  bridge.browserOpenModIds = async () => ['another'];
  await send({modId: 'another', permissions: ['browser.open']});
  assert.deepEqual(replies.at(-1), {
    ...reply,
    ok: false,
    error: 'This mod requires the "browser.open" permission.',
  });

  assert.deepEqual(browser.actions, ['open', 'new ' + url, 'select new']);
});

test('browser rejection returns to its request and does not interfere with RPC', async () => {
  const {send, browser, replies, bridge} = panel();

  browser.navigate = async () => {
    throw new Error('navigation rejected');
  };

  await send();
  assert.deepEqual(replies, [
    {...reply, ok: false, error: 'navigation rejected'},
  ]);

  assert.equal(browser.pending.size, 0);
  bridge.browserOpenModIds = async () => [];
  await send({type: 'rpc', reqId: 8, method: 'echo', payload: 'hello'});
  assert.deepEqual(replies.at(-1), {
    ...reply,
    reqId: 8,
    ok: true,
    value: {method: 'echo', payload: 'hello'},
  });

  bridge.rpc = async () => {
    throw new Error('failed RPC');
  };

  await send({type: 'rpc', reqId: 9, method: 'echo'});
  assert.deepEqual(replies.at(-1), {
    ...reply,
    reqId: 9,
    ok: false,
    error: 'failed RPC',
  });
});

test('reuses a tab that redirected locally, unless the user navigated it elsewhere', async () => {
  const browser = fixture();
  const redirected = 'http://127.0.0.1:9876/dashboard?session=1';
  let openCount = 0;

  browser.open = async () => {
    openCount += 1;
    browser.actions.push('open ' + openCount);

    return 'tab-' + openCount;
  };

  browser.navigate = async (id: string, href: string) => {
    browser.actions.push(id + ' ' + href);
    browser.tabs.push({id, url: redirected, threadId: 'one'});

    return {url: redirected, redirected: true};
  };

  await openModTab(url, browser);
  await openModTab(url, browser);
  assert.deepEqual(browser.actions, [
    'open 1',
    'tab-1 ' + url,
    'select tab-1',
    'select tab-1',
  ]);

  // If the user navigates that tab elsewhere, open a fresh tab for the tool.
  browser.tabs[0]!.url = 'http://127.0.0.1:9876/other';
  await openModTab(url, browser);
  assert.deepEqual(browser.actions.slice(-3), [
    'open 2',
    'tab-2 ' + url,
    'select tab-2',
  ]);
});

test('does not cache an unrelated local page if navigation was superseded without a redirect', async () => {
  const browser = fixture();
  const unrelated = 'http://127.0.0.1:9876/unrelated';
  let openCount = 0;

  browser.open = async () => {
    openCount += 1;
    browser.actions.push('open ' + openCount);

    return 'tab-' + openCount;
  };

  browser.navigate = async (id: string, href: string) => {
    browser.actions.push(id + ' ' + href);

    if (openCount === 1) {
      browser.tabs.push({id, url: unrelated, threadId: 'one'});

      return {url: unrelated};
    }

    browser.tabs.push({id, url: href, threadId: 'one'});

    return {url: href};
  };

  await openModTab(url, browser);
  await openModTab(url, browser);
  assert.deepEqual(browser.actions, [
    'open 1',
    'tab-1 ' + url,
    'select tab-1',
    'open 2',
    'tab-2 ' + url,
    'select tab-2',
  ]);
});

test('abandons a browser request if the iframe is replaced while authorization is pending', async () => {
  const {send, browser, replies, bridge} = panel();
  const replacement = {
    postMessage: () => {
      throw new Error('replacement frame should not receive stale reply');
    },
  } as unknown as Window;

  let resolveAuth!: (ids: string[]) => void;
  bridge.browserOpenModIds = () =>
    new Promise<string[]>(resolve => {
      resolveAuth = resolve;
    });

  const pending = send();
  bridge.frame = () => replacement;
  resolveAuth(['tools']);
  await pending;

  assert.deepEqual(browser.actions, []);
  assert.deepEqual(replies, []);
});

test('modMessageHandler forwards ui-error only when nonce and source match', async () => {
  const reported: string[] = [];
  const fakeWindow = {postMessage: () => {}} as unknown as Window;
  const handler = modMessageHandler({
    frame: () => fakeWindow,
    nonce: 'secret-nonce',
    modId: 'test-mod',
    ready: () => {},
    rpc: async () => undefined,
    browserOpenModIds: async () => [],
    openBrowserTab: async () => {},
    reportUiError: msg => reported.push(msg),
  });

  await handler({
    source: fakeWindow,
    data: {__loopModNonce: 'wrong', type: 'ui-error', message: 'ignored'},
  } as unknown as MessageEvent);

  await handler({
    source: fakeWindow,
    data: {
      __loopModNonce: 'secret-nonce',
      type: 'ui-error',
      message: 'ReferenceError: x is not defined',
    },
  } as unknown as MessageEvent);

  assert.deepEqual(reported, ['ReferenceError: x is not defined']);
});
