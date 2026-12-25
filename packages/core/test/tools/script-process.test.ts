import assert from 'node:assert/strict';
import {type TestContext, describe, test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {LocalSandbox} from '@n8n-werk/sandbox';

import {
  type Script,
  ScriptProcess,
} from '../../src/execution/script-process.ts';
import {gone} from '../helpers.ts';

const sandbox = new LocalSandbox({root: import.meta.dirname});
const never = new AbortController().signal;

/** Gets a script out of its VM, to the process it runs in. */
const PROCESS = `setTimeout.constructor('return process')()`;

function setup(t: TestContext) {
  const scripts = new ScriptProcess();
  const ended = new AbortController();
  t.after(() => {
    ended.abort();
    scripts.dispose();
  });

  return {
    scripts,
    /** Runs a script that ends with the test at the latest. */
    run: (code: string, api: Script['api'] = {}, signal: AbortSignal = never) =>
      scripts.run(
        sandbox,
        {code, filename: 'test.js', api},
        AbortSignal.any([ended.signal, signal]),
      ),
  };
}

// Side by side: some wait for a stuck process to be noticed.
describe('ScriptProcess', {concurrency: true, timeout: 60_000}, () => {
  test('scripts share state, live, and one process', async t => {
    const {run} = setup(t);
    const first = await run(
      `state.rows = new Map([[1, 'one']]); return ${PROCESS}.pid;`,
    );

    const slow = run(
      `while (!state.go) await new Promise(r => setTimeout(r, 5)); return state.go;`,
    );

    assert.deepEqual(
      await run(
        `state.go = 'now'; return [state.rows.get(1), ${PROCESS}.pid];`,
      ),
      ['one', first],
    );

    assert.equal(await slow, 'now');
  });

  test('arguments and results cross as a script means them', async t => {
    const {run} = setup(t);
    const seen: unknown[][] = [];
    const api = {
      take: (...args: unknown[]) => void seen.push(args),
      give: async () => ({
        text: 'a\u2028b\n',
        list: [1, null],
        none: undefined,
      }),
      group: {fail: () => Promise.reject(new Error('refused here'))},
    };

    const result = await run(
      `await take(undefined, 1);
      await take(n => n + 1, {pattern: /a.b/gi});
      const circular = {}; circular.self = circular;
      return {
        given: await give(),
        failed: await group.fail().catch(err => err.message),
        circular: await take(circular).catch(err => err.constructor.name),
      };`,
      api,
    );

    assert.deepEqual(seen, [
      [undefined, 1],
      [{function: 'n => n + 1'}, {pattern: {source: 'a.b', flags: 'gi'}}],
    ]);

    assert.deepEqual(result, {
      given: {text: 'a\u2028b\n', list: [1, null]},
      failed: 'refused here',
      circular: 'TypeError',
    });

    await assert.rejects(run('return 1n;'), /BigInt/);
    await assert.rejects(run('throw state;'), /threw something/);
    await assert.rejects(
      run(
        'await group.fail().catch(err => { err.message = 7n; throw err; });',
        api,
      ),
      /^Error: 7$/,
    );

    await assert.rejects(run('return nothing;'), err => {
      assert.match((err as Error).stack ?? '', /test\.js:2:/);

      return /nothing is not defined/.test((err as Error).message);
    });
  });

  test('a stopped script does nothing more, and leaves state and other scripts alone', async t => {
    const {run} = setup(t);
    const stop = new AbortController();
    let calls = 0;
    const other = run(
      `await new Promise(r => { state.end = r; }); return 'ended';`,
    );

    const loop = run(
      `state.turns = 0;
      while (true) {
        state.turns++;
        if (state.turns <= 3) await call();
        await new Promise(r => setTimeout(r, 1));
      }`,
      {
        call: () => {
          // Once it only waits for its own timers.
          if (++calls === 3) setTimeout(() => stop.abort(), 20);
        },
      },
      stop.signal,
    );

    await assert.rejects(loop, /stopped/);
    const turns = await run('return state.turns;');
    // The loop would go round many times in this.
    await run('await new Promise(r => setTimeout(r, 100));');
    assert.equal(await run('return state.turns;'), turns);
    assert.equal(calls, 3);

    await run('state.end();');
    assert.equal(await other, 'ended');
  });

  test('a stopped script settles once the calls it made have', async t => {
    const {run} = setup(t);
    const stop = new AbortController();
    const order: string[] = [];

    const slow = async () => {
      setImmediate(() => stop.abort());
      await delay(20);
      order.push('call');
    };

    await run('await slow();', {slow}, stop.signal).catch(() =>
      order.push('script'),
    );

    assert.deepEqual(order, ['call', 'script']);
  });

  test('a script stuck in a loop is ended, with what shares its process, and the next one starts afresh', async t => {
    const {scripts, run} = setup(t);
    const pid = (await run(
      `state.kept = true; return ${PROCESS}.pid;`,
    )) as number;

    const other = assert.rejects(
      run('await new Promise(() => {});'),
      /without awaiting/,
    );

    await assert.rejects(
      run('await null; while (true);'),
      /The script process ended: a script ran for 10 seconds without awaiting anything/,
    );

    await other;
    await gone(pid);
    assert.match(scripts.takeLoss() ?? '', /without awaiting/);
    assert.equal(scripts.takeLoss(), undefined);
    assert.equal(await run('return state.kept;'), undefined);
  });

  test('a stuck script is ended even after it was stopped', async t => {
    const {run} = setup(t);
    const stop = new AbortController();
    let pid = 0;
    const stuck = run(
      `state.kept = true; await started(${PROCESS}.pid); while (true) await null;`,
      {
        started: (id: number) => {
          pid = id;
          setImmediate(() => stop.abort());
        },
      },
      stop.signal,
    );

    await assert.rejects(stuck, /stopped/);
    await gone(pid);
  });

  test('a script that never awaits is stopped without losing state', async t => {
    const {scripts, run} = setup(t);
    await run('state.kept = true;');
    await assert.rejects(run('while (true);'), /timed out after 5000ms/);
    assert.equal(await run('return state.kept;'), true);
    assert.equal(scripts.takeLoss(), undefined);
  });

  test('what a script leaves unhandled ends nothing', async t => {
    const {run} = setup(t);
    assert.equal(
      await run(
        `state.kept = true;
        Promise.reject(new Error('left behind'));
        setTimeout(() => { throw new Error('thrown late'); });
        fail();
        await new Promise(r => setTimeout(r, 20));
        return state.kept;`,
        {fail: () => Promise.reject(new Error('not awaited'))},
      ),
      true,
    );
  });

  test('a script that ends its process fails, and says how', async t => {
    const {run} = setup(t);
    await assert.rejects(
      run(`${PROCESS}.exit(7);`),
      /^Error: The script process ended: it exited \(7\)\.$/,
    );

    assert.equal(await run('return 1;'), 1);
  });

  test('messages a script forges reach only its own helpers', async t => {
    const {run} = setup(t);
    const forge = (...messages: unknown[]) => `
      const fs = ${PROCESS}.getBuiltinModule('node:fs');
      for (const m of ${JSON.stringify(messages)}) fs.writeSync(1, JSON.stringify(m) + '\\n');
      await new Promise(r => setTimeout(r, 50));
      return 'unharmed';`;

    let calls = 0;
    const api = {ok: () => ++calls, group: {member: () => ++calls}};
    const names = ['constructor', '__proto__', 'group', 'group.constructor', 7];
    assert.equal(
      await run(
        forge(
          null,
          1,
          'text',
          [],
          {run: 99, call: 1, name: 'ok', args: []},
          {run: '__proto__', done: true},
          ...names.map((name, call) => ({
            run: 1,
            call: 100 + call,
            name,
            args: {},
          })),
          {run: 1, call: {}, name: 'ok', args: 'none'},
        ),
        api,
      ),
      'unharmed',
    );

    assert.equal(calls, 1);

    // An error whose parts can't be turned into text.
    const odd = {toString: 1, valueOf: 1};
    await assert.rejects(
      run(forge({run: 2, done: true, error: {message: odd, stack: odd}})),
    );

    await assert.rejects(
      run(
        `${PROCESS}.getBuiltinModule('node:fs').writeSync(1, 'junk\\n'); await new Promise(() => {});`,
      ),
      /something other than JSON/,
    );
  });

  test('a process with nothing in state ends by itself', async t => {
    const {scripts, run} = setup(t);
    await gone((await run(`return ${PROCESS}.pid;`)) as number);
    assert.equal(scripts.takeLoss(), undefined);
    assert.equal(await run('return 1;'), 1);
  });

  test('stopping ends the process and the scripts still in it, and another one can start', async t => {
    const {scripts, run} = setup(t);
    const pid = (await run(
      `state.kept = true; return ${PROCESS}.pid;`,
    )) as number;

    assert.equal(scripts.running, false);
    const last = assert.rejects(
      run('await new Promise(() => {});'),
      /it was stopped/,
    );

    assert.equal(scripts.running, true);
    scripts.stop();
    assert.equal(scripts.running, false);
    await last;
    await gone(pid);
    assert.match(scripts.takeLoss() ?? '', /it was stopped/);

    // With no process there was nothing to lose.
    scripts.stop();
    assert.equal(scripts.takeLoss(), undefined);
    assert.equal(await run('return state.kept;'), undefined);
  });

  test('disposing ends the process for good', async t => {
    const {scripts, run} = setup(t);
    const pid = (await run(
      `state.kept = true; return ${PROCESS}.pid;`,
    )) as number;

    scripts.dispose();
    await gone(pid);
    await assert.rejects(run('return 1;'), /ended here/);
  });

  test('a script stopped before it starts never runs', async t => {
    const {run} = setup(t);
    let calls = 0;
    await assert.rejects(
      run('await call();', {call: () => calls++}, AbortSignal.abort()),
      {name: 'AbortError'},
    );

    assert.equal(calls, 0);
  });
});
