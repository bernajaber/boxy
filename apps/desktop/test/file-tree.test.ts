import assert from 'node:assert/strict';
import {join} from 'node:path';
import {before, test} from 'node:test';

import {createElement, type ComponentType} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const COMPONENTS = join(import.meta.dirname, '../src/renderer/src/components');

// By path, since the tests are type-checked without JSX.
let FileTree: ComponentType<{output: string}>;

before(async () => {
  ({FileTree} = (await import(join(COMPONENTS, 'file-tree.tsx'))) as {
    FileTree: ComponentType<{output: string}>;
  });
});

/** The text of a listing as shown, one piece per element. */
const shown = (output: string) =>
  renderToStaticMarkup(createElement(FileTree, {output}))
    .split(/<[^>]*>/)
    .filter(Boolean);

const INCOMPLETE = '[Results are incomplete. Not covered: locked: denied]';

test('a listing shows every note it comes with', () => {
  assert.deepEqual(
    shown(`${INCOMPLETE}\na.txt\n\n[Showing 1-1 of 2 files (1 more).]`),
    ['a.txt', INCOMPLETE.slice(1, -1), 'Showing 1-1 of 2 files (1 more).'],
  );
});

test('an empty listing says what it leaves out', () => {
  assert.deepEqual(shown(`${INCOMPLETE}\n(no files)`), [
    'No files',
    INCOMPLETE.slice(1, -1),
  ]);

  assert.deepEqual(shown('(no files)'), ['No files']);
});

test('a path that starts with a bracket is a file, not a note', () => {
  assert.deepEqual(shown('[slug]/page.tsx'), ['[slug]', '1', 'page.tsx']);
});

test('a note cut short in an older thread is still a note', () => {
  assert.deepEqual(shown('a.txt\n[134 mo…'), ['a.txt', '134 mo']);
});
