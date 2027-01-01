import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir, uptime} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';

import {cliEdge, cliTelemetry, connectHost} from '../src/host/connect.ts';
import {resolveDataDir, signedInAccount} from '../src/host/data-dir.ts';
import {main} from '../src/main.ts';

// Hosts booted here must not read the user's home: MCP servers, themes, the Personal folder.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-cli-home-')));
process.env.HOME = home;
process.env.N8N_LOOP_HOME = join(home, '.n8n-loop');

const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), 'loop-cli-')));
const env = {} as NodeJS.ProcessEnv;

/** A lock as `tryLockDataDir` writes it, naming `pid`. */
function lockAs(dataDir: string, pid: number): void {
  const boot = Math.round((Date.now() / 1000 - uptime()) / 60);
  writeFileSync(join(dataDir, 'host.lock'), JSON.stringify({pid, boot}));
}

test('the data folder: flag, then LOOP_DATA_DIR, then the app’s', () => {
  const home = '/home/me';

  assert.equal(
    resolveDataDir({flag: 'data', env: {LOOP_DATA_DIR: '/env'}, cwd: '/work'}),
    '/work/data',
  );

  assert.equal(
    resolveDataDir({env: {LOOP_DATA_DIR: 'rel'}, cwd: '/work'}),
    '/work/rel',
  );

  assert.equal(
    resolveDataDir({env: {}, platform: 'darwin', home}),
    '/home/me/Library/Application Support/Boxy',
  );

  assert.equal(
    resolveDataDir({env: {}, platform: 'linux', home}),
    '/home/me/.local/share/boxy',
  );

  assert.equal(
    resolveDataDir({env: {XDG_DATA_HOME: '/xdg'}, platform: 'linux', home}),
    '/xdg/boxy',
  );

  // n8n Werk's and n8n Loop's data belong to those apps.
  const others = tempDir();

  for (const name of ['n8n Werk', 'n8n Loop']) {
    const dir = join(others, 'Library', 'Application Support', name);
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, 'workspace.json'), '{}');
  }

  assert.equal(
    resolveDataDir({env: {}, platform: 'darwin', home: others}),
    join(others, 'Library', 'Application Support', 'Boxy'),
  );
});

test('the account: the app’s plain session once synced, else the one loop login saves', () => {
  const dir = tempDir();
  assert.equal(signedInAccount(dir), undefined);

  const appSession = (plain: object) =>
    writeFileSync(
      join(dir, 'account-session.json'),
      JSON.stringify({serverUrl: 'https://a', ...plain}),
    );

  appSession({encrypted: 'c2VjcmV0'});
  assert.equal(signedInAccount(dir), undefined, 'safeStorage is the app’s');

  appSession({plain: {serverUrl: 'https://a', token: 't', synced: false}});
  assert.equal(signedInAccount(dir), undefined, 'not synced yet');

  writeFileSync(
    join(dir, 'cli-session.json'),
    JSON.stringify({serverUrl: 'https://cli', token: 'c'}),
  );

  assert.deepEqual(signedInAccount(dir), {
    serverUrl: 'https://cli',
    token: 'c',
  });

  appSession({plain: {serverUrl: 'https://a', token: 't', synced: true}});
  assert.deepEqual(signedInAccount(dir), {serverUrl: 'https://a', token: 't'});
});

test('loop boots a host on a free folder, and a second connect attaches over host.sock', async () => {
  const dataDir = tempDir();
  const first = await connectHost({dataDir, env, loadCatalog: false});
  assert.equal(first.mode, 'booted');
  assert.equal(
    JSON.parse(readFileSync(join(dataDir, 'host.lock'), 'utf8')).pid,
    process.pid,
  );

  assert.equal(statSync(join(dataDir, 'host.sock')).mode & 0o777, 0o600);

  const second = await connectHost({dataDir, env});
  assert.equal(second.mode, 'attached');

  const changed = new Promise<void>(resolve => {
    const off = second.client.on('appStateChanged', () => {
      off();
      resolve();
    });
  });

  const work = join(dataDir, 'project');
  mkdirSync(work);
  await first.client.invoke('createWorkspace', {
    name: 'demo',
    sources: [{kind: 'folder', path: work}],
  });

  await changed;
  const workspace = await second.client.invoke('getAppState');
  assert.ok(workspace.workspaces.some(p => p.name === 'demo'));

  await second.close();
  await first.close();
  assert.equal(existsSync(join(dataDir, 'host.lock')), false);
  assert.equal(existsSync(join(dataDir, 'host.sock')), false);
});

test('a lock and socket left by a dead loop are taken over', async () => {
  const dataDir = tempDir();
  const {pid} = spawnSync(process.execPath, ['-e', '']);
  assert.ok(pid);
  lockAs(dataDir, pid);
  writeFileSync(join(dataDir, 'host.sock'), '');

  const loop = await connectHost({dataDir, env, loadCatalog: false});
  assert.equal(loop.mode, 'booted');

  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dataDir, 'host.sock')).isSocket(), true);
  }

  await loop.close();
});

test('a live holder that does not serve host.sock is reported', async () => {
  const dataDir = tempDir();
  lockAs(dataDir, process.ppid);

  await assert.rejects(
    connectHost({dataDir, env, waitMs: 300}),
    new RegExp(
      `process ${process.ppid}\\) is using .* doesn't answer on host.sock`,
    ),
  );
});

test('attaching to a host of another version says which side to update', async () => {
  const dataDir = tempDir();
  lockAs(dataDir, process.ppid);

  for (const [hello, side] of [
    [{version: 1, minClient: 1}, /Update the app/],
    [{version: 99, minClient: 99}, /Update werk/],
  ] as const) {
    const server = createServer(socket =>
      socket.write(
        `${JSON.stringify({t: 'push', name: 'hostHello', payload: hello})}\n`,
      ),
    );

    await new Promise<void>(resolve =>
      server.listen(join(dataDir, 'host.sock'), resolve),
    );

    await assert.rejects(connectHost({dataDir, env}), side);
    await new Promise(resolve => server.close(resolve));
  }
});

test('cliTelemetry stays off in dev/test runs and respects local opt-out in release builds', async () => {
  // Always point at loopback so unit tests never touch PostHog Cloud.
  const cleanEnv = {
    POSTHOG_API_KEY: 'phc_test',
    POSTHOG_HOST: 'http://127.0.0.1:1',
  } as NodeJS.ProcessEnv;

  // Under node --test with default process.env, even a release build stays disabled.
  const testRunClient = cliTelemetry(tempDir(), {
    isReleaseBuild: true,
    appVersion: '0.1.0',
  });

  assert.equal(testRunClient.isEnabled(), false);
  await testRunClient.shutdown();

  for (const testEnv of [
    {...cleanEnv, NODE_TEST_CONTEXT: 'child-v8'},
    {...cleanEnv, NODE_ENV: 'test'},
    {...cleanEnv, CI: '1'},
    {...cleanEnv, DO_NOT_TRACK: '1'},
  ]) {
    const client = cliTelemetry(tempDir(), {
      isReleaseBuild: true,
      appVersion: '0.1.0',
      env: testEnv,
    });

    assert.equal(client.isEnabled(), false);
    await client.shutdown();
  }

  const devDir = tempDir();
  const devClient = cliTelemetry(devDir, {
    isReleaseBuild: false,
    appVersion: '0.1.0',
    env: cleanEnv,
  });

  assert.equal(devClient.isEnabled(), false);
  assert.equal(existsSync(join(devDir, 'host-id')), true);
  await devClient.shutdown();

  const releaseDir = tempDir();
  const releaseClient = cliTelemetry(releaseDir, {
    isReleaseBuild: true,
    appVersion: '0.1.0',
    env: cleanEnv,
  });

  assert.equal(releaseClient.isEnabled(), true);
  await releaseClient.shutdown();

  const optedOutSettingsDir = tempDir();
  writeFileSync(
    join(optedOutSettingsDir, 'settings.json'),
    JSON.stringify({telemetryEnabled: false}),
  );

  const optedOutSettings = cliTelemetry(optedOutSettingsDir, {
    isReleaseBuild: true,
    appVersion: '0.1.0',
    env: cleanEnv,
  });

  assert.equal(optedOutSettings.isEnabled(), false);
  await optedOutSettings.shutdown();

  const optedOutMarkerDir = tempDir();
  writeFileSync(join(optedOutMarkerDir, 'telemetry-disabled'), '');

  const optedOutMarker = cliTelemetry(optedOutMarkerDir, {
    isReleaseBuild: true,
    appVersion: '0.1.0',
    env: cleanEnv,
  });

  assert.equal(optedOutMarker.isEnabled(), false);
  await optedOutMarker.shutdown();
});

test('telemetry-disabled marker survives a full connectHost boot and keeps telemetryEnabled false', async () => {
  const dir = tempDir();
  const marker = join(dir, 'telemetry-disabled');
  writeFileSync(marker, '1\n');

  const conn = await connectHost({dataDir: dir, local: true});

  try {
    const settings = await conn.client.invoke('getSettings');
    assert.equal(settings.telemetryEnabled, false);
    assert.equal(existsSync(marker), true);
  } finally {
    await conn.close();
  }
});

test('cliEdge reports unauthorized account sessions with the boxy: prefix', () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, 'cli-session.json'),
    JSON.stringify({serverUrl: 'https://account.example', token: 'tok'}),
  );

  const edge = cliEdge(dir, {} as never, {local: false, env});
  assert.ok(edge.account?.onUnauthorized);

  const chunks: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
    );

    return true;
  }) as typeof process.stderr.write;

  try {
    edge.account.onUnauthorized();
  } finally {
    process.stderr.write = originalWrite;
  }

  assert.equal(
    chunks.join(''),
    'boxy: the account server refused the saved session. Sign in again.\n',
  );
});

test('CLI ignores legacy ~/.n8n-loop/cli/sessions without warning or marker file', async () => {
  const dataDir = tempDir();
  const legacySessionsDir = join(home, '.n8n-loop', 'cli', 'sessions');
  mkdirSync(legacySessionsDir, {recursive: true});

  let stdout = '';
  let stderr = '';
  const outStream = new PassThrough();
  const errStream = new PassThrough();
  outStream.on('data', chunk => {
    stdout += chunk.toString('utf8');
  });

  errStream.on('data', chunk => {
    stderr += chunk.toString('utf8');
  });

  const code = await main(['threads', '--data-dir', dataDir], {
    stdin: new PassThrough(),
    stdout: outStream,
    stderr: errStream,
    env,
    cwd: dataDir,
    connect: async () => ({
      client: {
        invoke: async () => ({workspaces: [], threads: []}),
      } as never,
      mode: 'booted',
      close: async () => {},
    }),
  });

  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.ok(stdout.length >= 0);
  assert.equal(existsSync(join(dataDir, 'cli-old-sessions-noticed')), false);
});
