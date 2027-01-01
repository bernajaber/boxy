import assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import {mock, test} from 'node:test';

const unref = mock.fn();
const spawn = mock.fn<(...args: unknown[]) => object>(() => ({
  on() {
    return this;
  },
  unref,
}));

mock.module('node:child_process', {
  namedExports: {...childProcess, spawn},
});

const load = () => import('../src/main/appimage-update.ts');

test('the relaunched AppImage gets the environment the user started the old one with', async () => {
  const {launchEnv} = await load();
  const mount = '/tmp/.mount_n8n-WeAbc123';
  const env = launchEnv({
    HOME: '/home/u',
    APPIMAGE: '/home/u/Applications/n8n-Werk.AppImage',
    APPDIR: mount,
    ARGV0: './n8n-Werk.AppImage',
    OWD: '/home/u/Applications',
    LOOP_BWRAP: 'system',
    PATH: `${mount}:${mount}/usr/sbin:${mount}extra/bin:/home/u/.local/bin:/usr/bin`,
    LD_LIBRARY_PATH: `${mount}/usr/lib`,
    XDG_DATA_DIRS: `${mount}/usr/share:/usr/local/share:/usr/share`,
    XDG_CURRENT_DESKTOP: 'Unity',
    ORIGINAL_XDG_CURRENT_DESKTOP: 'X-Cinnamon',
    OTHER: 'kept',
  });

  assert.deepEqual(env, {
    HOME: '/home/u',
    // A folder that only shares the mount's prefix stays.
    PATH: `${mount}extra/bin:/home/u/.local/bin:/usr/bin`,
    XDG_DATA_DIRS: '/usr/local/share:/usr/share',
    XDG_CURRENT_DESKTOP: 'X-Cinnamon',
    OTHER: 'kept',
  });
});

test('outside an AppImage mount the paths stay as they are', async () => {
  const {launchEnv} = await load();
  const env = launchEnv({PATH: '/usr/bin', LD_LIBRARY_PATH: '/opt/lib'});
  assert.deepEqual(env, {PATH: '/usr/bin', LD_LIBRARY_PATH: '/opt/lib'});
});

test('relaunchAppImage spawns a detached shell and forwards optional launch arguments', async () => {
  const {relaunchAppImage} = await load();
  spawn.mock.resetCalls();
  unref.mock.resetCalls();

  relaunchAppImage('/home/u/Apps/n8n-Werk.AppImage', [
    '--user-data-dir=/tmp/data',
    '--disable-gpu',
  ]);

  assert.equal(spawn.mock.callCount(), 1);
  assert.equal(unref.mock.callCount(), 1);
  const [command, args, options] = (spawn.mock.calls[0]?.arguments ??
    []) as unknown as [
    string,
    string[],
    {detached: boolean; stdio: string; env: NodeJS.ProcessEnv},
  ];

  assert.match(command, /^\/bin\/(ba)?sh$/);
  assert.equal(args[0], '-c');
  assert.equal(args[2], 'werk-relaunch');
  assert.equal(args[3], String(process.pid));
  assert.deepEqual(args.slice(5), [
    '/home/u/Apps/n8n-Werk.AppImage',
    '--user-data-dir=/tmp/data',
    '--disable-gpu',
  ]);

  assert.equal(options.detached, true);
  assert.equal(options.stdio, 'ignore');
  assert.equal(options.env.APPIMAGE, undefined);
});
