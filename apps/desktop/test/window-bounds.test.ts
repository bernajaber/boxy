import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, beforeEach, mock, test} from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'werk-window-'));
after(() => rmSync(dir, {recursive: true, force: true}));
const primary = {x: 0, y: 25, width: 1440, height: 875};
let areas = [primary];

beforeEach(() => {
  rmSync(join(dir, 'window-bounds.json'), {force: true});
  areas = [primary];
});

class TestWindow extends EventEmitter {
  constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
    super();
  }
  webContents = Object.assign(new EventEmitter(), {
    session: {setPermissionRequestHandler() {}},
    setWindowOpenHandler() {},
    getURL: () => 'http://localhost:5173/index.html',
    loadFile() {},
    loadURL() {},
    getZoomFactor: () => 1,
  });
  loadURL() {}
  bounds = {x: -1530, y: 90, width: 1170, height: 750};
  getNormalBounds() {
    return this.bounds;
  }
  isDestroyed() {
    return false;
  }
  maximized = false;
  minimized = false;
  maximize() {
    this.maximized = true;
    this.emit('maximize');
  }
  unmaximize() {
    this.maximized = false;
    this.emit('unmaximize');
  }
  fullscreen = false;
  isMinimized() {
    return this.minimized;
  }
  isFullScreen() {
    return this.fullscreen;
  }
  close() {
    this.emit('close');
    this.emit('closed');
  }
  isMaximized() {
    return !this.minimized && this.maximized;
  }
  show() {}
  showInactive() {}
}

mock.module('electron', {
  namedExports: {
    app: {getPath: () => dir},
    screen: {
      getDisplayMatching: () => ({workArea: areas[0]}),
      getAllDisplays: () => areas.map(workArea => ({workArea})),
    },
    BrowserWindow: TestWindow,
    shell: {},
    nativeTheme: {shouldUseDarkColors: false, on() {}, off() {}},
  },
});

let MainWindow: typeof import('../src/main/window.ts').MainWindow;
before(async () => {
  ({MainWindow} = await import('../src/main/window.ts'));
});

function open(ready = true) {
  const main = new MainWindow();
  main.open();
  const win = main.browserWindow as unknown as TestWindow;
  if (ready) win.emit('ready-to-show');

  return win;
}

test('restores the last window on its display and keeps it reachable after unplugging it', () => {
  const first = open();
  assert.equal(first.options.width, 1280);
  assert.equal(first.options.x, undefined);
  first.emit('move');
  first.emit('resize');
  first.maximize();
  first.close();

  areas = [{...primary, x: -1680, width: 1680}, primary];
  const second = open();
  assert.equal(second.isMaximized(), true);
  const {x, y, width, height} = second.options;
  assert.deepEqual({x, y, width, height}, first.getNormalBounds());

  areas = [{...primary, width: 1024, height: 650}];
  const restored = open().options;
  assert.equal(restored.x, 0);
  assert.equal(restored.y, 25);
  assert.equal(restored.width, 1024);
  assert.equal(restored.height, 650);
});

test('the page may load itself again, as Retry does, and go nowhere else', () => {
  const {webContents} = open();

  const blocked = (url: string) => {
    let prevented = false;
    webContents.emit('will-navigate', {
      url,
      preventDefault: () => (prevented = true),
    });

    return prevented;
  };

  assert.equal(blocked(webContents.getURL()), false);
  assert.equal(blocked('http://localhost:5173/other.html'), true);
  assert.equal(blocked('https://example.com/'), true);
});

test('preserves a window spanning displays unless there is a gap', () => {
  const first = open();
  first.bounds = {x: 1400, y: 90, width: 1200, height: 750};
  first.close();

  const right = {...primary, x: 1920, width: 1920};
  areas = [right, {...primary, width: 1920}];
  assert.equal(open().options.x, 1400);

  areas = [right, {...primary, width: 1910}];
  assert.equal(open().options.x, 1920);
});

test('closing before first paint leaves the saved maximized state intact', () => {
  const first = open();
  first.maximize();
  first.close();
  open(false).close();
  assert.equal(open().isMaximized(), true);
});

test('closing while minimized remembers maximized state and pre-maximized bounds', () => {
  const first = open();
  first.bounds = {x: 100, y: 80, width: 960, height: 640};
  first.maximize();
  first.minimized = true;
  // Simulate macOS where getNormalBounds() falls back to the maximized frame while minimized.
  first.bounds = {...primary};
  first.close();
  const second = open();
  assert.equal(second.isMaximized(), true);
  const {x, y, width, height} = second.options;
  assert.deepEqual(
    {x, y, width, height},
    {x: 100, y: 80, width: 960, height: 640},
  );

  second.unmaximize();
  second.minimized = true;
  second.close();
  assert.equal(open().isMaximized(), false);
});

test('resizing a maximized window without an unmaximize event clears maximized', () => {
  const first = open();
  first.maximize();
  // Simulate macOS manual resize/drag of a maximized window (no unmaximize event).
  first.maximized = false;
  first.bounds = {x: 120, y: 90, width: 900, height: 600};
  first.emit('resize');
  first.close();
  const second = open();
  assert.equal(second.isMaximized(), false);
  const {x, y, width, height} = second.options;
  assert.deepEqual(
    {x, y, width, height},
    {x: 120, y: 90, width: 900, height: 600},
  );
});
