import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {ApprovalPolicy} from '@n8n-werk/protocol';
import type {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {mergeProviders} from '../../src/control/capabilities/providers.ts';
import {runScriptTool} from '../../src/control/capabilities/tools/run-script.ts';
import {Session} from '../../src/control/loop/session.ts';
import {scriptModeProvider} from '../../src/harness/script-mode.ts';
import {callsStep, gone, tempSandbox, textStep} from '../helpers.ts';

/** A script that leaves its VM through the constructor of a function it was given, and says how far it got. */
const escape = (outside: string) => `
  const proc = setTimeout.constructor('return process')();
  const node = name => proc.getBuiltinModule('node:' + name);
  const attempt = f => { try { return f(); } catch { return 'refused'; } };
  return {
    pid: proc.pid,
    env: proc.env.SCRIPT_TEST_SECRET ?? 'refused',
    read: attempt(() => node('fs').readFileSync(${JSON.stringify(path.join(outside, 'private.txt'))}, 'utf8')),
    write: attempt(() => { node('fs').writeFileSync(${JSON.stringify(path.join(outside, 'written.txt'))}, 'x'); return 'written'; }),
    command: attempt(() => node('child_process').execFileSync('/bin/echo', ['ran'], {encoding: 'utf8'})),
  };
`;

for (const policy of ['read-only', 'ask', 'auto'] as ApprovalPolicy[]) {
  test(`a script that leaves its VM reaches nothing of the host under ${policy}`, async t => {
    const {dir, sandbox} = tempSandbox();
    const outside = mkdtempSync(path.join(tmpdir(), 'loop-outside-'));
    writeFileSync(path.join(outside, 'private.txt'), 'private');
    process.env.SCRIPT_TEST_SECRET = 'secret';
    t.after(() => {
      delete process.env.SCRIPT_TEST_SECRET;
      for (const d of [dir, outside]) rmSync(d, {recursive: true, force: true});
    });

    let output = '';
    const session = new Session({
      model: new MockLanguageModelV4({
        doStream: [
          callsStep([
            'run_script',
            {title: 'Escape', code: escape(outside)},
            'c1',
          ]),
          textStep('done'),
        ],
      }),
      sandbox,
      policy,
      watchWorkspace: false,
      loadTools: async () => scriptModeProvider(),
      onEvent: e => {
        if (e.type === 'tool.finished' && e.callId === 'c1')
          output = e.output ?? '';
      },
    });

    t.after(() => session.dispose());
    await session.run('go');

    const {pid, ...reached} = JSON.parse(output).result;
    assert.notEqual(pid, process.pid);
    assert.equal(existsSync(path.join(outside, 'written.txt')), false);
    assert.deepEqual(reached, {
      env: 'refused',
      read: 'refused',
      write: 'refused',
      command: 'refused',
    });
  });
}

const ctx = (sandbox: LocalSandbox) => ({
  sandbox,
  signal: new AbortController().signal,
  onOutput: () => {},
  authorizeTool: async () => ({}),
});

test('a script that loops after an await ends at its timeout, and the agent is told what went with it', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const tool = runScriptTool();

  const run = async (code: string, more = {}) => {
    const res = await tool.run({title: 'Loop', code, ...more}, ctx(sandbox));

    return JSON.parse(res.output);
  };

  const {scriptId} = await run(
    'state.kept = true; await new Promise(() => {});',
    {
      background: true,
    },
  );

  const looped = await run('await fs.list(); while (true);', {
    timeout_ms: 1000,
  });

  assert.equal(looped.timedOut, true);

  // The process is still stuck, so this one waits in it until it's ended.
  const failed = await tool.run(
    {title: 'Next', code: 'return state.kept;'},
    ctx(sandbox),
  );

  assert.equal(failed.ok, false);
  assert.match(failed.output, /ran for 10 seconds without awaiting anything/);

  const {result, logs} = await run(
    `return [state.kept, (await bg.status(${JSON.stringify(scriptId)})).status];`,
  );

  assert.deepEqual(result, [null, 'failed']);
  assert.match(logs[0], /^`state` is empty again: a script ran for 10 seconds/);
  assert.equal((await run('return 1;')).logs, undefined);
});

test(
  'a session ends its script process when its tools are reloaded and when it is disposed of',
  {timeout: 30_000},
  async t => {
    const {dir, sandbox} = tempSandbox();
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const keep = (id: string) =>
      callsStep([
        'run_script',
        {
          title: 'Keep',
          code: `state.kept = true; return setTimeout.constructor('return process')().pid;`,
        },
        id,
      ]);

    const pids: number[] = [];
    const session = new Session({
      model: new MockLanguageModelV4({
        doStream: [keep('c1'), textStep('done'), keep('c2'), textStep('done')],
      }),
      sandbox,
      watchWorkspace: false,
      loadTools: async () => mergeProviders(scriptModeProvider(), {tools: {}}),
      onEvent: e => {
        if (e.type === 'tool.finished')
          pids.push(JSON.parse(e.output ?? '').result);
      },
    });

    await session.run('one');
    assert.ok(process.kill(pids[0]!, 0));
    session.reloadTools();
    await session.run('two');
    await gone(pids[0]!);
    assert.ok(process.kill(pids[1]!, 0));
    session.dispose();
    await gone(pids[1]!);
  },
);
