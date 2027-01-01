import assert from 'node:assert/strict';
import {mock, test} from 'node:test';

mock.module('electron', {
  namedExports: {
    app: {},
    screen: {},
    BrowserWindow: class {},
    shell: {openExternal: async () => {}, openPath: async () => ''},
    nativeTheme: {shouldUseDarkColors: false, on: () => {}, off: () => {}},
  },
});

const load = () => import('../src/main/window.ts');

test('grants clipboard, fullscreen, and media permissions to Loop renderer pages', async () => {
  const {allowRendererPermission} = await load();
  const prev = process.env.ELECTRON_RENDERER_URL;
  process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173';

  try {
    const renderer = 'http://localhost:5173/index.html';

    assert.equal(
      allowRendererPermission('clipboard-sanitized-write', renderer),
      true,
    );

    assert.equal(allowRendererPermission('clipboard-read', renderer), true);
    assert.equal(allowRendererPermission('fullscreen', renderer), true);
    assert.equal(allowRendererPermission('media', renderer), true);
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_RENDERER_URL;
    else process.env.ELECTRON_RENDERER_URL = prev;
  }
});

test('denies other permissions and non-renderer origins such as preview frames', async () => {
  const {allowRendererPermission} = await load();
  const prev = process.env.ELECTRON_RENDERER_URL;
  process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173';

  try {
    const renderer = 'http://localhost:5173/index.html';

    assert.equal(allowRendererPermission('geolocation', renderer), false);
    assert.equal(allowRendererPermission('notifications', renderer), false);

    assert.equal(
      allowRendererPermission(
        'clipboard-sanitized-write',
        'loop-preview://page/index.html',
      ),
      false,
    );

    assert.equal(
      allowRendererPermission('media', 'loop-preview://page/index.html'),
      false,
    );

    assert.equal(
      allowRendererPermission('clipboard-sanitized-write', 'https://evil.test'),
      false,
    );
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_RENDERER_URL;
    else process.env.ELECTRON_RENDERER_URL = prev;
  }
});

test('compares development renderer origins rather than URL prefixes', async () => {
  const {isRendererUrl} = await load();
  const prev = process.env.ELECTRON_RENDERER_URL;
  process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173';

  try {
    assert.equal(isRendererUrl('http://localhost:5173/index.html'), true);
    assert.equal(isRendererUrl('http://localhost:51730/index.html'), false);
    assert.equal(isRendererUrl('not a URL'), false);
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_RENDERER_URL;
    else process.env.ELECTRON_RENDERER_URL = prev;
  }
});
