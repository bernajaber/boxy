import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {Session} from '@n8n-werk/core';
import type {CoreEvent} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';
import {simulateReadableStream} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {ThemeChoices} from '../src/canvas/canvas-theme.ts';
import {codeGuideTools} from '../src/canvas/code-guide.ts';
import {pageTools} from '../src/canvas/page.ts';
import {viewTools} from '../src/canvas/view-tools.ts';
import {displayTools} from '../src/composition/tools.ts';

function makeDisplay(directView: boolean, canAskUser = true) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-display-'));

  return displayTools({
    guide: codeGuideTools({threadDir: dir}),
    view: viewTools(),
    page: pageTools({
      threadId: 't1',
      threadDir: dir,
      sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
      projectKey: 'p1',
      choices: new ThemeChoices(path.join(dir, 'themes.json')),
    }),
    directView,
    canAskUser,
  });
}

test('non-bot threads defer show_code_guide, show_view and show_page into the display namespace', () => {
  const provider = makeDisplay(false);

  assert.deepEqual(Object.keys(provider.tools), []);
  assert.equal(provider.deferred?.length, 1);
  assert.equal(provider.deferred?.[0]?.name, 'display');
  assert.deepEqual(Object.keys(provider.deferred?.[0]?.tools ?? {}).sort(), [
    'show_code_guide',
    'show_page',
    'show_view',
  ]);

  // show_view keeps werk://thread/<id> guidance in its description, and system sections mention display.
  assert.match(
    provider.deferred?.[0]?.tools.show_view?.spec.description ?? '',
    /werk:\/\/thread\/<id>/,
  );

  const displaySection = provider.sections?.find(s => s.title === 'Display');
  assert.match(displaySection?.body ?? '', /show_view.*display namespace/);
  assert.match(displaySection?.body ?? '', /Mermaid/);
  assert.match(displaySection?.body ?? '', /prototype/);

  // The guide takes a diagram per step, and the agent is told to add one only where it helps.
  const guide = provider.deferred?.[0]?.tools.show_code_guide;
  assert.match(guide?.spec.description ?? '', /diagram.*only where a picture/);
  assert.equal(
    guide?.spec.parse({
      title: 'Guide',
      references: [
        {
          path: 'a.ts',
          title: 'Step',
          startLine: 1,
          endLine: 1,
          comment: 'Why.',
          diagram: {type: 'diagram', nodes: [{id: 'a', label: 'A'}]},
        },
      ],
    }).ok,
    true,
  );
});

test('bot threads keep show_view direct while deferring show_code_guide and show_page in display', () => {
  const provider = makeDisplay(true);

  assert.deepEqual(Object.keys(provider.tools), ['show_view']);
  assert.match(
    provider.tools.show_view?.spec.description ?? '',
    /werk:\/\/thread\/<id>/,
  );

  assert.equal(provider.deferred?.length, 1);
  assert.equal(provider.deferred?.[0]?.name, 'display');
  assert.deepEqual(Object.keys(provider.deferred?.[0]?.tools ?? {}).sort(), [
    'show_code_guide',
    'show_page',
  ]);

  const displaySection = provider.sections?.find(s => s.title === 'Display');
  assert.match(displaySection?.body ?? '', /show_view.*direct tool/);
  assert.match(displaySection?.body ?? '', /ask_user/);
});

test('unattended sessions omit ask_user guidance from Display', () => {
  const provider = makeDisplay(false, false);
  const displaySection = provider.sections?.find(s => s.title === 'Display');

  assert.doesNotMatch(displaySection?.body ?? '', /ask_user/);
});

test('show_page attaches inspector screenshots to ToolResult.images for dir previews', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-page-shot-'));
  const pageDir = path.join(dir, '.n8n-loop', 'pages', 't1', 'demo');
  const fs = await import('node:fs');
  fs.mkdirSync(pageDir, {recursive: true});
  fs.writeFileSync(
    path.join(pageDir, 'index.html'),
    '<!doctype html><html><body><h1>Demo</h1></body></html>',
  );

  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  let capturedOpt: boolean | undefined;

  const provider = pageTools({
    threadId: 't1',
    threadDir: path.join(dir, 'thread'),
    sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
    projectKey: 'p1',
    choices: new ThemeChoices(path.join(dir, 'themes.json')),
    inspect: async opts => {
      capturedOpt = opts.capture;

      return {
        errors: [],
        issues: [],
        text: 'Demo',
        screenshot: fakePng,
      };
    },
  });

  const tool = provider.tools.show_page!;
  const result = await tool.run(
    {title: 'Demo', dir: '.n8n-loop/pages/t1/demo'},
    {
      callId: 'call-1',
      sandbox: new LocalSandbox({root: dir, isolation: 'none'}),
      signal: new AbortController().signal,
    } as never,
  );

  assert.equal(result.ok, true);
  assert.equal(capturedOpt, true);
  assert.equal(result.images?.length, 1);
  assert.equal(result.images?.[0]?.mediaType, 'image/png');
  assert.deepEqual(result.images?.[0]?.data, fakePng);
  assert.match(result.output, /Inspect the attached screenshot/);
});

test('a canvas that fails to save leaves no page folder behind', async () => {
  const data = mkdtempSync(path.join(tmpdir(), 'loop-canvas-fail-'));
  const threadDir = path.join(data, 'threads', 't1');
  const sandbox = new LocalSandbox({root: data, isolation: 'none'});
  // A file where the shared store goes, so saving the page fails.
  writeFileSync(path.join(data, 'preview-assets'), '');

  const provider = pageTools({
    threadId: 't1',
    threadDir,
    sandbox,
    projectKey: 'p1',
    choices: new ThemeChoices(path.join(data, 'themes.json')),
  });

  const res = await provider.tools.show_page!.run(
    {
      title: 'Plan',
      html: '<h1>Plan</h1><table><tr><td>a</td></tr></table>',
    },
    {
      callId: 'c1',
      sandbox,
      signal: new AbortController().signal,
      onOutput: () => {},
    },
  );

  assert.equal(res.ok, false);
  assert.match(JSON.stringify(res), /preview-assets/);
  assert.deepEqual(readdirSync(path.join(threadDir, 'previews')), []);
});

test('Session end-to-end routes a direct show_page call through real displayTools and writes the canvas', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loop-e2e-show-page-'));
  const threadDir = path.join(dir, 'thread');
  const sandbox = new LocalSandbox({root: dir, isolation: 'none'});
  const events: CoreEvent[] = [];
  let inspectedUrl: string | undefined;

  const provider = displayTools({
    guide: codeGuideTools({threadDir}),
    view: viewTools(),
    page: pageTools({
      threadId: 't-e2e',
      threadDir,
      sandbox,
      projectKey: 'p1',
      choices: new ThemeChoices(path.join(dir, 'themes.json')),
      inspect: async opts => {
        inspectedUrl = opts.url;

        return {errors: [], issues: []};
      },
    }),
    directView: false,
  });

  const usage = {
    inputTokens: {total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0},
    outputTokens: {total: 5, text: 5, reasoning: 0},
  };

  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: [
        {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-input-start' as const,
                id: 'c-page',
                toolName: 'show_page',
              },
              {
                type: 'tool-call' as const,
                toolCallId: 'c-page',
                toolName: 'show_page',
                input: JSON.stringify({
                  title: 'Bot Communication',
                  html: '<div id="dg"></div><p>Bot A -> Bot B</p>',
                }),
              },
              {
                type: 'finish' as const,
                usage,
                finishReason: {
                  unified: 'tool-calls' as const,
                  raw: 'tool-calls',
                },
              },
            ],
          }),
        },
        {
          stream: simulateReadableStream({
            chunks: [
              {type: 'text-start' as const, id: 't1'},
              {
                type: 'text-delta' as const,
                id: 't1',
                delta: 'Here is the diagram.',
              },
              {type: 'text-end' as const, id: 't1'},
              {
                type: 'finish' as const,
                usage,
                finishReason: {unified: 'stop' as const, raw: 'stop'},
              },
            ],
          }),
        },
      ],
    }),
    sandbox,
    loadTools: async () => provider,
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'show me a diagram'});

  const turn = events.findLast(e => e.type === 'turn.finished');
  assert.equal(turn?.status, 'completed');

  const finished = events.filter(e => e.type === 'tool.finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0]?.ok, true);
  assert.equal(finished[0]?.callId, 'c-page');
  assert.equal(finished[0]?.summary, 'Bot Communication');
  assert.match(inspectedUrl ?? '', /index\.html/);
  assert.equal(existsSync(path.join(threadDir, 'previews')), true);
});
