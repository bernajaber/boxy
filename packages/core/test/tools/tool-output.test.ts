import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {MockLanguageModelV4} from 'ai/test';

import {builtinTools} from '../../src/control/capabilities/tools/registry.ts';
import {Session} from '../../src/control/loop/session.ts';
import {REVIEW_PROFILE} from '../../src/control/review-profile.ts';
import {Jobs} from '../../src/execution/jobs.ts';
import {
  INLINE_CHARS,
  isLexicalToolOutput,
  isToolOutput,
  LEGACY_TOOL_OUTPUT_DIR,
  PREVIEW_CHARS,
  spillLargeOutput,
} from '../../src/execution/tool-output.ts';
import {callsStep, tempSandbox, textStep} from '../helpers.ts';

test('PREVIEW_CHARS is 36_000 and large spills preserve ~36k chars in both start and ends modes', async () => {
  assert.equal(PREVIEW_CHARS, 36_000);

  const big = 'x'.repeat(INLINE_CHARS + 20_000);
  const startSpill = await spillLargeOutput(big, {
    id: 'preview-start-test',
    preview: 'start',
  });

  const endsSpill = await spillLargeOutput(big, {
    id: 'preview-ends-test',
    preview: 'ends',
  });

  assert.ok(startSpill.length > 35_000 && startSpill.length < 37_500);
  assert.ok(endsSpill.length > 35_000 && endsSpill.length < 37_500);

  for (const text of [startSpill, endsSpill]) {
    const match = /saved at ([^\s:]+)/.exec(text);
    if (match) rmSync(match[1]!, {force: true});
  }
});

test("a command's long output is saved whole, beyond what the sandbox keeps, and the model sees its start and end", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-ws-'));
  const sandbox = new LocalSandbox({
    root: dir,
    isolation: 'none',
    maxOutputBytes: 10_000,
  });

  const script = "for (let i = 0; i < 20000; i++) console.log('line ' + i)";
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      step++;

      if (step === 1) {
        return callsStep([
          'run_command',
          {command: `node -e "${script}"`},
          'cmd',
        ]);
      }

      return textStep('done');
    },
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    onEvent: e => events.push(e),
  });

  try {
    await session.run('run the command');
    const finished = events.find(
      (e): e is Extract<CoreEvent, {type: 'tool.finished'}> =>
        e.type === 'tool.finished' && e.callId === 'cmd',
    );

    assert.ok(finished?.ok);
    const out = finished.output ?? '';
    assert.match(out, /^line 0\n/);
    assert.match(out, /line 19999\n+\[exit code 0\]$/);
    assert.match(out, /characters omitted/);
    const file = /saved at (\S+?): page/.exec(out)?.[1];
    assert.ok(file);
    const saved = readFileSync(file, 'utf8').split('\n');
    assert.equal(saved[0], 'line 0');
    assert.equal(saved[12_345], 'line 12345');
    assert.equal(saved[19_999], 'line 19999');
    rmSync(file, {force: true});
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Bubblewrap exposes only its own spills and background job logs, never the shared folder', async t => {
  const {dir} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const sandbox = new LocalSandbox({root: dir, isolation: 'bubblewrap'});
  const other = new LocalSandbox({root: dir, isolation: 'bubblewrap'});
  const files = sandbox.toolOutputFiles;
  assert.ok(files);
  const text = 'a'.repeat(INLINE_CHARS + 1);
  const output = await spillLargeOutput(text, {toolOutputFiles: files});
  const file = /saved at (.+?): page/.exec(output)?.[1];
  assert.ok(file);
  t.after(() => rmSync(file, {force: true}));
  assert.ok(await isToolOutput(file, files));
  assert.equal(await isToolOutput(file, other.toolOutputFiles), false);

  t.mock.method(sandbox, 'exec', async () => ({
    exitCode: 0,
    output: '',
    timedOut: false,
    truncated: false,
  }));

  const job = new Jobs().start(sandbox, {callId: 'job', command: 'true'});
  t.after(() => rmSync(job.logFile, {force: true}));
  job.detach();
  await job.done;
  assert.deepEqual([...files], [file, job.logFile]);
  assert.deepEqual(other.toolOutputFiles, new Set());
  assert.ok(await isToolOutput(job.logFile, files));
  assert.equal(await isToolOutput(job.logFile, other.toolOutputFiles), false);

  const rebuilt = new LocalSandbox({
    root: dir,
    isolation: 'bubblewrap',
    toolOutputFiles: files,
  });

  assert.ok(await isToolOutput(file, rebuilt.toolOutputFiles));
  assert.equal(await rebuilt.readAbsolute(file), text);
  assert.ok(await isToolOutput(job.logFile, rebuilt.toolOutputFiles));

  const granted = t.mock.method(other, 'allowFolder');
  const events: CoreEvent[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        callsStep(['read_file', {path: job.logFile}, 'read']),
        textStep('done'),
      ],
    }),
    sandbox: other,
    onEvent: e => events.push(e),
    policy: 'yolo',
    watchWorkspace: false,
  });

  await session.run('read the log');
  assert.ok(
    events.some(
      e => e.type === 'tool.finished' && e.callId === 'read' && !e.ok,
    ),
  );

  assert.equal(granted.mock.callCount(), 0);
});

test('parallel sessions use shared output limits and separate files for the same call id', async t => {
  const {sandbox, dir} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const lines = Array.from(
    {length: 150},
    (_, i) => `hit${i} ${'x'.repeat(280)}`,
  );

  const text = lines.join('\n');
  const matches = lines.map((line, i) => `sample:${i + 1}:${line}`).join('\n');
  writeFileSync(path.join(dir, 'sample'), text);

  async function review(...calls: Parameters<typeof callsStep>) {
    const results = new Map<string, string>();
    const session = new Session({
      model: new MockLanguageModelV4({
        doStream: [callsStep(...calls), textStep('done')],
      }),
      sandbox,
      policy: 'read-only',
      reviewProfile: REVIEW_PROFILE,
      onEvent(e) {
        if (e.type === 'tool.finished' && e.output) {
          results.set(e.callId, e.output);
          if (e.exitCode !== undefined)
            results.set(`exit:${e.callId}`, String(e.exitCode));
        }
      },
    });

    await session.run('inspect');

    return results;
  }

  const [shell, search] = await Promise.all([
    review(
      ['run_command', {command: 'head -n 130 sample'}, 'inline'],
      ['run_command', {command: 'cat sample && grep missing sample'}, 'large'],
    ),
    review(
      ['search', {path: 'sample', pattern: 'hit', max_results: 130}, 'inline'],
      ['search', {path: 'sample', pattern: 'hit', max_results: 150}, 'large'],
    ),
  ]);

  // Both results exceed the preview size but still fit inline.
  assert.ok(shell.get('inline')?.includes(lines.slice(0, 130).join('\n')));
  assert.ok(search.get('inline')?.endsWith(`sample:130:${lines[129]}`));

  assert.equal(shell.get('exit:inline'), '0');
  assert.equal(shell.get('exit:large'), '1');
  assert.equal(search.has('exit:large'), false);
  const cmd = shell.get('large') ?? '';
  const hits = search.get('large') ?? '';

  function savedPath(out: string) {
    const file = /saved at (.+?): page/.exec(out)?.[1];
    assert.ok(file, out.slice(-160));
    t.after(() => rmSync(file, {force: true}));
    assert.ok(out.length > PREVIEW_CHARS && out.length < INLINE_CHARS);

    return file;
  }

  const cmdFile = savedPath(cmd);
  const searchFile = savedPath(hits);
  assert.notEqual(cmdFile, searchFile);
  assert.match(cmd, /^hit0 .*characters omitted.*hit149 .*\[exit code 1\]$/s);
  assert.ok(hits.startsWith(matches.slice(0, PREVIEW_CHARS)));
  assert.equal(readFileSync(cmdFile, 'utf8'), `${text}\n\n[exit code 1]`);
  assert.equal(readFileSync(searchFile, 'utf8'), matches);
});

test('reviewProfile caps default read_file lines and search matches when script mode is off', async t => {
  const {sandbox, dir} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(path.join(dir, 'sample.txt'), 'hit\n'.repeat(201));

  const results = new Map<string, string>();
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        callsStep(
          ['read_file', {path: 'sample.txt'}, 'read'],
          [
            'search',
            {pattern: 'hit', path: 'sample.txt', context: 25},
            'search',
          ],
        ),
        textStep('done'),
      ],
    }),
    sandbox,
    policy: 'read-only',
    reviewProfile: REVIEW_PROFILE,
    onEvent(e) {
      if (e.type === 'tool.finished' && e.output)
        results.set(e.callId, e.output);
    },
  });

  await session.run('inspect');

  assert.match(
    results.get('read') ?? '',
    /1 more lines; continue with offset=201/,
  );

  assert.match(results.get('search') ?? '', /Clamped context from 25 to 20/);
  assert.match(
    results.get('search') ?? '',
    /Truncated at 30 matches.*raise max_results/,
  );

  assert.doesNotMatch(results.get('search') ?? '', /sample\.txt:31:hit/);
});

test('small outputs pass through whole, minifying inline JSON', async () => {
  assert.equal(await spillLargeOutput('short'), 'short');
  assert.equal(
    await spillLargeOutput('{\n  "a": 1,\n  "b": [2, 3]\n}'),
    '{"a":1,"b":[2,3]}',
  );
});

test('a large output is saved pretty-printed, and the model gets its start and where the rest is', async () => {
  const rows = Array.from({length: 2_000}, (_, i) => ({
    id: i,
    name: `row ${i}`,
    note: 'x'.repeat(20),
  }));

  const raw = JSON.stringify(rows);
  const output = await spillLargeOutput(raw, 'call/1');
  const file = /saved at (\S+?): page/.exec(output)?.[1];
  assert.ok(file, output.slice(-400));
  assert.ok(output.length < raw.length);
  assert.equal(path.basename(file), 'call_1.txt');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), rows);
  assert.ok(readFileSync(file, 'utf8').split('\n').length > 2_000);
  assert.ok(await isToolOutput(file));

  // read_file pages through it even though it's outside the workspace; other outside files stay off limits.
  const sandbox = new LocalSandbox({
    root: mkdtempSync(path.join(tmpdir(), 'loop-ws-')),
    isolation: 'none',
  });

  const ctx = {
    sandbox,
    policy: 'ask' as const,
    signal: AbortSignal.timeout(5_000),
    onOutput: () => {},
  };

  const read = await builtinTools.read_file!.run(
    {path: file, offset: 3, limit: 2},
    ctx,
  );

  assert.match(read.output, /^3\|\s+"id": 0,/);

  const other = path.join(
    mkdtempSync(path.join(tmpdir(), 'loop-other-')),
    'secret.txt',
  );

  writeFileSync(other, 'no');
  assert.equal(await isToolOutput(other), false);
  await assert.rejects(
    builtinTools.read_file!.run({path: other}, ctx),
    /outside the workspace/,
  );
});

test('long callIds (e.g. Gemini thought signatures) hash into bounded, collision-free filenames', async () => {
  const sharedPrefix = 'call_' + 'A'.repeat(600);
  const idA = sharedPrefix + '_sig_alpha_' + '1'.repeat(180);
  const idB = sharedPrefix + '_sig_beta_' + '2'.repeat(180);
  const payloadA = JSON.stringify({
    seed: 'A',
    data: 'a'.repeat(INLINE_CHARS + 5_000),
  });

  const payloadB = JSON.stringify({
    seed: 'B',
    data: 'b'.repeat(INLINE_CHARS + 5_000),
  });

  const [outA, outB] = await Promise.all([
    spillLargeOutput(payloadA, {id: idA}),
    spillLargeOutput(payloadB, {id: idB}),
  ]);

  const fileA = /saved at (\S+?): page/.exec(outA)?.[1];
  const fileB = /saved at (\S+?): page/.exec(outB)?.[1];
  assert.ok(
    fileA,
    'expected long callId A to spill to disk without ENAMETOOLONG',
  );

  assert.ok(
    fileB,
    'expected long callId B to spill to disk without ENAMETOOLONG',
  );

  assert.notEqual(fileA, fileB);
  assert.ok(path.basename(fileA).length <= 84);
  assert.ok(path.basename(fileB).length <= 84);
  assert.ok(await isToolOutput(fileA));
  assert.ok(await isToolOutput(fileB));
  assert.equal(JSON.parse(readFileSync(fileA, 'utf8')).seed, 'A');
  assert.equal(JSON.parse(readFileSync(fileB, 'utf8')).seed, 'B');

  rmSync(fileA, {force: true});
  rmSync(fileB, {force: true});
});

test('maxChars overrides the inline spilling threshold', async () => {
  const text = 'z'.repeat(25_000);
  assert.equal(await spillLargeOutput(text), text);

  const spilled = await spillLargeOutput(text, {
    id: 'custom-threshold',
    maxChars: 24_000,
  });

  const file = /saved at (\S+?): page/.exec(spilled)?.[1];
  assert.ok(file);
  assert.equal(readFileSync(file, 'utf8'), text);
  rmSync(file, {force: true});
});

test('isToolOutput and isLexicalToolOutput recognize legacy n8n-loop-tool-output files', async () => {
  mkdirSync(LEGACY_TOOL_OUTPUT_DIR, {recursive: true});
  const legacyFile = path.join(
    LEGACY_TOOL_OUTPUT_DIR,
    `legacy-compat-${Date.now()}.txt`,
  );

  writeFileSync(legacyFile, 'hello');

  try {
    assert.equal(isLexicalToolOutput(legacyFile), true);
    assert.equal(await isToolOutput(legacyFile), true);
  } finally {
    rmSync(legacyFile, {force: true});
  }
});

test('spillLargeOutput uses script-mode tool hints when scriptMode is true', async () => {
  const text = 'x'.repeat(25_000);
  const spilled = await spillLargeOutput(text, {
    id: 'script-mode-spill',
    maxChars: 24_000,
    scriptMode: true,
  });

  const file = /saved at (\S+?): page/.exec(spilled)?.[1];
  assert.ok(file);
  assert.ok(spilled.includes('fs.read(path, {offset, limit})'));
  assert.ok(spilled.includes('fs.search'));
  assert.ok(spilled.includes('via sh()'));
  assert.doesNotMatch(spilled, /read_file|run_command/);
  rmSync(file, {force: true});
});
