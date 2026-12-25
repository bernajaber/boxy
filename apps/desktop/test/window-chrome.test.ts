import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {BrowserWindow} from 'electron';

import {
  DARK_FLOOR_COLOR,
  DARK_SYMBOL_COLOR,
  LIGHT_FLOOR_COLOR,
  LIGHT_SYMBOL_COLOR,
  WINDOW_BAR_HEIGHT,
  syncTitleBarOverlay,
  titleBarOverlayOptions,
  usesTitleBarOverlay,
  windowChromeOptions,
} from '../src/main/window-chrome';

test('usesTitleBarOverlay is false on macOS and true on Linux and Windows', () => {
  assert.equal(usesTitleBarOverlay('darwin'), false);
  assert.equal(usesTitleBarOverlay('linux'), true);
  assert.equal(usesTitleBarOverlay('win32'), true);
});

test('windowChromeOptions returns hidden title bar + overlay + autoHideMenuBar on Linux and Windows', () => {
  for (const platform of ['linux', 'win32'] as const) {
    const dark = windowChromeOptions(platform, true);
    assert.equal(dark.titleBarStyle, 'hidden');
    assert.equal(dark.autoHideMenuBar, true);
    assert.equal(dark.trafficLightPosition, undefined);
    assert.equal(dark.backgroundColor, DARK_FLOOR_COLOR);
    assert.deepEqual(dark.titleBarOverlay, {
      color: DARK_FLOOR_COLOR,
      symbolColor: DARK_SYMBOL_COLOR,
      height: WINDOW_BAR_HEIGHT,
    });

    const light = windowChromeOptions(platform, false);
    assert.equal(light.backgroundColor, LIGHT_FLOOR_COLOR);
    assert.deepEqual(light.titleBarOverlay, {
      color: LIGHT_FLOOR_COLOR,
      symbolColor: LIGHT_SYMBOL_COLOR,
      height: WINDOW_BAR_HEIGHT,
    });
  }
});

test('windowChromeOptions preserves macOS traffic lights and optional glass vibrancy', () => {
  const standard = windowChromeOptions('darwin', true);
  assert.equal(standard.titleBarStyle, 'hidden');
  assert.deepEqual(standard.trafficLightPosition, {x: 16, y: 13});
  assert.equal(standard.titleBarOverlay, undefined);
  assert.equal(standard.autoHideMenuBar, undefined);
  assert.equal(standard.backgroundColor, DARK_FLOOR_COLOR);

  const glass = windowChromeOptions('darwin', true, {glass: true});
  assert.equal(glass.vibrancy, 'under-window');
  assert.equal(glass.visualEffectState, 'followWindow');
  assert.equal(glass.backgroundColor, '#00000000');
});

test('titleBarOverlayOptions validates hex colours and scales height with zoom', () => {
  assert.deepEqual(
    titleBarOverlayOptions(
      {dark: true, color: '#112233', symbolColor: '#ddeeff'},
      1.25,
    ),
    {
      color: '#112233',
      symbolColor: '#ddeeff',
      height: 50,
    },
  );

  // Invalid colours fall back to built-in defaults; invalid zoom falls back to 1x.
  assert.deepEqual(
    titleBarOverlayOptions(
      {dark: false, color: 'oklch(95% 0 0)', symbolColor: 'not-a-color'},
      Number.NaN,
    ),
    {
      color: LIGHT_FLOOR_COLOR,
      symbolColor: LIGHT_SYMBOL_COLOR,
      height: WINDOW_BAR_HEIGHT,
    },
  );
});

test('syncTitleBarOverlay updates live overlay on Linux/Windows and is a no-op on macOS or destroyed windows', () => {
  const calls: unknown[] = [];
  const fakeWin = {
    isDestroyed: () => false,
    webContents: {getZoomFactor: () => 1.5},
    setTitleBarOverlay: (opts: unknown) => calls.push(opts),
  } as unknown as BrowserWindow;

  syncTitleBarOverlay(fakeWin, {dark: true, color: '#1a1a1a'}, 'darwin');
  assert.equal(calls.length, 0);

  syncTitleBarOverlay(fakeWin, {dark: true, color: '#1a1a1a'}, 'linux');
  assert.deepEqual(calls, [
    {color: '#1a1a1a', symbolColor: DARK_SYMBOL_COLOR, height: 60},
  ]);

  const destroyed = {
    isDestroyed: () => true,
    webContents: {getZoomFactor: () => 1},
    setTitleBarOverlay: () => {
      throw new Error('should not be called');
    },
  } as unknown as BrowserWindow;

  syncTitleBarOverlay(destroyed, {dark: false}, 'win32');
});
