import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {test, type TestContext} from 'node:test';

import type {RunOptions} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {editFile} from '../../src/control/capabilities/tools/edit-file.ts';
import {listFiles} from '../../src/control/capabilities/tools/list-files.ts';
import {readFile} from '../../src/control/capabilities/tools/read-file.ts';
import {incompleteNote} from '../../src/control/capabilities/tools/ripgrep.ts';
import {runScriptTool} from '../../src/control/capabilities/tools/run-script.ts';
import {search} from '../../src/control/capabilities/tools/search.ts';
import {writeFile} from '../../src/control/capabilities/tools/write-file.ts';
import {Session} from '../../src/control/loop/session.ts';
import {withFileLock} from '../../src/execution/file-lock.ts';
import {scriptModeProvider} from '../../src/harness/script-mode.ts';
import {callsStep, tempSandbox, textStep} from '../helpers.ts';

function workspace(t: TestContext) {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  return {dir, sandbox};
}

type Script = string | {code: string; [option: string]: unknown};

/** Runs scripts one after another in a real session, as the model's calls, and returns what the model gets for each. */
async function runScripts(sandbox: LocalSandbox, ...scripts: Script[]) {
  const results: {ok: boolean; output: string}[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        ...scripts.map((script, i) =>
          callsStep([
            'run_script',
            {
              title: 'files',
              ...(typeof script === 'string' ? {code: script} : script),
            },
            `s${i}`,
          ]),
        ),
        textStep('done'),
      ],
    }),
    sandbox,
    policy: 'auto',
    watchWorkspace: false,
    loadTools: async () => scriptModeProvider(),
    onEvent: e => {
      if (e.type === 'tool.finished')
        results.push({ok: e.ok, output: e.output ?? ''});
    },
  });

  try {
    await session.run('go');
  } finally {
    session.dispose();
  }

  return results;
}

async function runScript(sandbox: LocalSandbox, script: Script) {
  const [res] = await runScripts(sandbox, script);
  assert.ok(res?.ok, res?.output);

  return JSON.parse(res.output);
}

const toolCtx = (
  sandbox: LocalSandbox,
  signal = new AbortController().signal,
) => ({
  sandbox,
  signal,
  onOutput: () => {},
});

const WORDS = Array.from({length: 10}, (_, i) => `word${i}`);

test('parallel edits of one file in a script all land', async t => {
  const {dir, sandbox} = workspace(t);
  const file = path.join(dir, 'a.txt');
  writeFileSync(file, WORDS.join('\n'));
  symlinkSync(file, path.join(dir, 'link.txt'));

  const {result} = await runScript(
    sandbox,
    `const done = await Promise.all(${JSON.stringify(WORDS)}.map((w, i) =>
      i % 2
        ? fs.edit('a.txt', w, w.toUpperCase())
        : fs.multiEdit('link.txt', [{old_string: w, new_string: w.toUpperCase()}])));
    return done.map(r => r.ok);`,
  );

  assert.deepEqual(
    result,
    WORDS.map(() => true),
  );

  assert.equal(readFileSync(file, 'utf8'), WORDS.join('\n').toUpperCase());
});

test('parallel edits of one file from two threads in the same folder all land', async t => {
  const {dir, sandbox} = workspace(t);
  const other = new LocalSandbox({root: dir, isolation: 'none'});
  writeFileSync(path.join(dir, 'a.txt'), WORDS.join('\n'));

  await Promise.all(
    WORDS.map((w, i) =>
      editFile.run(
        {path: 'a.txt', old_string: w, new_string: w.toUpperCase()},
        toolCtx(i % 2 ? sandbox : other),
      ),
    ),
  );

  assert.equal(
    readFileSync(path.join(dir, 'a.txt'), 'utf8'),
    WORDS.join('\n').toUpperCase(),
  );
});

test('an edit stopped while it waits for its file does nothing, and those behind it still wait', async t => {
  const {dir, sandbox} = workspace(t);
  const file = path.join(dir, 'a.txt');
  writeFileSync(file, 'text');
  const done: string[] = [];
  let release!: () => void;
  const {signal} = new AbortController();
  const holding = withFileLock(file, signal, async () => {
    await new Promise<void>(resolve => (release = resolve));
    done.push('holding');
  });

  const stop = new AbortController();
  const stopped = editFile.run(
    {path: 'a.txt', old_string: 'text', new_string: 'changed'},
    toolCtx(sandbox, stop.signal),
  );

  const next = withFileLock(file, signal, async () => {
    done.push('next');
  });

  stop.abort();
  await assert.rejects(stopped, {name: 'AbortError'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(done, []);
  release();
  await Promise.all([holding, next]);
  assert.deepEqual(done, ['holding', 'next']);
  assert.equal(readFileSync(file, 'utf8'), 'text');
});

test('an edit whose turn was stopped changes nothing, also when no other call holds its file', async t => {
  const {dir, sandbox} = workspace(t);
  const file = path.join(dir, 'a.txt');
  writeFileSync(file, 'text');
  await assert.rejects(
    async () =>
      editFile.run(
        {path: 'a.txt', old_string: 'text', new_string: 'changed'},
        toolCtx(sandbox, AbortSignal.abort()),
      ),
    {name: 'AbortError'},
  );

  assert.equal(readFileSync(file, 'utf8'), 'text');
});

test('a call stopped just as its turn comes does nothing', async t => {
  const {dir} = workspace(t);
  const file = path.join(dir, 'a.txt');
  let ran = 0;
  const work = async () => void ran++;

  const free = new AbortController();
  const first = withFileLock(file, free.signal, work);
  free.abort();
  await assert.rejects(first, {name: 'AbortError'});

  let release!: () => void;
  const {signal} = new AbortController();
  const holding = withFileLock(
    file,
    signal,
    () => new Promise<void>(resolve => (release = resolve)),
  );

  const waiting = new AbortController();
  const next = withFileLock(file, waiting.signal, work);
  await new Promise(resolve => setImmediate(resolve));
  release();
  await holding;
  waiting.abort();
  await assert.rejects(next, {name: 'AbortError'});
  assert.equal(ran, 0);
});

test('a script never reads a file that is half written', async t => {
  const {dir, sandbox} = workspace(t);
  const text = 'line of content\n'.repeat(50_000);
  writeFileSync(path.join(dir, 'big.txt'), text);

  const {result} = await runScript(
    sandbox,
    `const text = 'line of content\\n'.repeat(50_000);
    const lengths = new Set();
    for (let i = 0; i < 20; i++) {
      const [, ...reads] = await Promise.all([
        fs.write('big.txt', text),
        fs.read('big.txt'),
        fs.read('big.txt'),
      ]);
      for (const r of reads) lengths.add(r.length);
    }
    return [...lengths];`,
  );

  assert.deepEqual(result, [text.length]);
});

test('read_file never reads a file another thread has half written', async t => {
  const {dir, sandbox} = workspace(t);
  const other = new LocalSandbox({root: dir, isolation: 'none'});
  const content = 'line of content\n'.repeat(50_000);
  writeFileSync(path.join(dir, 'big.txt'), content);
  const seen = new Set<string>();

  for (let i = 0; i < 20; i++) {
    const [, read] = await Promise.all([
      writeFile.run({path: 'big.txt', content}, toolCtx(other)),
      readFile.run({path: 'big.txt', limit: 1}, toolCtx(sandbox)),
    ]);

    seen.add(read.summary);
  }

  assert.deepEqual([...seen], ['Read big.txt (lines 1-1 of 50000)']);
});

test('fs.list gives a script every file', async t => {
  const {dir, sandbox} = workspace(t);
  mkdirSync(path.join(dir, 'src'));
  for (let i = 0; i < 700; i++)
    writeFileSync(path.join(dir, 'src', `f${i}.txt`), '');

  const {result} = await runScript(
    sandbox,
    `return [(await fs.list('src')).length, (await fs.list()).length];`,
  );

  assert.deepEqual(result, [700, 700]);
});

test('the shown part of a long fs.list ends with how many files it leaves out', async t => {
  const {dir, sandbox} = workspace(t);
  const name = 'f'.repeat(50);
  for (let i = 100; i < 400; i++) writeFileSync(path.join(dir, name + i), '');

  // Every step shows part of its list, until the room for all of them is used up.
  const res = await runScriptTool().run(
    {
      title: 'list',
      code: 'for (let i = 0; i < 9; i++) await fs.list();',
    },
    {...toolCtx(sandbox), authorizeTool: async () => ({})},
  );

  const outputs = res.meta!.scriptSteps!.flatMap(step => step.output ?? []);
  assert.ok(outputs.length > 1);

  for (const output of outputs) {
    const lines = output.split('\n');
    const note = lines.pop();
    assert.ok(lines.length > 0, 'a count without any file reads as no files');
    assert.equal(note, `[${300 - lines.length} more files not shown]`);
  }
});

test('fs.list gives a script paths it can read', async t => {
  const {dir, sandbox} = workspace(t);
  mkdirSync(path.join(dir, 'app', 'app'), {recursive: true});
  writeFileSync(path.join(dir, 'app', 'app', 'settings.py'), 'inner');
  writeFileSync(path.join(dir, 'app', '[Showing off].md'), 'odd name');

  const {result} = await runScript(
    sandbox,
    `const read = async dir =>
      Promise.all((await fs.list(dir)).map(async f => [f, await fs.read(f)]));
    return {
      app: await read('app'),
      dotted: await read('./app/app/'),
      absolute: await read(${JSON.stringify(path.join(dir, 'app', 'app'))}),
    };`,
  );

  assert.deepEqual(result, {
    app: [
      ['app/[Showing off].md', 'odd name'],
      ['app/app/settings.py', 'inner'],
    ],
    dotted: [['app/app/settings.py', 'inner']],
    absolute: [[path.join(dir, 'app', 'app', 'settings.py'), 'inner']],
  });
});

test('fs.list paths work in a workspace of several folders', async t => {
  const a = workspace(t);
  const b = workspace(t);
  mkdirSync(path.join(a.dir, 'api'));
  writeFileSync(path.join(a.dir, 'api', 'x.txt'), 'x');
  writeFileSync(path.join(b.dir, 'y.txt'), 'y');
  const sandbox = new LocalSandbox({
    mounts: [
      {name: 'api', path: a.dir},
      {name: 'web', path: b.dir},
    ],
    isolation: 'none',
  });

  const {result} = await runScript(
    sandbox,
    `return [await fs.list(), await fs.list('api'), await fs.read('api/api/x.txt')];`,
  );

  assert.deepEqual(result, [
    ['api/api/x.txt', 'web/y.txt'],
    ['api/api/x.txt'],
    'x',
  ]);
});

const FAILED = `await fs.edit('a.txt', 'absent', 'x');`;

test('failed edits of a background script reach the model', async t => {
  const {dir, sandbox} = workspace(t);
  writeFileSync(path.join(dir, 'a.txt'), 'text');

  const [started, waited, checked] = await runScripts(
    sandbox,
    {
      background: true,
      code: `${FAILED} return 'all edited';`,
    },
    `const [{id}] = await bg.list(); return (await bg.wait(id, 10_000)).result;`,
    `const [{id}] = await bg.list(); await bg.wait(id); return (await bg.status(id)).status;`,
  );

  for (const [res, result] of [
    [waited, 'all edited'],
    [checked, 'completed'],
  ] as const) {
    const parsed = JSON.parse(res!.output);
    assert.equal(parsed.result, result);
    assert.equal(parsed.failedEdits?.length, 1);
    assert.equal(parsed.failedEdits[0].path, 'a.txt');
    assert.match(parsed.failedEdits[0].error, /not found/);
  }

  const {logFile} = JSON.parse(started!.output);
  t.after(() => rmSync(logFile, {force: true}));
  assert.equal(JSON.parse(readFileSync(logFile, 'utf8')).failedEdits.length, 1);
});

test('failed edits of a background script that is stopped reach the model', async t => {
  const {dir, sandbox} = workspace(t);
  writeFileSync(path.join(dir, 'a.txt'), 'text');

  const [started, stopped] = await runScripts(
    sandbox,
    {
      background: true,
      code: `${FAILED} state.failed = true; while (true) { await fs.read('a.txt'); await new Promise(r => setTimeout(r, 20)); }`,
    },
    `while (!state.failed) await new Promise(resolve => setTimeout(resolve, 1));
    const [{id}] = await bg.list();
    return (await bg.stop(id)).status;`,
  );

  t.after(() => rmSync(JSON.parse(started!.output).logFile, {force: true}));
  const parsed = JSON.parse(stopped!.output);
  assert.equal(parsed.result, 'stopped');
  assert.equal(parsed.failedEdits?.[0].path, 'a.txt');
});

test('failed edits reach the model when time runs out while a background script is being stopped', async t => {
  const {dir, sandbox} = workspace(t);
  writeFileSync(path.join(dir, 'a.txt'), 'text');
  // A read that hangs, as on a lost network drive: the script it belongs to can't be done stopping before it is.
  const read = sandbox.readFile.bind(sandbox);
  sandbox.readFile = file =>
    file === 'hangs.txt' ? new Promise(() => {}) : read(file);

  const [started, timedOut] = await runScripts(
    sandbox,
    {
      background: true,
      code: `${FAILED} state.failed = true; await fs.read('hangs.txt');`,
    },
    {
      timeout_ms: 1000,
      code: `while (!state.failed) await new Promise(resolve => setTimeout(resolve, 1));
      const [{id}] = await bg.list();
      await bg.stop(id);`,
    },
  );

  t.after(() => rmSync(JSON.parse(started!.output).logFile, {force: true}));
  const parsed = JSON.parse(timedOut!.output);
  assert.equal(parsed.timedOut, true);
  assert.equal(parsed.failedEdits?.[0].path, 'a.txt');
});

test('failed edits reach the model when a script throws while it waits for a background script', async t => {
  const {dir, sandbox} = workspace(t);
  writeFileSync(path.join(dir, 'a.txt'), 'text');

  const [started, threw] = await runScripts(
    sandbox,
    {
      background: true,
      code: `${FAILED} state.failed = true; await new Promise(r => { state.end = r; });`,
    },
    `while (!state.failed) await new Promise(resolve => setTimeout(resolve, 1));
    const [{id}] = await bg.list();
    await Promise.all([bg.wait(id), Promise.reject(new Error('boom'))]);`,
    `state.end(); return (await bg.wait((await bg.list())[0].id)).status;`,
  );

  t.after(() => rmSync(JSON.parse(started!.output).logFile, {force: true}));
  assert.match(threw!.output, /boom[^]*- a\.txt: .*old_string not found/);
});

test('failed edits of a script that times out or throws reach the model', async t => {
  const {dir, sandbox} = workspace(t);
  writeFileSync(path.join(dir, 'a.txt'), 'text');

  const [timedOut, threw] = await runScripts(
    sandbox,
    {timeout_ms: 1000, code: `${FAILED} await new Promise(() => {});`},
    `${FAILED} throw new Error('boom');`,
  );

  const parsed = JSON.parse(timedOut!.output);
  assert.equal(parsed.timedOut, true);
  assert.equal(parsed.failedEdits?.[0].path, 'a.txt');

  assert.equal(threw!.ok, false);
  assert.match(threw!.output, /boom[^]*- a\.txt: .*old_string not found/);
});

test('a file fs.batchEdit cannot edit at all is a failed edit', async t => {
  const {sandbox} = workspace(t);
  const {failedEdits} = await runScript(
    sandbox,
    `await fs.batchEdit([{path: 'missing.txt', edits: [{old_string: 'a', new_string: 'b'}]}]);
    return 'done';`,
  );

  assert.equal(failedEdits?.length, 1);
  assert.equal(failedEdits[0].path, 'missing.txt');
});

/** A workspace with a readable file and a folder the user can't read. */
function lockedWorkspace(t: TestContext) {
  const {dir, sandbox} = tempSandbox();
  const locked = path.join(dir, 'locked');
  writeFileSync(path.join(dir, 'a.txt'), 'needle\n');
  mkdirSync(locked);
  chmodSync(locked, 0);
  t.after(() => {
    chmodSync(locked, 0o700);
    rmSync(dir, {recursive: true, force: true});
  });

  return sandbox;
}

const noPermissions =
  process.platform === 'win32' || process.getuid?.() === 0
    ? 'needs file permissions that apply'
    : false;

test(
  'search and list_files keep their results next to a folder that cannot be read',
  {skip: noPermissions},
  async t => {
    const sandbox = lockedWorkspace(t);
    const ctx = toolCtx(sandbox);
    const note = String.raw`\[Results are incomplete\. Not covered: locked: Permission denied[^\n]*\]\n`;

    const found = await search.run({pattern: 'needle'}, ctx);
    assert.match(found.output, new RegExp(`^${note}\\./a\\.txt:1:needle$`));
    const none = await search.run({pattern: 'absent'}, ctx);
    assert.match(none.output, new RegExp(`^${note}\\(no matches\\)$`));
    const listed = await listFiles.run({}, ctx);
    assert.match(listed.output, new RegExp(`^${note}a\\.txt$`));
    const nothing = await listFiles.run({glob: '*.md'}, ctx);
    assert.match(nothing.output, new RegExp(`^${note}\\(no files\\)$`));
  },
);

test(
  'a folder that itself cannot be read is named',
  {skip: noPermissions},
  async t => {
    const {dir, sandbox} = workspace(t);
    const locked = path.join(dir, 'locked');
    mkdirSync(locked);
    // It can be entered but not listed.
    chmodSync(locked, 0o111);

    try {
      const {output} = await listFiles.run({path: 'locked'}, toolCtx(sandbox));
      assert.match(output, /Not covered: \.\/: Permission denied/);
    } finally {
      chmodSync(locked, 0o700);
    }
  },
);

test(
  'a script keeps its results next to a folder that cannot be read, and the logs name it',
  {skip: noPermissions},
  async t => {
    const sandbox = lockedWorkspace(t);
    const {result, logs} = await runScript(
      sandbox,
      `return [
      await fs.list(),
      await fs.search('needle'),
      await fs.search('needle', '.', {filesOnly: true}),
      await fs.search('absent'),
    ];`,
    );

    assert.deepEqual(result, [
      ['a.txt'],
      [{path: 'a.txt', line: 1, text: 'needle'}],
      ['a.txt'],
      [],
    ]);

    assert.equal(logs?.length, 2, 'one line for fs.list and one for fs.search');
    for (const line of logs) assert.match(line, /locked: Permission denied/);
  },
);

test(
  'what a folder of several leaves out is named by that folder',
  {skip: noPermissions},
  async t => {
    const locked = lockedWorkspace(t);
    const other = workspace(t);
    const sandbox = new LocalSandbox({
      mounts: [
        {name: 'api', path: locked.mounts[0]!.path},
        {name: 'web', path: other.dir},
      ],
      isolation: 'none',
    });

    const {logs} = await runScript(
      sandbox,
      `await fs.list(); await fs.search('needle');`,
    );

    assert.equal(logs?.length, 2);
    for (const line of logs) assert.match(line, /Not covered: api\/locked: /);
    const found = await search.run({pattern: 'needle'}, toolCtx(sandbox));
    assert.match(found.output, /Not covered: api\/locked: /);
  },
);

test('results next to any other problem ripgrep meets are kept, and the problem is named', async t => {
  const {dir, sandbox} = workspace(t);
  writeFileSync(path.join(dir, 'a.txt'), 'needle\n');
  // What ripgrep prints for a file deleted after it was found, too short a moment to hit on purpose.
  const vanished = Object.create(sandbox, {
    run: {
      value: async (...args: Parameters<LocalSandbox['run']>) => ({
        ...(await sandbox.run(...args)),
        exitCode: 2,
        stderr: 'rg: ./b.txt: No such file or directory (os error 2)\n',
      }),
    },
  }) as LocalSandbox;

  const found = await search.run({pattern: 'needle'}, toolCtx(vanished));
  assert.match(found.output, /Not covered: b\.txt: No such file[^]*needle$/);
});

test(
  'results are never passed off as complete when ripgrep does not say what went wrong',
  {skip: noPermissions},
  async t => {
    const sandbox = lockedWorkspace(t);
    // A user's ripgrep config can hold back its messages.
    const quiet = Object.create(sandbox, {
      run: {
        value: (file: string, args: string[], opts: RunOptions) =>
          sandbox.run(file, ['--no-messages', ...args], opts),
      },
    }) as LocalSandbox;

    const found = await search.run({pattern: 'needle'}, toolCtx(quiet));
    assert.match(found.output, /^\[Results are incomplete[^]*needle$/);
  },
);

test('the line about what is left out names ten paths and counts the rest', () => {
  const paths = Array.from({length: 12}, (_, i) => `p${i}`);
  assert.match(incompleteNote(paths), /: p0; .*; p9; and 2 more\]$/);
  assert.match(incompleteNote(paths.slice(0, 10)), /; p9\]$/);
});

/** The sandbox on a machine without ripgrep, where files are listed by walking the folders. */
const withoutRipgrep = (sandbox: LocalSandbox, readDir?: unknown) =>
  Object.create(sandbox, {
    run: {
      value: async () => {
        throw Object.assign(new Error('rg missing'), {code: 'ENOENT'});
      },
    },
    ...(readDir ? {readDir: {value: readDir}} : {}),
  }) as LocalSandbox;

test(
  'without ripgrep, a listing says which folder cannot be read',
  {skip: noPermissions},
  async t => {
    const sandbox = withoutRipgrep(lockedWorkspace(t));
    const listed = await listFiles.run({}, toolCtx(sandbox));
    assert.equal(
      listed.output,
      '[Results are incomplete. Not covered: locked: EACCES]\na.txt',
    );
  },
);

test('without ripgrep, a listing that stops at its cap says so', async t => {
  const {sandbox} = workspace(t);
  const listing = (count: number) =>
    withoutRipgrep(sandbox, async () =>
      Array.from({length: count}, (_, i) => ({name: `f${i}`, dir: false})),
    );

  const full = await runScript(
    listing(50_000),
    'return (await fs.list()).length;',
  );

  assert.deepEqual([full.result, full.logs], [50_000, undefined]);

  const cut = await runScript(
    listing(50_001),
    'return (await fs.list()).length;',
  );

  assert.equal(cut.result, 50_000);
  assert.match(cut.logs[0], /only the first 50000 files/);
});

test('search and list_files still report a request ripgrep cannot run', async t => {
  const {dir, sandbox} = workspace(t);
  writeFileSync(path.join(dir, 'a.txt'), 'needle\n');
  const ctx = toolCtx(sandbox);

  const regex = await search.run({pattern: '('}, ctx);
  assert.match(regex.output, /^Error: .*regex parse error/);
  const missing = await search.run({pattern: 'needle', path: 'nope'}, ctx);
  assert.match(missing.output, /^Error: .*nope/);
  await assert.rejects(
    async () => listFiles.run({glob: '{'}, ctx),
    /error parsing glob/,
  );

  const [res] = await runScripts(sandbox, `return await fs.search('(');`);
  assert.equal(res!.ok, false);
  assert.match(res!.output, /regex parse error/);
});
