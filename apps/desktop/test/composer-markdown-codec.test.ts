import assert from 'node:assert/strict';
import test from 'node:test';

import {
  docToSegments,
  pastedTextToDoc,
  pastedTextToSegments,
  segmentsToDoc,
} from '../src/renderer/src/features/composer/composer-markdown-codec';
import {
  type ImageRef,
  type Segment,
  segmentsToText,
} from '../src/renderer/src/features/composer/segments';

const IMAGES: ImageRef[] = [
  {key: 'img-1', preview: 'data:image/png;base64,AAA'},
  {key: 'img-2', preview: 'data:image/png;base64,BBB'},
];

test('empty segments round-trip cleanly', () => {
  const doc = segmentsToDoc([]);
  assert.equal(doc.type, 'doc');
  assert.deepEqual(docToSegments(doc), []);
});

test('plain text and inline formatting round-trip', () => {
  const input: Segment[] = [
    'Hello **bold**, *italic*, ~~strike~~, and `code`!',
  ];

  const doc = segmentsToDoc(input);
  const out = docToSegments(doc);
  assert.equal(
    segmentsToText(out, IMAGES),
    'Hello **bold**, *italic*, ~~strike~~, and `code`!',
  );
});

test('inline image chips, link chips, and mention chips survive round-trip', () => {
  const input: Segment[] = [
    'Check ',
    {image: 'img-1'},
    ' and ',
    {url: 'https://example.com/pr/42'},
    ' with ',
    {mention: {kind: 'file', target: 'src/app.ts', label: 'app.ts'}},
    ' and ',
    {image: 'img-2'},
  ];

  const doc = segmentsToDoc(input);
  const out = docToSegments(doc);
  assert.equal(
    segmentsToText(out, IMAGES),
    'Check [Image 1] and https://example.com/pr/42 with [@app.ts](src/app.ts) and [Image 2]',
  );

  // Ensure chip objects are preserved as typed segments, not flattened to strings
  assert.ok(
    out.some(s => typeof s !== 'string' && 'image' in s && s.image === 'img-1'),
  );

  assert.ok(
    out.some(s => typeof s !== 'string' && 'image' in s && s.image === 'img-2'),
  );

  assert.ok(
    out.some(
      s =>
        typeof s !== 'string' &&
        'url' in s &&
        s.url === 'https://example.com/pr/42',
    ),
  );

  assert.ok(
    out.some(
      s =>
        typeof s !== 'string' &&
        'mention' in s &&
        s.mention.target === 'src/app.ts',
    ),
  );
});

test('bullet lists, nested lists, ordered lists, and task lists round-trip', () => {
  const md = [
    '- first',
    '  - nested',
    '- second',
    '',
    '1. one',
    '2. two',
    '',
    '- [ ] todo',
    '- [x] done',
  ].join('\n');

  const doc = segmentsToDoc([md]);
  const out = segmentsToText(docToSegments(doc));
  assert.equal(out, md);
});

test('headings, blockquotes, fenced code blocks, and horizontal rules round-trip', () => {
  const md = [
    '## Summary',
    '',
    '> Important note',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '---',
  ].join('\n');

  const doc = segmentsToDoc([md]);
  const out = segmentsToText(docToSegments(doc));
  assert.equal(out, md);
});

test('image chip inside a bullet list item survives round-trip', () => {
  const input: Segment[] = ['- inspect ', {image: 'img-1'}, '\n- fix layout'];
  const doc = segmentsToDoc(input);
  const out = docToSegments(doc);
  assert.equal(
    segmentsToText(out, IMAGES),
    '- inspect [Image 1]\n- fix layout',
  );
});

test('pastedTextToDoc preserves mentions, inline code, lists, blockquotes, links, and attached images', () => {
  const pasted = [
    'Update [@composer-input.tsx](apps/desktop/src/renderer/src/features/composer/composer-input.tsx) to support **Markdown** while keeping inline assets like [Image 1] intact:',
    '',
    '- Format `**bold**`, `*italic*`, `` `code` ``, lists, and blockquotes as you type',
    '- Keep drag-and-drop & paste for inline image chips',
    '- Preserve link chips like https://tiptap.dev/docs/editor/getting-started/overview',
    '',
    '> Shortcuts and Markdown syntax only — no extra formatting toolbar.',
  ].join('\n');

  const doc = pastedTextToDoc(pasted, IMAGES);
  assert.deepEqual(
    (doc.content ?? []).map(b => b.type),
    ['paragraph', 'bulletList', 'blockquote'],
  );

  // Mention, bold, and attached image chip are preserved in the first paragraph.
  const firstPara = doc.content?.[0]?.content ?? [];
  assert.ok(
    firstPara.some(
      n => n.type === 'mentionChip' && n.attrs?.label === 'composer-input.tsx',
    ),
  );

  assert.ok(
    firstPara.some(
      n => n.type === 'imageChip' && n.attrs?.imageKey === 'img-1',
    ),
  );

  // Link inside the third bullet becomes a linkChip.
  const thirdItemPara =
    doc.content?.[1]?.content?.[2]?.content?.[0]?.content ?? [];

  assert.ok(
    thirdItemPara.some(
      n =>
        n.type === 'linkChip' &&
        n.attrs?.url ===
          'https://tiptap.dev/docs/editor/getting-started/overview',
    ),
  );

  // Round-trip back to segments preserves full text without losing [Image 1] or inline code.
  const out = segmentsToText(docToSegments(doc), IMAGES);
  assert.ok(
    out.includes(
      '[@composer-input.tsx](apps/desktop/src/renderer/src/features/composer/composer-input.tsx)',
    ),
  );

  assert.ok(out.includes('[Image 1]'));
  assert.ok(out.includes('`**bold**`'));
  assert.ok(
    out.includes('https://tiptap.dev/docs/editor/getting-started/overview'),
  );

  assert.ok(out.includes('> Shortcuts and Markdown syntax only'));
});

test('pastedTextToDoc keeps [Image 1] as literal text when no image is attached and ignores chips inside code', () => {
  const pasted = [
    'Check [Image 1] and `[@file.ts](src/file.ts)` and `https://example.com`',
    '',
    '```ts',
    'const url = "https://example.com";',
    'const ref = "[@file.ts](src/file.ts)";',
    '```',
  ].join('\n');

  const segs = pastedTextToSegments(pasted, []);
  // Nothing inside code spans or fenced code blocks becomes a chip.
  assert.ok(segs.every(s => typeof s === 'string'));

  const doc = pastedTextToDoc(pasted, []);
  const out = segmentsToText(docToSegments(doc), []);
  assert.ok(out.includes('[Image 1]'));
  assert.ok(out.includes('`[@file.ts](src/file.ts)`'));
  assert.ok(out.includes('const url = "https://example.com";'));
});

test('single line breaks and separate paragraphs survive round-trip without collapsing', () => {
  const singleBreak = 'one\ntwo';
  const doc1 = pastedTextToDoc(singleBreak);
  assert.equal(segmentsToText(docToSegments(doc1)), singleBreak);

  const twoParas = 'first paragraph\n\nsecond paragraph';
  const doc2 = segmentsToDoc([twoParas]);
  assert.equal(doc2.content?.length, 2);
  assert.equal(segmentsToText(docToSegments(doc2)), twoParas);
  // Reloading the serialized output keeps both paragraphs separate.
  const doc2Reload = segmentsToDoc(docToSegments(doc2));
  assert.equal(doc2Reload.content?.length, 2);
});

test('labeled Markdown links, YAML frontmatter, and Markdown images are preserved on paste', () => {
  const labeledLink = pastedTextToDoc('Read [docs](https://example.com)');
  assert.equal(
    segmentsToText(docToSegments(labeledLink)),
    'Read [docs](https://example.com)',
  );

  const withFrontmatter = pastedTextToDoc('---\nname: example\n---\n\nBody');
  const fmOut = segmentsToText(docToSegments(withFrontmatter));
  assert.ok(fmOut.includes('---\nname: example\n---'));
  assert.ok(fmOut.includes('Body'));

  const inlineImg = pastedTextToDoc('See ![diagram](diagram.png)');
  assert.equal(
    segmentsToText(docToSegments(inlineImg)),
    'See ![diagram](diagram.png)',
  );

  const blockImg = pastedTextToDoc('![diagram](diagram.png)');
  assert.equal(blockImg.content?.[0]?.type, 'paragraph');
  assert.equal(
    segmentsToText(docToSegments(blockImg)),
    '![diagram](diagram.png)',
  );
});

test('bold formatting around a pasted URL does not become part of the URL chip', () => {
  const doc = pastedTextToDoc('See **https://example.com**');
  const para = doc.content?.[0]?.content ?? [];
  const chip = para.find(n => n.type === 'linkChip');
  assert.equal(chip?.attrs?.url, 'https://example.com');
  assert.equal(segmentsToText(docToSegments(doc)), 'See https://example.com');
});

test('pasted URLs containing double underscores keep their full destination', () => {
  const url = 'https://github.com/org/repo/blob/main/__init__.py';
  const doc = pastedTextToDoc(`Review ${url}`);
  const para = doc.content?.[0]?.content ?? [];
  const chip = para.find(n => n.type === 'linkChip');
  assert.equal(chip?.attrs?.url, url);
  assert.equal(segmentsToText(docToSegments(doc)), `Review ${url}`);
});

test('bold formatting around a pasted URL followed by punctuation keeps clean destination', () => {
  const doc = pastedTextToDoc('See **https://example.com**.');
  const para = doc.content?.[0]?.content ?? [];
  const chip = para.find(n => n.type === 'linkChip');
  assert.equal(chip?.attrs?.url, 'https://example.com');
  assert.equal(segmentsToText(docToSegments(doc)), 'See https://example.com.');
});

test('pasting a Markdown link whose label is a URL preserves a clean link chip', () => {
  const doc = pastedTextToDoc('[https://example.com](https://example.com)');
  const para = doc.content?.[0]?.content ?? [];
  const chip = para.find(n => n.type === 'linkChip');
  assert.equal(chip?.attrs?.url, 'https://example.com');
  assert.equal(segmentsToText(docToSegments(doc)), 'https://example.com');
});

test('pasting a quoted fenced code block keeps URLs literal without placeholders', () => {
  const md = '> ~~~\n> curl https://example.com/api\n> ~~~';
  const doc = pastedTextToDoc(md);
  const text = segmentsToText(docToSegments(doc));
  assert.equal(text.includes('WERKCHIP'), false);
  assert.equal(text.includes('curl https://example.com/api'), true);
});

test('quoted fence marker inside an unquoted fence does not close the outer fence', () => {
  const md = [
    '~~~',
    '> ~~~',
    '~~~',
    '',
    'https://github.com/org/repo/blob/main/__init__.py',
  ].join('\n');

  const doc = pastedTextToDoc(md);
  const text = segmentsToText(docToSegments(doc));
  assert.equal(
    text.includes('https://github.com/org/repo/blob/main/__init__.py'),
    true,
  );

  assert.equal(text.includes('**init**'), false);
});

test('URL with underscores inside a Markdown link label stays a single intact link', () => {
  const md =
    '[https://example.com/__init__.py source](https://example.com/docs)';

  const doc = pastedTextToDoc(md);
  assert.equal(segmentsToText(docToSegments(doc)), md);
});

test('image chip placed inside inline code restores to literal [Image N] using attachment order', () => {
  const images = [
    {key: 'img-1', preview: ''},
    {key: 'img-2', preview: ''},
  ];

  const doc = segmentsToDoc(['See `', {image: 'img-2'}, '`'], images);
  const text = segmentsToText(docToSegments(doc));
  assert.equal(text.includes('WERKCHIP'), false);
  assert.equal(text, 'See `[Image 2]`');
});
