import assert from 'node:assert/strict';
import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import type {ServerStart} from '../src/shared/bridge';

/** The server's real entry, with Node's own channel in place of the one Electron gives a utility process. */
const ENTRY = `
  process.parentPort = {
    on: (name, listener) => process.on(name, data => listener({data, ports: []})),
    postMessage: message => process.send(message),
  };
  await import('./src/server/index.ts');
`;

interface Push {
  name: string;
  payload?: unknown;
}

function startServer(dataDir: string): {
  child: ChildProcess;
  heard: (name: string) => Promise<unknown>;
} {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      '@n8n-werk/host/raw-loader',
      '--input-type=module',
      '-e',
      ENTRY,
    ],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    },
  );

  const heard = (name: string) =>
    new Promise<unknown>(resolve => {
      child.on('message', (message: Push) => {
        if (message.name === name) resolve(message.payload);
      });
    });

  const config: ServerStart = {
    dataDir,
    homeDir: dataDir,
    appSkillsDir: join(dataDir, 'skills'),
    watchThread: '',
    app: {version: '0.0.0'},
    focused: false,
  };

  child.send({t: 'push', name: 'start', payload: config});

  return {child, heard};
}

test(
  'the server quits when its database dies, and another can take over',
  {timeout: 60_000},
  async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'boxy-server-'));
    const pidFile = join(dataDir, 'database', 'pg', 'postmaster.pid');
    const killDatabase = () =>
      process.kill(
        Number(readFileSync(pidFile, 'utf8').split('\n', 1)[0]),
        'SIGQUIT',
      );

    const first = startServer(dataDir);
    let second: ReturnType<typeof startServer> | undefined;

    try {
      await first.heard('ready');
      const exited = once(first.child, 'exit');
      const reason = first.heard('startError');
      killDatabase();

      assert.match(String(await reason), /The local database stopped/);
      assert.equal((await exited)[0], 1);
      assert.match(
        readFileSync(join(dataDir, 'server-error.log'), 'utf8'),
        /The local database stopped/,
      );

      second = startServer(dataDir);
      await second.heard('ready');

      // Told to stop, it stops its database itself, which is no death.
      const stopped = second.heard('startError').then(() => 'startError');
      second.child.send({t: 'call', id: 1, name: 'dispose', args: [1000]});
      const answered = new Promise(resolve => {
        second!.child.on('message', (m: {t: string}) => {
          if (m.t === 'reply') resolve('reply');
        });
      });

      assert.equal(await Promise.race([stopped, answered]), 'reply');
    } finally {
      first.child.kill();
      second?.child.kill();
      // Still there only when the test failed.
      if (existsSync(pidFile)) killDatabase();
      rmSync(dataDir, {recursive: true, force: true});
    }
  },
);
