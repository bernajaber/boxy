import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

/** Rejects a promise nobody waits for, once `boxy` has started: it listens for Ctrl-C by then. */
const STRAY = `const started = setInterval(() => {
  if (!process.listenerCount('SIGINT')) return;
  clearInterval(started);
  Promise.reject(new Error('stray'));
}, 5);`;

test('a stray error in the background is reported and does not end the session', async t => {
  const home = mkdtempSync(join(tmpdir(), 'loop-cli-stray-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));

  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--import',
      import.meta.resolve('@n8n-werk/host/raw-loader'),
      '--import',
      `data:text/javascript,${encodeURIComponent(STRAY)}`,
      fileURLToPath(new URL('../src/index.ts', import.meta.url)),
    ],
    {
      env: {...process.env, HOME: home, N8N_LOOP_HOME: join(home, 'data')},
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  );

  t.after(() => child.kill());
  const ended = once(child, 'close');
  let said = '';

  // It waits for a prompt on stdin meanwhile, and gets none.
  for await (const chunk of child.stderr.setEncoding('utf8')) {
    said += chunk;
    if (said.includes('stray')) child.stdin.end();
  }

  const [code] = await ended;
  assert.match(said, /Unhandled rejection: Error: stray/);
  assert.match(said, /No prompt provided/);
  assert.equal(code, 2);
});
