import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {LocalSandbox} from '../src/index.ts';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-exec-')));
after(() => rmSync(root, {recursive: true, force: true}));
const posix = {skip: process.platform === 'win32'};

/** Resolves once `pid` has ended and its parent has seen it. */
async function gone(pid: number): Promise<void> {
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }

    await delay(10);
  }
}

// The shell prints its pid and ends; what it left in the background keeps the output open.
const LEFTOVER = '(sleep 5; echo survived) & echo "shell=$$"';

for (const isolation of ['none', 'auto'] as const) {
  test(
    `an abort ends what a finished shell left running (isolation ${isolation})`,
    posix,
    async () => {
      const sandbox = new LocalSandbox({root, isolation});
      const ac = new AbortController();
      const result = await sandbox.exec(LEFTOVER, {
        signal: ac.signal,
        onChunk: chunk => {
          const shell = /shell=(\d+)/.exec(chunk)?.[1];
          if (shell) void gone(Number(shell)).then(() => ac.abort());
        },
      });

      assert.match(result.output, /shell=/);
      assert.doesNotMatch(result.output, /survived/);
    },
  );
}

test('a timeout ends what a finished shell left running', posix, async () => {
  const sandbox = new LocalSandbox({root, isolation: 'none'});
  const result = await sandbox.exec(LEFTOVER, {timeoutMs: 1500});

  assert.equal(result.timedOut, true);
  assert.match(result.output, /shell=/);
  assert.doesNotMatch(result.output, /survived/);
});

test(
  'a stop also ends what the shell was forking at that moment',
  posix,
  async () => {
    const sandbox = new LocalSandbox({root, isolation: 'none'});

    // A single stop hits the moment only now and then.
    for (let i = 0; i < 40; i++) {
      const ac = new AbortController();
      const {output} = await sandbox.exec(
        'echo go; while :; do (sleep 1; echo survived) & done',
        {signal: ac.signal, onChunk: () => ac.abort()},
      );

      assert.doesNotMatch(output, /survived/);
    }
  },
);

test("a command that can't start leaves no abort listener behind", async () => {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-gone-')));
  const sandbox = new LocalSandbox({root: cwd, isolation: 'none'});
  const ac = new AbortController();
  rmSync(cwd, {recursive: true});

  await assert.rejects(sandbox.exec('echo hi', {signal: ac.signal}), {
    code: 'ENOENT',
  });

  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

for (const [stream, command] of [
  ['stdout', 'cat euro.txt'],
  ['stderr', 'cat euro.txt >&2'],
] as const) {
  test(
    `characters split between two reads of ${stream} arrive whole`,
    posix,
    async () => {
      // Three bytes each, so no power-of-two read ends between two of them.
      const text = '€'.repeat(100_000);
      writeFileSync(path.join(root, 'euro.txt'), text);
      let streamed = '';
      const sandbox = new LocalSandbox({
        root,
        isolation: 'none',
        maxOutputBytes: 1_000_000,
      });

      const {output} = await sandbox.exec(command, {
        onChunk: chunk => (streamed += chunk),
      });

      assert.ok(streamed === text, 'the streamed output is damaged');
      assert.ok(output === text, 'the returned output is damaged');
    },
  );
}
