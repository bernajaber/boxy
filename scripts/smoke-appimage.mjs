// Exercise the actual read-only FUSE mount, the sandboxed renderer and the default
// local server. Run on a disposable Linux runner under xvfb, never against a user's profile.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

import {createFakeModel} from '../.agents/skills/verify-werk/fake-model/server.mjs';
import {
  appTarget,
  Cdp,
  targets,
} from '../.agents/skills/verify-werk/lib/cdp.mjs';
import {call, seedFake} from '../.agents/skills/verify-werk/lib/seed.mjs';
import {freePort} from '../.agents/skills/verify-werk/lib/state.mjs';

assert.equal(process.platform, 'linux');
assert.equal(process.argv.length, 3);
const image = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), 'werk-linux-'));
const folder = join(home, 'project');
const marker = join(folder, 'isolated');
const fake = createFakeModel().listen(0, '127.0.0.1');
await once(fake, 'listening');
const port = fake.address().port;

async function sha512Base64(file) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk);

  return hash.digest('base64');
}

function readLockPid(lockPath) {
  try {
    const {pid} = JSON.parse(readFileSync(lockPath, 'utf8'));

    return typeof pid === 'number' ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function waitFor(label, check, timeoutMs = 45000) {
  const end = Date.now() + timeoutMs;

  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(250);
  }

  throw new Error('Timed out waiting for ' + label);
}

async function stopPid(pid) {
  if (!pid || !isAlive(pid)) return;

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }

  const end = Date.now() + 15000;
  while (Date.now() < end && isAlive(pid)) await delay(200);

  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
}

/** Local feed serving the built AppImage as a newer release to exercise in-place swap and relaunch. */
async function startUpdateFeed() {
  const sha512 = await sha512Base64(image);
  const size = statSync(image).size;
  const manifest =
    `version: 99.0.0\n` +
    `files:\n` +
    `  - url: update.AppImage\n` +
    `    sha512: ${sha512}\n` +
    `    size: ${size}\n` +
    `path: update.AppImage\n` +
    `sha512: ${sha512}\n` +
    `releaseDate: '2026-12-29T00:00:00.000Z'\n`;

  const server = createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0];

    if (url.endsWith('.yml')) {
      res.writeHead(200, {'content-type': 'text/yaml'});
      res.end(manifest);

      return;
    }

    if (url.endsWith('/update.AppImage')) {
      res.writeHead(200, {'content-length': size});
      createReadStream(image).pipe(res);

      return;
    }

    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  return {server, port: server.address().port};
}

async function launch(restart) {
  const debug = await freePort(9370);
  const updateFeed = restart ? await startUpdateFeed() : undefined;
  const child = spawn(
    image,
    [
      '--user-data-dir=' + join(home, 'data'),
      '--remote-debugging-port=' + debug,
      '--disable-gpu',
      '--password-store=basic',
    ],
    {
      cwd: home,
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH,
        DISPLAY: process.env.DISPLAY,
        XAUTHORITY: process.env.XAUTHORITY,
        HOME: home,
        SHELL: '/bin/bash',
        LANG: 'C.UTF-8',
        USER: process.env.USER,
        N8N_WERK_SERVER: '1',
        TELEMETRY_DISABLED: '1',
        WERK_TEST: '1',
        WERK_UPDATE_FEED: 'http://127.0.0.1:' + (updateFeed?.port ?? port),
        WERK_UPDATE_FIRST_CHECK_MS: '600000',
      },
    },
  );

  const exited = once(child, 'exit');
  let cdp;
  let relaunchedPid;

  async function until(label, check) {
    const end = Date.now() + 45000;

    while (Date.now() < end) {
      assert(
        child.exitCode === null && !child.signalCode,
        'Werk exited during ' + label,
      );

      const result = await check();
      if (result) return result;
      await delay(250);
    }

    throw new Error('Timed out waiting for ' + label);
  }

  try {
    const page = await until('renderer', async () =>
      appTarget(await targets(debug)),
    );

    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await until('preload', () => cdp.evaluate('!!window.n8nWerk'));
    const workspace = await call(cdp, 'getAppState');

    if (restart) {
      assert(workspace.workspaces.some(p => p.name === 'Smoke'));
      console.log('Project persisted across AppImage restart');

      // Exercise factory-reset relaunch (preserving --user-data-dir and --remote-debugging-port).
      await call(cdp, 'factoryReset').catch(() => undefined);
      cdp.close();
      cdp = undefined;
      await Promise.race([
        exited,
        delay(20000).then(() => {
          throw new Error('Timed out waiting for factory reset exit');
        }),
      ]);

      const resetPage = await waitFor('factory-reset relaunch renderer', () =>
        targets(debug)
          .then(appTarget)
          .catch(() => undefined),
      );

      cdp = await Cdp.connect(resetPage.webSocketDebuggerUrl);
      await waitFor('factory-reset preload', () =>
        cdp.evaluate('!!window.n8nWerk').catch(() => false),
      );

      relaunchedPid = readLockPid(join(home, 'data', 'host.lock'));
      const afterReset = await call(cdp, 'getAppState');
      assert(!afterReset.workspaces.some(p => p.name === 'Smoke'));
      console.log('Factory reset relaunched the AppImage and cleared data');

      // Exercise AppImage update swap + relaunch (starts with default args, so userData is under $HOME/.config).
      await call(cdp, 'updateCheck');
      await waitFor('update ready', async () => {
        const state = await call(cdp, 'updateState');
        if (state.status === 'error')
          throw new Error('Updater error: ' + state.error);

        return state.status === 'ready';
      });

      const previousPid = relaunchedPid;
      await call(cdp, 'updateInstall', ['now']).catch(() => undefined);
      cdp.close();
      cdp = undefined;

      if (previousPid) {
        await waitFor(
          'old AppImage exit after update',
          () => !isAlive(previousPid),
        );
      }

      const defaultLock = join(home, '.config', 'n8n Werk', 'host.lock');
      relaunchedPid = await waitFor('updated AppImage relaunch', () => {
        const pid = readLockPid(defaultLock);

        return pid && pid !== previousPid && isAlive(pid) ? pid : undefined;
      });

      console.log('AppImage update installed and relaunched');

      return;
    }

    console.log('Renderer and local server ready');
    await seedFake(cdp, port);
    await call(cdp, 'updateSettings', [{sandbox: true, network: 'git'}]);
    await call(cdp, 'createWorkspace', [
      {name: 'Smoke', sources: [{kind: 'folder', path: folder}]},
    ]);

    const {id: workspaceId} = (await call(cdp, 'getAppState')).workspaces.find(
      p => p.name === 'Smoke',
    );

    const place = {workspaceId, worktreeId: null};
    const tab = await call(cdp, 'openTerminalTab', [
      place,
      'new:' + workspaceId,
    ]);

    // As in the renderer, the first size report starts the PTY.
    await call(cdp, 'terminalResize', [tab.terminalId, 100, 30]);
    await call(cdp, 'terminalWrite', [
      tab.terminalId,
      'echo pty-ok > terminal-proof\r',
    ]);

    try {
      await until('terminal output', () =>
        existsSync(join(folder, 'terminal-proof')),
      );
    } catch (error) {
      console.error(await call(cdp, 'terminalSnapshot', [tab.terminalId]));
      throw error;
    }

    assert.equal(
      readFileSync(join(folder, 'terminal-proof'), 'utf8').trim(),
      'pty-ok',
    );

    await call(cdp, 'closeTab', [place, tab.id]);
    console.log('Integrated terminal wrote to the project');
    const command =
      'test ! -e "$HOME/outside" && grep -q "NoNewPrivs:.*1" /proc/self/status && echo sandbox-ok > isolated';

    const turns = [
      {
        tools: [
          {
            name: 'run_script',
            args: {
              title: 'Verify command isolation',
              code: 'return await sh(' + JSON.stringify(command) + ')',
            },
          },
        ],
      },
      {say: 'Done.'},
    ];

    const response = await fetch(
      'http://127.0.0.1:' + port + '/__fake/script',
      {method: 'POST', body: JSON.stringify({script: {turns}})},
    );

    assert(response.ok, await response.text());
    const id = await call(cdp, 'startThread', [
      {workspaceId, text: 'Verify command isolation', attachments: []},
    ]);

    try {
      await until('sandboxed agent command', () => existsSync(marker));
      assert.equal(readFileSync(marker, 'utf8').trim(), 'sandbox-ok');
    } catch (error) {
      console.error(
        JSON.stringify(await call(cdp, 'threadEventsSince', [id, -1])).slice(
          -2500,
        ),
      );

      throw error;
    }

    console.log(
      'Sandboxed command persisted its output without seeing the private home file',
    );
  } finally {
    cdp?.close();
    updateFeed?.server.close();
    await stopPid(relaunchedPid);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);

    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
}

try {
  mkdirSync(folder);
  writeFileSync(join(home, 'outside'), 'private');
  await launch(false);
  await launch(true);
} finally {
  fake.close();
  rmSync(home, {recursive: true, force: true});
}
