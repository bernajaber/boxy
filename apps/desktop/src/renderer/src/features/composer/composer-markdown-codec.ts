import type {JSONContent} from '@tiptap/react';

import {parseMarkdownToDoc} from '../artifacts/doc-editor/markdown-codec';
import {
  type Mention,
  MENTION_RE,
  mentionOf,
  mentionText,
} from '../mentions/mention';
import type {ImageRef, Segment} from './segments';

/**
 * Sentinel tokens used while parsing Markdown so inline chips survive
 * `parseMarkdownToDoc()` intact and are turned straight back into Tiptap inline atom nodes.
 */
const CHIP_PLACEHOLDER_PREFIX = '\uE000WERKCHIP';
const CHIP_PLACEHOLDER_SUFFIX = '\uE001';
const CHIP_PLACEHOLDER_RE = /\uE000WERKCHIP(\d+)\uE001/g;

type ChipPlaceholder =
  | {kind: 'image'; key: string; index: number}
  | {kind: 'link'; url: string}
  | {kind: 'mention'; mention: Mention}
  | {kind: 'literal'; text: string};

function stripQuotePrefix(line: string): {depth: number; rest: string} {
  let depth = 0;
  let rest = line;

  while (true) {
    const m = /^\s*>\s?/.exec(rest);
    if (!m) break;
    depth++;
    rest = rest.slice(m[0].length);
  }

  return {depth, rest};
}

/**
 * Protects labeled Markdown links/images (e.g. `[https://example.com/__init__.py source](https://example.com/docs)`)
 * outside fenced and inline code from having their label text altered by Markdown emphasis parsing.
 */
function protectLabeledLinks(text: string, chips: ChipPlaceholder[]): string {
  const mdLinkRe = /!?\[[^\]]*\]\([^)\s]+\)/g;
  const lines = text.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceQuoteDepth = 0;

  const replaceOutsideInlineCode = (line: string): string => {
    let out = '';
    let i = 0;
    let plainStart = 0;

    const flushPlain = (end: number) => {
      if (end <= plainStart) return;
      const chunk = line.slice(plainStart, end);

      out += chunk.replace(mdLinkRe, match => {
        const idx = chips.length;
        chips.push({kind: 'literal', text: match});

        return `${CHIP_PLACEHOLDER_PREFIX}${idx}${CHIP_PLACEHOLDER_SUFFIX}`;
      });
    };

    while (i < line.length) {
      if (line[i] === '`') {
        const tickMatch = /^(`+)/.exec(line.slice(i));

        if (tickMatch) {
          const ticks = tickMatch[1]!;
          const end = line.indexOf(ticks, i + ticks.length);

          if (end !== -1) {
            flushPlain(i);
            out += line.slice(i, end + ticks.length);
            i = end + ticks.length;
            plainStart = i;
            continue;
          }
        }
      }

      i++;
    }

    flushPlain(line.length);

    return out;
  };

  return lines
    .map(line => {
      const {depth, rest} = stripQuotePrefix(line);
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rest);

      if (!inFence && fenceMatch) {
        inFence = true;
        fenceChar = fenceMatch[1]![0]!;
        fenceLen = fenceMatch[1]!.length;
        fenceQuoteDepth = depth;

        return line;
      }

      if (inFence) {
        if (fenceQuoteDepth > 0 && depth < fenceQuoteDepth) {
          inFence = false;
        } else if (
          depth === fenceQuoteDepth &&
          new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).test(rest)
        ) {
          inFence = false;

          return line;
        } else {
          return line;
        }
      }

      return replaceOutsideInlineCode(line);
    })
    .join('\n');
}

/**
 * Converts composer `Segment[]` (Markdown text runs + inline image/link/mention chips)
 * into a Tiptap JSON document.
 */
export function segmentsToDoc(
  segments: readonly Segment[],
  images: readonly ImageRef[] = [],
): JSONContent {
  const chips: ChipPlaceholder[] = [];
  const imageIndexByKey = new Map<string, number>();
  images.forEach((img, idx) => imageIndexByKey.set(img.key, idx + 1));
  let md = '';

  for (const seg of segments) {
    if (typeof seg === 'string') {
      md += protectLabeledLinks(seg, chips);
    } else if ('image' in seg) {
      let imageIndex = imageIndexByKey.get(seg.image);

      if (imageIndex === undefined) {
        imageIndex = imageIndexByKey.size + 1;
        imageIndexByKey.set(seg.image, imageIndex);
      }

      const idx = chips.length;
      chips.push({kind: 'image', key: seg.image, index: imageIndex});
      md += `${CHIP_PLACEHOLDER_PREFIX}${idx}${CHIP_PLACEHOLDER_SUFFIX}`;
    } else if ('url' in seg) {
      const idx = chips.length;
      chips.push({kind: 'link', url: seg.url});
      md += `${CHIP_PLACEHOLDER_PREFIX}${idx}${CHIP_PLACEHOLDER_SUFFIX}`;
    } else if ('mention' in seg) {
      const idx = chips.length;
      chips.push({kind: 'mention', mention: seg.mention});
      md += `${CHIP_PLACEHOLDER_PREFIX}${idx}${CHIP_PLACEHOLDER_SUFFIX}`;
    }
  }

  if (!md) {
    return {type: 'doc', content: [{type: 'paragraph'}]};
  }

  const parsed = parseMarkdownToDoc(preserveSingleLineBreaks(md));
  const content = hydrateNodes(parsed.content ?? [], chips, true);

  return {
    type: 'doc',
    content: content.length ? content : [{type: 'paragraph'}],
  };
}

function makeChipNode(
  chip: ChipPlaceholder,
  marks?: JSONContent['marks'],
): JSONContent {
  if (chip.kind === 'image') {
    return {type: 'imageChip', attrs: {imageKey: chip.key}};
  }

  if (chip.kind === 'link') {
    return {type: 'linkChip', attrs: {url: chip.url}};
  }

  if (chip.kind === 'literal') {
    return marks?.length
      ? {type: 'text', text: chip.text, marks}
      : {type: 'text', text: chip.text};
  }

  return {
    type: 'mentionChip',
    attrs: {
      kind: chip.mention.kind,
      target: chip.mention.target,
      label: chip.mention.label,
    },
  };
}

function splitTextWithChips(
  node: JSONContent,
  chips: readonly ChipPlaceholder[],
  extractBareUrls = false,
): JSONContent[] {
  const text = node.text ?? '';

  const pushPlain = (slice: string, target: JSONContent[]) => {
    const textNode: JSONContent = node.marks?.length
      ? {type: 'text', text: slice, marks: node.marks}
      : {type: 'text', text: slice};

    if (extractBareUrls) {
      target.push(...splitBareUrlsInText(textNode));
    } else {
      target.push(textNode);
    }
  };

  if (!text.includes(CHIP_PLACEHOLDER_PREFIX)) {
    const out: JSONContent[] = [];
    pushPlain(text, out);

    return out;
  }

  const out: JSONContent[] = [];
  let last = 0;

  for (const m of text.matchAll(CHIP_PLACEHOLDER_RE)) {
    const start = m.index ?? 0;

    if (start > last) {
      pushPlain(text.slice(last, start), out);
    }

    const chip = chips[Number(m[1])];
    if (chip) out.push(makeChipNode(chip, node.marks));
    last = start + m[0].length;
  }

  if (last < text.length) {
    pushPlain(text.slice(last), out);
  }

  return out;
}

const ALLOWED_MARKS = new Set(['bold', 'italic', 'strike', 'code']);

const ALLOWED_BLOCKS = new Set([
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'blockquote',
  'codeBlock',
  'horizontalRule',
]);

const BLOCK_START_RE =
  /^\s*(?:$|#{1,6}\s|[-*+]\s|\d+\.\s|>|(?:`{3,}|~{3,})|(?:---|\*\*\*|___)\s*$)/;

/**
 * Adds two trailing spaces before single newlines inside plain paragraphs so
 * `parseMarkdownToDoc` preserves explicit line breaks as `hardBreak` instead of
 * collapsing consecutive lines with a space. Leaves fenced code blocks and YAML
 * frontmatter untouched.
 */
function preserveSingleLineBreaks(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;

  // Skip optional YAML frontmatter at very start.
  if (lines[0]?.trim() === '---') {
    for (let j = 1; j < lines.length; j++) {
      if (lines[j]?.trim() === '---') {
        i = j + 1;
        break;
      }
    }
  }

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);

    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1]![0]!;
      fenceLen = fenceMatch[1]!.length;
      continue;
    }

    if (inFence) {
      if (new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).test(line)) {
        inFence = false;
      }

      continue;
    }

    if (i + 1 < lines.length) {
      const next = lines[i + 1]!;

      if (
        line.trim() !== '' &&
        !BLOCK_START_RE.test(line) &&
        !BLOCK_START_RE.test(next) &&
        !/\s{2}$/.test(line)
      ) {
        lines[i] = `${line}  `;
      }
    }
  }

  return lines.join('\n');
}

function splitBareUrlsInText(node: JSONContent): JSONContent[] {
  const text = node.text ?? '';
  if (!text.includes('http://') && !text.includes('https://')) return [node];
  if (node.marks?.some(m => m.type === 'code')) return [node];

  const urlRe = /https?:\/\/[^\s<>"'\x60]+/g;
  const out: JSONContent[] = [];
  let last = 0;

  for (const m of text.matchAll(urlRe)) {
    const start = m.index ?? 0;
    const url = trimUrl(m[0]);
    if (!url) continue;

    if (start > last) {
      const slice = text.slice(last, start);
      out.push(
        node.marks?.length
          ? {type: 'text', text: slice, marks: node.marks}
          : {type: 'text', text: slice},
      );
    }

    out.push({type: 'linkChip', attrs: {url}});
    last = start + url.length;
  }

  if (!out.length) return [node];

  if (last < text.length) {
    const slice = text.slice(last);
    out.push(
      node.marks?.length
        ? {type: 'text', text: slice, marks: node.marks}
        : {type: 'text', text: slice},
    );
  }

  return out;
}

function linesToParagraphContent(
  raw: string,
  chips: readonly ChipPlaceholder[],
): JSONContent[] {
  const lines = raw.split('\n');
  const content: JSONContent[] = [];

  lines.forEach((line, idx) => {
    if (idx > 0) content.push({type: 'hardBreak'});

    if (line) {
      content.push(...splitTextWithChips({type: 'text', text: line}, chips));
    }
  });

  return content;
}

function hydrateNodes(
  nodes: readonly JSONContent[],
  chips: readonly ChipPlaceholder[],
  inBlock = false,
): JSONContent[] {
  const out: JSONContent[] = [];

  for (const node of nodes) {
    if (node.type === 'text') {
      // Strip unsupported marks (composer only uses StarterKit + LinkChipNode).
      const linkMark = node.marks?.find(m => m.type === 'link');
      const otherMarks = node.marks?.filter(m => ALLOWED_MARKS.has(m.type));
      const cleanNode: JSONContent = otherMarks?.length
        ? {...node, marks: otherMarks}
        : {type: 'text', text: node.text};

      if (linkMark && typeof linkMark.attrs?.href === 'string') {
        const href = linkMark.attrs.href;

        if (node.text === href && /^https?:\/\//.test(href)) {
          out.push({type: 'linkChip', attrs: {url: href}});
        } else {
          // Preserve labeled Markdown links as literal Markdown so the destination is never lost.
          const label = node.text ?? '';
          const literal = `[${label}](${href})`;
          const literalNode: JSONContent = otherMarks?.length
            ? {type: 'text', text: literal, marks: otherMarks}
            : {type: 'text', text: literal};

          out.push(...splitTextWithChips(literalNode, chips));
        }
      } else if (otherMarks?.some(m => m.type === 'code')) {
        out.push(restoreChipPlaceholdersInCode(cleanNode, chips));
      } else {
        out.push(...splitTextWithChips(cleanNode, chips, true));
      }

      continue;
    }

    if (node.type === 'hardBreak') {
      out.push(node);
      continue;
    }

    if (node.type === 'codeBlock') {
      out.push(restoreChipPlaceholdersInCode(node, chips));
      continue;
    }

    if (node.type === 'heading') {
      const level = Math.min(3, Math.max(1, Number(node.attrs?.level ?? 1)));
      out.push({
        ...node,
        attrs: {level},
        content: node.content
          ? hydrateNodes(node.content, chips, false)
          : undefined,
      });

      continue;
    }

    if (node.type === 'frontmatter') {
      const yaml = String(node.attrs?.content ?? '');
      const literal = `---\n${yaml}\n---`;
      out.push({
        type: 'paragraph',
        content: linesToParagraphContent(literal, chips),
      });

      continue;
    }

    if (node.type === 'rawHtml' || node.type === 'htmlComment') {
      const raw = String(node.attrs?.content ?? '');

      if (raw) {
        out.push({
          type: 'paragraph',
          content: linesToParagraphContent(raw, chips),
        });
      }

      continue;
    }

    if (node.type === 'image' || node.type === 'inlineImage') {
      const alt = String(node.attrs?.alt ?? '');
      const src = String(node.attrs?.src ?? '');
      const title = node.attrs?.title ? ` "${String(node.attrs.title)}"` : '';
      const text = src ? `![${alt}](${src}${title})` : alt;

      if (text) {
        if (inBlock) {
          out.push({
            type: 'paragraph',
            content: [{type: 'text', text}],
          });
        } else {
          out.push({type: 'text', text});
        }
      }

      continue;
    }

    if (node.type && !ALLOWED_BLOCKS.has(node.type)) {
      if (node.content) {
        out.push(...hydrateNodes(node.content, chips, inBlock));
      }

      continue;
    }

    const childIsBlock =
      node.type === 'bulletList' ||
      node.type === 'orderedList' ||
      node.type === 'taskList' ||
      node.type === 'listItem' ||
      node.type === 'taskItem' ||
      node.type === 'blockquote';

    if (node.content) {
      out.push({
        ...node,
        content: hydrateNodes(node.content, chips, childIsBlock),
      });
    } else {
      out.push(node);
    }
  }

  return out;
}

/** Merges adjacent string segments so `Segment[]` stays compact. */
function pushSegment(out: Segment[], seg: Segment) {
  if (typeof seg === 'string') {
    if (!seg) return;
    const prev = out.at(-1);

    if (typeof prev === 'string') {
      out[out.length - 1] = prev + seg;

      return;
    }
  }

  out.push(seg);
}

function serializeInline(
  nodes: readonly JSONContent[] | undefined,
  out: Segment[],
) {
  if (!nodes) return;

  for (const node of nodes) {
    if (node.type === 'text') {
      let text = node.text ?? '';
      const marks = node.marks ?? [];
      const hasCode = marks.some(m => m.type === 'code');

      if (hasCode) {
        const fence = text.includes('`') ? '``' : '`';
        const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
        text = `${fence}${pad}${text}${pad}${fence}`;
      } else {
        for (const mark of marks) {
          if (mark.type === 'bold') text = `**${text}**`;
          else if (mark.type === 'italic') text = `*${text}*`;
          else if (mark.type === 'strike') text = `~~${text}~~`;
        }
      }

      pushSegment(out, text);
    } else if (node.type === 'hardBreak') {
      pushSegment(out, '\n');
    } else if (node.type === 'imageChip') {
      const key = String(node.attrs?.imageKey ?? '');
      if (key) pushSegment(out, {image: key});
    } else if (node.type === 'linkChip') {
      const url = String(node.attrs?.url ?? '');
      if (url) pushSegment(out, {url});
    } else if (node.type === 'mentionChip') {
      const kind = node.attrs?.kind as Mention['kind'] | undefined;
      const target = String(node.attrs?.target ?? '');
      const label = String(node.attrs?.label ?? '');

      if (kind && target) {
        pushSegment(out, {mention: {kind, target, label}});
      }
    }
  }
}

function serializeListItem(
  item: JSONContent,
  prefix: string,
  indent: string,
  out: Segment[],
) {
  const children = item.content ?? [];
  let first = true;

  for (const child of children) {
    if (child.type === 'paragraph') {
      if (first) {
        pushSegment(out, `${indent}${prefix}`);
        first = false;
      } else {
        pushSegment(out, `\n${indent}  `);
      }

      serializeInline(child.content, out);
    } else if (
      child.type === 'bulletList' ||
      child.type === 'orderedList' ||
      child.type === 'taskList'
    ) {
      if (first) {
        pushSegment(out, `${indent}${prefix}`);
        first = false;
      }

      pushSegment(out, '\n');
      serializeBlocks([child], out, `${indent}  `);
    } else {
      if (first) {
        pushSegment(out, `${indent}${prefix}`);
        first = false;
      } else {
        pushSegment(out, '\n');
      }

      serializeBlocks([child], out, `${indent}  `);
    }
  }

  if (first) pushSegment(out, `${indent}${prefix}`);
}

function serializeBlocks(
  blocks: readonly JSONContent[] | undefined,
  out: Segment[],
  indent = '',
) {
  if (!blocks?.length) return;

  blocks.forEach((block, i) => {
    if (i > 0) {
      pushSegment(out, '\n\n');
    }

    switch (block.type) {
      case 'paragraph': {
        if (indent) pushSegment(out, indent);
        serializeInline(block.content, out);
        break;
      }

      case 'heading': {
        const level = Number(block.attrs?.level ?? 1);
        pushSegment(out, `${indent}${'#'.repeat(level)} `);
        serializeInline(block.content, out);
        break;
      }

      case 'codeBlock': {
        const lang = String(block.attrs?.language ?? '');
        const code = (block.content ?? []).map(c => c.text ?? '').join('');
        pushSegment(out, `${indent}\`\`\`${lang}\n${code}\n${indent}\`\`\``);
        break;
      }

      case 'blockquote': {
        const inner: Segment[] = [];
        serializeBlocks(block.content, inner);
        const prefixed = prefixSegments(inner, `${indent}> `);
        for (const seg of prefixed) pushSegment(out, seg);
        break;
      }

      case 'bulletList': {
        (block.content ?? []).forEach((item, idx) => {
          if (idx > 0) pushSegment(out, '\n');
          serializeListItem(item, '- ', indent, out);
        });

        break;
      }

      case 'orderedList': {
        const start = Number(block.attrs?.start ?? 1);
        (block.content ?? []).forEach((item, idx) => {
          if (idx > 0) pushSegment(out, '\n');
          serializeListItem(item, `${start + idx}. `, indent, out);
        });

        break;
      }

      case 'taskList': {
        (block.content ?? []).forEach((item, idx) => {
          if (idx > 0) pushSegment(out, '\n');
          const checked = Boolean(item.attrs?.checked);
          serializeListItem(item, checked ? '- [x] ' : '- [ ] ', indent, out);
        });

        break;
      }

      case 'horizontalRule': {
        pushSegment(out, `${indent}---`);
        break;
      }

      default: {
        serializeInline(block.content, out);
      }
    }
  });
}

function prefixSegments(
  segments: readonly Segment[],
  prefix: string,
): Segment[] {
  const out: Segment[] = [prefix];

  for (const seg of segments) {
    if (typeof seg === 'string') {
      pushSegment(out, seg.replaceAll('\n', `\n${prefix}`));
    } else {
      pushSegment(out, seg);
    }
  }

  return out;
}

/** Serializes a Tiptap JSON document back into `Segment[]` (Markdown text + inline chips). */
export function docToSegments(doc: JSONContent): Segment[] {
  const out: Segment[] = [];
  serializeBlocks(doc.content, out);
  if (out.length === 1 && out[0] === '') return [];

  return out;
}

/** Keep balanced parentheses in URLs, trimming trailing prose punctuation. */
function trimUrl(value: string): string {
  let extra = 0;

  for (const char of value) {
    if (char === '(') extra--;
    if (char === ')') extra++;
  }

  let end = value.length;

  while (end > 0) {
    const last = value.charAt(end - 1);
    if (last === ')' && extra > 0) extra--;
    else if (!'.,;:!?]}'.includes(last)) break;
    end--;
  }

  return value.slice(0, end);
}

/**
 * Extracts mentions (`[@label](target)`), attached `[Image n]` tokens, and bare
 * `https://...` URLs from a non-code Markdown text run into `Segment[]`.
 */
/**
 * Trims trailing Markdown emphasis/strikethrough delimiters (`**`, `*`, `__`, `_`, `~~`)
 * from a matched URL when the matching opening delimiter immediately precedes the URL.
 */
/**
 * Restores any internal chip placeholders that landed inside a code block or
 * inline code span back to their literal text so sentinels never leak into code.
 */
function restoreChipPlaceholdersInCode(
  node: JSONContent,
  chips: readonly ChipPlaceholder[],
): JSONContent {
  if (
    typeof node.text === 'string' &&
    node.text.includes(CHIP_PLACEHOLDER_PREFIX)
  ) {
    const text = node.text.replace(CHIP_PLACEHOLDER_RE, (match, rawIdx) => {
      const chip = chips[Number(rawIdx)];
      if (!chip) return match;
      if (chip.kind === 'link') return chip.url;
      if (chip.kind === 'mention') return mentionText(chip.mention);
      if (chip.kind === 'image') return `[Image ${chip.index}]`;
      if (chip.kind === 'literal') return chip.text;

      return match;
    });

    return {...node, text};
  }

  if (node.content?.length) {
    return {
      ...node,
      content: node.content.map(child =>
        restoreChipPlaceholdersInCode(child, chips),
      ),
    };
  }

  return node;
}

/**
 * Trims trailing prose punctuation and Markdown emphasis/strikethrough delimiters
 * (`**`, `*`, `__`, `_`, `~~`) when the matching opening delimiter immediately
 * precedes the URL (e.g. `**https://example.com**.`).
 */
function trimSurroundingFormatting(
  run: string,
  start: number,
  rawUrl: string,
): string {
  let url = trimUrl(rawUrl);
  let before = run.slice(0, start);
  const delims = ['**', '__', '~~', '*', '_'];
  let changed = true;

  while (changed) {
    changed = false;

    for (const d of delims) {
      if (before.endsWith(d) && url.endsWith(d) && url.length > d.length) {
        url = trimUrl(url.slice(0, -d.length));
        before = before.slice(0, -d.length);
        changed = true;
        break;
      }
    }
  }

  return url;
}

function parseNonCodeRun(
  run: string,
  images: readonly ImageRef[],
  out: Segment[],
): void {
  const tokenRe = new RegExp(
    `(?<mention>${MENTION_RE.source})|(?<mdLink>!?\\[[^\\]]*\\]\\([^)\\s]+\\))|(?<image>\\[Image (?<imageNum>\\d+)\\])|(?<url>https?:\\/\\/[^\\s<>"'\x60]+)`,
    'g',
  );

  let last = 0;

  for (const m of run.matchAll(tokenRe)) {
    const start = m.index ?? 0;
    const groups = m.groups;
    if (!groups) continue;

    if (groups.mention !== undefined) {
      const mentionMatch = new RegExp(`^${MENTION_RE.source}`).exec(
        groups.mention,
      );

      if (mentionMatch) {
        if (start > last) pushSegment(out, run.slice(last, start));
        pushSegment(out, {mention: mentionOf(mentionMatch)});
        last = start + groups.mention.length;
      }

      continue;
    }

    if (groups.mdLink !== undefined) {
      const linkParts = /^(!?)\[([^\]]*)\]\(([^)\s]+)\)$/.exec(groups.mdLink);

      if (
        linkParts &&
        !linkParts[1] &&
        linkParts[2] === linkParts[3] &&
        /^https?:\/\//.test(linkParts[3]!)
      ) {
        if (start > last) pushSegment(out, run.slice(last, start));
        pushSegment(out, {url: linkParts[3]!});
        last = start + groups.mdLink.length;
        continue;
      }

      // Leave labeled Markdown links/images intact as literal text.
      if (start > last) pushSegment(out, run.slice(last, start));
      pushSegment(out, groups.mdLink);
      last = start + groups.mdLink.length;
      continue;
    }

    if (groups.image !== undefined) {
      const n = Number(groups.imageNum);
      const img = images[n - 1];

      if (img) {
        if (start > last) pushSegment(out, run.slice(last, start));
        pushSegment(out, {image: img.key});
        last = start + groups.image.length;
      }

      continue;
    }

    if (groups.url !== undefined) {
      // Skip URLs that are already the target of a Markdown link `[text](url)` or image `![alt](url)`.
      if (start >= 2 && run.slice(start - 2, start) === '](') continue;
      const url = trimSurroundingFormatting(run, start, groups.url);
      if (!url) continue;
      if (start > last) pushSegment(out, run.slice(last, start));
      pushSegment(out, {url});
      last = start + url.length;
    }
  }

  if (last < run.length) pushSegment(out, run.slice(last));
}

/**
 * Splits pasted Markdown text into `Segment[]` while leaving fenced code blocks
 * and inline code spans untouched so code never turns into chips.
 */
export function pastedTextToSegments(
  text: string,
  images: readonly ImageRef[] = [],
): Segment[] {
  const out: Segment[] = [];
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let buffer: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceQuoteDepth = 0;

  const flushBuffer = () => {
    if (!buffer.length) return;
    const chunk = buffer.join('\n');
    buffer = [];

    // Split around inline code spans (`...`, ``...``, etc.) so chips inside code stay literal.
    let i = 0;
    let plainStart = 0;

    while (i < chunk.length) {
      if (chunk[i] === '`') {
        const tickMatch = /^(`+)/.exec(chunk.slice(i));

        if (tickMatch) {
          const ticks = tickMatch[1]!;
          const end = chunk.indexOf(ticks, i + ticks.length);

          if (end !== -1) {
            if (i > plainStart) {
              parseNonCodeRun(chunk.slice(plainStart, i), images, out);
            }

            pushSegment(out, chunk.slice(i, end + ticks.length));
            i = end + ticks.length;
            plainStart = i;
            continue;
          }
        }
      }

      i++;
    }

    if (plainStart < chunk.length) {
      parseNonCodeRun(chunk.slice(plainStart), images, out);
    }
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const {depth, rest} = stripQuotePrefix(line);
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rest);

    if (!inFence && fenceMatch) {
      if (buffer.length) {
        flushBuffer();
        pushSegment(out, '\n');
      }

      inFence = true;
      fenceChar = fenceMatch[1]![0]!;
      fenceLen = fenceMatch[1]!.length;
      fenceQuoteDepth = depth;
      pushSegment(out, line);
      continue;
    }

    if (inFence) {
      if (fenceQuoteDepth > 0 && depth < fenceQuoteDepth) {
        inFence = false;
        pushSegment(out, '\n');
        buffer.push(line);
        continue;
      }

      pushSegment(out, `\n${line}`);

      if (
        depth === fenceQuoteDepth &&
        new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).test(rest)
      ) {
        inFence = false;

        if (idx + 1 < lines.length) {
          pushSegment(out, '\n');
        }
      }

      continue;
    }

    buffer.push(line);
  }

  flushBuffer();

  return out;
}

/**
 * Parses pasted plain text / Markdown (including `[@label](target)` mentions,
 * attached `[Image n]` tokens, and bare URLs) into a Tiptap JSON document.
 */
export function pastedTextToDoc(
  text: string,
  images: readonly ImageRef[] = [],
): JSONContent {
  return segmentsToDoc(pastedTextToSegments(text, images), images);
}
