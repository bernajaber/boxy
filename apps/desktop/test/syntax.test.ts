import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  highlightLinesAsync,
  highlightLinesSync,
  highlightTokensAsync,
  highlightTokensSync,
  isSafeToHighlight,
  languageFor,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINE_CHARS,
} from '../src/renderer/src/lib/syntax.ts';

test('resolves fence tags, file extensions, and filenames across 375+ grammars', () => {
  assert.equal(languageFor('ts'), 'typescript');
  assert.equal(languageFor('tsx'), 'tsx');
  assert.equal(languageFor('dockerfile'), 'docker');
  assert.equal(languageFor('Dockerfile'), 'docker');
  assert.equal(languageFor('apps/api/Dockerfile'), 'docker');
  assert.equal(languageFor('Makefile'), 'make');
  assert.equal(languageFor('Gemfile'), 'ruby');
  assert.equal(languageFor('Justfile'), 'just');
  assert.equal(languageFor('CMakeLists.txt'), 'cmake');
  assert.equal(languageFor('src/CMakeLists.txt'), 'cmake');
  assert.equal(languageFor('.env.local'), 'dotenv');
  assert.equal(languageFor('src/main.cpp'), 'cpp');
  assert.equal(languageFor('sh'), 'shellscript');
  assert.equal(languageFor('constructor'), undefined);
  assert.equal(languageFor('__proto__'), undefined);
  assert.equal(languageFor('toString'), undefined);
  assert.equal(languageFor('unknown-lang-xyz'), undefined);
  assert.equal(languageFor(undefined), undefined);
});

test('guards against huge or minified single-line blobs', () => {
  assert.equal(isSafeToHighlight('const x = 1;'), true);
  assert.equal(isSafeToHighlight(''), false);
  assert.equal(isSafeToHighlight('a'.repeat(MAX_HIGHLIGHT_CHARS + 1)), false);
  assert.equal(
    isSafeToHighlight('a'.repeat(MAX_HIGHLIGHT_LINE_CHARS + 1)),
    false,
  );
});

test('highlights and caches TypeScript, Dockerfile, and C++ with escaped HTML', async () => {
  const code = 'export const tag = "<script>alert(1)</script>";';
  const lines = await highlightLinesAsync(code, 'ts');

  assert.ok(lines);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes('class="tk-kw"'));
  assert.ok(lines[0]!.includes('&lt;script&gt;'));
  assert.ok(!lines[0]!.includes('<script>'));

  // Synchronous cache hit on repeat lookup.
  assert.deepEqual(highlightLinesSync(code, 'ts'), lines);

  const dockerLines = await highlightLinesAsync(
    'FROM node:22-alpine\nRUN pnpm install',
    'dockerfile',
  );

  assert.ok(dockerLines?.join('\n').includes('class="tk-kw"'));

  const cppTokens = await highlightTokensAsync(
    'int add(int a, int b) { return a + b; }',
    'cpp',
  );

  assert.ok(cppTokens);
  assert.ok(cppTokens[0]?.some(t => t.className === 'tk-kw'));
  assert.deepEqual(
    highlightTokensSync('int add(int a, int b) { return a + b; }', 'cpp'),
    cppTokens,
  );
});
