import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import type {
  CoreEvent,
  MemoryEntry,
  MemoryScope,
  MemoryStore,
} from '@n8n-werk/protocol';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {mergeProviders} from '../../src/control/capabilities/providers.ts';
import {
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {runScriptTool} from '../../src/control/capabilities/tools/run-script.ts';
import {
  isMissingPathError,
  sliceLineRanges,
} from '../../src/control/capabilities/tools/script/fs-helpers.ts';
import {
  INLINE_OUTPUT_BUDGET,
  formatBudgetedScriptOutput,
} from '../../src/control/capabilities/tools/script/output.ts';
import {parseCommandFooter} from '../../src/control/capabilities/tools/script/shell-helpers.ts';
import type {ToolNamespace} from '../../src/control/capabilities/tools/tool-catalog.ts';
import {Session} from '../../src/control/loop/session.ts';
import {harnessTools} from '../../src/harness/tools.ts';
import {memoryTools} from '../../src/index.ts';
import {
  momentsOf,
  preActionSubject,
} from '../../src/intelligence/memory/recall.ts';
import {callsStep, tempSandbox, textStep} from '../helpers.ts';

const USER_SCOPE: MemoryScope = {kind: 'user'};
const REPO_SCOPE: MemoryScope = {kind: 'repo', remote: 'github.com/acme/test'};

function makeMemoryEntry(
  id: string,
  text: string,
  when: MemoryEntry['when'],
): MemoryEntry {
  return {
    id,
    text,
    topic: 'workflow',
    scope: USER_SCOPE,
    when,
    source: 'thread:e2e',
    origin: 'agent',
    confidence: 'observed',
    status: 'active',
    createdAt: Date.UTC(2026, 10, 1),
    updatedAt: Date.UTC(2026, 10, 1),
    version: 1,
  };
}

async function runScriptTurn(opts: {
  dir: string;
  sandbox: ReturnType<typeof tempSandbox>['sandbox'];
  scripts: Array<{
    id: string;
    title: string;
    code: string;
    files?: Array<{path: string; content: string}>;
  }>;
  memoryEntries?: MemoryEntry[];
  namespaces?: ToolNamespace[];
  prompt?: string;
}) {
  const memoryProvider = opts.memoryEntries?.length
    ? memoryTools({
        store: {
          find: async ({scopes}: {scopes: MemoryScope[]}) =>
            opts.memoryEntries!.filter(e =>
              scopes.some(s => s.kind === e.scope.kind),
            ),
          scopes: async () => [],
          watch: () => () => {},
        } as unknown as MemoryStore,
        threadId: 'e2e-thread',
        project: REPO_SCOPE,
        strength: () => ({}),
      })
    : undefined;

  const events: CoreEvent[] = [];
  const outputs = new Map<string, {ok: boolean; output: string}>();

  const model = new MockLanguageModelV4({
    doStream: [
      ...opts.scripts.map(s =>
        callsStep([
          'run_script',
          {
            title: s.title,
            code: s.code,
            ...(s.files ? {files: s.files} : {}),
          },
          s.id,
        ]),
      ),
      textStep('done'),
    ],
  });

  const session = new Session({
    model,
    sandbox: opts.sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    onEvent: ev => {
      events.push(ev);

      if (ev.type === 'tool.finished') {
        outputs.set(ev.callId, {
          ok: ev.ok,
          output: String(ev.output ?? ''),
        });
      }
    },
    loadTools: async () => {
      const base = await harnessTools({
        skills: {projectDirs: [opts.dir], home: opts.dir, appDir: opts.dir},
        services: opts.namespaces?.length
          ? {
              provider: {tools: {}, deferred: opts.namespaces},
              namespaces: opts.namespaces,
            }
          : undefined,
      });

      return memoryProvider ? mergeProviders(base, await memoryProvider) : base;
    },
  });

  await session.handle({
    type: 'session.message',
    text: opts.prompt ?? 'run script',
  });

  await session.settled();

  return {session, events, outputs};
}

// ---------------------------------------------------------------------------
// 1. sh().output cleanliness (Finding #1: 12+ JSON.parse SyntaxErrors)
// ---------------------------------------------------------------------------
test('E2E #1: sh().output is clean stdout/stderr without DETACH_HINT or [exit code N] polluting JSON.parse', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  writeFileSync(
    path.join(dir, 'emit.mjs'),
    [
      'const mode = process.argv[2];',
      'if (mode === "warn") {',
      '  process.stdout.write(JSON.stringify({status: "warn", count: 7}));',
      '  process.exit(2);',
      '}',
      'process.stdout.write(JSON.stringify({status: "ok", token: "clean_json"}));',
    ].join('\n'),
  );

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    scripts: [
      {
        id: 'sh_clean',
        title: 'Parse JSON from detached and non-zero sh() commands',
        code: `
          const r1 = await sh("nohup node emit.mjs 2>/dev/null");
          const r2 = await sh("node emit.mjs warn");
          return {
            p1: JSON.parse(r1.output),
            p2: JSON.parse(r2.output),
            r2Exit: r2.exitCode,
          };
        `,
      },
    ],
  });

  const res = outputs.get('sh_clean');
  assert.ok(res?.ok, `expected clean JSON.parse, got: ${res?.output}`);
  const parsed = JSON.parse(res!.output);
  assert.deepEqual(parsed.result, {
    p1: {status: 'ok', token: 'clean_json'},
    p2: {status: 'warn', count: 7},
    r2Exit: 2,
  });
});

// ---------------------------------------------------------------------------
// 2. Advisory vs destructive memory-rule pauses (Finding #2: 96 wasted pauses)
// ---------------------------------------------------------------------------
test('E2E #2: advisory ui-edit memory rule does not hard-pause run_script pre-execution, while commit rule still pauses', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  mkdirSync(path.join(dir, 'src'), {recursive: true});
  writeFileSync(
    path.join(dir, 'src/Button.tsx'),
    'export const Button = () => <button>Old</button>;\n',
  );

  const uiRule = makeMemoryEntry(
    'm_ui',
    'Verify UI changes with a screenshot before reporting them done.',
    ['ui-edit'],
  );

  const commitRule = makeMemoryEntry(
    'm_commit',
    'Leave edits uncommitted until asked.',
    ['commit'],
  );

  const gitCommitCmd = ['git', 'commit', '-m', 'test'].join(' ');

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    memoryEntries: [uiRule, commitRule],
    scripts: [
      {
        id: 'edit_ui',
        title: 'Edit Button.tsx',
        code: `return await fs.edit("src/Button.tsx", "Old", "New");`,
      },
      {
        id: 'write_with_git_text',
        title: 'Write test file mentioning sh git command in a string',
        code: `return await fs.write("src/note.ts", 'await sh("git commit -m hi")');`,
      },
      {
        id: 'do_commit',
        title: 'Stage and save changes',
        code: `return await sh("${gitCommitCmd}");`,
      },
    ],
  });

  const uiRes = outputs.get('edit_ui');
  assert.ok(
    uiRes?.ok && !/Action paused before execution/.test(uiRes.output),
    `advisory ui-edit should NOT pre-pause run_script, got: ${uiRes?.output}`,
  );

  assert.equal(
    readFileSync(path.join(dir, 'src/Button.tsx'), 'utf8'),
    'export const Button = () => <button>New</button>;\n',
  );

  const writeRes = outputs.get('write_with_git_text');
  assert.ok(
    writeRes?.ok && !/Action paused before execution/.test(writeRes.output),
    `fs.write containing "git commit" in a string should NOT pre-pause, got: ${writeRes?.output}`,
  );

  const commitRes = outputs.get('do_commit');
  assert.match(
    commitRes?.output ?? '',
    /Action paused before execution/,
    'commit memory rule should still hard-pause before destructive action',
  );
});

// ---------------------------------------------------------------------------
// 3. VM sandbox Node globals (Finding #7: Buffer/URL ReferenceErrors)
// ---------------------------------------------------------------------------
test('E2E #3: run_script VM exposes Buffer, URL, URLSearchParams, TextEncoder, and TextDecoder', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    scripts: [
      {
        id: 'vm_globals',
        title: 'Use Buffer, URL, URLSearchParams, TextEncoder, TextDecoder',
        code: `
          const encoded = Buffer.from("https://example.com/hook?a=1&b=two", "utf8").toString("base64");
          const decoded = Buffer.from(encoded, "base64").toString("utf8");
          const u = new URL(decoded);
          const bytes = new TextEncoder().encode(u.searchParams.get("b"));
          const roundtrip = new TextDecoder().decode(bytes);
          return {host: u.host, a: u.searchParams.get("a"), roundtrip};
        `,
      },
    ],
  });

  const res = outputs.get('vm_globals');
  assert.ok(res?.ok, `expected VM globals to work, got: ${res?.output}`);
  assert.deepEqual(JSON.parse(res!.output).result, {
    host: 'example.com',
    a: '1',
    roundtrip: 'two',
  });
});

// ---------------------------------------------------------------------------
// 4. Optional fs.read / fs.list (Finding #7: ENOENT aborting Promise.all)
// ---------------------------------------------------------------------------
test('E2E #4: fs.read and fs.list with {optional: true} return null instead of throwing ENOENT', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  writeFileSync(path.join(dir, 'present.json'), '{"ok":true}');

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    scripts: [
      {
        id: 'opt_reads',
        title: 'Read existing and missing files with optional: true',
        code: `
          const [present, missing, missingDir] = await Promise.all([
            fs.read("present.json", {optional: true}),
            fs.read("does-not-exist.json", {optional: true}),
            fs.list("no-such-dir", undefined, {optional: true}),
          ]);
          return {present: JSON.parse(present), missing, missingDir};
        `,
      },
    ],
  });

  const res = outputs.get('opt_reads');
  assert.ok(res?.ok, `expected optional reads to succeed, got: ${res?.output}`);
  assert.deepEqual(JSON.parse(res!.output).result, {
    present: {ok: true},
    missing: null,
    missingDir: null,
  });
});

// ---------------------------------------------------------------------------
// 5. fs.search contextLines + regex error hint (Findings #3, #6, #7)
// ---------------------------------------------------------------------------
test('E2E #5: fs.search supports contextLines and suggests literal:true on invalid regex', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  mkdirSync(path.join(dir, 'src'), {recursive: true});
  writeFileSync(
    path.join(dir, 'src/telemetry.ts'),
    [
      'export function run() {',
      '  dispatchEvent(',
      '    "sync.done",',
      '    {metricKey: "rows_42"},',
      '  );',
      '}',
    ].join('\n'),
  );

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    scripts: [
      {
        id: 'ctx_search',
        title: 'Search with contextLines',
        code: `
          const hits = await fs.search("dispatchEvent", "src", {contextLines: 2});
          let regexErr = "";
          try {
            await fs.search("new Bots(", "src");
          } catch (e) {
            regexErr = String(e.message || e);
          }
          return {hits, regexErr};
        `,
      },
    ],
  });

  const res = outputs.get('ctx_search');
  assert.ok(
    res?.ok,
    `expected contextLines search to work, got: ${res?.output}`,
  );

  const {hits, regexErr} = JSON.parse(res!.output).result;
  assert.equal(hits.length, 1);
  assert.ok(
    typeof hits[0].context === 'string' && hits[0].context.includes('rows_42'),
    `expected compact context string containing rows_42, got: ${JSON.stringify(hits[0])}`,
  );

  assert.match(regexErr, /literal:\s*true/i);
});

// ---------------------------------------------------------------------------
// 6. fs.readRanges for surgical reads of large files (Findings #3 & #4)
// ---------------------------------------------------------------------------
test('E2E #6: fs.readRanges returns targeted line slices of a large file without dumping it', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  const lines = Array.from({length: 1000}, (_, i) => `line_${i + 1}`);
  lines[49] = 'const TARGET_A = 111;';
  lines[799] = 'const TARGET_B = 999;';
  writeFileSync(path.join(dir, 'big.ts'), lines.join('\n') + '\n');

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    scripts: [
      {
        id: 'read_ranges',
        title: 'Read two distant ranges from big.ts',
        code: `return await fs.readRanges("big.ts", [[49, 51], [799, 801]]);`,
      },
    ],
  });

  const res = outputs.get('read_ranges');
  assert.ok(res?.ok, `expected fs.readRanges to work, got: ${res?.output}`);
  const ranges = JSON.parse(res!.output).result;
  assert.equal(ranges.length, 2);
  assert.match(ranges[0].text, /TARGET_A = 111/);
  assert.match(ranges[1].text, /TARGET_B = 999/);
  assert.ok(res!.output.length < 1000, 'output should stay tiny');
});

// ---------------------------------------------------------------------------
// 7. Raw file writes via run_script files param (Finding #5: template-literal SyntaxErrors)
// ---------------------------------------------------------------------------
test('E2E #7: run_script supports raw files map to avoid template-literal escaping SyntaxErrors', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  const tsxBody = [
    'export function Snippet({id}: {id: string}) {',
    '  const cmd = `werk logs --id ${id}`;',
    '  const help = "Run `" + cmd + "` in terminal";',
    '  return <code>{help}</code>;',
    '}',
  ].join('\n');

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    scripts: [
      {
        id: 'raw_files',
        title: 'Write TSX with backticks via files map',
        files: [{path: 'src/Snippet.tsx', content: tsxBody}],
        code: `
          const written = await fs.read("src/Snippet.tsx");
          return {len: written.length, hasCmd: written.includes("werk logs --id")};
        `,
      },
    ],
  });

  const res = outputs.get('raw_files');
  assert.ok(
    res?.ok,
    `expected files map write to succeed, got: ${res?.output}`,
  );

  assert.equal(
    readFileSync(path.join(dir, 'src/Snippet.tsx'), 'utf8'),
    tsxBody,
  );
});

// ---------------------------------------------------------------------------
// 8. fs.edit mismatch nearest-match context (Finding #8: 51 failedEdits)
// ---------------------------------------------------------------------------
test('E2E #8: fs.edit mismatch returns nearest matching lines so recovery needs no extra read', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  writeFileSync(
    path.join(dir, 'quota.ts'),
    [
      'export function makeQuota(id: string) {',
      '\treturn {',
      '\t\tid,',
      '\t\tlimit: 50,',
      '\t};',
      '}',
    ].join('\n'),
  );

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    scripts: [
      {
        id: 'edit_miss',
        title: 'Attempt edit with wrong spaces instead of tabs',
        code: `
          return await fs.edit(
            "quota.ts",
            "  return {\\n    id,\\n    limit: 50,\\n  };",
            "  return {\\n    id,\\n    limit: 120,\\n  };",
          );
        `,
      },
    ],
  });

  const res = outputs.get('edit_miss');
  assert.ok(res?.ok);
  const parsed = JSON.parse(res!.output);
  assert.equal(parsed.result.ok, false);
  assert.match(
    String(parsed.result.error ?? ''),
    /limit: 50/,
    `expected mismatch error to include nearest matching snippet, got: ${parsed.result.error}`,
  );
});

// ---------------------------------------------------------------------------
// 9. Existing invariants: multi-turn state reuse & partial batchEdit reporting
// ---------------------------------------------------------------------------
test('E2E #9: persistent state survives across turns and fs.batchEdit reports partial failures cleanly', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(path.join(dir, 'b.ts'), 'export const b = 2;\n');

  let mcpCalls = 0;
  const ns: ToolNamespace = {
    name: 'demo',
    summary: 'Demo',
    tools: {
      list: toolFromDef({
        description: 'List rows',
        readOnly: true,
        schema: z.object({}),
        async run() {
          mcpCalls++;

          return ok(JSON.stringify({rows: [10, 20, 30]}), 'listed');
        },
      }),
    },
  };

  const {outputs} = await runScriptTurn({
    dir,
    sandbox,
    namespaces: [ns],
    scripts: [
      {
        id: 'turn1_fetch',
        title: 'Fetch once into state and test batchEdit',
        code: `
          const data = await call("demo", "list", {});
          state.rows = data.rows;
          const batch = await fs.batchEdit([
            {path: "a.ts", edits: [{old_string: "a = 1", new_string: "a = 10"}]},
            {path: "b.ts", edits: [{old_string: "NO_MATCH", new_string: "b = 20"}]},
          ]);
          return {sum: state.rows.reduce((x, y) => x + y, 0), batch};
        `,
      },
      {
        id: 'turn2_reuse',
        title: 'Reuse state without re-calling MCP',
        code: `return {count: state.rows.length, max: Math.max(...state.rows)};`,
      },
    ],
  });

  assert.equal(mcpCalls, 1);
  const r1 = JSON.parse(outputs.get('turn1_fetch')!.output);
  assert.equal(r1.result.sum, 60);
  assert.equal(r1.result.batch.applied.length, 1);
  assert.equal(r1.result.batch.failed.length, 1);
  assert.equal(
    readFileSync(path.join(dir, 'a.ts'), 'utf8'),
    'export const a = 10;\n',
  );

  const r2 = JSON.parse(outputs.get('turn2_reuse')!.output);
  assert.deepEqual(r2.result, {count: 3, max: 30});
});

test('E2E #10: fs.search {optional: true} returns [] for missing paths in normal and filesOnly modes', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    writeFileSync(path.join(dir, 'hello.ts'), 'export const greeting = 1;\n');
    const tool = runScriptTool();
    const res = await tool.run(
      {
        title: 'optional search',
        code: [
          'const [missing, missingFiles, found] = await Promise.all([',
          "  fs.search('foo', 'does/not/exist', {optional: true}),",
          "  fs.search('foo', 'does/not/exist', {filesOnly: true, optional: true}),",
          "  fs.search('greeting', 'hello.ts', {optional: true}),",
          ']);',
          'let threw = false;',
          "try { await fs.search('foo', 'does/not/exist'); } catch { threw = true; }",
          'return {missing, missingFiles, foundCount: found.length, threw};',
        ].join('\n'),
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({approved: undefined}),
      },
    );

    assert.equal(res.ok, true, res.output);
    const parsed = JSON.parse(res.output).result;
    assert.deepEqual(parsed.missing, []);
    assert.deepEqual(parsed.missingFiles, []);
    assert.equal(parsed.foundCount, 1);
    assert.equal(parsed.threw, true);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('E2E #11: oversized multi-key return produces structured previewText preserving all keys and saves unclipped value in state._last', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const sharedState: Record<string, unknown> = Object.create(null);
    const tool = runScriptTool({state: sharedState});
    const r1 = await tool.run(
      {
        title: 'big multi-key return',
        code: [
          "log('finished reading 3 large files');",
          'return {',
          '  summary: {count: 3, ok: true},',
          "  fileA: 'A'.repeat(16000),",
          "  fileB: 'B'.repeat(16000),",
          "  fileC: 'C'.repeat(16000),",
          '};',
        ].join('\n'),
      },
      {sandbox, signal: new AbortController().signal, onOutput: () => {}},
    );

    assert.equal(r1.ok, true, r1.output);
    assert.ok(r1.meta?.spill?.previewText, 'expected structured previewText');
    assert.ok(
      r1.meta!.spill!.previewText!.length < 24_000,
      'previewText should stay under 24KB',
    );

    const preview = JSON.parse(r1.meta!.spill!.previewText!);
    assert.deepEqual(preview.result.summary, {count: 3, ok: true});
    assert.ok(
      'fileA' in preview.result &&
        'fileB' in preview.result &&
        'fileC' in preview.result,
    );

    assert.deepEqual(preview.logs, ['finished reading 3 large files']);
    assert.equal(preview.meta.truncated.savedInState, 'state._last');

    // Reconstruct runScriptTool with same sharedState (simulates Session.reloadTools())
    const reloaded = runScriptTool({state: sharedState});
    const r2 = await reloaded.run(
      {
        title: 'read state._last after reload',
        code: 'return {lenC: state._last.fileC.length};',
      },
      {sandbox, signal: new AbortController().signal, onOutput: () => {}},
    );

    assert.equal(r2.ok, true, r2.output);
    assert.equal(JSON.parse(r2.output).result.lenC, 16000);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('E2E #12: fs.search contextLines isolates multi-match context in the same file (no cross-match leakage)', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const lines = [
      'line 1 alpha',
      'line 2 NEEDLE first',
      'line 3 after-first',
      'line 4 middle-a',
      'line 5 middle-b',
      'line 6 middle-c',
      'line 7 middle-d',
      'line 8 middle-e',
      'line 9 before-second',
      'line 10 NEEDLE second',
      'line 11 after-second',
      'line 12 NEEDLE third-adjacent',
      'line 13 tail',
    ];

    writeFileSync(path.join(dir, 'multi.txt'), lines.join('\n') + '\n');
    const tool = runScriptTool();
    const res = await tool.run(
      {
        title: 'multi-match context',
        code: "return await fs.search('NEEDLE', 'multi.txt', {contextLines: 1});",
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({approved: undefined}),
      },
    );

    assert.equal(res.ok, true, res.output);
    const matches = JSON.parse(res.output).result as Array<{
      line: number;
      context?: string;
    }>;

    assert.equal(matches.length, 3);
    assert.equal(matches[0]!.line, 2);
    assert.ok(matches[0]!.context!.includes('1|line 1 alpha'));
    assert.ok(matches[0]!.context!.includes('3|line 3 after-first'));
    assert.ok(
      !matches[0]!.context!.includes('before-second'),
      'match 1 must not steal match 2 before-context',
    );

    assert.equal(matches[1]!.line, 10);
    assert.ok(matches[1]!.context!.includes('9|line 9 before-second'));
    assert.ok(matches[1]!.context!.includes('11|line 11 after-second'));
    assert.equal(matches[2]!.line, 12);
    assert.ok(matches[2]!.context!.includes('11|line 11 after-second'));
    assert.ok(matches[2]!.context!.includes('13|line 13 tail'));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('E2E #13: output budgeting handles wide objects, Buffer/Uint8Array, cycles, BigInt, and oversized logs safely', () => {
  // Wide object (500 keys x 200 chars)
  const wide: Record<string, string> = {};
  for (let i = 0; i < 500; i++) wide[`key_${i}`] = 'x'.repeat(200);
  const wideOut = formatBudgetedScriptOutput({
    result: wide,
    meta: {calls: 1, durationMs: 5},
  });

  assert.ok(
    wideOut.previewText,
    'wide object should produce structured previewText',
  );

  assert.ok(
    wideOut.previewText.length <= INLINE_OUTPUT_BUDGET,
    `preview too big: ${wideOut.previewText.length}`,
  );

  assert.doesNotThrow(() => JSON.parse(wideOut.previewText!));

  // Buffer + circular + BigInt + Error
  const cyclic: Record<string, unknown> = {
    buf: Buffer.alloc(50_000, 65),
    big: 12345678901234567890n,
    err: new Error('boom'),
  };

  cyclic.self = cyclic;
  const specialOut = formatBudgetedScriptOutput({
    result: cyclic,
    meta: {calls: 1, durationMs: 2},
  });

  assert.equal(specialOut.previewText, undefined);
  const parsed = JSON.parse(specialOut.rawText);
  assert.equal(parsed.result.buf, '[Buffer 50000 bytes]');
  assert.equal(parsed.result.big, '12345678901234567890n');
  assert.equal(parsed.result.self, '[Circular]');
  assert.equal(parsed.result.err.message, 'boom');

  // Oversized logs without a result must NOT claim full value is in state._last
  const logOut = formatBudgetedScriptOutput({
    result: undefined,
    logs: ['L'.repeat(30_000)],
    meta: {calls: 1, durationMs: 2},
  });

  assert.ok(logOut.previewText, 'oversized logs should produce previewText');
  const logPreview = JSON.parse(logOut.previewText!);
  assert.equal(logPreview.meta.truncated.savedInState, undefined);
});

test('E2E #14: isMissingPathError rejects command-not-found and sliceLineRanges validates bounds', () => {
  assert.equal(
    isMissingPathError('rg: No such file or directory (os error 2)'),
    true,
  );

  assert.equal(isMissingPathError('/bin/sh: rg: command not found'), false);
  assert.equal(isMissingPathError('env: rg: No such file or directory'), false);
  const content = 'a\nb\nc\n';
  assert.throws(
    () => sliceLineRanges(content, [[5, 2]], true),
    /end \(2\) < start \(5\)/,
  );

  assert.throws(
    () => sliceLineRanges(content, [[Number.NaN, 2]], true),
    /finite/,
  );

  const pastEof = sliceLineRanges(content, [[10, 20]], true);
  assert.deepEqual(pastEof, [{start: 10, end: 9, text: ''}]);
});

test('E2E #15: recall masking preserves template-literal interpolations and ignores commented/string fs.write', () => {
  const interp = preActionSubject([
    {
      tool: 'run_script',
      input: {code: 'const x = `${await sh("git commit -m hi")}`;'},
    },
  ]);

  assert.ok(
    interp.moments.includes('commit'),
    'interpolated sh(git commit) must still trigger commit recall',
  );

  const commentedOnly = momentsOf([
    {
      tool: 'run_script',
      input: {
        code: [
          "// fs.write('commented.tsx', 'x')",
          "const s = \"fs.write('in-string.tsx', 'x')\";",
        ].join('\n'),
      },
    },
  ]);

  assert.ok(
    !commentedOnly.includes('ui-edit'),
    'commented/string fs.write(.tsx) must not trigger ui-edit',
  );

  const realWrite = momentsOf([
    {
      tool: 'run_script',
      input: {code: "await fs.write('src/real.tsx', 'export const a = 1;');"},
    },
  ]);

  assert.ok(
    realWrite.includes('ui-edit'),
    'real fs.write(.tsx) must trigger ui-edit',
  );
});

test('E2E #16: Session.reloadTools() preserves run_script state via ctx.scriptState on the production scriptModeProvider path', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    let reloads = 0;
    const steps = [
      callsStep([
        'run_script',
        {title: 'seed state', code: "state.answer = 42; return 'seeded';"},
        'c1',
      ]),
      textStep('Turn 1 done'),
      callsStep([
        'run_script',
        {
          title: 'read state after reload',
          code: 'return {answer: state.answer};',
        },
        'c2',
      ]),
      textStep('Turn 2 done'),
    ];

    let stepIdx = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => steps[stepIdx++] ?? textStep('done'),
    });

    const outputs: string[] = [];
    const session = new Session({
      model,
      sandbox,
      policy: 'yolo',
      watchWorkspace: false,
      onEvent: ev => {
        if (ev.type === 'tool.finished' && ev.output) outputs.push(ev.output);
      },
      loadTools: async () => {
        reloads++;

        // Simulates production harnessTools() / scriptModeProvider() creating a fresh runScriptTool()
        return {tools: {run_script: runScriptTool()}};
      },
    });

    await session.handle({type: 'session.message', text: 'turn 1'});
    await session.settled();
    session.reloadTools();
    await session.handle({type: 'session.message', text: 'turn 2'});
    await session.settled();
    assert.ok(
      reloads >= 2,
      `expected reloadTools to recreate run_script, got ${reloads}`,
    );

    assert.ok(
      outputs.some(o => o.includes('"answer":42')),
      `state lost after reloadTools: ${outputs.join(' | ')}`,
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('E2E #16b: Session.reloadTools() preserves running background scripts across both default built-in and scriptModeProvider paths', async () => {
  const {scriptModeProvider} = await import('../../src/harness/script-mode.ts');

  for (const mode of ['default-builtin', 'script-mode-provider'] as const) {
    const {dir, sandbox} = tempSandbox();

    try {
      let reloads = 0;
      let startedId = '';
      const steps = [
        callsStep([
          'run_script',
          {
            title: `start barrier bg (${mode})`,
            background: true,
            code: [
              'while (!(await fs.read("release.flag", {optional: true}))) {',
              '  await new Promise(r => setTimeout(r, 15));',
              '}',
              `return {done: 'survived-${mode}'};`,
            ].join('\n'),
          },
          'c1',
        ]),
        textStep('Started background script'),
        callsStep([
          'run_script',
          {
            title: 'inspect running bg after reload, release barrier, and wait',
            code: [
              'const listed = await bg.list();',
              'const runningEntry = listed.find(item => item.id.startsWith("scr_"));',
              'if (!runningEntry) return {listed, found: false};',
              'const beforeRelease = await bg.status(runningEntry.id);',
              'await fs.write("release.flag", "go");',
              'const waited = await bg.wait(runningEntry.id, 5000);',
              'return {',
              '  found: true,',
              '  id: runningEntry.id,',
              '  listedStatus: runningEntry.status,',
              '  statusBeforeRelease: beforeRelease.status,',
              '  waitedStatus: waited.status,',
              '  result: waited.result,',
              '};',
            ].join('\n'),
          },
          'c2',
        ]),
        textStep('Checked background script'),
      ];

      let stepIdx = 0;
      const model = new MockLanguageModelV4({
        doStream: async () => steps[stepIdx++] ?? textStep('done'),
      });

      const outputs: string[] = [];
      const session = new Session({
        model,
        sandbox,
        policy: 'yolo',
        watchWorkspace: false,
        onEvent: ev => {
          if (ev.type === 'tool.finished' && ev.output) {
            outputs.push(ev.output);
            const match = /"scriptId":"(scr_[^"]+)"/.exec(ev.output);
            if (match?.[1]) startedId = match[1];
          }
        },
        loadTools: async () => {
          reloads++;

          return mode === 'script-mode-provider'
            ? scriptModeProvider()
            : {tools: {}};
        },
      });

      await session.handle({type: 'session.message', text: 'turn 1'});
      await session.settled();
      assert.ok(
        startedId,
        `${mode}: expected background scriptId, got: ${outputs.join(' | ')}`,
      );

      session.reloadTools();

      await session.handle({type: 'session.message', text: 'turn 2'});
      await session.settled();
      assert.ok(
        reloads >= 2,
        `${mode}: expected reloadTools to reload tools, got ${reloads}`,
      );

      assert.ok(
        outputs.some(
          o =>
            o.includes('"found":true') &&
            o.includes(`"id":"${startedId}"`) &&
            o.includes('"listedStatus":"running"') &&
            o.includes('"statusBeforeRelease":"running"') &&
            o.includes('"waitedStatus":"completed"') &&
            o.includes(`survived-${mode}`),
        ),
        `${mode}: bgScripts lost after reloadTools: ${outputs.join(' | ')}`,
      );
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  }
});

test('E2E #17: formatBudgetedScriptOutput bounds failedEdits, backgroundJobs, and logs strictly within INLINE_OUTPUT_BUDGET', () => {
  const hugeFailedEdits = Array.from({length: 120}, (_, i) => ({
    path: `src/file-${i}.ts`,
    error: `old_string not found: ${'x'.repeat(400)}`,
  }));

  const hugeBgJobs = Array.from({length: 40}, (_, i) => ({
    id: `job_${i}`,
    command: `cmd ${'y'.repeat(300)}`,
  }));

  const hugeLogs = Array.from(
    {length: 80},
    (_, i) => `log ${i}: ${'z'.repeat(300)}`,
  );

  const formatted = formatBudgetedScriptOutput(
    {
      result: {summary: 'many failures', detail: 'a'.repeat(5_000)},
      failedEdits: hugeFailedEdits,
      backgroundJobs: hugeBgJobs,
      logs: hugeLogs,
      meta: {calls: 120, durationMs: 500},
    },
    {},
    INLINE_OUTPUT_BUDGET,
  );

  assert.ok(formatted.previewText, 'expected previewText');
  assert.ok(
    formatted.previewText.length <= INLINE_OUTPUT_BUDGET,
    `previewText exceeded budget: ${formatted.previewText.length} > ${INLINE_OUTPUT_BUDGET}`,
  );

  const parsed = JSON.parse(formatted.previewText) as {
    result: unknown;
    failedEdits?: unknown[];
    backgroundJobs?: unknown[];
    meta: {truncated?: {originalChars: number}};
  };

  assert.ok(parsed.meta.truncated?.originalChars);
  assert.ok(Array.isArray(parsed.failedEdits));
  assert.ok(Array.isArray(parsed.backgroundJobs));
});

test('E2E #18: run_script serializes VM-realm Map, Set, Error, RegExp, and Date cleanly', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const tool = runScriptTool();
    const res = await tool.run(
      {
        title: 'return vm-realm built-ins',
        code: `
          return {
            map: new Map([['count', 3], ['ok', true]]),
            set: new Set(['a', 'b']),
            err: new Error('vm boom'),
            re: /hello/gi,
            dt: new Date('2026-12-28T00:00:00.000Z'),
          };
        `,
      },
      {sandbox, signal: new AbortController().signal, onOutput: () => {}},
    );

    assert.equal(res.ok, true);
    const parsed = JSON.parse(res.output) as {
      result: {
        map: Record<string, unknown>;
        set: string[];
        err: {name: string; message: string};
        re: string;
        dt: string;
      };
    };

    assert.deepEqual(parsed.result.map, {count: 3, ok: true});
    assert.deepEqual(parsed.result.set, ['a', 'b']);
    assert.equal(parsed.result.err.name, 'Error');
    assert.equal(parsed.result.err.message, 'vm boom');
    assert.equal(parsed.result.re, '/hello/gi');
    assert.equal(parsed.result.dt, '2026-12-28T00:00:00.000Z');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('E2E #19: parseCommandFooter strips exit code footer while preserving sandbox denial hint', () => {
  const raw =
    'EPERM: operation not permitted\n\n[exit code 1]\n[The sandbox may have blocked this: commands can only write inside the workspace.]';

  const parsed = parseCommandFooter(raw);
  assert.equal(parsed.output, 'EPERM: operation not permitted');
  assert.equal(
    parsed.sandboxHint,
    'The sandbox may have blocked this: commands can only write inside the workspace.',
  );
});

test('E2E #20: maskScriptLiterals handles regex containing quotes before sh("git commit")', () => {
  const code = `const re = /'/g; await sh("git commit -m hi");`;
  const moments = momentsOf([{tool: 'run_script', input: {code}}]);
  assert.ok(
    moments.includes('commit'),
    `expected commit moment after regex with quote, got: ${JSON.stringify(moments)}`,
  );
});

test('E2E #21: formatBudgetedScriptOutput guarantees valid JSON <= budget even for heavy JSON escaping and preserves failedEditsCount', () => {
  for (const payload of ['"'.repeat(30_000), '\u0000'.repeat(30_000)]) {
    const formatted = formatBudgetedScriptOutput(
      {
        result: payload,
        failedEdits: Array.from({length: 50}, (_, i) => ({
          path: `f-${i}.ts`,
          error: '"'.repeat(600),
        })),
        meta: {calls: 50, durationMs: 100},
      },
      {},
      INLINE_OUTPUT_BUDGET,
    );

    assert.ok(formatted.previewText);
    assert.ok(
      formatted.previewText.length <= INLINE_OUTPUT_BUDGET,
      `previewText exceeded budget after escaping: ${formatted.previewText.length}`,
    );

    const parsed = JSON.parse(formatted.previewText) as {
      meta: {failedEditsCount?: number};
    };

    assert.equal(parsed.meta.failedEditsCount, 50);
  }
});
