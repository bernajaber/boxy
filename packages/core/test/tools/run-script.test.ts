import assert from 'node:assert/strict';
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import type {ModelMessage} from 'ai';
import {MockLanguageModelV4} from 'ai/test';
import {z} from 'zod';

import {
  ok,
  toolFromDef,
} from '../../src/control/capabilities/tools/define-tool.ts';
import {runScriptTool} from '../../src/control/capabilities/tools/run-script.ts';
import type {ToolNamespace} from '../../src/control/capabilities/tools/tool-catalog.ts';
import {Session} from '../../src/control/loop/session.ts';
import {decideMcp} from '../../src/control/policy/approval-policy.ts';
import {Jobs} from '../../src/execution/jobs.ts';
import {scriptModeProvider} from '../../src/harness/script-mode.ts';
import {harnessTools} from '../../src/harness/tools.ts';
import {callsStep, tempSandbox, textStep} from '../helpers.ts';

function makeNamespace(onMutate: () => void): ToolNamespace {
  return {
    name: 'demo',
    summary: 'Demo MCP namespace',
    tools: {
      read_item: toolFromDef({
        description: 'Read an item',
        readOnly: true,
        schema: z.object({id: z.string()}),
        async run({id}) {
          return ok(JSON.stringify({id, ok: true}), `Read ${id}`);
        },
      }),
      delete_item: toolFromDef({
        description: 'Delete an item',
        readOnly: false,
        schema: z.object({id: z.string()}),
        async approval(input, ctx) {
          const decision = decideMcp(ctx.policy, false, ctx.parentPolicy);
          if (decision === 'allow') return null;

          return {
            decision,
            action: {
              kind: 'mcp',
              server: 'demo',
              tool: 'delete_item',
              input,
            },
          };
        },
        async run({id}) {
          onMutate();

          return ok(JSON.stringify({deleted: id}), `Deleted ${id}`);
        },
      }),
    },
  };
}

test('Script mode can calculate a total without sending the source rows to the model', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const ns = makeNamespace(() => {});
  const pages: number[] = [];
  ns.tools.list = toolFromDef({
    readOnly: true,
    description: 'List entries by page',
    schema: z.object({page: z.number()}),
    async run({page}) {
      pages.push(page);
      const items = [{value: page * 10, note: 'unneeded detail'}];

      return ok(JSON.stringify({items, next: page === 1 ? 2 : null}), 'page');
    },
  });

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep([
        'run_script',
        {
          title: 'Add the values on both pages',
          code: `
              let page = 1, total = 0;
              while (page) {
                const data = await call('demo', 'list', {page});
                for (const row of data.items) total += row.value;
                page = data.next;
              }
              return total;
            `,
        },
        'total',
      ]),
      textStep('30'),
    ],
  });

  let output: string | undefined;
  const session = new Session({
    model,
    sandbox,
    policy: 'read-only',
    watchWorkspace: false,
    onEvent: event => {
      if (event.type === 'tool.finished' && event.callId === 'total')
        output = event.output;
    },
    loadTools: () =>
      harnessTools({
        skills: {projectDirs: [dir], home: dir, appDir: dir},
        services: {provider: {tools: {}, deferred: [ns]}, namespaces: [ns]},
      }),
  });

  t.after(() => session.dispose());
  assert.equal((await session.run('Sum all the entries.')).status, 'completed');
  assert.deepEqual(pages, [1, 2]);
  const request = JSON.stringify(model.doStreamCalls[1]?.prompt);
  assert.match(request, /MCP lists.*run_script/);
  assert.doesNotMatch(
    request,
    /call it directly with call_tool|unneeded detail/,
  );

  assert.ok(output);
  assert.equal(JSON.parse(output).result, 30);
});

test('run_script enforces ApprovalFlow for gated catalog tools (reject blocks execution)', async () => {
  const {dir, sandbox} = tempSandbox();
  let mutated = 0;
  const ns = makeNamespace(() => mutated++);
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? callsStep([
            'run_script',
            {
              title: 'delete item',
              code: 'return await demo.delete_item({id: "42"});',
            },
            'c1',
          ])
        : textStep('done'),
  });

  const approvals: string[] = [];
  let toolOk: boolean | undefined;
  let toolOut = '';
  const session = new Session({
    model,
    sandbox,
    policy: 'ask',
    watchWorkspace: false,
    loadTools: async () => ({
      tools: {run_script: runScriptTool({namespaces: [ns]})},
      deferred: [ns],
    }),
    onEvent: ev => {
      if (ev.type === 'approval.request') {
        approvals.push(ev.action.kind);
        void session.handle({
          type: 'approval.respond',
          requestId: ev.requestId,
          decision: 'reject',
          note: 'nope',
        });
      } else if (ev.type === 'tool.finished' && ev.callId === 'c1') {
        toolOk = ev.ok;
        toolOut = ev.output ?? '';
      }
    },
  });

  try {
    await session.run('Delete item 42');
    assert.deepEqual(approvals, ['mcp']);
    assert.equal(mutated, 0);
    assert.equal(toolOk, false);
    assert.match(toolOut, /rejected/i);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script executes gated catalog tool once approved', async () => {
  const {dir, sandbox} = tempSandbox();
  let mutated = 0;
  const ns = makeNamespace(() => mutated++);
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? callsStep([
            'run_script',
            {
              title: 'delete item',
              code: 'return await demo.delete_item({id: "42"});',
            },
            'c1',
          ])
        : textStep('done'),
  });

  let toolOk: boolean | undefined;
  let toolOut = '';
  const session = new Session({
    model,
    sandbox,
    policy: 'ask',
    watchWorkspace: false,
    loadTools: async () => ({
      tools: {run_script: runScriptTool({namespaces: [ns]})},
      deferred: [ns],
    }),
    onEvent: ev => {
      if (ev.type === 'approval.request') {
        void session.handle({
          type: 'approval.respond',
          requestId: ev.requestId,
          decision: 'approve',
        });
      } else if (ev.type === 'tool.finished' && ev.callId === 'c1') {
        toolOk = ev.ok;
        toolOut = ev.output ?? '';
      }
    },
  });

  try {
    await session.run('Delete item 42');
    assert.equal(mutated, 1);
    assert.equal(toolOk, true);
    assert.match(toolOut, /"deleted":"42"/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script denies mutating catalog tool under read-only policy without asking', async () => {
  const {dir, sandbox} = tempSandbox();
  let mutated = 0;
  const ns = makeNamespace(() => mutated++);
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? callsStep([
            'run_script',
            {
              title: 'delete item',
              code: 'return await demo.delete_item({id: "42"});',
            },
            'c1',
          ])
        : textStep('done'),
  });

  let asked = 0;
  let toolOk: boolean | undefined;
  const session = new Session({
    model,
    sandbox,
    policy: 'read-only',
    watchWorkspace: false,
    loadTools: async () => ({
      tools: {run_script: runScriptTool({namespaces: [ns]})},
      deferred: [ns],
    }),
    onEvent: ev => {
      if (ev.type === 'approval.request') asked++;
      if (ev.type === 'tool.finished' && ev.callId === 'c1') toolOk = ev.ok;
    },
  });

  try {
    await session.run('Delete item 42');
    assert.equal(asked, 0);
    assert.equal(mutated, 0);
    assert.equal(toolOk, false);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script asks once for a folder outside the workspace it reads several files of at the same time', async t => {
  const {dir, sandbox} = tempSandbox();
  const outside = tempSandbox().dir;
  t.after(() => {
    rmSync(dir, {recursive: true, force: true});
    rmSync(outside, {recursive: true, force: true});
  });

  const files = ['a.txt', 'b.txt', 'c.txt'].map(f => path.join(outside, f));
  for (const f of files) writeFileSync(f, `notes in ${path.basename(f)}`);

  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? callsStep([
            'run_script',
            {
              title: 'read notes',
              code: `return await Promise.all(${JSON.stringify(files)}.map(f => fs.read(f)));`,
            },
            'c1',
          ])
        : textStep('done'),
  });

  const asked: string[] = [];
  const session = new Session({
    model,
    sandbox,
    policy: 'auto',
    watchWorkspace: false,
    loadTools: async () => ({tools: {run_script: runScriptTool()}}),
    onEvent: ev => {
      if (ev.type !== 'approval.request') return;
      asked.push(ev.requestId);

      // Answered late, as a user would, so every read is waiting by then.
      setTimeout(
        () =>
          void session.handle({
            type: 'approval.respond',
            requestId: ev.requestId,
            decision: 'approve',
          }),
        50,
      );
    },
  });

  await session.run('Read the notes');
  assert.equal(asked.length, 1);
  const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
  for (const f of files)
    assert.ok(prompt.includes(`notes in ${path.basename(f)}`));
});

test('run_script enforces outside-workspace approval on fs.read', async () => {
  const {dir, sandbox} = tempSandbox();
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? callsStep([
            'run_script',
            {
              title: 'read outside workspace',
              code: 'return await fs.read("/etc/hosts");',
            },
            'c1',
          ])
        : textStep('done'),
  });

  const approvals: string[] = [];
  let toolOk: boolean | undefined;
  const session = new Session({
    model,
    sandbox,
    policy: 'ask',
    watchWorkspace: false,
    loadTools: async () => ({
      tools: {run_script: runScriptTool()},
    }),
    onEvent: ev => {
      if (ev.type === 'approval.request') {
        approvals.push(ev.action.kind);
        void session.handle({
          type: 'approval.respond',
          requestId: ev.requestId,
          decision: 'reject',
        });
      } else if (ev.type === 'tool.finished' && ev.callId === 'c1') {
        toolOk = ev.ok;
      }
    },
  });

  try {
    await session.run('Read /etc/hosts');
    assert.deepEqual(approvals, ['external']);
    assert.equal(toolOk, false);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script aborts promptly when ctx.signal fires and uses null-prototype globals', async () => {
  const {dir, sandbox} = tempSandbox();
  const tool = runScriptTool();
  const ac = new AbortController();

  try {
    // Verify null-prototype globals
    const protoRes = await tool.run(
      {
        title: 'check prototypes',
        code: 'return {fs: Object.getPrototypeOf(fs) === null, state: Object.getPrototypeOf(state) === null};',
      },
      {sandbox, signal: ac.signal, onOutput: () => {}},
    );

    assert.equal(protoRes.ok, true);
    assert.match(protoRes.output, /"fs":true/);
    assert.match(protoRes.output, /"state":true/);

    // Verify abort signal cancels a pending script
    ac.abort();
    const abortRes = await tool.run(
      {
        title: 'already aborted',
        code: 'return 1;',
      },
      {sandbox, signal: ac.signal, onOutput: () => {}},
    );

    assert.equal(abortRes.ok, false);
    assert.match(abortRes.output, /aborted/i);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script returns raw text from fs.read, structured matches from fs.search, and supports fs.edit/multiEdit/write/sh', async () => {
  const {dir, sandbox} = tempSandbox();
  await sandbox.writeFile('hello.txt', 'alpha\nbeta\ngamma\n');

  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? callsStep([
            'run_script',
            {
              title: 'full coding workflow',
              code: `
                const raw = await fs.read('hello.txt');
                const numbered = await fs.read('hello.txt', {lineNumbers: true, offset: 2, limit: 1});
                const matches = await fs.search('beta', '.');
                const editMsg = await fs.edit('hello.txt', 'beta', 'BETA');
                const multiMsg = await fs.multiEdit('hello.txt', [
                  {old_string: 'alpha', new_string: 'ALPHA'},
                  {old_string: 'gamma', new_string: 'GAMMA'},
                ]);
                await fs.write('created.txt', 'new-file');
                const cmd = await sh('cat hello.txt');
                return {raw, numbered, matches, editMsg, multiMsg, cmd};
              `,
            },
            'c1',
          ])
        : textStep('done'),
  });

  let toolOk: boolean | undefined;
  let toolOut = '';
  const session = new Session({
    model,
    sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    loadTools: async () => ({
      tools: {run_script: runScriptTool()},
    }),
    onEvent: ev => {
      if (ev.type === 'tool.finished' && ev.callId === 'c1') {
        toolOk = ev.ok;
        toolOut = ev.output ?? '';
      }
    },
  });

  try {
    await session.run('Run workflow');
    assert.equal(toolOk, true);
    const parsed = JSON.parse(toolOut) as {
      result: {
        raw: string;
        numbered: string;
        matches: Array<{path: string; line: number; text: string}>;
        editMsg: {ok: boolean; path: string; output?: string; error?: string};
        multiMsg: {ok: boolean; path: string; output?: string; error?: string};
        cmd: {ok: boolean; exitCode: number; output: string};
      };
    };

    assert.equal(parsed.result.raw, 'alpha\nbeta\ngamma\n');
    assert.equal(parsed.result.numbered, '2|beta');
    assert.equal(parsed.result.matches.length, 1);
    assert.equal(parsed.result.matches[0]?.path, 'hello.txt');
    assert.equal(parsed.result.matches[0]?.line, 2);
    assert.equal(parsed.result.matches[0]?.text, 'beta');
    assert.equal(parsed.result.editMsg.ok, true);
    assert.match(parsed.result.editMsg.output ?? '', /Edited hello\.txt/);
    assert.equal(parsed.result.multiMsg.ok, true);
    assert.match(parsed.result.multiMsg.output ?? '', /Edited hello\.txt/);
    assert.equal(parsed.result.cmd.ok, true);
    assert.equal(parsed.result.cmd.exitCode, 0);
    assert.match(parsed.result.cmd.output, /ALPHA\nBETA\nGAMMA/);
    assert.equal(await sandbox.readFile('created.txt'), 'new-file');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script blocks fs.edit and sh under read-only policy', async () => {
  const {dir, sandbox} = tempSandbox();
  await sandbox.writeFile('a.txt', 'hello');
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () =>
      step++ === 0
        ? callsStep([
            'run_script',
            {
              title: 'try write in read-only',
              code: 'return await fs.edit("a.txt", "hello", "world");',
            },
            'c1',
          ])
        : textStep('done'),
  });

  let toolOk: boolean | undefined;
  const session = new Session({
    model,
    sandbox,
    policy: 'read-only',
    watchWorkspace: false,
    loadTools: async () => ({
      tools: {run_script: runScriptTool()},
    }),
    onEvent: ev => {
      if (ev.type === 'tool.finished' && ev.callId === 'c1') toolOk = ev.ok;
    },
  });

  try {
    await session.run('Edit a.txt');
    assert.equal(toolOk, false);
    assert.equal(await sandbox.readFile('a.txt'), 'hello');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a read-only file tool still needs session authorization in a script', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const result = await runScriptTool().run(
    {title: 'List files', code: 'return await fs.list(".");'},
    {sandbox, signal: new AbortController().signal, onOutput: () => {}},
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /list_files requires approval/);
});

test('run_script returns partial logs on timeout, spills large outputs, and supports background scripts', async () => {
  const {dir} = tempSandbox();
  const sandbox = new LocalSandbox({root: dir, isolation: 'bubblewrap'});
  const ns = makeNamespace(() => {});
  ns.ready = () => new Promise<void>(() => {});
  const tool = runScriptTool({namespaces: [ns]});
  const ctx = {
    sandbox,
    signal: new AbortController().signal,
    callId: 'script_test_call',
    onOutput: () => {},
  };

  try {
    // 1. Timeout returns partial logs instead of failing
    const timeoutRes = await tool.run(
      {
        title: 'slow script',
        timeout_ms: 1000,
        code: `
          log('step 1 done');
          await demo.read_item({id: 'private'});
          return 'never';
        `,
      },
      ctx,
    );

    assert.equal(timeoutRes.ok, true);
    const tParsed = JSON.parse(timeoutRes.output) as {
      timedOut: boolean;
      logs: string[];
    };

    assert.deepEqual(timeoutRes.meta?.scriptSteps, [
      {tool: 'call_tool', subject: 'demo.read_item', status: 'running'},
    ]);

    assert.equal(tParsed.timedOut, true);
    assert.deepEqual(tParsed.logs, ['step 1 done']);

    // 2. Large output carries the spill hint for ToolRunner to spill at the model boundary
    const bigRes = await tool.run(
      {
        title: 'big output',
        code: 'return "x".repeat(30000);',
      },
      ctx,
    );

    assert.equal(bigRes.ok, true);
    assert.equal(bigRes.meta?.spill?.maxChars, 24_000);
    assert.equal(typeof bigRes.meta?.spill?.previewText, 'string');
    assert.ok(bigRes.meta!.spill!.previewText!.length < 24_000);
    assert.doesNotThrow(() => JSON.parse(bigRes.meta!.spill!.previewText!));

    // 3. Background script + bg.wait
    const bgStart = await tool.run(
      {
        title: 'bg job',
        background: true,
        code: `
          log('working');
          await new Promise(r => setTimeout(r, 50));
          return {answer: 42};
        `,
      },
      ctx,
    );

    assert.equal(bgStart.ok, true);
    const {scriptId, logFile} = JSON.parse(bgStart.output) as {
      scriptId: string;
      logFile: string;
    };

    assert.ok(scriptId.startsWith('scr_'));

    const bgWait = await tool.run(
      {
        title: 'wait bg',
        code: `return await bg.wait(${JSON.stringify(scriptId)}, 5000);`,
      },
      ctx,
    );

    assert.equal(bgWait.ok, true);
    const waited = JSON.parse(bgWait.output) as {
      result: {status: string; result: {answer: number}; logs: string[]};
    };

    assert.equal(waited.result.status, 'completed');
    assert.equal(waited.result.result.answer, 42);
    assert.deepEqual(waited.result.logs, ['working']);
    assert.deepEqual(sandbox.toolOutputFiles, new Set([logFile]));
    rmSync(logFile, {force: true});
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script records fileEdits on tool.finished for fs.edit, fs.multiEdit, fs.write, and partial failures', async () => {
  const {dir, sandbox} = tempSandbox();
  await sandbox.writeFile('a.txt', 'alpha\nbeta\n');

  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      step++;

      if (step === 1) {
        return callsStep([
          'run_script',
          {
            title: 'edit files',
            code: `
              await fs.edit('a.txt', 'alpha', 'ALPHA');
              await fs.multiEdit('a.txt', [
                {old_string: 'beta', new_string: 'BETA\\nGAMMA'},
              ]);
              await fs.write('b.txt', 'line1\\nline2\\n');
              return 'ok';
            `,
          },
          'c1',
        ]);
      }

      if (step === 2) {
        return callsStep([
          'run_script',
          {
            title: 'partial edit then error',
            code: `
              await fs.edit('a.txt', 'ALPHA', 'ALPHA2');
              throw new Error('boom');
            `,
          },
          'c2',
        ]);
      }

      return textStep('done');
    },
  });

  const finished = new Map<
    string,
    Extract<CoreEvent, {type: 'tool.finished'}>
  >();

  const session = new Session({
    model,
    sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    loadTools: async () => ({
      tools: {run_script: runScriptTool()},
    }),
    onEvent: ev => {
      if (ev.type === 'tool.finished') finished.set(ev.callId, ev);
    },
  });

  try {
    await session.run('Edit files in script mode');

    const f1 = finished.get('c1');
    assert.ok(f1 && f1.ok);
    assert.deepEqual(f1.fileEdits, [
      {kind: 'edit', path: 'a.txt', oldString: 'alpha', newString: 'ALPHA'},
      {
        kind: 'edit',
        path: 'a.txt',
        oldString: 'beta',
        newString: 'BETA\nGAMMA',
      },
      {kind: 'write', path: 'b.txt', lines: 2},
    ]);

    const f2 = finished.get('c2');
    assert.ok(f2 && !f2.ok);
    assert.deepEqual(f2.fileEdits, [
      {kind: 'edit', path: 'a.txt', oldString: 'ALPHA', newString: 'ALPHA2'},
    ]);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script supports fs.readImage, hints on fs.read of an image, and forwards catalog tool images', async () => {
  const {dir, sandbox} = tempSandbox();
  // Minimal valid 1x1 PNG header + bytes
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );

  writeFileSync(path.join(dir, 'pixel.png'), pngBytes);

  const imgNs: ToolNamespace = {
    name: 'shots',
    summary: 'Screenshots',
    tools: {
      snap: toolFromDef({
        description: 'Take a screenshot',
        readOnly: true,
        schema: z.object({}),
        async run() {
          return {
            ...ok('captured', 'Captured'),
            images: [{data: new Uint8Array(pngBytes), mediaType: 'image/png'}],
          };
        },
      }),
    },
  };

  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      step++;

      if (step === 1) {
        return callsStep([
          'run_script',
          {
            title: 'view images',
            code: `
              let readHint = '';
              try {
                await fs.read('pixel.png');
              } catch (err) {
                readHint = err.message;
              }
              const img = await fs.readImage('pixel.png');
              const snap = await shots.snap({});
              return {readHint, img, snap};
            `,
          },
          'c1',
        ]);
      }

      return textStep('done');
    },
  });

  const savedImages: Array<{mediaType: string; bytes: number}> = [];
  let finishedOut = '';

  const session = new Session({
    model,
    sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    modelInputs: {image: true, pdf: false},
    readAttachment: async () => new Uint8Array(pngBytes),
    saveImage: async img => {
      savedImages.push({mediaType: img.mediaType, bytes: img.data.byteLength});

      return {id: `img-${savedImages.length}`, mediaType: img.mediaType};
    },
    loadTools: async () => ({
      tools: {run_script: runScriptTool({namespaces: [imgNs]})},
      deferred: [imgNs],
    }),
    onEvent: ev => {
      if (ev.type === 'tool.finished' && ev.callId === 'c1') {
        finishedOut = ev.output ?? '';
      }
    },
  });

  try {
    await session.run('Inspect the image');
    const parsed = JSON.parse(finishedOut) as {
      result: {
        readHint: string;
        img: {path: string; mediaType: string; bytes: number};
        snap: string;
      };
    };

    assert.match(parsed.result.readHint, /fs\.readImage/);
    assert.equal(parsed.result.img.path, 'pixel.png');
    assert.equal(parsed.result.img.mediaType, 'image/png');
    assert.equal(parsed.result.img.bytes, pngBytes.byteLength);
    assert.equal(parsed.result.snap, 'captured');
    assert.equal(savedImages.length, 2);
    assert.equal(savedImages[0]?.mediaType, 'image/png');
    assert.equal(savedImages[1]?.mediaType, 'image/png');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script sh() strips exit-code footer, reports ok=false on non-zero exit, fs.list returns workspace-relative paths and [] when empty, and errors include line numbers', async () => {
  const {dir, sandbox} = tempSandbox();
  await sandbox.writeFile('sub/nested.txt', 'hello-nested');
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      step++;

      if (step === 1) {
        return callsStep([
          'run_script',
          {
            title: 'check sh and fs.list',
            code: `
              const jsonRes = await sh('node -e "process.stdout.write(JSON.stringify({a:1}))"');
              const parsed = JSON.parse(jsonRes.output);
              const emptyRes = await sh('true');
              const failRes = await sh('echo boom && exit 2');
              const noFiles = await fs.list('.', '*.nonexistent');
              const subFiles = await fs.list('sub');
              const nestedText = await fs.read(subFiles[0]);
              return {jsonRes, parsed, emptyRes, failRes, noFiles, subFiles, nestedText};
            `,
          },
          'c1',
        ]);
      }

      if (step === 2) {
        return callsStep([
          'run_script',
          {
            title: 'throw on line 3',
            code: `const x = 1;
const y = 2;
const z = null.foo;`,
          },
          'c2',
        ]);
      }

      return textStep('done');
    },
  });

  const outputs = new Map<string, {ok: boolean; output: string}>();
  const session = new Session({
    model,
    sandbox,
    policy: 'yolo',
    watchWorkspace: false,
    loadTools: async () => ({
      tools: {run_script: runScriptTool()},
    }),
    onEvent: ev => {
      if (ev.type === 'tool.finished') {
        outputs.set(ev.callId, {ok: ev.ok, output: ev.output ?? ''});
      }
    },
  });

  try {
    await session.run('Check sh and errors');
    const c1 = outputs.get('c1');
    assert.equal(c1?.ok, true, c1?.output);
    const p1 = JSON.parse(c1!.output) as {
      result: {
        jsonRes: {ok: boolean; exitCode: number; output: string};
        parsed: {a: number};
        emptyRes: {ok: boolean; exitCode: number; output: string};
        failRes: {ok: boolean; exitCode: number; output: string};
        noFiles: string[];
        subFiles: string[];
        nestedText: string;
      };
    };

    assert.equal(p1.result.jsonRes.ok, true);
    assert.equal(p1.result.jsonRes.exitCode, 0);
    assert.equal(p1.result.jsonRes.output, '{"a":1}');
    assert.deepEqual(p1.result.parsed, {a: 1});
    assert.equal(p1.result.emptyRes.ok, true);
    assert.equal(p1.result.emptyRes.output, '');
    assert.equal(p1.result.failRes.ok, false);
    assert.equal(p1.result.failRes.exitCode, 2);
    assert.equal(p1.result.failRes.output.trim(), 'boom');
    assert.deepEqual(p1.result.noFiles, []);
    assert.deepEqual(p1.result.subFiles, ['sub/nested.txt']);
    assert.equal(p1.result.nestedText, 'hello-nested');

    const c2 = outputs.get('c2');
    assert.equal(c2?.ok, false);
    assert.match(c2!.output, /at line 3:/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script identifies only a single file read that returns its text unchanged', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(path.join(dir, 'a.txt'), 'first\nsecond');
  const tool = runScriptTool();
  const run = (code: string) =>
    tool.run(
      {title: 'Read', code},
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({}),
      },
    );

  const read = 'return await fs.read("a.txt", {offset: 2})';
  const result = await run(read);
  assert.ok(result.ok, result.output);
  assert.equal(result.meta?.scriptRead?.path, 'a.txt');
  assert.equal(result.meta?.scriptRead?.startLine, 2);
  assert.doesNotMatch(result.output, /scriptRead/);

  for (const code of [
    `await fs.read("a.txt"); ${read}`,
    'const text = await fs.read("a.txt"); await fs.write("b.txt", text); return text',
    `log("more"); ${read}`,
    `await bg.list(); ${read}`,
    'return (await fs.read("a.txt")).length',
    'return await fs.read("missing.txt").catch(() => "")',
  ]) {
    const other = await run(code);
    assert.ok(other.ok, other.output);
    assert.equal(other.meta?.scriptRead, undefined, code);
  }

  const failed = await run('await fs.read("a.txt"); throw Error("failed")');
  assert.equal(failed.ok, false);
  assert.equal(failed.meta?.scriptRead, undefined);
});

test('run_script traces parallel calls in start order without exposing file or catalog data', async () => {
  const {dir, sandbox} = tempSandbox();
  const tool = runScriptTool({namespaces: [makeNamespace(() => {})]});
  const ctx = {
    sandbox,
    signal: new AbortController().signal,
    onOutput: () => {},
    authorizeTool: async () => ({}),
  };

  try {
    const res = await tool.run(
      {
        title: 'parallel operations',
        code: `
        await fs.write('data.txt', 'private'.repeat(10000));
        await Promise.all([
          sh('printf boom; exit 2'),
          demo.read_item({id: 'private'}),
          fs.read('data.txt'),
        ]);
        await fs.edit('data.txt', 'private', 'secret', {replaceAll: true});
        return 'done';
      `,
      },
      ctx,
    );

    assert.equal(res.ok, true, res.output);
    assert.deepEqual(res.meta?.scriptSteps, [
      {tool: 'write_file', subject: 'data.txt', status: 'ok'},
      {
        tool: 'run_command',
        subject: 'printf boom; exit 2',
        status: 'error',
        exitCode: 2,
        output: 'boom',
      },
      {tool: 'call_tool', subject: 'demo.read_item', status: 'ok'},
      {tool: 'read_file', subject: 'data.txt', status: 'ok', count: 1},
      {tool: 'edit_file', subject: 'data.txt', status: 'ok'},
    ]);

    assert.equal(res.meta?.fileEdits?.length, 2);
    assert.doesNotMatch(res.output, /scriptSteps|private|boom/);

    const misleading = await tool.run(
      {
        title: 'Check structured exit status',
        code: `return await sh('echo "[exit code 0]"; exit 3', {cwd: '.'});`,
      },
      ctx,
    );

    const step = misleading.meta?.scriptSteps?.[0];
    assert.equal(step?.exitCode, 3);
    assert.equal(step?.status, 'error');

    const failure = await tool.run(
      {
        title: 'partial failure',
        code: "await fs.write('new.txt', 'ok'); await fs.read('missing.txt');",
      },
      ctx,
    );

    assert.equal(failure.ok, false);
    assert.equal(failure.meta?.fileEdits?.length, 1);
    assert.deepEqual(failure.meta?.scriptSteps, [
      {tool: 'write_file', subject: 'new.txt', status: 'ok'},
      {tool: 'read_file', subject: 'missing.txt', status: 'error'},
    ]);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script caps traces without limiting script execution', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const res = await runScriptTool().run(
      {
        title: 'many operations',
        code: `
        const result = await sh('printf %05000d 1');
        for (let i = 0; i < 100; i++) {
          await call('missing', 'x'.repeat(1000)).catch(() => {});
        }
        return result.output.length;
      `,
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({}),
      },
    );

    assert.equal(res.ok, true, res.output);
    assert.equal(JSON.parse(res.output).result, 5000);
    assert.equal(res.meta?.scriptSteps?.length, 64);
    assert.equal(res.meta?.scriptSteps?.[0]?.output?.length, 2000);
    assert.equal(res.meta?.scriptSteps?.[1]?.subject.length, 256);
    assert.equal(res.meta?.scriptSteps?.[1]?.status, 'error');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script sh() runs more than 4 commands in parallel when ctx.jobs is present', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();

  try {
    const res = await runScriptTool().run(
      {
        title: 'parallel sh',
        code: `
          const results = await Promise.all(
            [1, 2, 3, 4, 5, 6].map(i => sh('sleep 0.05 && printf "ok-%s" ' + i)),
          );
          return results.map(r => ({ok: r.ok, exitCode: r.exitCode, output: r.output.trim()}));
        `,
      },
      {
        sandbox,
        jobs,
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({}),
      },
    );

    assert.equal(res.ok, true, res.output);
    const parsed = JSON.parse(res.output) as {
      result: Array<{ok: boolean; exitCode: number | null; output: string}>;
    };

    assert.equal(parsed.result.length, 6);

    for (let i = 0; i < 6; i++) {
      assert.deepEqual(parsed.result[i], {
        ok: true,
        exitCode: 0,
        output: `ok-${i + 1}`,
      });
    }

    assert.equal(jobs.running().length, 0);
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script sh() keeps a command running at its timeout as a background job that bg.wait() reads', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();

  try {
    const res = await runScriptTool().run(
      {
        title: 'long sh',
        code: `
          const r = await sh('echo started; sleep 2; echo finished', {timeoutMs: 1000});
          const waited = await bg.wait(r.job, 10000);
          return {ok: r.ok, running: r.running, job: r.job, started: r.output.includes('started'),
            status: waited.status, exitCode: waited.exitCode, finished: waited.output.includes('finished')};
        `,
      },
      {
        sandbox,
        jobs,
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({}),
      },
    );

    assert.equal(res.ok, true, res.output);
    const {result} = JSON.parse(res.output) as {
      result: Record<string, unknown>;
    };

    assert.equal(result.ok, false);
    assert.equal(result.running, true);
    assert.match(String(result.job), /^job_/);
    assert.equal(result.started, true);
    assert.equal(result.status, 'exited');
    assert.equal(result.exitCode, 0);
    assert.equal(result.finished, true);
    assert.equal(jobs.get(String(result.job))?.background, true);
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script sh() moves a command to the background before the script times out', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();

  try {
    const res = await runScriptTool().run(
      {
        title: 'near deadline',
        timeout_ms: 4500,
        code: `
          const r = await sh('sleep 30');
          return {running: r.running, job: r.job};
        `,
      },
      {
        sandbox,
        jobs,
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({}),
      },
    );

    assert.equal(res.ok, true, res.output);
    const {result} = JSON.parse(res.output) as {
      result: {running: boolean; job: string};
    };

    assert.equal(result.running, true);
    assert.equal(jobs.get(result.job)?.running, true);
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script aborts in-flight sh() calls and stops streaming onOutput after throwing', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  const chunksBeforeReturn: string[] = [];
  const chunksAfterReturn: string[] = [];
  let returned = false;

  try {
    const res = await runScriptTool().run(
      {
        title: 'parallel throw',
        code: `
          const slow = sh('echo started; sleep 1; echo LATE_OUTPUT');
          const fastFail = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('boom')), 40),
          );
          await Promise.all([slow, fastFail]);
        `,
      },
      {
        sandbox,
        jobs,
        signal: new AbortController().signal,
        onOutput: chunk => {
          if (returned) {
            chunksAfterReturn.push(chunk);
          } else {
            chunksBeforeReturn.push(chunk);
          }
        },
        authorizeTool: async () => ({}),
      },
    );

    returned = true;
    assert.equal(res.ok, false);
    assert.match(res.output, /boom/);

    // Give the aborted child process a moment to verify nothing streams after settlement.
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual(chunksAfterReturn, []);
    assert.equal(jobs.running().length, 0);
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script receives intact large JSON from sh(), catalog/MCP call(), and fs.list() across large seeds, and ToolRunner spills oversized script output even with long Gemini callIds', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    // Prepare a large directory tree (>45KB listing across 500 entries) for fs.list()
    const manyDir = path.join(dir, 'many-files');
    mkdirSync(manyDir, {recursive: true});
    const fileCount = 500;
    const pad = 'segment_'.repeat(10);

    for (let i = 0; i < fileCount; i++) {
      writeFileSync(
        path.join(manyDir, `item_${String(i).padStart(4, '0')}_${pad}.txt`),
        'ok',
      );
    }

    // Catalog/MCP namespace returning large JSON payloads (>150KB)
    const bigMcpNamespace: ToolNamespace = {
      name: 'gh_mock',
      summary: 'Mock MCP returning large JSON payloads',
      tools: {
        list_prs: toolFromDef({
          description: 'Return many PR objects',
          readOnly: true,
          schema: z.object({count: z.number().int().positive()}),
          async run({count}) {
            const items = Array.from({length: count}, (_, i) => ({
              number: i + 1,
              title: `PR #${i + 1}: fix edge case "quote" \\ slash\nline2`,
              body: 'x'.repeat(240),
              labels: ['bug', 'priority-high'],
            }));

            return ok(JSON.stringify(items), `Returned ${count} PRs`);
          },
        }),
      },
    };

    const scriptTool = runScriptTool({namespaces: [bigMcpNamespace]});
    const longCallId =
      'call_gemini_' + 'thoughtSigPayload_'.repeat(45) + 'end_999';

    assert.ok(longCallId.length > 750);

    writeFileSync(
      path.join(dir, 'emit.mjs'),
      [
        'const kind = process.argv[2];',
        "if (kind === '60k') {",
        "  const a = Array.from({length: 300}, (_, i) => ({id: i, title: 'item ' + i, body: 'b'.repeat(160)}));",
        '  process.stdout.write(JSON.stringify(a));',
        "} else if (kind === '250k') {",
        '  const a = Array.from({length: 800}, (_, i) => ({id: i, text: "line1\\nline2 \\"q\\" - " + "u".repeat(260)}));',
        '  process.stdout.write(JSON.stringify(a));',
        "} else if (kind === '1.2m') {",
        "  const a = Array.from({length: 4000}, (_, i) => ({id: i, payload: 'p'.repeat(280)}));",
        '  process.stdout.write(JSON.stringify(a));',
        '}',
      ].join('\n'),
    );

    // Run 4 large-seed scripts through Session + ToolRunner:
    // 1) sh() with ~60KB JSON (just over INLINE_CHARS=40k)
    // 2) sh() with ~250KB JSON (escaped newlines, quotes, unicode)
    // 3) sh() with ~1.2MB JSON (exceeds default sandbox maxOutputBytes)
    // 4) MCP call() (~150KB JSON) + fs.list() (>60KB listing) + oversized script return (>24k) with long Gemini callId
    const scriptCalls = [
      {
        id: 'seed_60k',
        name: 'run_script',
        input: {
          title: 'seed 60k sh JSON',
          code: `
            const r = await sh('node emit.mjs 60k');
            if (!r.ok) throw new Error('sh failed: ' + r.output);
            const parsed = JSON.parse(r.output);
            return {count: parsed.length, rawLen: r.output.length, lastId: parsed.at(-1).id};
          `,
        },
      },
      {
        id: 'seed_250k',
        name: 'run_script',
        input: {
          title: 'seed 250k sh JSON with special chars',
          code: `
            const r = await sh('node emit.mjs 250k');
            const parsed = JSON.parse(r.output);
            return {count: parsed.length, rawLen: r.output.length, mid: parsed[400].id};
          `,
        },
      },
      {
        id: 'seed_1_2mb',
        name: 'run_script',
        input: {
          title: 'seed 1.2MB sh JSON',
          code: `
            const r = await sh('node emit.mjs 1.2m');
            const parsed = JSON.parse(r.output);
            return {count: parsed.length, rawLen: r.output.length, last: parsed[3999].id};
          `,
        },
      },
      {
        id: longCallId,
        name: 'run_script',
        input: {
          title: 'seed MCP + fs.list + oversized script return',
          code: `
            const [prs, files] = await Promise.all([
              call('gh_mock', 'list_prs', {count: 500}),
              fs.list('many-files'),
            ]);
            if (!Array.isArray(prs) || prs.length !== 500) {
              throw new Error('unexpected prs: ' + typeof prs);
            }
            if (!Array.isArray(files) || files.length !== ${fileCount}) {
              throw new Error('unexpected files length: ' + files.length);
            }
            return {
              prCount: prs.length,
              lastPr: prs[499].number,
              fileCount: files.length,
              bigSummary: 'S'.repeat(30_000),
            };
          `,
        },
      },
    ];

    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const call = scriptCalls[step++];
        if (call) return callsStep([call.name, call.input, call.id]);

        return textStep('all seeds passed');
      },
    });

    const events: CoreEvent[] = [];
    const session = new Session({
      model,
      sandbox,
      policy: 'yolo',
      watchWorkspace: false,
      loadTools: async () => ({
        tools: {run_script: scriptTool},
        deferred: [bigMcpNamespace],
      }),
      onEvent: e => events.push(e),
    });

    await session.run('run all large seeds');

    const byId = new Map(
      events
        .filter(
          (e): e is Extract<CoreEvent, {type: 'tool.finished'}> =>
            e.type === 'tool.finished',
        )
        .map(e => [e.callId, e]),
    );

    // Seed 1: 60KB sh() JSON
    const res60k = byId.get('seed_60k');
    assert.ok(res60k?.ok, res60k?.output);
    const parsed60k = JSON.parse(res60k.output!) as {
      result: {count: number; rawLen: number; lastId: number};
    };

    assert.equal(parsed60k.result.count, 300);
    assert.ok(parsed60k.result.rawLen > 55_000);
    assert.equal(parsed60k.result.lastId, 299);

    // Seed 2: 250KB sh() JSON
    const res250k = byId.get('seed_250k');
    assert.ok(res250k?.ok, res250k?.output);
    const parsed250k = JSON.parse(res250k.output!) as {
      result: {count: number; rawLen: number; mid: number};
    };

    assert.equal(parsed250k.result.count, 800);
    assert.ok(parsed250k.result.rawLen > 220_000);
    assert.equal(parsed250k.result.mid, 400);

    // Seed 3: 1.2MB sh() JSON
    const res12m = byId.get('seed_1_2mb');
    assert.ok(res12m?.ok, res12m?.output);
    const parsed12m = JSON.parse(res12m.output!) as {
      result: {count: number; rawLen: number; last: number};
    };

    assert.equal(parsed12m.result.count, 4000);
    assert.ok(parsed12m.result.rawLen > 1_100_000);
    assert.equal(parsed12m.result.last, 3999);

    // Seed 4: MCP + fs.list + oversized script output spilled cleanly with long Gemini callId
    const resLong = byId.get(longCallId);
    assert.ok(resLong?.ok, resLong?.output);
    assert.match(resLong.output!, /All of it is saved at /);
    const spillFile = /saved at (\S+?): page/.exec(resLong.output!)?.[1];
    assert.ok(spillFile);
    assert.ok(path.basename(spillFile).length <= 84);
    const savedPayload = JSON.parse(readFileSync(spillFile, 'utf8')) as {
      result: {
        prCount: number;
        lastPr: number;
        fileCount: number;
        bigSummary: string;
      };
    };

    assert.equal(savedPayload.result.prCount, 500);
    assert.equal(savedPayload.result.lastPr, 500);
    assert.equal(savedPayload.result.fileCount, fileCount);
    assert.equal(savedPayload.result.bigSummary.length, 30_000);
    rmSync(spillFile, {force: true});
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script sh() accepts string[] argv and preserves newlines, backticks, quotes, and $ expansions verbatim', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const tool = runScriptTool();
    const ctx = {
      sandbox,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
    };

    const res = await tool.run(
      {
        title: 'Run sh() with argv array',
        code: `
          const body = [
            'Line one.',
            '',
            '- Plan: \`docs/windows-plan.md\`',
            '- Vars: $HOME $(echo nope) "double" \\'single\\' \\\\n',
          ].join('\\n');
          const r = await sh([
            'node',
            '-e',
            'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
            '--',
            body,
            '',
            "it's ok",
          ]);
          return {ok: r.ok, body, received: JSON.parse(r.output)};
        `,
      },
      ctx,
    );

    assert.equal(res.ok, true, res.output);
    const parsed = JSON.parse(res.output) as {
      result: {ok: boolean; body: string; received: string[]};
    };

    assert.equal(parsed.result.ok, true);
    assert.deepEqual(parsed.result.received, [
      parsed.result.body,
      '',
      "it's ok",
    ]);

    assert.match(res.meta?.scriptSteps?.[0]?.subject ?? '', /^node -e /);

    const emptyArgv = await tool.run(
      {title: 'Empty argv fails', code: 'return await sh([]);'},
      ctx,
    );

    assert.equal(emptyArgv.ok, false);
    assert.match(emptyArgv.output, /non-empty string\[\] argv/);

    const nonStringArgv = await tool.run(
      {
        title: 'Non-string argv fails',
        code: 'return await sh(["echo", 123]);',
      },
      ctx,
    );

    assert.equal(nonStringArgv.ok, false);
    assert.match(nonStringArgv.output, /argv\[1\] must be a string/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script does not emit unhandledRejection when an un-awaited fs.list is aborted on script error', async () => {
  const {dir, sandbox} = tempSandbox();
  await sandbox.writeFile('a.txt', 'hello');
  const tool = runScriptTool();
  const rejections: unknown[] = [];

  const onUnhandled = (reason: unknown) => {
    rejections.push(reason);
  };

  process.on('unhandledRejection', onUnhandled);

  try {
    const res = await tool.run(
      {
        title: 'forgot await on fs.list',
        code: `
          const files = fs.list('.', '*');
          for (const f of files) {
            log(f);
          }
        `,
      },
      {
        sandbox,
        callId: 'c-unawaited',
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({}),
      },
    );

    assert.equal(res.ok, false);
    assert.match(res.output, /files is not iterable/);

    // Allow the aborted child process callback to settle.
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual(rejections, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script strips TypeScript annotations and exposes standard web globals', async () => {
  const {dir, sandbox} = tempSandbox();
  const tool = runScriptTool();
  const ctx = {
    sandbox,
    callId: 'c-ts-globals',
    signal: new AbortController().signal,
    onOutput: () => {},
    authorizeTool: async () => ({}),
  };

  try {
    const res = await tool.run(
      {
        title: 'ts syntax and web globals',
        code: `
          interface Item { label: string; count: number }
          const format = (item: Item): string => \`\${item.label}:\${item.count}\`;
          const encoded: string = btoa('hello world');
          const decoded: string = atob(encoded);
          const bytes = new TextEncoder().encode('loop');
          const text = new TextDecoder().decode(bytes);
          const url = new URL('https://example.com/a?x=1');
          const params = new URLSearchParams(url.search);
          const cloned = structuredClone({ok: true});
          return {
            formatted: format({label: 'hits', count: 3} as Item),
            decoded,
            text,
            x: params.get('x'),
            cloned,
          };
        `,
      },
      ctx,
    );

    assert.equal(res.ok, true, res.output);
    const parsed = JSON.parse(res.output) as {
      result: {
        formatted: string;
        decoded: string;
        text: string;
        x: string;
        cloned: {ok: boolean};
      };
    };

    assert.deepEqual(parsed.result, {
      formatted: 'hits:3',
      decoded: 'hello world',
      text: 'loop',
      x: '1',
      cloned: {ok: true},
    });

    const bad = await tool.run(
      {
        title: 'genuine syntax error',
        code: 'const x = {;',
      },
      ctx,
    );

    assert.equal(bad.ok, false);
    assert.match(bad.output, /Unexpected token/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script fs.batchEdit isolates per-file failures and sequential errors report already-applied edits', async () => {
  const {dir, sandbox} = tempSandbox();
  await sandbox.writeFile('a.txt', 'alpha\nbeta\n');
  await sandbox.writeFile('b.txt', 'one\ntwo\n');
  await sandbox.writeFile('c.txt', 'foo\nbar\n');
  const tool = runScriptTool();
  const ctx = {
    sandbox,
    callId: 'c-batch-edit',
    signal: new AbortController().signal,
    onOutput: () => {},
    authorizeTool: async () => ({}),
  };

  try {
    const batchRes = await tool.run(
      {
        title: 'batch edit 3 files with 1 mismatch',
        code: `
          return await fs.batchEdit([
            {path: 'a.txt', edits: [{old_string: 'alpha', new_string: 'ALPHA'}]},
            {path: 'b.txt', edits: [{old_string: 'missing', new_string: 'X'}]},
            {path: 'c.txt', edits: [{old_string: 'foo', new_string: 'FOO'}]},
          ]);
        `,
      },
      ctx,
    );

    assert.equal(batchRes.ok, true, batchRes.output);
    const parsed = JSON.parse(batchRes.output) as {
      result: {
        ok: boolean;
        applied: string[];
        failed: Array<{path: string; error: string}>;
      };
    };

    assert.equal(parsed.result.ok, false);
    assert.deepEqual(parsed.result.applied, ['a.txt', 'c.txt']);
    assert.equal(parsed.result.failed.length, 1);
    assert.equal(parsed.result.failed[0]?.path, 'b.txt');
    assert.match(parsed.result.failed[0]?.error ?? '', /old_string not found/);
    assert.equal(
      readFileSync(path.join(dir, 'a.txt'), 'utf8'),
      'ALPHA\nbeta\n',
    );

    assert.equal(readFileSync(path.join(dir, 'c.txt'), 'utf8'), 'FOO\nbar\n');
    assert.deepEqual(
      batchRes.meta?.scriptSteps?.map(s => ({
        tool: s.tool,
        subject: s.subject,
        status: s.status,
      })),
      [
        {tool: 'multi_edit', subject: 'a.txt', status: 'ok'},
        {tool: 'multi_edit', subject: 'b.txt', status: 'error'},
        {tool: 'multi_edit', subject: 'c.txt', status: 'ok'},
      ],
    );

    const partialRes = await tool.run(
      {
        title: 'sequential edits with mid-batch mismatch',
        code: `
          await fs.edit('a.txt', 'beta', 'BETA');
          await fs.edit('b.txt', 'not-there', 'NOPE');
          await fs.edit('c.txt', 'bar', 'BAR');
          return 'done';
        `,
      },
      ctx,
    );

    assert.equal(partialRes.ok, true, partialRes.output);
    const partialParsed = JSON.parse(partialRes.output) as {
      result: string;
      failedEdits?: Array<{path: string; error: string}>;
    };

    assert.equal(partialParsed.result, 'done');
    assert.equal(partialParsed.failedEdits?.length, 1);
    assert.equal(partialParsed.failedEdits?.[0]?.path, 'b.txt');
    assert.match(partialParsed.failedEdits?.[0]?.error ?? '', /not found/);
    assert.equal(await sandbox.readFile('a.txt'), 'ALPHA\nBETA\n');
    assert.equal(await sandbox.readFile('c.txt'), 'FOO\nBAR\n');

    const crashRes = await tool.run(
      {
        title: 'edit then runtime crash',
        code: `
          await fs.edit('b.txt', 'one', 'ONE');
          throw new Error('unexpected crash');
        `,
      },
      ctx,
    );

    assert.equal(crashRes.ok, false);
    assert.match(
      crashRes.output,
      /Edits already applied to disk before error \(1 file\): b\.txt/,
    );

    // fs.read clamps 0-based offset to 1, and multiEdit accepts camelCase keys
    const ergoRes = await tool.run(
      {
        title: 'zero-based offset and camelCase multiEdit',
        code: `
          const head = await fs.read('a.txt', {offset: 0, limit: 1});
          const camel = await fs.multiEdit('b.txt', [{oldString: 'two', newString: 'TWO'}]);
          return {head, camelOk: camel.ok};
        `,
      },
      ctx,
    );

    assert.equal(ergoRes.ok, true, ergoRes.output);
    const ergoParsed = JSON.parse(ergoRes.output) as {
      result: {head: string; camelOk: boolean};
    };

    assert.equal(ergoParsed.result.head, 'ALPHA');
    assert.equal(ergoParsed.result.camelOk, true);
    assert.equal(await sandbox.readFile('b.txt'), 'ONE\nTWO\n');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script exposes history.{list, search, read} with newest-first search, cross-realm RegExp, tail steps, and raw toolCall reads', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const messages = [
      {role: 'user' as const, content: 'Run checks and dump records'},
      {
        role: 'assistant' as const,
        content: [
          {
            type: 'tool-call' as const,
            toolCallId: 'c_early',
            toolName: 'run_script',
            input: {title: 'Early fixture check', code: 'return 1'},
          },
        ],
      },
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: 'c_early',
            toolName: 'run_script',
            output: {type: 'text' as const, value: 'ERROR old fixture noise'},
          },
        ],
      },
      {
        role: 'assistant' as const,
        content: [
          {
            type: 'tool-call' as const,
            toolCallId: 'c_late',
            toolName: 'run_script',
            input: {title: 'Auth test run', code: 'return 2'},
          },
        ],
      },
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: 'c_late',
            toolName: 'run_script',
            output: {
              type: 'text' as const,
              value: JSON.stringify({
                code: 'ERR_CLOCK_SKEW_417',
                seed: '0x8f4c',
              }),
            },
          },
        ],
      },
    ];

    const otherThread = [
      {role: 'user' as const, content: 'Migration thread'},
      {role: 'assistant' as const, content: 'Cutoff is 2026-10-15.'},
    ];

    const tool = runScriptTool();
    const res = await tool.run(
      {
        title: 'Inspect history via history.*',
        code: `
          const turns = await history.list();
          const tail = await history.list({turn: 1, tail: 1});
          // Cross-realm RegExp + role: "all" + newestFirst default
          const hits = await history.search(/ERR_CLOCK_SKEW|ERROR/i, {role: 'all', limit: 5});
          const raw = await history.read(hits[0].toolCallId);
          const parsed = JSON.parse(raw.output);
          const other = await history.search('2026-10-15', {threadId: 't_other'});
          return {
            totalTurns: turns.totalTurns,
            tailTitle: tail.steps[0].title,
            firstHitCallId: hits[0].toolCallId,
            code: parsed.code,
            otherTurn: other[0].turn,
          };
        `,
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        history: {
          messages: () => messages,
          reader: {
            loadFull: async id => (id === 't_other' ? otherThread : null),
          },
        },
      },
    );

    assert.equal(res.ok, true, res.output);
    const out = JSON.parse(res.output) as {
      result: {
        totalTurns: number;
        tailTitle: string;
        firstHitCallId: string;
        code: string;
        otherTurn: number;
      };
    };

    assert.equal(out.result.totalTurns, 1);
    assert.equal(out.result.tailTitle, 'Auth test run');
    assert.equal(out.result.firstHitCallId, 'c_late');
    assert.equal(out.result.code, 'ERR_CLOCK_SKEW_417');
    assert.equal(out.result.otherTurn, 1);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Session omits standalone read_history in script mode while exposing history.* inside run_script', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const model = new MockLanguageModelV4({
      doStream: [
        callsStep([
          'run_script',
          {
            title: 'Check history availability',
            code: 'const t = await history.list(); return {hasHistory: Boolean(history), turns: t.totalTurns};',
          },
          'c1',
        ]),
        textStep('Done.'),
      ],
    });

    const session = new Session({
      model,
      policy: 'yolo',
      contextWindow: 200_000,
      sandbox,
      loadTools: async () => scriptModeProvider(),
      memory: {
        model: {model},
        observeOnFinish: false,
      },
      onEvent: () => {},
    });

    await session.handle({type: 'session.message', text: 'check history'});
    await session.settled();

    const offeredTools = model.doStreamCalls[0]?.tools?.map(t => t.name) ?? [];
    assert.ok(offeredTools.includes('run_script'));
    assert.ok(!offeredTools.includes('read_history'));

    const toolResult = JSON.stringify(model.doStreamCalls[1]?.prompt);
    assert.match(toolResult, /\\"hasHistory\\":true/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('history.search searches compacted AND uncompacted prior turns while skipping only the active turn', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const {withObservation, withResume} =
      await import('../../src/intelligence/memory/marks.ts');

    const {modelView} = await import('../../src/intelligence/memory/view.ts');

    const messages: ModelMessage[] = [
      {role: 'user', content: 'turn 1: set TOKEN=alpha_v1'},
      withObservation({role: 'assistant', content: 'Set TOKEN=alpha_v1.'}, {
        observations: 'obs',
        tokens: 10,
        at: 1,
        files: {},
      } as never),
      withResume(
        {role: 'user', content: 'turn 2 (uncompacted): change TOKEN=beta_v2'},
        {from: 2, observation: 1, changed: []},
      ),
      {role: 'assistant', content: 'Updated TOKEN=beta_v2.'},
      {role: 'user' as const, content: 'turn 3 (active): what is TOKEN?'},
    ];

    // Verify modelView references history.* inside run_script rather than read_history
    const viewStr = JSON.stringify(modelView(messages));
    assert.match(viewStr, /history\.\* inside run_script/);
    assert.doesNotMatch(viewStr, /Call read_history/);

    const tool = runScriptTool();
    const res = await tool.run(
      {
        title: 'Search across compacted and uncompacted turns',
        code: `
          const prior = await history.search(/TOKEN/);
          const withActive = await history.search(/TOKEN/, {includeCurrentTurn: true});
          return {
            priorTurns: [...new Set(prior.map(h => h.turn))].sort(),
            activeTurns: [...new Set(withActive.map(h => h.turn))].sort(),
          };
        `,
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        history: {messages: () => messages},
      },
    );

    assert.equal(res.ok, true);
    const out = JSON.parse(res.output);
    assert.deepEqual(out.result.priorTurns, [1, 2]);
    assert.deepEqual(out.result.activeTurns, [1, 2, 3]);
    assert.ok(
      res.meta?.scriptSteps?.every(
        s => s.tool === 'read_history' && s.subject === 'TOKEN',
      ),
      'traced history.search should record pattern as subject',
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('history.read validates inputs, supports include_tool_results alias, and uses scriptMode hint', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const bigOutput = 'X'.repeat(500);
    const messages: ModelMessage[] = [
      {role: 'user', content: 'run dump'},
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'c_big',
            toolName: 'sh',
            input: {command: 'dump'},
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c_big',
            toolName: 'sh',
            output: {type: 'text', value: bigOutput},
          },
        ],
      },
      {role: 'assistant' as const, content: 'done'},
    ];

    const tool = runScriptTool();
    const res = await tool.run(
      {
        title: 'Test history.read edge cases',
        code: `
          const collapsed = await history.read({turn: 1});
          const expandedSnake = await history.read({turn: 1, include_tool_results: true});
          const reversedSteps = await history.read({turn: 1, steps: [2, 1]});
          const singleStep = await history.read({turn: 1, steps: [1]});
          let badStepsErr = '';
          try { await history.read({turn: 1, steps: 'bad'}); } catch (e) { badStepsErr = e.message; }
          let emptyErr = '';
          try { await history.read(); } catch (e) { emptyErr = e.message; }
          return {
            hasCamelHint: collapsed.includes('includeToolResults: true'),
            hasBigInSnake: expandedSnake.includes('X'.repeat(100)),
            hasUserInReversed: reversedSteps.includes('run dump'),
            hasSingleStep: singleStep.includes('run dump'),
            badStepsErr,
            emptyErr,
          };
        `,
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        history: {messages: () => messages},
      },
    );

    assert.equal(res.ok, true);
    const out = JSON.parse(res.output);
    assert.equal(out.result.hasCamelHint, true);
    assert.equal(out.result.hasBigInSnake, true);
    assert.equal(out.result.hasUserInReversed, true);
    assert.equal(out.result.hasSingleStep, true);
    assert.match(out.result.badStepsErr, /fromStep, toStep/);
    assert.match(out.result.emptyErr, /Pass turn or toolCallId/);
    assert.equal(res.meta?.scriptSteps?.[0]?.subject, 'turn 1');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('history.* isolates message mutation, handles tail turns, case-sensitive regex, object search, steps:0, NaN limits, and undefined tool outputs', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const liveInput = {title: '', sql: 'SELECT 1'};
    const messages: ModelMessage[] = [
      {role: 'user', content: 'Turn 1: Foo lowercase foo'},
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'c_mut',
            toolName: 'sh',
            input: liveInput,
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c_mut',
            toolName: 'sh',
            output: undefined as never,
          },
        ],
      },
      {role: 'user', content: 'Turn 2: second'},
      {role: 'assistant', content: 'done 2'},
      {role: 'user', content: 'Turn 3: third'},
      {role: 'assistant', content: 'done 3'},
      {role: 'user', content: 'Turn 4: fourth'},
      {role: 'assistant', content: 'done 4'},
      {role: 'user', content: 'Turn 5: active'},
    ];

    const tool = runScriptTool();
    const res = await tool.run(
      {
        title: 'Test history hardening',
        code: `
          const rec = await history.read({tool_call_id: 'c_mut'});
          rec.input.sql = 'MUTATED';
          const tailTurns = await history.list({tail: 2});
          const turn1Steps = await history.list({turn: 1, tail: Number.NaN});
          const sensitive = await history.search(/Foo/, {limit: Number.NaN});
          const objSearch = await history.search({pattern: 'second'});
          const zeroStep = await history.read({turn: 1, steps: 0});
          return {
            tailTurnNums: tailTurns.turns.map(t => t.turn),
            stepPreview: turn1Steps.steps[1].preview,
            sensitiveCount: sensitive.length,
            sensitiveLine: sensitive[0]?.line,
            objSearchTurns: objSearch.map(h => h.turn),
            zeroStep,
          };
        `,
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        history: {messages: () => messages},
      },
    );

    assert.equal(res.ok, true, res.output);
    const out = JSON.parse(res.output);
    // Live session message input must NOT be mutated by VM script.
    assert.equal(liveInput.sql, 'SELECT 1');
    // history.list({tail: 2}) returns last 2 turns (4 and 5), not turns 1 and 2.
    assert.deepEqual(out.result.tailTurnNums, [4, 5]);
    // Empty title falls back to JSON preview instead of empty string.
    assert.match(out.result.stepPreview, /SELECT 1/);
    // Case-sensitive /Foo/ matches only "Turn 1: Foo lowercase foo" (1 line, not case-folded) and respects cap.
    assert.equal(out.result.sensitiveCount, 1);
    assert.match(out.result.sensitiveLine, /Foo/);
    // Object-arg history.search({pattern}) unwraps cleanly.
    assert.deepEqual(out.result.objSearchTurns, [2]);
    // steps: 0 does not silently return the whole turn.
    assert.equal(out.result.zeroStep, '');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('history.search includes mid-turn compacted messages of the current turn and history.list pages parallel calls by step', async () => {
  const {dir, sandbox} = tempSandbox();

  try {
    const tool = runScriptTool();
    const {withObservation, withResume} =
      await import('../../src/intelligence/memory/marks.ts');

    const m0: ModelMessage = {role: 'user', content: 'Turn 1 question'};
    const m1: ModelMessage = {role: 'assistant', content: 'Turn 1 answer'};
    const m2: ModelMessage = {role: 'user', content: 'Turn 2 long task'};
    // Step 2 of turn 2: assistant makes TWO parallel tool calls (must share step 2, not inflate totalSteps).
    const m3: ModelMessage = {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'p1',
          toolName: 'sh',
          input: {command: 'cmd1'},
        },
        {
          type: 'tool-call',
          toolCallId: 'p2',
          toolName: 'sh',
          input: {command: 'cmd2'},
        },
      ],
    };

    const m4: ModelMessage = withObservation(
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'p1',
            toolName: 'sh',
            output: {type: 'text', value: 'MIDTURN_COMPACTED_NEEDLE_999'},
          },
          {
            type: 'tool-result',
            toolCallId: 'p2',
            toolName: 'sh',
            output: {type: 'text', value: 'second parallel result'},
          },
        ],
      },
      {
        text: 'Observed mid-turn',
        tokens: 10,
        at: Date.now(),
        files: {},
      } as never,
    );

    // Mid-turn resume starts at index 5 (uncompacted tail of turn 2).
    const m5: ModelMessage = withResume(
      {role: 'assistant', content: 'UNCOMPACTED_TAIL_SHOULD_SKIP'},
      {from: 5, observation: 4, changed: []},
    );

    const messages: ModelMessage[] = [m0, m1, m2, m3, m4, m5];

    const res = await tool.run(
      {
        title: 'Test mid-turn compacted search and parallel step paging',
        code: `
          const compactedHits = await history.search('MIDTURN_COMPACTED_NEEDLE_999');
          const tailHits = await history.search('UNCOMPACTED_TAIL_SHOULD_SKIP');
          const listed = await history.list({turn: 2});
          const lastStep = await history.list({turn: 2, tail: 1});
          const lastRead = await history.read({turn: 2, steps: listed.totalSteps});
          return {
            compactedHitCount: compactedHits.length,
            compactedToolCallId: compactedHits[0]?.toolCallId,
            tailHitCount: tailHits.length,
            totalSteps: listed.totalSteps,
            lastStepTools: lastStep.steps.map(s => s.toolCallId ?? s.role),
            lastReadHasTail: lastRead.includes('UNCOMPACTED_TAIL_SHOULD_SKIP'),
            step2Tail: (await history.list({turn: 2, offset: 1, limit: 1})).steps.map(s => s.toolCallId),
          };
        `,
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
        history: {messages: () => messages},
      },
    );

    assert.equal(res.ok, true, res.output);
    const out = JSON.parse(res.output);
    assert.equal(out.result.compactedHitCount, 1);
    assert.equal(out.result.compactedToolCallId, 'p1');
    assert.equal(out.result.tailHitCount, 0);
    // Turn 2 has 3 steps: user (1), parallel tool-call assistant (2), assistant tail (3).
    assert.equal(out.result.totalSteps, 3);
    assert.deepEqual(out.result.step2Tail, ['p1', 'p2']);
    assert.deepEqual(out.result.lastStepTools, ['assistant']);
    assert.equal(out.result.lastReadHasTail, true);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script binds namespace aliases as shorthand globals (e.g. loop.loop_mcp -> werk.werk_mcp)', async () => {
  const {dir, sandbox} = tempSandbox();
  const ns: ToolNamespace = {
    ...makeNamespace(() => {}),
    name: 'werk',
    aliases: ['loop'],
    toolAliases: {loop_read_item: 'read_item'},
  };

  try {
    const res = await runScriptTool({namespaces: [ns]}).run(
      {
        title: 'alias shorthand',
        code: [
          "const a = await loop.loop_read_item({id: 'legacy'});",
          "const b = await werk.read_item({id: 'canonical'});",
          'return {a, b};',
        ].join('\n'),
      },
      {
        sandbox,
        signal: new AbortController().signal,
        onOutput: () => {},
      },
    );

    assert.equal(res.ok, true, res.output);
    const out = JSON.parse(res.output) as {
      result: {a: {id: string; ok: boolean}; b: {id: string; ok: boolean}};
    };

    assert.deepEqual(out.result, {
      a: {id: 'legacy', ok: true},
      b: {id: 'canonical', ok: true},
    });
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script always surfaces detached backgroundJobs on return, timeout, and error', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();

  try {
    const ctx = {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
    };

    // 1. Normal return when the script ignores sh()'s {running: true, job} result
    const returned = await runScriptTool().run(
      {
        title: 'ignored detached sh',
        code: `
          await sh('sleep 30', {timeoutMs: 1000});
          return {done: true};
        `,
      },
      ctx,
    );

    assert.equal(returned.ok, true, returned.output);
    const retParsed = JSON.parse(returned.output) as {
      result: {done: boolean};
      backgroundJobs?: Array<{id: string; command: string}>;
    };

    assert.equal(retParsed.result.done, true);
    assert.equal(retParsed.backgroundJobs?.length, 1);
    assert.match(retParsed.backgroundJobs![0]!.id, /^job_/);
    jobs.stopAll();

    // 2. Script timeout after a sh() detached
    const timed = await runScriptTool().run(
      {
        title: 'timed out after detached sh',
        timeout_ms: 4500,
        code: `
          await sh('sleep 30', {timeoutMs: 1000});
          await new Promise(r => setTimeout(r, 10_000));
        `,
      },
      ctx,
    );

    assert.equal(timed.ok, true, timed.output);
    const timedParsed = JSON.parse(timed.output) as {
      timedOut: boolean;
      backgroundJobs?: Array<{id: string; command: string}>;
    };

    assert.equal(timedParsed.timedOut, true);
    assert.equal(timedParsed.backgroundJobs?.length, 1);
    assert.match(timedParsed.backgroundJobs![0]!.id, /^job_/);
    jobs.stopAll();

    // 3. Script error after a sh() detached
    const errored = await runScriptTool().run(
      {
        title: 'threw after detached sh',
        code: `
          await sh('sleep 30', {timeoutMs: 1000});
          throw new Error('boom after detach');
        `,
      },
      ctx,
    );

    assert.equal(errored.ok, false);
    assert.match(errored.output, /boom after detach/);
    assert.match(
      errored.output,
      /Background commands still running from this script/,
    );

    assert.ok(errored.output.includes('bg.wait(id)'));
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('short run_script timeouts can start sh(), while scripts near their deadline refuse to spawn zombie jobs', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();

  try {
    const ctx = {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
    };

    // Short scripts (timeout_ms < 4s) still have room to start a shell command.
    const shortOk = await runScriptTool().run(
      {
        title: 'short script runs sh',
        timeout_ms: 3500,
        code: `return (await sh('echo short-ok')).output.trim();`,
      },
      ctx,
    );

    assert.equal(shortOk.ok, true, shortOk.output);
    assert.equal(
      (JSON.parse(shortOk.output) as {result: string}).result,
      'short-ok',
    );

    // Near the end of its timeout_ms budget, sh() is refused instead of spawning a zombie job.
    const res = await runScriptTool().run(
      {
        title: 'deadline cliff',
        timeout_ms: 3500,
        code: `
          await new Promise(r => setTimeout(r, 1500));
          await sh('sleep 30');
        `,
      },
      ctx,
    );

    assert.equal(res.ok, false);
    assert.match(
      res.output,
      /Not enough time left before run_script timeout_ms/,
    );

    assert.equal(jobs.runningBackground().length, 0);
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('jobs.wake() does not prematurely detach a foreground sh() inside run_script', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();

  try {
    setTimeout(() => jobs.wake(), 200);
    const res = await runScriptTool().run(
      {
        title: 'sh ignores wake',
        code: `
          const r = await sh('sleep 0.5 && echo completed');
          return {ok: r.ok, running: r.running, out: r.output.trim()};
        `,
      },
      {
        sandbox,
        jobs,
        signal: new AbortController().signal,
        onOutput: () => {},
        authorizeTool: async () => ({}),
      },
    );

    assert.equal(res.ok, true, res.output);
    const {result} = JSON.parse(res.output) as {
      result: {ok: boolean; running?: boolean; out: string};
    };

    assert.equal(result.ok, true);
    assert.equal(result.running, undefined);
    assert.equal(result.out, 'completed');
    assert.equal(jobs.runningBackground().length, 0);
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('bg.wait(scriptId) clamps to run_script timeout_ms, wakes on jobs.wake(), and bg.stop(scriptId) settles and reports detached jobs', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  const tool = runScriptTool();

  try {
    const ctx = {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
    };

    // Start a background script that detaches a job and then runs a long sleep.
    const started = await tool.run(
      {
        title: 'bg script with detached job',
        background: true,
        code: `
          await sh('sleep 30', {timeoutMs: 1000});
          await sh('sleep 30');
        `,
      },
      ctx,
    );

    const {scriptId} = JSON.parse(started.output) as {scriptId: string};

    // 1. bg.wait(scriptId, 60000) inside a timeout_ms: 4500 script returns cleanly before script timeout.
    const capped = await tool.run(
      {
        title: 'capped wait',
        timeout_ms: 4500,
        code: `return await bg.wait(${JSON.stringify(scriptId)}, 60000);`,
      },
      ctx,
    );

    assert.equal(capped.ok, true, capped.output);
    const cappedParsed = JSON.parse(capped.output) as {
      timedOut?: boolean;
      result: {status: string; backgroundJobs?: Array<{id: string}>};
    };

    assert.equal(cappedParsed.timedOut, undefined);
    assert.equal(cappedParsed.result.status, 'running');
    assert.equal(cappedParsed.result.backgroundJobs?.length, 1);

    // 2. bg.wait(scriptId, 30000) wakes immediately when jobs.wake() fires (mid-turn steer).
    const t0 = Date.now();
    setTimeout(() => jobs.wake(), 250);
    const woken = await tool.run(
      {
        title: 'woken wait',
        code: `return await bg.wait(${JSON.stringify(scriptId)}, 30000);`,
      },
      ctx,
    );

    assert.equal(woken.ok, true, woken.output);
    assert.ok(Date.now() - t0 < 5000);
    const wokenParsed = JSON.parse(woken.output) as {
      result: {status: string; note?: string};
    };

    assert.equal(wokenParsed.result.status, 'running');
    assert.match(wokenParsed.result.note ?? '', /user sent a message/);

    // 3. bg.stop(scriptId) settles the script's in-flight sh() and reports its detached backgroundJobs.
    const stopped = await tool.run(
      {
        title: 'stop bg script',
        code: `return await bg.stop(${JSON.stringify(scriptId)});`,
      },
      ctx,
    );

    assert.equal(stopped.ok, true, stopped.output);
    const stoppedParsed = JSON.parse(stopped.output) as {
      result: {status: string; backgroundJobs?: Array<{id: string}>};
    };

    assert.equal(stoppedParsed.result.status, 'stopped');
    assert.equal(stoppedParsed.result.backgroundJobs?.length, 1);
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('bg.wait(jobId) reports stoppedBy: user and warns not to restart when the user stops the job', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  const tool = runScriptTool();

  try {
    const ctx = {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
    };

    const started = await tool.run(
      {
        title: 'start slow job',
        code: `return await sh('sleep 30', {timeoutMs: 1000});`,
      },
      ctx,
    );

    const {result} = JSON.parse(started.output) as {result: {job: string}};
    setTimeout(() => jobs.stop(result.job, 'user'), 250);

    const waited = await tool.run(
      {
        title: 'wait on user-stopped job',
        code: `return await bg.wait(${JSON.stringify(result.job)}, 10000);`,
      },
      ctx,
    );

    assert.equal(waited.ok, true, waited.output);
    const parsed = JSON.parse(waited.output) as {
      result: {status: string; stoppedBy?: string; note?: string};
    };

    assert.equal(parsed.result.status, 'stopped');
    assert.equal(parsed.result.stoppedBy, 'user');
    assert.match(
      parsed.result.note ?? '',
      /The user stopped it: don't restart/,
    );
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('bg.wait(jobId) returns immediately when already steered, and bg.wait(unknownScript) explains restart loss', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  const tool = runScriptTool();

  try {
    let steered = false;
    const ctx = {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
      steered: () => steered,
    };

    const started = await tool.run(
      {
        title: 'start slow job',
        code: `return await sh('sleep 30', {timeoutMs: 1000});`,
      },
      ctx,
    );

    const {result} = JSON.parse(started.output) as {result: {job: string}};

    steered = true;
    const t0 = Date.now();
    const waited = await tool.run(
      {
        title: 'wait while already steered',
        code: `return await bg.wait(${JSON.stringify(result.job)}, 30000);`,
      },
      ctx,
    );

    assert.equal(waited.ok, true, waited.output);
    assert.ok(Date.now() - t0 < 2000);
    const parsed = JSON.parse(waited.output) as {
      result: {status: string; note?: string};
    };

    assert.equal(parsed.result.status, 'running');
    assert.match(parsed.result.note ?? '', /user sent a message/);

    const missing = await tool.run(
      {
        title: 'wait unknown bg script',
        code: `return await bg.wait('scr_missing', 1000);`,
      },
      ctx,
    );

    assert.equal(missing.ok, false);
    assert.match(
      missing.output,
      /not found in the current session.*app restart/,
    );
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('repeated bg.wait() loop after a user steer does not starve the event loop, and background scripts ignore user steers', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  const tool = runScriptTool();

  try {
    let steered = true;
    const ctx = {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
      steered: () => steered,
    };

    // 1. A tight while loop calling bg.wait(jobId) while steered stays true yields and lets the job finish.
    const started = await tool.run(
      {
        title: 'start brief job',
        code: `return await sh('sleep 1.4 && echo done-loop', {timeoutMs: 1000});`,
      },
      ctx,
    );

    const {result} = JSON.parse(started.output) as {result: {job: string}};

    const looped = await tool.run(
      {
        title: 'loop bg.wait while steered',
        timeout_ms: 5000,
        code: `
          let iterations = 0;
          let last;
          while (iterations < 10) {
            iterations++;
            last = await bg.wait(${JSON.stringify(result.job)}, 3000);
            if (last.status !== 'running') break;
          }
          return {iterations, status: last.status, out: last.output.trim()};
        `,
      },
      ctx,
    );

    assert.equal(looped.ok, true, looped.output);
    const loopParsed = JSON.parse(looped.output) as {
      result: {iterations: number; status: string; out: string};
    };

    assert.equal(loopParsed.result.status, 'exited');
    assert.ok(loopParsed.result.iterations <= 3);
    assert.match(loopParsed.result.out, /done-loop/);

    // 2. A background script waiting on another background script is NOT interrupted by user steers / jobs.wake().
    steered = false;
    const worker = await tool.run(
      {
        title: 'worker bg script',
        background: true,
        code: `
          await new Promise(r => setTimeout(r, 600));
          return 'worker-finished';
        `,
      },
      ctx,
    );

    const {scriptId: workerId} = JSON.parse(worker.output) as {
      scriptId: string;
    };

    const watcher = await tool.run(
      {
        title: 'watcher bg script',
        background: true,
        code: `
          const w = await bg.wait(${JSON.stringify(workerId)}, 5000);
          return {status: w.status, result: w.result, note: w.note};
        `,
      },
      ctx,
    );

    const {scriptId: watcherId} = JSON.parse(watcher.output) as {
      scriptId: string;
    };

    // Simulate a user sending a steer mid-wait in a foreground turn.
    setTimeout(() => {
      steered = true;
      jobs.wake();
    }, 150);

    // Wait for watcher to finish (with steered = false for our foreground waiter so it doesn't wake early).
    await new Promise(r => setTimeout(r, 900));
    const statusRes = await tool.run(
      {
        title: 'check watcher status',
        code: `return bg.status(${JSON.stringify(watcherId)});`,
      },
      ctx,
    );

    assert.equal(statusRes.ok, true, statusRes.output);
    const watcherStatus = JSON.parse(statusRes.output) as {
      result: {
        status: string;
        result?: {status: string; result?: string; note?: string};
      };
    };

    assert.equal(watcherStatus.result.status, 'completed');
    assert.equal(watcherStatus.result.result?.status, 'completed');
    assert.equal(watcherStatus.result.result?.result, 'worker-finished');
    assert.equal(watcherStatus.result.result?.note, undefined);
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script pauses timeout during slow approvals for sh(git push), fs.write, MCP call(), and askApproval, and gives sh() full post-approval budget', async t => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  t.after(() => {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  });

  let mutated = 0;
  const ns = makeNamespace(() => mutated++);
  ns.tools.gated_ask = toolFromDef({
    description: 'Tool that calls askApproval directly',
    readOnly: true,
    schema: z.object({label: z.string()}),
    async run({label}, runCtx) {
      const decision = await runCtx.askApproval!({
        decision: 'ask',
        action: {
          kind: 'mcp',
          server: 'demo',
          tool: 'gated_ask',
          input: {label},
        },
      });

      return ok(JSON.stringify({label, approved: decision.approved}), label);
    },
  });

  // 1) Direct run_script test: approval waits 1400ms (exceeding timeout_ms = 1200ms) for sh(), fs.write(), and MCP call(),
  // plus nested askApproval. Then sh() runs a 400ms command and completes with its full post-approval budget.
  let authCalls = 0;
  const tool = runScriptTool({namespaces: [ns]});
  const directRes = await tool.run(
    {
      title: 'slow approvals across sh, fs.write, call, askApproval',
      timeout_ms: 1200,
      code: `
        const shRes = await sh('sleep 0.35 && echo pushed-ok');
        await fs.write('approved.txt', 'hello-approved');
        const mcpRes = await call('demo', 'delete_item', {id: 'item-1'});
        const askRes = await call('demo', 'gated_ask', {label: 'check'});
        return {
          shOk: shRes.ok,
          shRunning: shRes.running ?? false,
          shOut: shRes.output.trim(),
          file: await fs.read('approved.txt'),
          mcpRes,
          askRes,
        };
      `,
    },
    {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async (_def, _input, name, opts) => {
        if (
          name === 'run_command' ||
          name === 'write_file' ||
          name === 'demo.delete_item'
        ) {
          authCalls++;
          const wait = () =>
            new Promise<Record<string, never>>(r =>
              setTimeout(() => r({}), 700),
            );

          return opts?.onWait ? opts.onWait(wait) : wait();
        }

        return {};
      },
      askApproval: async (_gate, opts) => {
        const wait = () =>
          new Promise<{approved: boolean}>(r =>
            setTimeout(() => r({approved: true}), 700),
          );

        return opts?.onWait ? opts.onWait(wait) : wait();
      },
    },
  );

  assert.equal(directRes.ok, true, directRes.output);
  const directParsed = JSON.parse(directRes.output) as {
    timedOut?: boolean;
    result: {
      shOk: boolean;
      shRunning: boolean;
      shOut: string;
      file: string;
      mcpRes: {deleted: string};
      askRes: {label: string; approved: boolean};
    };
  };

  assert.equal(directParsed.timedOut, undefined);
  assert.equal(directParsed.result.shOk, true);
  assert.equal(directParsed.result.shRunning, false);
  assert.equal(directParsed.result.shOut, 'pushed-ok');
  assert.equal(directParsed.result.file, 'hello-approved');
  assert.deepEqual(directParsed.result.mcpRes, {deleted: 'item-1'});
  assert.deepEqual(directParsed.result.askRes, {
    label: 'check',
    approved: true,
  });

  assert.equal(mutated, 1);
  assert.equal(authCalls, 3);

  // 2) Full Session test under auto policy: sh('git push ...') hits DANGEROUS_COMMANDS approval,
  // waits longer than timeout_ms (1500ms wait vs 1200ms timeout_ms), and succeeds after approval.
  const bareDir = path.join(dir, 'remote.git');
  const repoDir = path.join(dir, 'repo');
  mkdirSync(bareDir, {recursive: true});
  mkdirSync(repoDir, {recursive: true});
  await sandbox.exec(
    'git init --bare remote.git && git init repo && cd repo && git config user.email test@example.com && git config user.name Test && echo hi > a.txt && git add a.txt && git commit -m init && git remote add origin ../remote.git',
  );

  const model = new MockLanguageModelV4({
    doStream: [
      callsStep([
        'run_script',
        {
          title: 'git push after slow approval',
          timeout_ms: 1200,
          code: `
            const r = await sh('git push origin HEAD', {cwd: 'repo'});
            return {ok: r.ok, running: r.running ?? false, hasUsage: r.output.length > 0};
          `,
        },
        'push-call',
      ]),
      textStep('done'),
    ],
  });

  let pushOutput: string | undefined;
  let approvalGates = 0;
  const session = new Session({
    model,
    sandbox,
    policy: 'auto',
    watchWorkspace: false,
    onEvent: event => {
      if (event.type === 'approval.request') {
        if (
          event.action.kind === 'exec' &&
          /git\s+push/.test(event.action.command)
        ) {
          approvalGates++;
        }

        setTimeout(() => {
          void session.handle({
            type: 'approval.respond',
            requestId: event.requestId,
            decision: 'approve',
          });
        }, 1500);
      } else if (
        event.type === 'tool.finished' &&
        event.callId === 'push-call'
      ) {
        pushOutput = event.output;
      }
    },
    loadTools: () =>
      harnessTools({
        skills: {projectDirs: [dir], home: dir, appDir: dir},
      }),
  });

  t.after(() => session.dispose());

  assert.equal((await session.run('Run git push.')).status, 'completed');
  assert.equal(approvalGates, 1);
  assert.ok(pushOutput);
  const pushParsed = JSON.parse(pushOutput) as {
    timedOut?: boolean;
    result: {ok: boolean; running: boolean; hasUsage: boolean};
  };

  assert.equal(pushParsed.timedOut, undefined);
  assert.equal(pushParsed.result.ok, true);
  assert.equal(pushParsed.result.running, false);
  assert.equal(pushParsed.result.hasUsage, true);
});

test('run_script handles overlapping parallel approvals without double-counting or losing post-approval timeout enforcement', async t => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  t.after(() => {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  });

  let mutated = 0;
  const ns = makeNamespace(() => mutated++);
  const tool = runScriptTool({namespaces: [ns]});

  // Overlapping approvals: call 1 waits 800ms, call 2 waits 1400ms (both exceed timeout_ms = 1000ms).
  // Both should complete cleanly without timing out.
  let seq = 0;
  const parallelOk = await tool.run(
    {
      title: 'parallel approvals succeed',
      timeout_ms: 1000,
      code: `
        const [a, b] = await Promise.all([
          sh('echo parallel-sh'),
          call('demo', 'delete_item', {id: 'p1'}),
        ]);
        return {a: a.output.trim(), b};
      `,
    },
    {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async (_def, _input, _name, opts) => {
        const delay = ++seq === 1 ? 800 : 1400;
        const wait = () =>
          new Promise<Record<string, never>>(r =>
            setTimeout(() => r({}), delay),
          );

        return opts?.onWait ? opts.onWait(wait) : wait();
      },
    },
  );

  assert.equal(parallelOk.ok, true, parallelOk.output);
  const okParsed = JSON.parse(parallelOk.output) as {
    timedOut?: boolean;
    result: {a: string; b: {deleted: string}};
  };

  assert.equal(okParsed.timedOut, undefined);
  assert.equal(okParsed.result.a, 'parallel-sh');
  assert.deepEqual(okParsed.result.b, {deleted: 'p1'});
  assert.equal(mutated, 1);

  // After overlapping approvals resume, the remaining execution budget is still enforced on a subsequent hang.
  const startHang = Date.now();
  const hangAfterApproval = await tool.run(
    {
      title: 'timer still fires after parallel approvals resume',
      timeout_ms: 1000,
      code: `
        await Promise.all([
          fs.write('p1.txt', '1'),
          fs.write('p2.txt', '2'),
        ]);
        await new Promise(r => setTimeout(r, 3000));
        return 'should-not-reach';
      `,
    },
    {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async (_def, _input, _name, opts) => {
        const wait = () =>
          new Promise<Record<string, never>>(r => setTimeout(() => r({}), 600));

        return opts?.onWait ? opts.onWait(wait) : wait();
      },
    },
  );

  const elapsed = Date.now() - startHang;
  assert.equal(hangAfterApproval.ok, true, hangAfterApproval.output);
  const hangParsed = JSON.parse(hangAfterApproval.output) as {
    timedOut?: boolean;
  };

  assert.equal(hangParsed.timedOut, true);
  // 600ms paused approval + ~1000ms active timeout; must not wait the full 3000ms hang.
  assert.ok(
    elapsed >= 1300 && elapsed < 2600,
    `unexpected elapsed ${elapsed}ms`,
  );
});

test('run_script aborts promptly on ctx.signal and bg.stop while paused on approval without spawning commands', async t => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  t.after(() => {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  });

  const tool = runScriptTool();

  // 1) Foreground turn abort while paused on approval cancels immediately and never spawns sh().
  const turnAbort = new AbortController();
  let resolveAuth!: (v: Record<string, never>) => void;
  let authStarted!: () => void;
  const authStartedPromise = new Promise<void>(r => (authStarted = r));

  const fgPromise = tool.run(
    {
      title: 'abort while waiting on approval',
      timeout_ms: 5000,
      code: `
        await sh('touch should-not-exist-fg.txt');
        return 'done';
      `,
    },
    {
      sandbox,
      jobs,
      signal: turnAbort.signal,
      onOutput: () => {},
      authorizeTool: () => {
        authStarted();

        return new Promise(r => {
          resolveAuth = r;
        });
      },
    },
  );

  await authStartedPromise;
  const abortStart = Date.now();
  turnAbort.abort();
  const fgRes = await fgPromise;
  const abortElapsed = Date.now() - abortStart;

  // Even if the stale approval later resolves, the command must never spawn.
  resolveAuth({});
  await new Promise(r => setTimeout(r, 100));

  assert.equal(fgRes.ok, false);
  assert.match(fgRes.output, /aborted/i);
  assert.ok(abortElapsed < 500, `foreground abort took ${abortElapsed}ms`);
  assert.throws(() => readFileSync(path.join(dir, 'should-not-exist-fg.txt')));

  // 2) bg.stop(scriptId) while a background script is paused on approval aborts the approval signal
  // (dismissing the pending card), stops promptly, and never spawns sh().
  let resolveBgAuth!: (v: Record<string, never>) => void;
  let bgAuthSignal: AbortSignal | undefined;
  let bgAuthStarted!: () => void;
  const bgAuthStartedPromise = new Promise<void>(r => (bgAuthStarted = r));

  const bgStartRes = await tool.run(
    {
      title: 'bg script waiting on approval',
      background: true,
      code: `
        await sh('touch should-not-exist-bg.txt');
        return 'done';
      `,
    },
    {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: (_def, _input, _name, opts) => {
        bgAuthSignal = opts?.signal;
        bgAuthStarted();

        return new Promise(r => {
          resolveBgAuth = r;
        });
      },
    },
  );

  assert.equal(bgStartRes.ok, true, bgStartRes.output);
  const {scriptId} = JSON.parse(bgStartRes.output) as {scriptId: string};
  await bgAuthStartedPromise;

  const stopStart = Date.now();
  const stopRes = await tool.run(
    {
      title: 'stop bg script while awaiting approval',
      code: `return await bg.stop(${JSON.stringify(scriptId)});`,
    },
    {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
    },
  );

  const stopElapsed = Date.now() - stopStart;

  resolveBgAuth({});
  await new Promise(r => setTimeout(r, 100));

  assert.equal(stopRes.ok, true, stopRes.output);
  const stopParsed = JSON.parse(stopRes.output) as {
    result: {id: string; status: string};
  };

  assert.equal(stopParsed.result.status, 'stopped');
  // Must abort the approval signal (dismissing any open card) and settle promptly without waiting 3s.
  assert.equal(bgAuthSignal?.aborted, true);
  assert.ok(stopElapsed < 1000, `bg.stop took ${stopElapsed}ms`);
  assert.throws(() => readFileSync(path.join(dir, 'should-not-exist-bg.txt')));

  // 3) Automatic policy checks (which do not invoke onWait) stay on run_script's execution budget and still time out.
  const stalledPolicyRes = await tool.run(
    {
      title: 'stalled automatic policy check still times out',
      timeout_ms: 1000,
      code: `
        await fs.write('stalled.txt', 'data');
        return 'should-not-reach';
      `,
    },
    {
      sandbox,
      jobs,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => {
        await new Promise(r => setTimeout(r, 2500));

        return {};
      },
    },
  );

  assert.equal(stalledPolicyRes.ok, true, stalledPolicyRes.output);
  assert.equal(
    (JSON.parse(stalledPolicyRes.output) as {timedOut?: boolean}).timedOut,
    true,
  );

  assert.throws(() => readFileSync(path.join(dir, 'stalled.txt')));
});

test('run_script respects reviewProfile limits, sets meta.readOnly, and uses fs.read/fs.search error names', async () => {
  const {dir, sandbox} = tempSandbox();
  await sandbox.writeFile(
    'lines.txt',
    Array.from({length: 10}, (_, i) => `match line ${i + 1}`).join('\n'),
  );

  const tool = runScriptTool();
  const ctx = {
    sandbox,
    callId: 'c-review-ro',
    signal: new AbortController().signal,
    onOutput: () => {},
    authorizeTool: async () => ({}),
    reviewProfile: {readLines: 3, searchMatches: 2},
  };

  try {
    const readOnlyRes = await tool.run(
      {
        title: 'capped read and search',
        code: `
          const capped = await fs.read('lines.txt');
          const explicit = await fs.read('lines.txt', {limit: 5});
          const matches = await fs.search('match');
          return {
            cappedLines: capped.split('\\n').length,
            explicitLines: explicit.split('\\n').length,
            matchCount: matches.length,
          };
        `,
      },
      ctx,
    );

    assert.equal(readOnlyRes.ok, true, readOnlyRes.output);
    assert.equal(readOnlyRes.meta?.readOnly, true);
    const parsed = JSON.parse(readOnlyRes.output) as {
      result: {cappedLines: number; explicitLines: number; matchCount: number};
    };

    assert.deepEqual(parsed.result, {
      cappedLines: 3,
      explicitLines: 5,
      matchCount: 2,
    });

    const writeRes = await tool.run(
      {
        title: 'write is not readOnly',
        code: `await fs.write('out.txt', 'hi'); return true;`,
      },
      ctx,
    );

    assert.equal(writeRes.ok, true, writeRes.output);
    assert.equal(writeRes.meta?.readOnly, undefined);

    const badRead = await tool.run(
      {title: 'bad fs.read args', code: `return await fs.read(123);`},
      ctx,
    );

    assert.equal(badRead.ok, false);
    assert.match(badRead.output, /Invalid arguments for fs\.read/);

    const badSearch = await tool.run(
      {title: 'bad fs.search args', code: `return await fs.search(123);`},
      ctx,
    );

    assert.equal(badSearch.ok, false);
    assert.match(badSearch.output, /Invalid arguments for fs\.search/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Session: slow approval completes without timing out, while bg.stop and parallel-branch aborts dismiss cards and ignore late Allow', async t => {
  // 1) Slow approval (> timeout_ms) for outside-workspace fs.write pauses the timer and succeeds on Allow (WERK-58).
  {
    const {dir, sandbox} = tempSandbox();
    const {dir: outside} = tempSandbox();
    const target = path.join(outside, 'allowed.txt');
    t.after(() => {
      rmSync(dir, {recursive: true, force: true});
      rmSync(outside, {recursive: true, force: true});
    });

    const model = new MockLanguageModelV4({
      doStream: [
        callsStep([
          'run_script',
          {
            title: 'slow outside write approval',
            timeout_ms: 1000,
            code: `await fs.write(${JSON.stringify(target)}, 'ok-after-wait'); return 'written';`,
          },
          'slow-write',
        ]),
        textStep('done'),
      ],
    });

    let sawCard = 0;
    const session = new Session({
      model,
      sandbox,
      policy: 'auto',
      watchWorkspace: false,
      onEvent: event => {
        if (event.type === 'approval.request') {
          sawCard++;
          setTimeout(() => {
            void session.handle({
              type: 'approval.respond',
              requestId: event.requestId,
              decision: 'approve',
            });
          }, 1300);
        }
      },
      loadTools: () =>
        harnessTools({skills: {projectDirs: [dir], home: dir, appDir: dir}}),
    });

    t.after(() => session.dispose());
    assert.equal(
      (await session.run('Write outside after wait.')).status,
      'completed',
    );

    assert.equal(sawCard, 1);
    assert.equal(readFileSync(target, 'utf8'), 'ok-after-wait');
  }

  // 2) bg.stop() while waiting on an outside-workspace fs.write card dismisses it and ignores a late Allow (WERK-86).
  {
    const {dir, sandbox} = tempSandbox();
    const {dir: outside} = tempSandbox();
    const target = path.join(outside, 'bg-late.txt');
    const savedRules: Array<unknown> = [];
    t.after(() => {
      rmSync(dir, {recursive: true, force: true});
      rmSync(outside, {recursive: true, force: true});
    });

    const model = new MockLanguageModelV4({
      doStream: [
        callsStep([
          'run_script',
          {
            title: 'start bg outside write',
            background: true,
            code: `await fs.write(${JSON.stringify(target)}, 'must-not-write'); return 'written';`,
          },
          'bg-start',
        ]),
        callsStep([
          'run_script',
          {
            title: 'stop bg script',
            code: `
              await new Promise(r => setTimeout(r, 100));
              const running = (await bg.list()).filter(j => j.status === 'running');
              for (const j of running) await bg.stop(j.id);
              return running.length;
            `,
          },
          'bg-stop',
        ]),
        textStep('done'),
      ],
    });

    const requested: Array<{
      requestId: string;
      suggest?: Extract<CoreEvent, {type: 'approval.request'}>['suggest'];
    }> = [];

    const resolved: Array<{requestId: string; approved: boolean}> = [];
    const session = new Session({
      model,
      sandbox,
      policy: 'auto',
      watchWorkspace: false,
      permissions: {
        rules: () => [],
        remember: rules => savedRules.push(...rules),
      },
      onEvent: event => {
        if (event.type === 'approval.request') {
          requested.push({requestId: event.requestId, suggest: event.suggest});
        } else if (event.type === 'approval.resolved') {
          resolved.push({requestId: event.requestId, approved: event.approved});
        }
      },
      loadTools: () =>
        harnessTools({skills: {projectDirs: [dir], home: dir, appDir: dir}}),
    });

    t.after(() => session.dispose());
    assert.equal(
      (await session.run('Start and stop bg script.')).status,
      'completed',
    );

    assert.equal(requested.length, 1);
    assert.deepEqual(resolved, [
      {requestId: requested[0]!.requestId, approved: false},
    ]);

    // Late Allow (with remember) must be a complete no-op.
    await session.handle({
      type: 'approval.respond',
      requestId: requested[0]!.requestId,
      decision: 'approve',
      ...(requested[0]!.suggest ? {remember: requested[0]!.suggest} : {}),
    });

    await new Promise(r => setTimeout(r, 100));
    assert.equal(savedRules.length, 0);
    assert.ok(sandbox.outsideFolder(target));
    assert.throws(() => readFileSync(target));
  }

  // 3) Parallel branch error in Promise.all cancels the sibling's pending approval card and ignores late Allow (WERK-86).
  {
    const {dir, sandbox} = tempSandbox();
    const {dir: outside} = tempSandbox();
    const target = path.join(outside, 'par-late.txt');
    const savedRules: Array<unknown> = [];
    t.after(() => {
      rmSync(dir, {recursive: true, force: true});
      rmSync(outside, {recursive: true, force: true});
    });

    const model = new MockLanguageModelV4({
      doStream: [
        callsStep([
          'run_script',
          {
            title: 'parallel branch error cancels sibling card',
            code: `
              await Promise.all([
                fs.write(${JSON.stringify(target)}, 'must-not-write'),
                new Promise((_, reject) => setTimeout(() => reject(new Error('sibling boom')), 100)),
              ]);
            `,
          },
          'par-call',
        ]),
        textStep('done'),
      ],
    });

    const requested: Array<{
      requestId: string;
      suggest?: Extract<CoreEvent, {type: 'approval.request'}>['suggest'];
    }> = [];

    const resolved: Array<{requestId: string; approved: boolean}> = [];
    const session = new Session({
      model,
      sandbox,
      policy: 'auto',
      watchWorkspace: false,
      permissions: {
        rules: () => [],
        remember: rules => savedRules.push(...rules),
      },
      onEvent: event => {
        if (event.type === 'approval.request') {
          requested.push({requestId: event.requestId, suggest: event.suggest});
        } else if (event.type === 'approval.resolved') {
          resolved.push({requestId: event.requestId, approved: event.approved});
        }
      },
      loadTools: () =>
        harnessTools({skills: {projectDirs: [dir], home: dir, appDir: dir}}),
    });

    t.after(() => session.dispose());
    assert.equal(
      (await session.run('Run parallel failing script.')).status,
      'completed',
    );

    assert.equal(requested.length, 1);
    assert.deepEqual(resolved, [
      {requestId: requested[0]!.requestId, approved: false},
    ]);

    await session.handle({
      type: 'approval.respond',
      requestId: requested[0]!.requestId,
      decision: 'approve',
      ...(requested[0]!.suggest ? {remember: requested[0]!.suggest} : {}),
    });

    await new Promise(r => setTimeout(r, 100));
    assert.equal(savedRules.length, 0);
    assert.ok(sandbox.outsideFolder(target));
    assert.throws(() => readFileSync(target));
  }
});

test('bg.list, bg.status, and bg.stop consistently return Promises and support .catch() for both scripts and shell jobs', async () => {
  const {dir, sandbox} = tempSandbox();
  const jobs = new Jobs();
  const tool = runScriptTool();
  const ctx = {
    sandbox,
    jobs,
    signal: new AbortController().signal,
    onOutput: () => {},
    authorizeTool: async () => ({}),
  };

  try {
    // Start a background script
    const startedScript = await tool.run(
      {
        title: 'slow bg script',
        background: true,
        code: 'await new Promise(r => { state.releaseBg = r; }); return "done";',
      },
      ctx,
    );

    assert.ok(startedScript.ok, startedScript.output);
    const {scriptId} = JSON.parse(startedScript.output) as {scriptId: string};

    // Start a detached background shell job
    const startedJob = await tool.run(
      {
        title: 'slow shell job',
        code: 'return await sh("sleep 30", {timeoutMs: 100});',
      },
      ctx,
    );

    assert.ok(startedJob.ok, startedJob.output);
    const {result: jobStart} = JSON.parse(startedJob.output) as {
      result: {job: string};
    };

    const jobId = jobStart.job;
    assert.ok(jobId.startsWith('job_'));

    // Verify Promise return + .catch() on list, status, and stop for both script and job IDs (known and missing)
    const check = await tool.run(
      {
        title: 'verify async bg helpers',
        code: `
          const listPromise = bg.list();
          const listIsPromise = typeof listPromise?.then === 'function' && typeof listPromise?.catch === 'function';
          const list = await listPromise.catch(() => null);

          const scriptStatusPromise = bg.status(${JSON.stringify(scriptId)});
          const scriptStatusIsPromise = typeof scriptStatusPromise?.then === 'function' && typeof scriptStatusPromise?.catch === 'function';
          const scriptStatus = await scriptStatusPromise.catch(() => null);

          const jobStatusPromise = bg.status(${JSON.stringify(jobId)});
          const jobStatusIsPromise = typeof jobStatusPromise?.then === 'function' && typeof jobStatusPromise?.catch === 'function';
          const jobStatus = await jobStatusPromise.catch(() => null);

          const missingScriptStatus = await bg.status('scr_missing').catch(e => e.message);
          const missingJobStatus = await bg.status('job_missing').catch(e => e.message);
          const missingScriptStop = await bg.stop('scr_missing').catch(e => e.message);
          const missingJobStop = await bg.stop('job_missing').catch(e => e.message);

          const scriptStopPromise = bg.stop(${JSON.stringify(scriptId)});
          const scriptStopIsPromise = typeof scriptStopPromise?.then === 'function' && typeof scriptStopPromise?.catch === 'function';
          state.releaseBg?.();
          const scriptStop = await scriptStopPromise.catch(() => null);

          const jobStopPromise = bg.stop(${JSON.stringify(jobId)});
          const jobStopIsPromise = typeof jobStopPromise?.then === 'function' && typeof jobStopPromise?.catch === 'function';
          const jobStop = await jobStopPromise.catch(() => null);

          return {
            listIsPromise,
            listCount: list.length,
            scriptStatusIsPromise,
            scriptStatus: scriptStatus.status,
            jobStatusIsPromise,
            jobStatus: jobStatus.status,
            missingScriptStatus,
            missingJobStatus,
            missingScriptStop,
            missingJobStop,
            scriptStopIsPromise,
            scriptStop: scriptStop.status,
            jobStopIsPromise,
            jobStop: jobStop.status,
          };
        `,
      },
      ctx,
    );

    assert.ok(check.ok, check.output);
    const {result: data} = JSON.parse(check.output) as {
      result: Record<string, unknown>;
    };

    assert.equal(data.listIsPromise, true);
    assert.equal(data.listCount, 2);
    assert.equal(data.scriptStatusIsPromise, true);
    assert.equal(data.scriptStatus, 'running');
    assert.equal(data.jobStatusIsPromise, true);
    assert.equal(data.jobStatus, 'running');
    assert.match(
      String(data.missingScriptStatus),
      /Unknown background script "scr_missing"/,
    );

    assert.match(String(data.missingJobStatus), /Unknown job "job_missing"/);
    assert.match(
      String(data.missingScriptStop),
      /Unknown background script "scr_missing"/,
    );

    assert.match(String(data.missingJobStop), /Unknown job "job_missing"/);
    assert.equal(data.scriptStopIsPromise, true);
    assert.equal(data.scriptStop, 'stopped');
    assert.equal(data.jobStopIsPromise, true);
    assert.equal(data.jobStop, 'stopped');
  } finally {
    jobs.stopAll();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('run_script Unknown namespace error hints to use call_tool and description states async bg.*, call() scope, and sandbox boundary', async t => {
  const {dir, sandbox} = tempSandbox();
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const tool = runScriptTool({
    namespaces: [{name: 'linear', tools: {}}],
  });

  const desc = tool.spec.description;
  assert.match(desc, /bg\.\*/);
  assert.match(desc, /call_tool/);
  assert.match(desc, /no `process`, `fetch`, `require`, or `import`/);

  const res = await tool.run(
    {
      title: 'call unknown catalog namespace',
      code: 'return await call("display", "show_view", {});',
    },
    {
      sandbox,
      signal: new AbortController().signal,
      onOutput: () => {},
      authorizeTool: async () => ({}),
    },
  );

  assert.equal(res.ok, false);
  assert.match(
    res.output,
    /Unknown namespace "display"\. Available: linear\. For built-in catalog namespaces \(e\.g\. browser, display, werk\), use call_tool directly\./,
  );
});
