import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, beforeEach, mock, test, type TestContext} from 'node:test';

import type {RunningWork, UpdateState} from '@n8n-werk/protocol/host-api/ipc';

class FakeAutoUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  checkCalls = 0;
  downloadCalls = 0;
  quitCalls = 0;
  onCheck?: () => Promise<void> | void;
  onDownload?: () => Promise<void> | void;

  setFeedURL() {}

  async checkForUpdates() {
    this.checkCalls += 1;
    await this.onCheck?.();
  }

  async downloadUpdate() {
    this.downloadCalls += 1;
    await this.onDownload?.();
  }

  quitAndInstall() {
    this.quitCalls += 1;
  }
}

const fakeUpdater = new FakeAutoUpdater();
const originalFeed = process.env.LOOP_UPDATE_FEED;
process.env.LOOP_UPDATE_FEED = 'http://127.0.0.1:0';
process.env.LOOP_UPDATE_FIRST_CHECK_MS = '600000';

const fakeNativeUpdater = new EventEmitter();
const relaunch = mock.fn();
const quit = mock.fn();
const exit = mock.fn();
let inApplicationsFolder = true;

mock.module('electron', {
  namedExports: {
    app: {
      getVersion: () => '0.1.35',
      isPackaged: true,
      isInApplicationsFolder: () => inApplicationsFolder,
      exit,
      relaunch,
      quit,
    },
    autoUpdater: fakeNativeUpdater,
    BrowserWindow: {
      getAllWindows: () => [],
    },
  },
});

/** The detached shell that starts the replaced AppImage once this process exits. */
const spawn = mock.fn<(...args: unknown[]) => object>(() => ({
  on() {
    return this;
  },
  unref() {},
}));

mock.module('node:child_process', {
  namedExports: {...childProcess, spawn},
});

mock.module('electron-updater', {
  namedExports: {
    autoUpdater: fakeUpdater,
  },
});

// Loaded after the mocks, so Updater gets the faked electron and electron-updater modules.
const load = () => import('../src/main/updater.ts');

const NO_WORK: RunningWork = {agents: [], commands: 0, queued: 0};
const noWork = async () => NO_WORK;

beforeEach(() => {
  inApplicationsFolder = true;
  process.env.LOOP_UPDATE_FEED = 'http://127.0.0.1:0';
  fakeUpdater.removeAllListeners();
  fakeNativeUpdater.removeAllListeners();
  fakeUpdater.checkCalls = 0;
  fakeUpdater.downloadCalls = 0;
  fakeUpdater.quitCalls = 0;
  fakeUpdater.onCheck = undefined;
  fakeUpdater.onDownload = undefined;
  exit.mock.resetCalls();
});

test('Settings reads only stable native release notes and omits the build receipt', async t => {
  const {Updater} = await load();
  delete process.env.LOOP_UPDATE_FEED;
  const previous = process.env.WERK_UPDATE_FEED;
  delete process.env.WERK_UPDATE_FEED;
  t.after(() => {
    if (previous !== undefined) process.env.WERK_UPDATE_FEED = previous;
  });

  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json([
      {tag_name: 'v0.1.39', draft: true},
      {tag_name: 'v0.1.38', prerelease: true},
      {tag_name: 'cloud-123'},
      {
        tag_name: 'v0.1.37',
        body: 'Faster startup.\n\n<!-- werk-release {"id":7} -->',
      },
    ]),
  );

  const updater = new Updater(
    () => {},
    async () => {},
    noWork,
  );

  updater.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(
    fetch.mock.calls[0]?.arguments[0],
    'https://api.github.com/repos/bernajaber/boxy/releases?per_page=10',
  );

  assert.deepEqual((await updater.handlers().updateState()).releases, [
    {version: '0.1.37', notes: 'Faster startup.'},
  ]);
});

test('checks again while ready and replaces a staged update when a newer release ships', async () => {
  const {Updater} = await load();
  const states: UpdateState[] = [];
  const updater = new Updater(
    s => states.push(s),
    async () => {},
    noWork,
  );

  updater.start();
  assert.equal(fakeUpdater.listenerCount('update-available'), 0);

  // First check: 0.1.36 is available and downloads.
  fakeUpdater.onCheck = () => {
    assert.equal(fakeUpdater.autoDownload, false);
    assert.equal(fakeUpdater.autoInstallOnAppQuit, false);
    assert.equal(fakeUpdater.listenerCount('update-available'), 1);
    fakeUpdater.emit('checking-for-update');
    fakeUpdater.emit('update-available', {version: '0.1.36'});
  };

  fakeUpdater.onDownload = () => {
    fakeUpdater.emit('download-progress', {percent: 50});
    fakeUpdater.emit('update-downloaded', {version: '0.1.36'});
  };

  await updater.handlers().updateCheck();
  assert.equal(fakeUpdater.checkCalls, 1);
  assert.equal(fakeUpdater.downloadCalls, 1);
  assert.deepEqual(await updater.handlers().updateState(), {
    version: '0.1.35',
    status: 'ready',
    next: '0.1.36',
    percent: 100,
  });

  // Second check: 0.1.36 is still latest; should not flicker state or re-download.
  const countBeforeSame = states.length;
  await updater.handlers().updateCheck();
  assert.equal(fakeUpdater.checkCalls, 2);
  assert.equal(fakeUpdater.downloadCalls, 1);
  assert.equal(states.length, countBeforeSame);
  const afterSame = await updater.handlers().updateState();
  assert.equal(afterSame.status, 'ready');
  assert.equal(afterSame.next, '0.1.36');

  // Third check: 0.1.38 shipped; downloads and replaces the staged 0.1.36.
  fakeUpdater.onCheck = () => {
    fakeUpdater.emit('checking-for-update');
    fakeUpdater.emit('update-available', {version: '0.1.38'});
  };

  fakeUpdater.onDownload = () => {
    fakeUpdater.emit('download-progress', {percent: 60});
    fakeUpdater.emit('update-downloaded', {version: '0.1.38'});
  };

  await updater.handlers().updateCheck();
  assert.equal(fakeUpdater.checkCalls, 3);
  assert.equal(fakeUpdater.downloadCalls, 2);
  assert.deepEqual(await updater.handlers().updateState(), {
    version: '0.1.35',
    status: 'ready',
    next: '0.1.38',
    percent: 100,
  });
});

test('keeps the previously staged update installable if a newer download fails', async () => {
  const {Updater} = await load();
  const updater = new Updater(
    () => {},
    async () => {},
    noWork,
  );

  updater.start();

  fakeUpdater.onCheck = () => {
    fakeUpdater.emit('update-available', {version: '0.1.36'});
  };

  fakeUpdater.onDownload = () => {
    fakeUpdater.emit('update-downloaded', {version: '0.1.36'});
  };

  await updater.handlers().updateCheck();
  assert.equal((await updater.handlers().updateState()).next, '0.1.36');

  // 0.1.38 starts downloading but fails mid-way.
  fakeUpdater.onCheck = () => {
    fakeUpdater.emit('update-available', {version: '0.1.38'});
  };

  fakeUpdater.onDownload = () => {
    const err = new Error('network down');
    fakeUpdater.emit('error', err);

    return Promise.reject(err);
  };

  await updater.handlers().updateCheck();
  assert.deepEqual(await updater.handlers().updateState(), {
    version: '0.1.35',
    status: 'ready',
    next: '0.1.36',
    percent: 100,
  });
});

test('installs the staged update even if beforeInstall rejects', async () => {
  const {Updater} = await load();
  const states: UpdateState[] = [];
  const updater = new Updater(
    s => states.push(s),
    async () => {
      throw new Error('dispose failed');
    },
    noWork,
  );

  updater.start();

  fakeUpdater.onCheck = () => {
    fakeUpdater.emit('update-available', {version: '0.1.40'});
  };

  fakeUpdater.onDownload = () => {
    fakeUpdater.emit('update-downloaded', {version: '0.1.40'});
  };

  await updater.handlers().updateCheck();
  await updater.handlers().updateInstall();

  assert.equal(fakeUpdater.quitCalls, 1);
  assert.equal(states.at(-1)?.status, 'installing');
});

test('exits promptly if nativeAutoUpdater errors after updateInstall hides windows on macOS', async t => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only nativeAutoUpdater error exit');

    return;
  }

  const {Updater} = await load();
  const updater = new Updater(
    () => {},
    async () => {},
    noWork,
  );

  updater.start();

  fakeUpdater.onCheck = () => {
    fakeUpdater.emit('update-available', {version: '0.1.41'});
  };

  fakeUpdater.onDownload = () => {
    fakeUpdater.emit('update-downloaded', {version: '0.1.41'});
  };

  await updater.handlers().updateCheck();
  await updater.handlers().updateInstall();

  assert.equal(exit.mock.calls.length, 0);
  fakeNativeUpdater.emit('error', new Error('ShipIt failed'));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(exit.mock.calls.length, 1);
  assert.deepEqual(exit.mock.calls[0]?.arguments, [0]);
});

test('disables updates when launched outside Applications on macOS without a custom feed', async t => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only Applications folder check');

    return;
  }

  inApplicationsFolder = false;
  delete process.env.LOOP_UPDATE_FEED;

  const {Updater} = await load();
  const updater = new Updater(
    () => {},
    async () => {},
    noWork,
  );

  updater.start();
  const state = await updater.handlers().updateState();
  assert.equal(state.status, 'disabled');
  assert.equal(state.disabledReason, 'not-in-applications');

  await updater.handlers().updateCheck();
  assert.equal(fakeUpdater.checkCalls, 0);
});

test('allows updates outside Applications when LOOP_UPDATE_FEED is set for E2E tests', async () => {
  inApplicationsFolder = false;
  process.env.LOOP_UPDATE_FEED = 'http://127.0.0.1:0';

  const {Updater} = await load();
  const updater = new Updater(
    () => {},
    async () => {},
    noWork,
  );

  updater.start();
  assert.equal((await updater.handlers().updateState()).status, 'idle');

  await updater.handlers().updateCheck();
  assert.equal(fakeUpdater.checkCalls, 1);
});

async function appImageFixture(t: TestContext) {
  const {Updater} = await load();
  const dir = await mkdtemp(join(tmpdir(), 'werk-updater-'));
  const image = join(dir, 'Werk-0.1.35.AppImage');
  const downloadedFile = join(dir, 'new.AppImage');
  const platform = process.platform;
  const originalImage = process.env.APPIMAGE;
  t.after(async () => {
    Object.defineProperty(process, 'platform', {value: platform});
    if (originalImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = originalImage;
    relaunch.mock.resetCalls();
    spawn.mock.resetCalls();
    quit.mock.resetCalls();
    await rm(dir, {recursive: true, force: true});
  });

  Object.defineProperty(process, 'platform', {value: 'linux'});
  process.env.APPIMAGE = image;
  await writeFile(image, 'original', {mode: 0o755});
  await writeFile(downloadedFile, 'update');
  const shutdown = mock.fn(async () => {});
  const handlers = new Updater(() => {}, shutdown, noWork).handlers();
  await handlers.updateCheck();
  fakeUpdater.emit('update-downloaded', {
    version: '0.1.40',
    downloadedFile,
    sha512: createHash('sha512').update('update').digest('base64'),
  });

  return {handlers, shutdown, image, downloadedFile, dir};
}

test(
  'replaces a verified AppImage in place and relaunches the persistent path',
  {skip: process.platform === 'win32'},
  async t => {
    const {handlers, shutdown, image, dir} = await appImageFixture(t);
    await handlers.updateInstall();
    assert.equal(await readFile(image, 'utf8'), 'update');
    assert.ok((await stat(image)).mode & 0o100);
    assert.equal((await readdir(dir)).length, 2);
    // Started by a detached shell outside Electron's relauncher (which sets PR_SET_NO_NEW_PRIVS on Linux).
    assert.equal(relaunch.mock.callCount(), 0);
    assert.equal(spawn.mock.callCount(), 1);
    const [command, args, options] = (spawn.mock.calls[0]?.arguments ??
      []) as unknown as [
      string,
      string[],
      {detached: boolean; stdio: string; env: NodeJS.ProcessEnv},
    ];

    assert.match(command, /^\/bin\/(ba)?sh$/);
    assert.equal(args.at(-1), image);
    assert.equal(args.at(-3), String(process.pid));
    assert.equal(options.detached, true);
    assert.equal(options.stdio, 'ignore');
    assert.equal(options.env.APPIMAGE, undefined);

    assert.equal(shutdown.mock.callCount(), 1);
    assert.equal(quit.mock.callCount(), 1);
    assert.equal(fakeUpdater.quitCalls, 0);
  },
);

test(
  'AppImage in a read-only directory stays intact and the app stays open',
  {skip: process.getuid?.() === 0 || process.platform === 'win32'},
  async t => {
    const {handlers, shutdown, image, dir} = await appImageFixture(t);
    await chmod(dir, 0o555);

    try {
      await handlers.updateInstall();
      assert.equal((await handlers.updateState()).status, 'error');
      assert.equal(await readFile(image, 'utf8'), 'original');
      assert.equal(shutdown.mock.callCount(), 0);
      assert.equal(spawn.mock.callCount(), 0);
      assert.equal(quit.mock.callCount(), 0);
    } finally {
      await chmod(dir, 0o755);
    }
  },
);

for (const failure of [
  'missing image',
  'checksum mismatch',
  'relaunch failed',
]) {
  test(`AppImage ${failure} surfaces before shutdown and does not force quit`, async t => {
    const {handlers, shutdown, image, downloadedFile, dir} =
      await appImageFixture(t);

    if (failure === 'missing image')
      process.env.APPIMAGE = join(dir, 'missing');
    if (failure === 'checksum mismatch')
      await writeFile(downloadedFile, 'changed');
    if (failure === 'relaunch failed')
      spawn.mock.mockImplementationOnce(() => {
        throw new Error(failure);
      });
    await handlers.updateInstall();
    const state = await handlers.updateState();
    assert.equal(state.status, 'error');
    assert.match(
      state.error ?? '',
      new RegExp(failure === 'missing image' ? 'ENOENT' : failure),
    );

    assert.equal(await readFile(image, 'utf8'), 'original');
    assert.equal((await readdir(dir)).length, 2);
    assert.equal(shutdown.mock.callCount(), 0);
    assert.equal(quit.mock.callCount(), 0);
    assert.equal(fakeUpdater.quitCalls, 0);
  });
}

test('isTransientUpdaterError filters expected network/HTTP/GitHub check errors but keeps install and unexpected errors', async () => {
  const {isTransientUpdaterError} = await load();

  const transientErrors = [
    new Error('net::ERR_TIMED_OUT'),
    new Error('net::ERR_NETWORK_CHANGED'),
    new Error('net::ERR_CONNECTION_RESET'),
    new Error('HttpError: 618'),
    Object.assign(new Error('Service Unavailable'), {
      name: 'HttpError',
      statusCode: 503,
    }),
    new Error('Unable to find latest version on GitHub'),
    Object.assign(new Error('socket hang up'), {code: 'ECONNRESET'}),
  ];

  for (const err of transientErrors) {
    assert.equal(isTransientUpdaterError(err, 'check'), true, err.message);
    assert.equal(isTransientUpdaterError(err, 'download'), true, err.message);
    assert.equal(isTransientUpdaterError(err, 'install'), false, err.message);
  }

  assert.equal(
    isTransientUpdaterError(
      new Error('Unexpected code signature failure'),
      'check',
    ),
    false,
  );

  assert.equal(
    isTransientUpdaterError(new Error('Checksum mismatch'), 'download'),
    false,
  );
});

test('Updater.handleError tracks update_failed but skips captureError for transient network/HTTP errors', async t => {
  const {Updater} = await load();
  const {getMainTelemetry} = await import('../src/main/telemetry.ts');
  const telemetry = getMainTelemetry();
  const tracked: Array<{event: string; props: Record<string, unknown>}> = [];
  const captured: Array<{error: unknown; ctx: Record<string, unknown>}> = [];

  t.mock.method(
    telemetry,
    'track',
    (event: string, props: Record<string, unknown>) => {
      tracked.push({event, props});
    },
  );

  t.mock.method(
    telemetry,
    'captureError',
    (error: unknown, ctx: Record<string, unknown>) => {
      captured.push({error, ctx});
    },
  );

  const updater = new Updater(
    () => {},
    async () => {},
    async () => null,
  );

  // Ensure listeners are attached on fakeUpdater.
  await updater.handlers().updateCheck();

  fakeUpdater.emit('error', new Error('net::ERR_TIMED_OUT'));
  fakeUpdater.emit('error', new Error('HttpError: 618'));
  fakeUpdater.emit(
    'error',
    new Error('Unable to find latest version on GitHub'),
  );

  fakeUpdater.emit('error', new Error('Unexpected signature failure'));

  assert.equal(tracked.filter(e => e.event === 'update_failed').length, 4);
  assert.equal(captured.length, 1);
  assert.equal(
    (captured[0]?.error as Error | undefined)?.message,
    'Unexpected signature failure',
  );

  assert.equal(captured[0]?.ctx.error_source, 'updater');
});

after(() => {
  if (originalFeed === undefined) delete process.env.LOOP_UPDATE_FEED;
  else process.env.LOOP_UPDATE_FEED = originalFeed;
});

/** An updater with 0.1.50 downloaded, whose host reports `work()`. */
async function readyUpdater(
  work: () => RunningWork | null | Promise<RunningWork | null>,
) {
  const {Updater} = await load();
  const states: UpdateState[] = [];
  const updater = new Updater(
    s => states.push(s),
    async () => {},
    async () => work(),
  );

  fakeUpdater.onCheck = () => {
    fakeUpdater.emit('update-available', {version: '0.1.50'});
  };

  fakeUpdater.onDownload = () => {
    fakeUpdater.emit('update-downloaded', {version: '0.1.50'});
  };

  const handlers = updater.handlers();
  await handlers.updateCheck();

  return {handlers, states};
}

/** Lets the updater's awaits run between ticks of the mocked clock. */
async function pass(t: TestContext, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1000) {
    t.mock.timers.tick(Math.min(1000, left));
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }
}

const busy: RunningWork = {
  agents: [{threadId: 't1', title: 'Fix login', waiting: false}],
  commands: 1,
  queued: 0,
};

test('restarts at once when no agent is working, without announcing a wait', async () => {
  const {handlers, states} = await readyUpdater(() => ({
    ...NO_WORK,
    commands: 1,
  }));

  await handlers.updateInstall('idle');
  assert.equal(fakeUpdater.quitCalls, 1);
  assert.ok(states.every(s => !s.restart));
});

test('a restart that waits goes ahead once agents have been done for a while', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  let work: RunningWork = busy;
  const {handlers} = await readyUpdater(() => work);
  await handlers.updateInstall('idle');
  await pass(t, 60_000);
  assert.equal(fakeUpdater.quitCalls, 0);
  assert.deepEqual((await handlers.updateState()).restart, {work: busy});

  // A dev server left running doesn't hold it, but a turn that starts in the last seconds does.
  work = {...NO_WORK, commands: 1};
  await pass(t, 4000);
  assert.ok((await handlers.updateState()).restart?.at);
  work = busy;
  await pass(t, 20_000);
  assert.equal(fakeUpdater.quitCalls, 0);
  assert.equal((await handlers.updateState()).restart?.at, undefined);

  work = NO_WORK;
  await pass(t, 14_000);
  assert.equal(fakeUpdater.quitCalls, 1);
  const state = await handlers.updateState();
  assert.equal(state.status, 'installing');
  assert.equal(state.restart, undefined);
});

test('a waiting restart can be called off, and holds while the host or a queued message says so', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  let work: RunningWork | null = null;
  const {handlers} = await readyUpdater(() => work);
  await handlers.updateInstall('idle');
  await pass(t, 30_000);
  work = {...NO_WORK, queued: 1};
  await pass(t, 30_000);
  assert.equal(fakeUpdater.quitCalls, 0);

  work = NO_WORK;
  await pass(t, 4000);
  await handlers.updateCancelRestart();
  await pass(t, 60_000);
  assert.equal(fakeUpdater.quitCalls, 0);
  const state = await handlers.updateState();
  assert.equal(state.status, 'ready');
  assert.equal(state.restart, undefined);
});

test('a waiting restart can be hurried', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  const {handlers} = await readyUpdater(() => busy);
  await handlers.updateInstall('idle');
  await pass(t, 4000);
  const installed = handlers.updateInstall('now');
  await pass(t, 1000);
  await installed;
  await pass(t, 5000);
  assert.equal(fakeUpdater.quitCalls, 1);
});

test('restarting now does not wait for agents or queued messages', async () => {
  const {handlers} = await readyUpdater(() => ({...busy, queued: 1}));
  await handlers.updateInstall('now');
  assert.equal(fakeUpdater.quitCalls, 1);
});

test('update_installed records source and mode for now and idle installs', async t => {
  const {getMainTelemetry} = await import('../src/main/telemetry.ts');
  const telemetry = getMainTelemetry();
  const tracked: Array<{event: string; props: Record<string, unknown>}> = [];

  t.mock.method(
    telemetry,
    'track',
    (event: string, props: Record<string, unknown>) => {
      tracked.push({event, props});
    },
  );

  // Immediate "Restart now" from navbar.
  const first = await readyUpdater(() => busy);
  await first.handlers.updateInstall('now', 'navbar');

  // Waiting "Restart when done" from notice that completes once work finishes.
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000});
  let work: RunningWork = busy;
  const second = await readyUpdater(() => work);
  await second.handlers.updateInstall('idle', 'navbar');
  await second.handlers.updateCancelRestart();
  await second.handlers.updateInstall('idle', 'notice');
  work = NO_WORK;
  await pass(t, 2000);
  await pass(t, 10_000);

  const installed = tracked.filter(e => e.event === 'update_installed');
  assert.deepEqual(
    installed.map(e => e.props),
    [
      {version: '0.1.50', source: 'navbar', mode: 'now'},
      {version: '0.1.50', source: 'notice', mode: 'idle'},
    ],
  );
});
