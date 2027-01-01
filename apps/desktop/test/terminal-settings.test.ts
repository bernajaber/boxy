/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {Terminal} from '@xterm/xterm';

import {
  createFileLinkProvider,
  findFileLinks,
} from '../src/renderer/src/features/terminal/terminal-links.ts';
import {
  formatCwdHint,
  parseOsc52,
  parseOsc7Cwd,
} from '../src/renderer/src/features/terminal/terminal-osc.ts';
import {
  NERD_FONT_FALLBACK,
  normalizeTerminalSettings,
  resolveTerminalFontFamily,
} from '../src/renderer/src/lib/terminal-settings.ts';

test('resolveTerminalFontFamily inserts bundled Nerd Font fallback before monospace', () => {
  const fallback = 'ui-monospace, monospace';

  assert.equal(
    resolveTerminalFontFamily('', fallback),
    `ui-monospace, ${NERD_FONT_FALLBACK}, monospace`,
  );

  assert.equal(
    resolveTerminalFontFamily('   ', fallback),
    `ui-monospace, ${NERD_FONT_FALLBACK}, monospace`,
  );

  assert.equal(
    resolveTerminalFontFamily('Menlo', fallback),
    `"Menlo", ui-monospace, ${NERD_FONT_FALLBACK}, monospace`,
  );

  assert.equal(
    resolveTerminalFontFamily("O'Reilly Mono", fallback),
    `"O'Reilly Mono", ui-monospace, ${NERD_FONT_FALLBACK}, monospace`,
  );

  assert.equal(
    resolveTerminalFontFamily('Back\\Slash "Pro"', fallback),
    `"Back\\\\Slash \\"Pro\\"", ui-monospace, ${NERD_FONT_FALLBACK}, monospace`,
  );
});

test('resolveTerminalFontFamily passes through quoted values, lists, and avoids duplicating Nerd Font fallback', () => {
  const fallback = 'ui-monospace, monospace';

  assert.equal(
    resolveTerminalFontFamily('"JetBrains Mono"', fallback),
    `"JetBrains Mono", ui-monospace, ${NERD_FONT_FALLBACK}, monospace`,
  );

  assert.equal(
    resolveTerminalFontFamily("'Fira Code'", fallback),
    `'Fira Code', ui-monospace, ${NERD_FONT_FALLBACK}, monospace`,
  );

  assert.equal(
    resolveTerminalFontFamily('MesloLGS NF, Menlo', fallback),
    `MesloLGS NF, Menlo, ui-monospace, ${NERD_FONT_FALLBACK}, monospace`,
  );

  assert.equal(
    resolveTerminalFontFamily('Symbols Nerd Font Mono', fallback),
    '"Symbols Nerd Font Mono", ui-monospace, monospace',
  );

  assert.equal(
    resolveTerminalFontFamily('Menlo', 'ui-monospace'),
    `"Menlo", ui-monospace, ${NERD_FONT_FALLBACK}`,
  );
});

test('normalizeTerminalSettings trims fontFamily and handles ligatures', () => {
  assert.equal(
    normalizeTerminalSettings({fontFamily: '  Menlo  '}).fontFamily,
    'Menlo',
  );

  assert.equal(normalizeTerminalSettings({fontFamily: '   '}).fontFamily, '');
  assert.equal(normalizeTerminalSettings({}).ligatures, true);
  assert.equal(normalizeTerminalSettings({ligatures: false}).ligatures, false);
});

test('findFileLinks extracts file paths with an optional line and skips URLs', () => {
  assert.deepEqual(
    findFileLinks(
      'Error at apps/desktop/src/app.tsx:42:10 and ./foo/bar.ts(12,4).',
    ),
    [
      {
        start: 9,
        end: 39,
        text: 'apps/desktop/src/app.tsx:42:10',
        path: 'apps/desktop/src/app.tsx',
        line: 42,
      },
      {
        start: 44,
        end: 62,
        text: './foo/bar.ts(12,4)',
        path: './foo/bar.ts',
        line: 12,
      },
    ],
  );

  assert.deepEqual(
    findFileLinks('See https://example.com/foo/bar.ts and node/v22.1.0'),
    [],
  );

  assert.deepEqual(findFileLinks('  /Users/me/project/index.mjs:7,'), [
    {
      start: 2,
      end: 31,
      text: '/Users/me/project/index.mjs:7',
      path: '/Users/me/project/index.mjs',
      line: 7,
    },
  ]);
});

test('findFileLinks recognizes Windows diagnostics without mistaking URLs', () => {
  const text = String.raw`at C:\repo\src\app.ts:42:7 and .\src\main.ts(12,4)`;
  const links = findFileLinks(text);
  assert.deepEqual(
    links.map(({path, line}) => ({path, line})),
    [
      {path: String.raw`C:\repo\src\app.ts`, line: 42},
      {path: String.raw`.\src\main.ts`, line: 12},
    ],
  );

  assert.equal(links[0]?.start, 3);
  assert.equal(links[0]?.text, String.raw`C:\repo\src\app.ts:42:7`);
});

test('findFileLinks recognizes quoted Windows paths containing spaces and UNC paths', () => {
  const text = String.raw`at "C:\Program Files\app\main.ts:42" and \\server\share\file.ts:7`;
  const links = findFileLinks(text);
  assert.deepEqual(
    links.map(({path, line}) => ({path, line})),
    [
      {path: String.raw`C:\Program Files\app\main.ts`, line: 42},
      {path: String.raw`\\server\share\file.ts`, line: 7},
    ],
  );

  assert.equal(links[0]?.start, 4);
});

test('parseOsc52 decodes UTF-8 writes and rejects queries', () => {
  assert.equal(parseOsc52('c;aGVsbG8gd29ybGQ='), 'hello world');
  assert.equal(parseOsc52('c;?'), null);
  assert.equal(parseOsc52('invalid'), null);
});

test('parseOsc7Cwd and formatCwdHint parse file URIs cleanly', () => {
  assert.equal(
    parseOsc7Cwd('file://localhost/Users/riqwan/Projects/rokura/'),
    '/Users/riqwan/Projects/rokura',
  );

  assert.equal(
    parseOsc7Cwd('file://host/Users/me/My%20Project'),
    '/Users/me/My Project',
  );

  assert.equal(parseOsc7Cwd('https://example.com/foo'), null);
  assert.equal(formatCwdHint('/Users/riqwan/Projects/rokura'), 'rokura');
  assert.equal(formatCwdHint('/'), '/');
});

test('Cmd+click on path:line in a terminal opens the file at that line', () => {
  const text = 'at src/app.tsx:42:7, see src/lib/host.ts';
  const terminal = {
    buffer: {active: {getLine: () => ({translateToString: () => text})}},
  } as unknown as Terminal;

  const opened: unknown[][] = [];
  const provider = createFileLinkProvider(terminal, true, (...args) =>
    opened.push(args),
  );

  provider.provideLinks(1, links => {
    for (const link of links ?? [])
      link.activate({metaKey: true, ctrlKey: false} as MouseEvent, link.text);
  });

  assert.deepEqual(opened, [
    ['src/app.tsx', 42],
    ['src/lib/host.ts', undefined],
  ]);
});
