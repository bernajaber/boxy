import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';

import {
  parseInlineMarkdown,
  parseMarkdownToDoc,
  parseMarkdownWithSource,
  serializeDocToMarkdown,
} from '../src/renderer/src/features/artifacts/doc-editor/markdown-codec';

test('round-trips headings, paragraphs, inline marks, and links', () => {
  const md = [
    '# Title',
    '',
    'Hello **bold**, *italic*, `code`, ~~strike~~, and [Loop](https://n8n.io).',
    '',
    '## Section',
    '',
    'Second paragraph.',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('preserves YAML frontmatter, HTML comments, and raw HTML blocks', () => {
  const md = [
    '---',
    'name: my-skill',
    'description: Helpful skill',
    '---',
    '',
    '<!-- placeholder: GIF or screenshot -->',
    '',
    '<p align="center">',
    '  <img src="icon.svg" width="72" />',
    '</p>',
    '',
    '# Heading',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  assert.equal(doc.content?.[0]?.type, 'frontmatter');
  assert.equal(doc.content?.[1]?.type, 'htmlComment');
  assert.equal(doc.content?.[2]?.type, 'rawHtml');
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('round-trips bullet, ordered, task, and nested lists', () => {
  const md = [
    '- First',
    '  - Nested child',
    '- Second',
    '',
    '1. Step one',
    '2. Step two',
    '',
    '- [x] Done task',
    '- [ ] Open task',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('round-trips fenced code blocks, blockquotes, dividers, tables, and images', () => {
  const md = [
    '> **Note:** Something important.',
    '',
    '---',
    '',
    '![Screenshot](./assets/demo.png)',
    '',
    '```ts',
    'const x = 1;',
    'console.log(x);',
    '```',
    '',
    '| Command | Description |',
    '| --- | --- |',
    '| `pnpm desktop` | Start desktop app |',
    '| `pnpm check` | Run all checks |',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('parses inline code containing markdown characters without mis-parsing them', () => {
  const nodes = parseInlineMarkdown('Use `**not bold**` and **bold**');
  assert.equal(nodes.length, 4);
  assert.deepEqual(nodes[1], {
    type: 'text',
    text: '**not bold**',
    marks: [{type: 'code'}],
  });

  assert.deepEqual(nodes[3], {
    type: 'text',
    text: 'bold',
    marks: [{type: 'bold'}],
  });
});

test('keeps spaces outside bold markers when serializing', () => {
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {type: 'text', text: 'Any model. ', marks: [{type: 'bold'}]},
          {type: 'text', text: 'Anthropic, OpenAI'},
        ],
      },
    ],
  };

  assert.equal(
    serializeDocToMarkdown(doc),
    '**Any model.** Anthropic, OpenAI\n',
  );
});

test('does not bold text whose closing marker follows a space, like GitHub', () => {
  const nodes = parseInlineMarkdown('**Any model. **Anthropic');
  assert.deepEqual(nodes, [{type: 'text', text: '**Any model. **Anthropic'}]);
  assert.deepEqual(parseInlineMarkdown('** not bold**'), [
    {type: 'text', text: '** not bold**'},
  ]);
});

test('round-trips inline <sub>, <sup>, and <kbd> marks and ignores them inside code', () => {
  const md = [
    '<sub>Apple Silicon · macOS 12 or later</sub>',
    '',
    'H<sub>2</sub>O, 2<sup>10</sup>, and press <kbd>⌘K</kbd>.',
    '',
    'Literal `<sub>not a tag</sub>` stays code.',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  assert.equal(doc.content?.[0]?.content?.[0]?.marks?.[0]?.type, 'subscript');
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('parses the repository README.md cleanly and round-trips all major sections', () => {
  const readme = readFileSync(
    resolve(import.meta.dirname, '../../../README.md'),
    'utf8',
  );

  const doc = parseMarkdownToDoc(readme);
  const out = serializeDocToMarkdown(doc);

  for (const [heading] of readme.matchAll(/^#{1,3}\s+.+$/gm)) {
    assert.ok(out.includes(heading), `missing heading: ${heading}`);
  }

  assert.equal(serializeDocToMarkdown(parseMarkdownToDoc(out)), out);
});

test('issue #258: editing one paragraph preserves untouched table, list code block, list start, and escapes', () => {
  const md = [
    'Intro line',
    '',
    '| Col A | Col B |',
    '|:-----|------:|',
    '| a    |     1 |',
    '| b    |     2 |',
    '',
    '- A list item with code:',
    '',
    '  ```js',
    '  const a = 1;',
    '  const b = 2;',
    '  ```',
    '',
    '5. Five',
    '6. Six',
    '',
    'Literal asterisks: \\*args\\*',
    '',
  ].join('\n');

  const {doc, source} = parseMarkdownWithSource(md);
  // Zero-edit round-trip is byte-for-byte identical
  assert.equal(serializeDocToMarkdown(doc, source), md);

  // Simulate editing only the first paragraph ("Intro line" -> "Intro line x")
  const edited = structuredClone(doc);
  const firstText = edited.content?.[0]?.content?.[0];
  assert.ok(firstText);
  firstText.text = 'Intro line x';

  const expected = md.replace('Intro line', 'Intro line x');
  assert.equal(serializeDocToMarkdown(edited, source), expected);
});

test('issue #258: canonical round-trip preserves table alignment, list code blocks, list start, and escapes even when edited', () => {
  const md = [
    '| Left | Center | Right | Default |',
    '| :--- | :---: | ---: | --- |',
    '| a | b | c | d |',
    '',
    '- A list item with code:',
    '',
    '  ```js',
    '  const a = 1;',
    '  const b = 2;',
    '  ```',
    '',
    '5. Five',
    '6. Six',
    '',
    'Literal asterisks: \\*args\\*, math 2 * 3 = 6, and snake_case_name.',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  const blocks = doc.content ?? [];

  // Verify table alignment attrs
  const headerCells = blocks[0]?.content?.[0]?.content ?? [];
  assert.equal(blocks[0]?.type, 'table');
  assert.deepEqual(
    headerCells.map(c => c.attrs?.textAlign),
    ['left', 'center', 'right', undefined],
  );

  // Verify code block stays inside the listItem without stray 2-space indentation
  const codeBlock = blocks[1]?.content?.[0]?.content?.[1];
  assert.equal(blocks[1]?.type, 'bulletList');
  assert.equal(codeBlock?.type, 'codeBlock');
  assert.equal(codeBlock?.content?.[0]?.text, 'const a = 1;\nconst b = 2;');

  // Verify ordered list start=5
  assert.equal(blocks[2]?.type, 'orderedList');
  assert.equal(blocks[2]?.attrs?.start, 5);

  // Canonical serialization (no source) still preserves all constructs cleanly
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('parses H5/H6 headings, underscore italic, links with parens, and nested raw HTML', () => {
  const md = [
    '##### Heading Five',
    '',
    '###### Heading Six',
    '',
    'Word _italic_ and snake_case_var and [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)).',
    '',
    '<div>',
    '  <div>nested</div>',
    '</div>',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  const blocks = doc.content ?? [];
  assert.equal(blocks[0]?.type, 'heading');
  assert.equal(blocks[0]?.attrs?.level, 5);
  assert.equal(blocks[1]?.type, 'heading');
  assert.equal(blocks[1]?.attrs?.level, 6);

  const paraContent = blocks[2]?.content ?? [];
  assert.equal(paraContent[1]?.text, 'italic');
  assert.deepEqual(paraContent[1]?.marks, [{type: 'italic'}]);
  assert.equal(paraContent[2]?.text, ' and snake_case_var and ');
  assert.equal(
    paraContent[3]?.marks?.[0]?.attrs?.href,
    'https://en.wikipedia.org/wiki/Foo_(bar)',
  );

  assert.equal(blocks[3]?.type, 'rawHtml');
  assert.equal(blocks[3]?.attrs?.content, '<div>\n  <div>nested</div>\n</div>');
});

test('keeps loose lists together and preserves multi-paragraph list items', () => {
  const md = [
    '1. First item',
    '',
    '   Second paragraph in first item.',
    '',
    '2. Second item',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  assert.equal(doc.content?.length, 1);
  assert.equal(doc.content?.[0]?.type, 'orderedList');
  assert.equal(doc.content?.[0]?.content?.length, 2);
  assert.equal(doc.content?.[0]?.content?.[0]?.content?.length, 2);
});

test('preserves CRLF, custom markers, and separators across insert/delete/edit', () => {
  const md = [
    '# Title',
    '',
    '* star bullet',
    '',
    '***',
    '',
    'Paragraph to edit',
    '',
    'Footer',
  ].join('\r\n');

  const {doc, source} = parseMarkdownWithSource(md);
  assert.equal(serializeDocToMarkdown(doc, source), md);

  // Edit middle paragraph + insert a new paragraph after it
  const edited = structuredClone(doc);
  const target = edited.content?.[3]?.content?.[0];
  assert.ok(target && edited.content);
  target.text = 'Edited paragraph';
  edited.content.splice(4, 0, {
    type: 'paragraph',
    content: [{type: 'text', text: 'Inserted paragraph'}],
  });

  const out = serializeDocToMarkdown(edited, source);
  assert.equal(
    out,
    [
      '# Title',
      '',
      '* star bullet',
      '',
      '***',
      '',
      'Edited paragraph',
      '',
      'Inserted paragraph',
      '',
      'Footer',
    ].join('\r\n'),
  );
});

test('round-trips code blocks containing triple backticks with a longer fence', () => {
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'codeBlock',
        attrs: {language: 'md'},
        content: [{type: 'text', text: '```js\nconst x = 1;\n```'}],
      },
    ],
  };

  const md = serializeDocToMarkdown(doc);
  assert.ok(md.startsWith('````md\n'));
  const reparsed = parseMarkdownToDoc(md);
  assert.equal(
    reparsed.content?.[0]?.content?.[0]?.text,
    '```js\nconst x = 1;\n```',
  );
});

test('parses inline images inside paragraphs as inlineImage and round-trips them', () => {
  const md = 'See ![logo](./assets/icon.svg) inline.\n';
  const doc = parseMarkdownToDoc(md);
  const para = doc.content?.[0];
  assert.equal(para?.type, 'paragraph');
  assert.equal(para?.content?.[1]?.type, 'inlineImage');
  assert.equal(para?.content?.[1]?.attrs?.src, './assets/icon.svg');
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('does not hang on 4-space indented blockquote-like lines', () => {
  const md = '    > indented quote\n';
  const doc = parseMarkdownToDoc(md);
  assert.equal(doc.content?.length, 1);
  assert.equal(doc.content?.[0]?.type, 'paragraph');
});

test('deleting escaped-hash paragraph before heading keeps heading intact', () => {
  const md = '\\# Title\n\n# Title\n';
  const {doc, source} = parseMarkdownWithSource(md);
  assert.equal(doc.content?.[0]?.type, 'paragraph');
  assert.equal(doc.content?.[1]?.type, 'heading');

  const edited = structuredClone(doc);
  edited.content?.shift();
  assert.equal(serializeDocToMarkdown(edited, source), '# Title\n');
});

test('list item starting with heading prepends paragraph and preserves list marker', () => {
  const md = '- # Heading\n- Text\n';
  const doc = parseMarkdownToDoc(md);
  const firstItem = doc.content?.[0]?.content?.[0];
  assert.equal(firstItem?.content?.[0]?.type, 'paragraph');
  assert.equal(firstItem?.content?.[1]?.type, 'heading');
  const out = serializeDocToMarkdown(doc);
  assert.ok(out.startsWith('- '), `expected list marker, got: ${out}`);
  assert.ok(out.includes('# Heading'));
  assert.ok(out.includes('- Text'));
});

test('parses multiline HTML opening tags as a single rawHtml block', () => {
  const md = ['<div', '  align="center">', '  <p>Hello</p>', '</div>', ''].join(
    '\n',
  );

  const doc = parseMarkdownToDoc(md);
  assert.equal(doc.content?.length, 1);
  assert.equal(doc.content?.[0]?.type, 'rawHtml');
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('round-trips escaped parentheses and backslashes in link and image destinations', () => {
  const md = 'See ![icon](foo\\)bar.png) and [doc](a\\)b.md).\n';
  const doc = parseMarkdownToDoc(md);
  const out = serializeDocToMarkdown(doc);
  assert.equal(out, md);
  const reparsed = parseMarkdownToDoc(out);
  assert.equal(reparsed.content?.[0]?.content?.[1]?.attrs?.src, 'foo)bar.png');
  assert.equal(
    reparsed.content?.[0]?.content?.[3]?.marks?.[0]?.attrs?.href,
    'a)b.md',
  );
});

test('preserves surrounding spaces inside inline code spans across round-trips', () => {
  const md = 'Use `  x  ` here.\n';
  const doc = parseMarkdownToDoc(md);
  assert.equal(doc.content?.[0]?.content?.[1]?.text, ' x ');
  const out = serializeDocToMarkdown(doc);
  assert.equal(out, md);
  assert.equal(parseMarkdownToDoc(out).content?.[0]?.content?.[1]?.text, ' x ');
});

test('preserves untouched middle blocks on distant edits in large files (>500 blocks)', () => {
  const paragraphs = Array.from({length: 505}, (_, i) => `Item _${i}_`);
  const md = paragraphs.join('\n\n') + '\n';
  const {doc, source} = parseMarkdownWithSource(md);

  const edited = structuredClone(doc);
  const first = edited.content?.[0]?.content?.[0];
  const last = edited.content?.[504]?.content?.[0];
  assert.ok(first && last);
  first.text = 'Changed first ';
  last.text = 'Changed last ';

  const out = serializeDocToMarkdown(edited, source);
  // Middle blocks must still have original underscore italics, not canonical *...*
  assert.ok(out.includes('Item _250_'));
  assert.ok(!out.includes('Item *250*'));
});

test('self-closing child tag inside opening line does not split raw HTML block', () => {
  const md = [
    '<details><summary>Title<br /></summary>',
    '',
    'Hidden content.',
    '</details>',
    '',
  ].join('\n');

  const doc = parseMarkdownToDoc(md);
  assert.equal(doc.content?.length, 1);
  assert.equal(doc.content?.[0]?.type, 'rawHtml');
  assert.equal(serializeDocToMarkdown(doc), md);
});

test('inline code with triple-backtick fence at start of paragraph is not parsed as code block', () => {
  const md = '``` ``x`` ```\n\nNext paragraph.\n';
  const doc = parseMarkdownToDoc(md);
  assert.equal(doc.content?.length, 2);
  assert.equal(doc.content?.[0]?.type, 'paragraph');
  assert.equal(doc.content?.[0]?.content?.[0]?.text, '``x``');
  assert.equal(doc.content?.[1]?.type, 'paragraph');
  assert.equal(doc.content?.[1]?.content?.[0]?.text, 'Next paragraph.');
});

test('serializes code blocks whose info string contains backticks using a tilde fence', () => {
  const md = ['~~~sh title=`demo`', 'echo hi', '~~~', '', '# Next', ''].join(
    '\n',
  );

  const doc = parseMarkdownToDoc(md);
  const out = serializeDocToMarkdown(doc);
  assert.equal(out, md);
  const reparsed = parseMarkdownToDoc(out);
  assert.equal(reparsed.content?.length, 2);
  assert.equal(reparsed.content?.[0]?.type, 'codeBlock');
  assert.equal(reparsed.content?.[1]?.type, 'heading');
});

test('separates tilde fence from info strings starting with ~', () => {
  const md = ['~~~ ~`demo`', 'echo hi', '~~~', '', '# Next', ''].join('\n');
  const doc = parseMarkdownToDoc(md);
  const out = serializeDocToMarkdown(doc);
  assert.equal(out, md);
  const reparsed = parseMarkdownToDoc(out);
  assert.equal(reparsed.content?.length, 2);
  assert.equal(reparsed.content?.[0]?.type, 'codeBlock');
  assert.equal(reparsed.content?.[1]?.type, 'heading');
});
