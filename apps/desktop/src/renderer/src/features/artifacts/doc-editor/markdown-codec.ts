import type {JSONContent} from '@tiptap/react';

import {sameMeaning} from './markdown-meaning';

interface Mark {
  type: string;
  attrs?: Record<string, unknown>;
}

export type TableAlign = 'left' | 'center' | 'right' | null;

export interface MarkdownSourceBlock {
  /** Exact raw Markdown slice of this top-level block from the original document. */
  raw: string;
  /** Exact newline/whitespace separator between this block and the next original block. */
  separatorAfter: string;
  /** Canonical serialized form (`serializeBlock(node)`) of this block when parsed. */
  canonical: string;
}

export interface MarkdownDocumentSource {
  /** Original line ending style. */
  eol: '\n' | '\r\n';
  /** Leading blank lines / whitespace before the first block. */
  leading: string;
  /** Trailing whitespace / newlines after the last block. */
  trailing: string;
  /** Top-level blocks in order, matching `doc.content` 1:1. */
  blocks: MarkdownSourceBlock[];
  /** Whether blocks mean the same once written back, for the next parse: Split view parses on every key typed. */
  compared: Map<string, boolean>;
}

export interface ParsedMarkdownDocument {
  doc: JSONContent;
  source: MarkdownDocumentSource;
}

/**
 * Parse the `(url "title")` target of a Markdown link or image starting at `(`,
 * supporting balanced parentheses inside the URL (e.g. Wikipedia links).
 */
function parseLinkTarget(
  input: string,
  openParenIdx: number,
): {url: string; title: string | null; end: number} | null {
  if (input[openParenIdx] !== '(') return null;
  let i = openParenIdx + 1;
  while (i < input.length && (input[i] === ' ' || input[i] === '\t')) i++;

  let url = '';
  let depth = 0;

  while (i < input.length) {
    const ch = input[i]!;

    if (ch === '\\' && i + 1 < input.length) {
      url += input[i + 1]!;
      i += 2;
      continue;
    }

    if (ch === '(') {
      depth++;
      url += ch;
      i++;
      continue;
    }

    if (ch === ')') {
      if (depth === 0) break;
      depth--;
      url += ch;
      i++;
      continue;
    }

    if (/\s/.test(ch)) break;
    url += ch;
    i++;
  }

  if (!url) return null;

  while (i < input.length && (input[i] === ' ' || input[i] === '\t')) i++;

  let title: string | null = null;

  if (input[i] === '"') {
    i++;
    const titleStart = i;

    while (i < input.length && input[i] !== '"') {
      if (input[i] === '\\' && i + 1 < input.length) i += 2;
      else i++;
    }

    if (input[i] !== '"') return null;
    title = input.slice(titleStart, i).replace(/\\(["\\])/g, '$1');
    i++;
    while (i < input.length && (input[i] === ' ' || input[i] === '\t')) i++;
  }

  if (input[i] !== ')') return null;

  return {url, title, end: i + 1};
}

const isWordChar = (char = '') => /[\p{L}\p{N}]/u.test(char);

/** Parse inline Markdown into Tiptap text/hardBreak/image nodes with marks. */
export function parseInlineMarkdown(input: string): JSONContent[] {
  const nodes: JSONContent[] = [];
  let i = 0;

  const pushText = (text: string, marks?: Mark[]) => {
    if (!text) return;
    const prev = nodes[nodes.length - 1];

    if (
      prev &&
      prev.type === 'text' &&
      JSON.stringify(prev.marks ?? []) === JSON.stringify(marks ?? [])
    ) {
      prev.text = (prev.text ?? '') + text;

      return;
    }

    const node: JSONContent = {type: 'text', text};
    if (marks && marks.length > 0) node.marks = marks;
    nodes.push(node);
  };

  // Like CommonMark, emphasis must hug its text: an opening run can't be followed
  // by whitespace and a closing run can't follow it, so `**Bold. **Text` stays plain
  // text here just as it does on GitHub.
  const opensAt = (len: number) => {
    const next = input[i + len];

    return next !== undefined && !/\s/.test(next);
  };

  // Runs of the delimiter's character are taken whole, so the `**` in `*a **b***` don't close the `*`.
  const closeOf = (delim: string, from: number) => {
    const char = delim[0]!;
    let start = input.indexOf(char, from);

    while (start !== -1) {
      let backslashes = 0;
      while (input[start - 1 - backslashes] === '\\') backslashes++;
      if (backslashes % 2) start++;
      let end = start;
      while (input[end] === char) end++;
      const length = end - start;

      if (
        length >= delim.length &&
        (delim.length > 1 || length % 2 === 1) &&
        !/\s/.test(input[start - 1]!) &&
        !(char === '_' && isWordChar(input[end]))
      )
        return length % 2 ? end - delim.length : start;

      start = input.indexOf(char, end);
    }

    return -1;
  };

  /** The `]` that closes the `[` at `open`, past the ones in code or in brackets of their own. */
  const closeBracketOf = (open: number) => {
    let depth = 0;

    for (let at = open; at < input.length; at++) {
      if (input[at] === '\\') {
        at++;
      } else if (input[at] === '`') {
        let ticks = 1;
        while (input[at + ticks] === '`') ticks++;
        const end = input.indexOf('`'.repeat(ticks), at + ticks);
        at = (end === -1 ? at : end) + ticks - 1;
      } else if (input[at] === '[') {
        depth++;
      } else if (input[at] === ']' && --depth === 0) {
        return at;
      }
    }

    return -1;
  };

  while (i < input.length) {
    // Escaped character
    if (
      input[i] === '\\' &&
      i + 1 < input.length &&
      /[\\`*_{}[\]()#+.!~|<>=-]/.test(input[i + 1]!)
    ) {
      pushText(input[i + 1]!);
      i += 2;
      continue;
    }

    // Hard break (<br> or <br/> or <br />)
    const br = /^<br\s*\/?>/i.exec(input.slice(i));

    if (br) {
      nodes.push({type: 'hardBreak'});
      i += br[0].length;
      continue;
    }

    // Inline HTML marks (<sub>, <sup>, <kbd>)
    if (input[i] === '<') {
      const inlineTag = /^<(sub|sup|kbd)>([\s\S]*?)<\/\1>/i.exec(
        input.slice(i),
      );

      if (inlineTag) {
        const tagMap: Record<string, string> = {
          sub: 'subscript',
          sup: 'superscript',
          kbd: 'kbd',
        };

        const markType = tagMap[(inlineTag[1] ?? '').toLowerCase()] ?? 'kbd';
        const inner = parseInlineMarkdown(inlineTag[2] ?? '');

        for (const child of inner) {
          if (child.type === 'text') {
            pushText(child.text ?? '', [
              ...(child.marks ?? []),
              {type: markType},
            ]);
          } else {
            nodes.push(child);
          }
        }

        i += inlineTag[0].length;
        continue;
      }
    }

    // Hard break via two trailing spaces + newline, or plain newline inside paragraph
    if (input[i] === '\n') {
      nodes.push({type: 'hardBreak'});
      i++;
      continue;
    }

    // Inline code `...`
    if (input[i] === '`') {
      const tickMatch = /^(`+)/.exec(input.slice(i));

      if (tickMatch) {
        const ticks = tickMatch[1]!;
        const end = input.indexOf(ticks, i + ticks.length);

        if (end !== -1) {
          let code = input.slice(i + ticks.length, end);

          if (
            code.length >= 2 &&
            code.startsWith(' ') &&
            code.endsWith(' ') &&
            code.trim().length > 0
          ) {
            code = code.slice(1, -1);
          }

          pushText(code, [{type: 'code'}]);
          i = end + ticks.length;
          continue;
        }
      }
    }

    // Inline image ![alt](src "title")
    if (input[i] === '!' && input[i + 1] === '[') {
      const closeBracket = closeBracketOf(i + 1);

      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const target = parseLinkTarget(input, closeBracket + 1);

        if (target) {
          nodes.push({
            type: 'inlineImage',
            attrs: {
              src: target.url,
              alt: input.slice(i + 2, closeBracket),
              title: target.title,
            },
          });

          i = target.end;
          continue;
        }
      }
    }

    // Link [text](href "title")
    if (input[i] === '[') {
      const closeBracket = closeBracketOf(i);

      if (closeBracket > i + 1 && input[closeBracket + 1] === '(') {
        const target = parseLinkTarget(input, closeBracket + 1);

        if (target) {
          const inner = parseInlineMarkdown(input.slice(i + 1, closeBracket));
          const {url: href, title} = target;

          const link = {type: 'link', attrs: title ? {href, title} : {href}};

          for (const child of inner) {
            if (child.type === 'text') {
              pushText(child.text ?? '', [...(child.marks ?? []), link]);
            } else if (child.type === 'inlineImage') {
              nodes.push({...child, marks: [link]});
            } else {
              nodes.push(child);
            }
          }

          i = target.end;
          continue;
        }
      }
    }

    // Bold + italic ***text***
    if (input.startsWith('***', i) && opensAt(3)) {
      const end = closeOf('***', i + 3);

      if (end !== -1 && end > i + 3) {
        const inner = parseInlineMarkdown(input.slice(i + 3, end));

        for (const child of inner) {
          if (child.type === 'text') {
            pushText(child.text ?? '', [
              ...(child.marks ?? []),
              {type: 'bold'},
              {type: 'italic'},
            ]);
          } else {
            nodes.push(child);
          }
        }

        i = end + 3;
        continue;
      }
    }

    // In `***a** b*` the bold is inside the italic, which is read first
    const innerBold = input.startsWith('***', i) ? closeOf('**', i + 3) : -1;
    const italicFirst =
      innerBold !== -1 && innerBold < closeOf('*', i + 3) && opensAt(3);

    // Bold **text** or __text__
    if (
      !italicFirst &&
      (input.startsWith('**', i) ||
        (input.startsWith('__', i) && !isWordChar(input[i - 1]))) &&
      opensAt(2)
    ) {
      const delim = input.slice(i, i + 2);
      const end = closeOf(delim, i + 2);

      if (end !== -1 && end > i + 2) {
        const inner = parseInlineMarkdown(input.slice(i + 2, end));

        for (const child of inner) {
          if (child.type === 'text') {
            pushText(child.text ?? '', [
              ...(child.marks ?? []),
              {type: 'bold'},
            ]);
          } else {
            nodes.push(child);
          }
        }

        i = end + 2;
        continue;
      }
    }

    // Strikethrough ~~text~~
    if (input.startsWith('~~', i) && opensAt(2)) {
      const end = closeOf('~~', i + 2);

      if (end !== -1 && end > i + 2) {
        const inner = parseInlineMarkdown(input.slice(i + 2, end));

        for (const child of inner) {
          if (child.type === 'text') {
            pushText(child.text ?? '', [
              ...(child.marks ?? []),
              {type: 'strike'},
            ]);
          } else {
            nodes.push(child);
          }
        }

        i = end + 2;
        continue;
      }
    }

    // Italic *text* (not part of a ** run and not hugging whitespace)
    if (
      input[i] === '*' &&
      input[i - 1] !== '*' &&
      input[i + 1] &&
      input[i + 1] !== ' ' &&
      (input[i + 1] !== '*' || italicFirst)
    ) {
      const end = closeOf('*', i + 1);

      if (end !== -1 && end > i + 1) {
        const inner = parseInlineMarkdown(input.slice(i + 1, end));

        for (const child of inner) {
          if (child.type === 'text') {
            pushText(child.text ?? '', [
              ...(child.marks ?? []),
              {type: 'italic'},
            ]);
          } else {
            nodes.push(child);
          }
        }

        i = end + 1;
        continue;
      }
    }

    // Italic _text_ (word-boundary only, so snake_case stays plain text)
    if (
      input[i] === '_' &&
      input[i + 1] &&
      !/\s/.test(input[i + 1]!) &&
      input[i + 1] !== '_' &&
      input[i - 1] !== '_' &&
      !isWordChar(input[i - 1])
    ) {
      const end = closeOf('_', i + 1);

      if (end !== -1 && end > i + 1) {
        const inner = parseInlineMarkdown(input.slice(i + 1, end));

        for (const child of inner) {
          if (child.type === 'text') {
            pushText(child.text ?? '', [
              ...(child.marks ?? []),
              {type: 'italic'},
            ]);
          } else {
            nodes.push(child);
          }
        }

        i = end + 1;
        continue;
      }
    }

    pushText(input[i]!);
    i++;
  }

  return nodes;
}

/** The first line of a GitHub alert (`> [!NOTE]`), which has to stay a line of its own. */
const ALERT = /^\[!\w+\]\s*$/;

function paragraphOf(text: string): JSONContent {
  const content = parseInlineMarkdown(text);

  return content.length > 0
    ? {type: 'paragraph', content}
    : {type: 'paragraph'};
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);

  return cells.length > 0 && cells.every(c => /^:?-+:?$/.test(c));
}

function parseTableAlignments(separatorLine: string): TableAlign[] {
  return splitTableRow(separatorLine.trim()).map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';

    return null;
  });
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = '';

  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += trimmed[i]!;
    }
  }

  cells.push(cur.trim());

  return cells;
}

function lineIndent(line: string): number {
  let width = 0;

  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') width++;
    else if (line[i] === '\t') width += 2;
    else break;
  }

  return width;
}

function stripIndent(line: string, maxCols: number): string {
  let cols = 0;
  let i = 0;

  while (i < line.length && cols < maxCols) {
    if (line[i] === ' ') {
      cols++;
      i++;
    } else if (line[i] === '\t') {
      cols += 2;
      i++;
    } else {
      break;
    }
  }

  return line.slice(i);
}

function isBlockStart(line: string, nextLine?: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (/^#{1,6}\s/.test(t)) return true;
  if (/^(?:`{3,}[^`]*|~{3,}.*)$/.test(t)) return true;
  if (/^>\s?/.test(t)) return true;
  if (/^[-*+]\s+/.test(t)) return true;
  if (/^\d+\.\s+/.test(t)) return true;
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) return true;
  if (t.startsWith('<!--')) return true;
  if (
    /^<(p|div|details|summary|h[1-6]|table|figure|picture|center|img)\b/i.test(
      t,
    )
  )
    return true;
  if (/^!\[[^\]\\]*\]\([^)]+\)$/.test(t)) return true;
  if (t.includes('|') && nextLine && isTableSeparator(nextLine)) return true;

  return false;
}

interface ListMarker {
  indent: number;
  contentIndent: number;
  kind: 'bullet' | 'ordered' | 'task';
  checked?: boolean;
  start?: number;
  text: string;
}

function parseListLine(line: string): ListMarker | null {
  const indent = lineIndent(line);
  const rest = line.slice(line.match(/^\s*/)?.[0]?.length ?? 0);

  const task = /^([-*+]\s+)\[([ xX])\]\s*(.*)$/.exec(rest);

  if (task) {
    return {
      indent,
      contentIndent: indent + task[1]!.length,
      kind: 'task',
      checked: task[2]!.toLowerCase() === 'x',
      text: task[3] ?? '',
    };
  }

  const bullet = /^([-*+]\s+)(.*)$/.exec(rest);

  if (bullet) {
    return {
      indent,
      contentIndent: indent + bullet[1]!.length,
      kind: 'bullet',
      text: bullet[2] ?? '',
    };
  }

  const ordered = /^((\d+)\.\s+)(.*)$/.exec(rest);

  if (ordered) {
    return {
      indent,
      contentIndent: indent + ordered[1]!.length,
      kind: 'ordered',
      start: Number(ordered[2]),
      text: ordered[3] ?? '',
    };
  }

  return null;
}

interface ParsedBlock {
  node: JSONContent;
  startLine: number;
  endLine: number;
}

function parseListBlock(
  lines: string[],
  startIdx: number,
): {node: JSONContent; endIdx: number} {
  const first = parseListLine(lines[startIdx]!)!;
  const baseIndent = first.indent;
  const kind = first.kind;
  const listStart = first.start ?? 1;
  const items: JSONContent[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const marker = parseListLine(lines[i]!);
    if (!marker || marker.indent !== baseIndent || marker.kind !== kind) break;

    const itemLines: string[] = [marker.text];
    const minContIndent = Math.min(marker.contentIndent, baseIndent + 2);
    i++;

    // Track open code fences inside this list item so blank lines inside a fenced
    // code block are always kept as part of the item.
    let openFence: {marker: string; len: number} | null = null;
    const firstTrim = marker.text.trim();
    const firstFence = /^(`{3,})(?=[^`]*$)|^(~{3,})/.exec(firstTrim);

    if (firstFence) {
      const run = firstFence[1] ?? firstFence[2]!;
      openFence = {marker: run[0]!, len: run.length};
    }

    while (i < lines.length) {
      const curLine = lines[i]!;
      const curTrim = curLine.trim();

      if (openFence) {
        const stripped = stripIndent(curLine, marker.contentIndent);
        itemLines.push(stripped);

        if (
          curTrim.startsWith(openFence.marker.repeat(openFence.len)) &&
          curTrim.replaceAll(openFence.marker, '') === ''
        ) {
          openFence = null;
        }

        i++;
        continue;
      }

      if (!curTrim) {
        // Look ahead past blank lines to see if the next non-blank line is still
        // indented inside this item.
        let look = i + 1;
        while (look < lines.length && !lines[look]!.trim()) look++;

        if (look < lines.length && lineIndent(lines[look]!) >= minContIndent) {
          while (i < look) {
            itemLines.push('');
            i++;
          }

          continue;
        }

        break;
      }

      const curIndent = lineIndent(curLine);

      // Next sibling or outer list item ends this item.
      const nextMarker = parseListLine(curLine);
      if (nextMarker && curIndent <= baseIndent) break;

      if (curIndent >= minContIndent) {
        const stripped = stripIndent(curLine, marker.contentIndent);
        const fenceMatch = /^(`{3,})(?=[^`]*$)|^(~{3,})/.exec(stripped.trim());

        if (fenceMatch) {
          const run = fenceMatch[1] ?? fenceMatch[2]!;
          openFence = {
            marker: run[0]!,
            len: run.length,
          };
        }

        itemLines.push(stripped);
        i++;
        continue;
      }

      // Lazy continuation line for a paragraph inside the item (not a new block start)
      if (!isBlockStart(curLine, lines[i + 1])) {
        itemLines.push(curLine);
        i++;
        continue;
      }

      break;
    }

    const innerBlocks = parseBlocks(itemLines, false).map(b => b.node);
    const itemContent =
      innerBlocks.length === 0
        ? [{type: 'paragraph'}]
        : innerBlocks[0]!.type === 'paragraph'
          ? innerBlocks
          : [{type: 'paragraph'}, ...innerBlocks];

    items.push(
      kind === 'task'
        ? {
            type: 'taskItem',
            attrs: {checked: !!marker.checked},
            content: itemContent,
          }
        : {
            type: 'listItem',
            content: itemContent,
          },
    );

    // Check if there's another sibling item after optional blank lines (loose list).
    let look = i;
    while (look < lines.length && !lines[look]!.trim()) look++;

    if (look < lines.length) {
      const nextSibling = parseListLine(lines[look]!);

      if (
        nextSibling &&
        nextSibling.indent === baseIndent &&
        nextSibling.kind === kind
      ) {
        i = look;
        continue;
      }
    }

    break;
  }

  const listType =
    kind === 'task'
      ? 'taskList'
      : kind === 'ordered'
        ? 'orderedList'
        : 'bulletList';

  const node: JSONContent =
    kind === 'ordered' && listStart !== 1
      ? {type: listType, attrs: {start: listStart}, content: items}
      : {type: listType, content: items};

  return {node, endIdx: i};
}

function endsInParagraph(node?: JSONContent): boolean {
  if (
    /^(blockquote|(bullet|ordered|task)List|(list|task)Item)$/.test(
      node?.type ?? '',
    )
  )
    return endsInParagraph(node!.content?.at(-1));

  return node?.type === 'paragraph' && !!node.content;
}

function parseBlocks(
  lines: string[],
  allowFrontmatter: boolean,
): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  let i = 0;

  // 1. Optional YAML frontmatter at very start
  if (allowFrontmatter && lines[0]?.trim() === '---') {
    let end = -1;

    for (let j = 1; j < lines.length; j++) {
      if (lines[j]?.trim() === '---') {
        end = j;
        break;
      }
    }

    if (end > 0) {
      const yaml = lines.slice(1, end).join('\n');
      blocks.push({
        node: {type: 'frontmatter', attrs: {content: yaml}},
        startLine: 0,
        endLine: end + 1,
      });

      i = end + 1;
    }
  }

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const startLine = i;

    // Fenced code block (CommonMark: backtick fence info strings cannot contain backticks)
    const fence = /^(`{3,})([^`]*)$|^(~{3,})(.*)$/.exec(trimmed);

    if (fence) {
      const fenceRun = fence[1] ?? fence[3]!;
      const fenceInfo = fence[2] ?? fence[4] ?? '';
      const fenceIndent = lineIndent(line);
      const marker = fenceRun[0]!;
      const len = fenceRun.length;
      const lang = fenceInfo.trim();
      const codeLines: string[] = [];
      i++;

      while (i < lines.length) {
        const cur = lines[i]!.trim();

        if (
          cur.startsWith(marker.repeat(len)) &&
          cur.replaceAll(marker, '') === ''
        ) {
          i++;
          break;
        }

        codeLines.push(
          fenceIndent > 0 ? stripIndent(lines[i]!, fenceIndent) : lines[i]!,
        );

        i++;
      }

      const codeText = codeLines.join('\n');
      blocks.push({
        node: {
          type: 'codeBlock',
          attrs: {language: lang || null},
          content: codeText ? [{type: 'text', text: codeText}] : [],
        },
        startLine,
        endLine: i,
      });

      continue;
    }

    // HTML comment (single or multi-line)
    if (trimmed.startsWith('<!--')) {
      const commentLines: string[] = [line];

      while (
        !commentLines[commentLines.length - 1]!.includes('-->') &&
        i + 1 < lines.length
      ) {
        i++;
        commentLines.push(lines[i]!);
      }

      i++;
      const joined = commentLines.join('\n').trim();
      const inner = joined.replace(/^<!--\s?/, '').replace(/\s?-->$/, '');
      blocks.push({
        node: {type: 'htmlComment', attrs: {content: inner}},
        startLine,
        endLine: i,
      });

      continue;
    }

    // Raw HTML block (e.g. <p align="center">...</p>, <details>...</details>)
    const htmlOpen =
      /^<(p|div|details|summary|h[1-6]|table|figure|picture|center|img)\b/i.exec(
        trimmed,
      );

    if (htmlOpen) {
      const tag = htmlOpen[1]!.toLowerCase();
      const rawLines: string[] = [line];

      // First finish the opening tag itself if it spans multiple lines (e.g. <div\n  align="center">)
      while (
        !rawLines[rawLines.length - 1]!.includes('>') &&
        i + 1 < lines.length
      ) {
        i++;
        rawLines.push(lines[i]!);
      }

      if (tag !== 'img') {
        const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
        const closeRe = new RegExp(`</${tag}\\s*>`, 'gi');
        const selfCloseRe = new RegExp(`<${tag}\\b[^>]*/>`, 'gi');

        const countDelta = (s: string) => {
          const opens = (s.match(openRe) ?? []).length;
          const selfCloses = (s.match(selfCloseRe) ?? []).length;
          const closes = (s.match(closeRe) ?? []).length;

          return opens - selfCloses - closes;
        };

        let depth = countDelta(rawLines.join('\n'));

        while (depth > 0 && i + 1 < lines.length) {
          i++;
          rawLines.push(lines[i]!);
          depth += countDelta(lines[i]!);
        }
      }

      i++;
      blocks.push({
        node: {type: 'rawHtml', attrs: {content: rawLines.join('\n')}},
        startLine,
        endLine: i,
      });

      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      i++;
      blocks.push({
        node: {type: 'horizontalRule'},
        startLine,
        endLine: i,
      });

      continue;
    }

    // Headings (H1–H6)
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);

    if (heading) {
      const level = heading[1]!.length;
      const inline = parseInlineMarkdown(heading[2]!);
      i++;
      blocks.push({
        node: {
          type: 'heading',
          attrs: {level},
          content: inline.length > 0 ? inline : undefined,
        },
        startLine,
        endLine: i,
      });

      continue;
    }

    // Standalone image block
    if (trimmed.startsWith('![')) {
      const [image, ...rest] = parseInlineMarkdown(trimmed);

      if (image?.type === 'inlineImage' && rest.length === 0) {
        i++;
        blocks.push({
          node: {type: 'image', attrs: image.attrs},
          startLine,
          endLine: i,
        });

        continue;
      }
    }

    // GFM Table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1]!)
    ) {
      const headerCells = splitTableRow(trimmed);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2; // skip header + separator

      const cellAttrs = (colIdx: number) => {
        const align = alignments[colIdx] ?? null;

        return align ? {attrs: {textAlign: align}} : {};
      };

      const rows: JSONContent[] = [
        {
          type: 'tableRow',
          content: headerCells.map((cell, colIdx) => ({
            type: 'tableHeader',
            ...cellAttrs(colIdx),
            content: [paragraphOf(cell)],
          })),
        },
      ];

      while (
        i < lines.length &&
        lines[i]!.trim().includes('|') &&
        lines[i]!.trim() !== ''
      ) {
        const rowCells = splitTableRow(lines[i]!);
        while (rowCells.length < headerCells.length) rowCells.push('');
        rows.push({
          type: 'tableRow',
          content: rowCells
            .slice(0, headerCells.length)
            .map((cell, colIdx) => ({
              type: 'tableCell',
              ...cellAttrs(colIdx),
              content: [paragraphOf(cell)],
            })),
        });

        i++;
      }

      blocks.push({
        node: {type: 'table', content: rows},
        startLine,
        endLine: i,
      });

      continue;
    }

    // Blockquote
    if (/^\s{0,3}>\s?/.test(line)) {
      const qLines: string[] = [];

      // A line of text right after a quoted paragraph belongs to it, with or without a `>`
      let lazy = false;

      const isLazy = () => {
        if (!qLines.at(-1)?.trim() || isBlockStart(lines[i]!, lines[i + 1]))
          return false;

        lazy ||= endsInParagraph(parseBlocks(qLines, false).at(-1)?.node);

        return lazy;
      };

      while (i < lines.length && (/^\s{0,3}>\s?/.test(lines[i]!) || isLazy())) {
        if (/^\s{0,3}>/.test(lines[i]!)) lazy = false;
        qLines.push(lines[i]!.replace(/^\s{0,3}>\s?/, ''));
        i++;
      }

      const innerBlocks = parseBlocks(qLines, false).map(b => b.node);
      blocks.push({
        node: {
          type: 'blockquote',
          content: innerBlocks.length > 0 ? innerBlocks : [{type: 'paragraph'}],
        },
        startLine,
        endLine: i,
      });

      continue;
    }

    // Lists (bullet, ordered, task, including nested & multi-block items)
    if (parseListLine(line)) {
      const {node, endIdx} = parseListBlock(lines, i);
      i = endIdx;
      blocks.push({
        node,
        startLine,
        endLine: i,
      });

      continue;
    }

    // Plain paragraph
    const pLines: string[] = [line];
    i++;

    const underline = () => /^ {0,3}(?:(=+)|-+)\s*$/.exec(lines[i] ?? '');

    while (
      i < lines.length &&
      !underline() &&
      !isBlockStart(lines[i]!, lines[i + 1])
    ) {
      pLines.push(lines[i]!.trimStart());
      i++;
    }

    // Preserve explicit two-space or backslash hard breaks; join soft-wrapped lines with spaces
    const joined = pLines
      .map((l, idx) => {
        if (idx === pLines.length - 1) return l;
        if (/\s{2}$/.test(l) || (idx === 0 && ALERT.test(l)))
          return l.trimEnd() + '\n';

        if (/(?<!\\)\\$/.test(l)) return l.slice(0, -1) + '\n';

        return l + ' ';
      })
      .join('');

    const setext = underline();
    if (setext) i++;

    blocks.push({
      node: setext
        ? {
            type: 'heading',
            attrs: {level: setext[1] ? 1 : 2},
            content: parseInlineMarkdown(joined),
          }
        : paragraphOf(joined),
      startLine,
      endLine: i,
    });
  }

  return blocks;
}

/**
 * Parse a Markdown document into Tiptap JSONContent along with per-block source
 * metadata so untouched blocks keep their exact original Markdown when edited.
 */
export function parseMarkdownWithSource(
  markdown: string,
  previous?: MarkdownDocumentSource,
): ParsedMarkdownDocument {
  const eol: '\n' | '\r\n' = markdown.includes('\r\n') ? '\r\n' : '\n';
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const parsed = parseBlocks(lines, true);

  if (parsed.length === 0) {
    return {
      doc: {type: 'doc', content: [{type: 'paragraph'}]},
      source: {
        eol,
        leading: '',
        trailing: normalized,
        blocks: [],
        compared: new Map(),
      },
    };
  }

  const firstStart = parsed[0]!.startLine;
  const leading =
    firstStart > 0 ? `${lines.slice(0, firstStart).join('\n')}\n` : '';

  const lastEnd = parsed[parsed.length - 1]!.endLine;
  const trailing =
    lastEnd < lines.length ? `\n${lines.slice(lastEnd).join('\n')}` : '';

  const content: JSONContent[] = [];
  const compared = new Map<string, boolean>();

  const blocks: MarkdownSourceBlock[] = parsed.map((b, idx) => {
    const raw = lines.slice(b.startLine, b.endLine).join('\n');
    const written = serializeBlock(b.node);
    const pair = `${raw}\0${written}`;
    let same = written === raw;

    if (!same) {
      same = previous?.compared.get(pair) ?? sameMeaning(written, raw);
      compared.set(pair, same);
    }

    // A block that an edit would change the meaning of is edited as its source instead. So is indented code.
    const node =
      same && !/^(?: {4}|\t)/.test(raw)
        ? b.node
        : {type: 'rawMarkdown', attrs: {content: raw}};

    content.push(node);
    let separatorAfter = '\n\n';

    if (idx + 1 < parsed.length) {
      const nextStart = parsed[idx + 1]!.startLine;
      const between = lines.slice(b.endLine, nextStart);
      separatorAfter = between.length > 0 ? `\n${between.join('\n')}\n` : '\n';
    }

    return {
      raw,
      separatorAfter,
      canonical: blockStructuralKey(node),
    };
  });

  return {
    doc: {type: 'doc', content},
    source: {eol, leading, trailing, blocks, compared},
  };
}

/** Parse a Markdown document into Tiptap JSONContent, preserving frontmatter, HTML comments, raw HTML, and GFM tables. */
export function parseMarkdownToDoc(markdown: string): JSONContent {
  return parseMarkdownWithSource(markdown).doc;
}

/**
 * Escape literal Markdown syntax characters inside plain text so that characters
 * like `*args*`, `~~strike~~`, or `\`code\`` don't turn into formatting on re-parse.
 */
function escapeInlineMarkdown(text: string): string {
  let out = text;

  // Escape backslashes that precede another escapable Markdown character, or whatever follows this text
  out = out.replace(/\\(?=[\\`*_{}[\]()#+.!~|<>=-]|$)/g, '\\\\');

  // Escape backticks
  out = out.replace(/`/g, '\\`');

  // Escape asterisks unless there is whitespace on both sides (leaves `2 * 3 = 6` untouched)
  out = out.replace(/(?<!\s)\*|\*(?!\s)/g, '\\*');

  // Escape word-boundary underscores when at least two exist (leaves snake_case, foo__bar & _private untouched)
  const edges =
    /(?<![\p{L}\p{N}_])_+(?=[^\s_])|(?<=[^\s_])_+(?![\p{L}\p{N}_])/gu;

  if ((out.match(edges)?.length ?? 0) >= 2)
    out = out.replace(edges, run => '\\_'.repeat(run.length));

  // Escape strikethrough tildes
  out = out.replace(/~~/g, '\\~\\~');

  // Escape brackets that would parse as a Markdown link or image
  out = out.replace(/\](?=\()/g, '\\]');

  // Escape inline HTML tags that our parser interprets as marks/breaks
  out = out.replace(/<(?=\/?(?:br|sub|sup|kbd)(?:\s|\/?>))/gi, '\\<');

  return out;
}

/**
 * Escape backslashes and unbalanced parentheses in a Markdown link/image destination
 * so `parseLinkTarget` always decodes it back to the exact original URL/path.
 */
function serializeLinkDest(url: string): string {
  const balanced = new Set<number>();
  const stack: number[] = [];

  for (let i = 0; i < url.length; i++) {
    if (url[i] === '(') {
      stack.push(i);
    } else if (url[i] === ')' && stack.length > 0) {
      balanced.add(stack.pop()!);
      balanced.add(i);
    }
  }

  let out = '';

  for (let i = 0; i < url.length; i++) {
    const ch = url[i]!;

    if (ch === '\\') {
      out += '\\\\';
    } else if ((ch === '(' || ch === ')') && !balanced.has(i)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }

  return out;
}

const serializeTitle = (title: unknown) =>
  title ? ` "${String(title).replace(/["\\]/g, '\\$&')}"` : '';

function wrapInMark(text: string, mark: Mark): string {
  if (mark.type === 'bold') return `**${text}**`;
  if (mark.type === 'italic') return `*${text}*`;
  if (mark.type === 'strike') return `~~${text}~~`;
  if (mark.type === 'subscript') return `<sub>${text}</sub>`;
  if (mark.type === 'superscript') return `<sup>${text}</sup>`;
  if (mark.type === 'kbd') return `<kbd>${text}</kbd>`;

  if (mark.type === 'link') {
    const href = serializeLinkDest(String(mark.attrs?.href ?? ''));

    return `[${text}](${href}${serializeTitle(mark.attrs?.title)})`;
  }

  return text;
}

/** The mark of `nodes[from]` that covers the most nodes after it too, and where it ends. */
function widestMark(
  nodes: JSONContent[],
  from: number,
): {mark: Mark; end: number} | null {
  let widest: {mark: Mark; end: number} | null = null;
  if (nodes[from]!.type === 'hardBreak') return null;

  for (const mark of nodes[from]!.marks ?? []) {
    if (mark.type === 'code') continue;
    let end = from + 1;
    while (end < nodes.length && hasMark(nodes[end]!, mark)) end++;
    while (nodes[end - 1]!.type === 'hardBreak') end--;
    if (!widest || end >= widest.end) widest = {mark, end};
  }

  return widest;
}

const hasMark = (node: JSONContent, mark: Mark) =>
  !!node.marks?.some(m => JSON.stringify(m) === JSON.stringify(mark));

function serializeInlineNode(node: JSONContent, hardBreak: string): string {
  if (node.type === 'hardBreak') return hardBreak;

  if (node.type === 'image' || node.type === 'inlineImage') {
    const alt = String(node.attrs?.alt ?? '');
    const src = serializeLinkDest(String(node.attrs?.src ?? ''));

    return `![${alt}](${src}${serializeTitle(node.attrs?.title)})`;
  }

  if (node.type !== 'text') return '';
  const text = node.text ?? '';

  if (!node.marks?.some(m => m.type === 'code'))
    return escapeInlineMarkdown(text);

  const runs = text.match(/`+/g) ?? [];
  const maxTicks = runs.reduce((m, r) => Math.max(m, r.length), 0);
  const fence = '`'.repeat(maxTicks + 1);
  const needsPad =
    text.startsWith('`') ||
    text.endsWith('`') ||
    (text.startsWith(' ') && text.endsWith(' ') && text.trim().length > 0);

  const pad = needsPad ? ' ' : '';

  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Serialize inline Tiptap nodes to Markdown. `hardBreak` is `<br>` where the text has to stay on one line. */
function serializeInline(
  nodes: JSONContent[] = [],
  hardBreak = '  \n',
): string {
  let out = '';
  let i = 0;

  while (i < nodes.length) {
    const widest = widestMark(nodes, i);

    if (!widest) {
      // A line break with no text after it on its line would end the paragraph
      const next = nodes[i + 1];
      const lineBreak = next && next.type !== 'hardBreak' ? hardBreak : '<br>';
      out += serializeInlineNode(nodes[i]!, lineBreak);
      i++;
      continue;
    }

    const {mark, end} = widest;
    const inner = serializeInline(
      nodes.slice(i, end).map(n => ({
        ...n,
        marks: n.marks?.filter(m => !hasMark({marks: [mark]}, m)),
      })),
      hardBreak,
    );

    // Keep surrounding spaces outside the markers: `**Bold. **` isn't bold in
    // CommonMark (GitHub prints the asterisks), but `**Bold.** ` is.
    const text = inner.trim();
    const lead = inner.slice(0, inner.length - inner.trimStart().length);
    const trail = inner.slice(inner.trimEnd().length);
    out += text ? lead + wrapInMark(text, mark) + trail : inner;
    i = end;
  }

  return out;
}

/** Escape text at the start of a line that would turn the line into another kind of block. */
function escapeLineStart(line: string): string {
  if (isTableSeparator(line)) return line.replace('-', '\\-');

  return line
    .replace(
      /^(\s*)(?=#{1,6}(?:\s|$)|[-+*]\s|[+*]$|>|~{3}|_(?:\s*_){2,}\s*$|=+\s*$|\[[ xX]\]\s|\[[^\]]+\]:)/,
      '$1\\',
    )
    .replace(/^(\s*\d+)(?=[.)](?:\s|$))/, '$1\\');
}

function serializeParagraph(node: JSONContent): string {
  return serializeInline(node.content)
    .split('\n')
    .map(escapeLineStart)
    .join('\n');
}

function serializeList(node: JSONContent, pad = ''): string {
  const items = node.content ?? [];
  const start =
    node.type === 'orderedList' ? Number(node.attrs?.start ?? 1) : 1;

  const lines: string[] = [];

  items.forEach((item, index) => {
    const marker =
      node.type === 'orderedList'
        ? `${start + index}. `
        : node.type === 'taskList'
          ? `- [${item.attrs?.checked ? 'x' : ' '}] `
          : '- ';

    const childIndent =
      node.type === 'orderedList' ? ' '.repeat(marker.length) : '  ';

    const children = item.content ?? [];
    children.forEach((child, cIdx) => {
      if (child.type === 'paragraph') {
        const text = serializeParagraph(child).replace(
          /\n/g,
          `\n${pad}${childIndent}`,
        );

        if (cIdx === 0) {
          lines.push(`${pad}${marker}${text}`);
        } else {
          lines.push('');
          lines.push(`${pad}${childIndent}${text}`);
        }
      } else if (
        child.type === 'bulletList' ||
        child.type === 'orderedList' ||
        child.type === 'taskList'
      ) {
        // Only a list that starts at 1 can follow the text on the line above it
        if (child.type === 'orderedList' && (child.attrs?.start ?? 1) !== 1)
          lines.push('');

        lines.push(serializeList(child, pad + childIndent));
      } else {
        const rendered = serializeBlock(child);

        if (rendered) {
          const body = rendered
            .split('\n')
            .map(l => (l ? `${pad}${childIndent}${l}` : ''))
            .join('\n');

          // An item can't start with a blank line, so a block goes on the marker's line when no text does
          if (
            cIdx === 1 &&
            !children[0]!.content?.length &&
            node.type !== 'taskList'
          )
            lines.push(lines.pop()! + body.trimStart());
          else lines.push('', body);
        }
      }
    });
  });

  return lines.join('\n');
}

function separatorForAlign(align: unknown): string {
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  if (align === 'left') return ':---';

  return '---';
}

function serializeTable(node: JSONContent): string {
  const rows = node.content ?? [];
  if (rows.length === 0) return '';
  const matrix = rows.map(r =>
    (r.content ?? []).map(cell =>
      (cell.content ?? [])
        .map(p => serializeInline(p.content, '<br>'))
        .join(' ')
        .replace(/\|/g, '\\|'),
    ),
  );

  const colCount = Math.max(...matrix.map(r => r.length), 1);
  const headerNodes = rows[0]?.content ?? [];

  const padRow = (r: string[]) => {
    const copy = [...r];
    while (copy.length < colCount) copy.push('');

    return `| ${copy.join(' | ')} |`;
  };

  const header = padRow(matrix[0] ?? []);
  const sep = `| ${Array.from({length: colCount}, (_, idx) =>
    separatorForAlign(headerNodes[idx]?.attrs?.textAlign),
  ).join(' | ')} |`;

  const body = matrix.slice(1).map(padRow);

  return [header, sep, ...body].join('\n');
}

export function serializeBlock(node: JSONContent): string {
  switch (node.type) {
    case 'frontmatter': {
      const yaml = String(node.attrs?.content ?? '');

      return `---\n${yaml}\n---`;
    }

    case 'htmlComment': {
      const text = String(node.attrs?.content ?? '').trim();

      return `<!-- ${text} -->`;
    }

    case 'rawHtml':
    case 'rawMarkdown':
      return String(node.attrs?.content ?? '');

    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)));

      return `${'#'.repeat(level)} ${serializeInline(node.content, '<br>')}`;
    }

    case 'paragraph':
      return serializeParagraph(node);
    case 'horizontalRule':
      return '---';

    case 'image': {
      const alt = String(node.attrs?.alt ?? '');
      const src = serializeLinkDest(String(node.attrs?.src ?? ''));

      return `![${alt}](${src}${serializeTitle(node.attrs?.title)})`;
    }

    case 'codeBlock': {
      const lang = String(node.attrs?.language ?? '');
      const text = (node.content ?? []).map(c => c.text ?? '').join('');
      const useTilde = lang.includes('`');
      const runs = useTilde
        ? (text.match(/~+/g) ?? [])
        : (text.match(/`+/g) ?? []);

      const maxRun = runs.reduce((m, r) => Math.max(m, r.length), 0);
      const fenceChar = useTilde ? '~' : '`';
      const fence = fenceChar.repeat(Math.max(3, maxRun + 1));
      const sep = lang.startsWith(fenceChar) ? ' ' : '';

      return `${fence}${sep}${lang}\n${text}\n${fence}`;
    }

    case 'blockquote': {
      const inner = (node.content ?? [])
        .map(serializeBlock)
        .filter(Boolean)
        .join('\n\n')
        .replace(/^(\[!\w+\]) +\n/, '$1\n');

      return inner
        .split('\n')
        .map(l => (l ? `> ${l}` : '>'))
        .join('\n');
    }

    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return serializeList(node);
    case 'table':
      return serializeTable(node);
    default:
      return serializeInline(node.content);
  }
}

/**
 * Match current canonical block strings against original canonical block strings
 * via prefix/suffix trim + LCS so unchanged blocks keep their original raw Markdown.
 */
function matchBlocksByCanonical(orig: string[], curr: string[]): number[] {
  const result = Array.from({length: curr.length}, () => -1);
  let prefix = 0;

  while (
    prefix < orig.length &&
    prefix < curr.length &&
    orig[prefix] === curr[prefix]
  ) {
    result[prefix] = prefix;
    prefix++;
  }

  let origEnd = orig.length;
  let currEnd = curr.length;

  while (
    origEnd > prefix &&
    currEnd > prefix &&
    orig[origEnd - 1] === curr[currEnd - 1]
  ) {
    origEnd--;
    currEnd--;
    result[currEnd] = origEnd;
  }

  const m = origEnd - prefix;
  const n = currEnd - prefix;
  if (m === 0 || n === 0) return result;

  // Guard against quadratic blowup on massive multi-hundred-block rewrites:
  // fall back to linear same-position matching for equal-length spans so distant
  // edits at both ends of a large file still preserve all untouched middle blocks.
  if (m * n > 250_000) {
    if (m === n) {
      for (let k = 0; k < m; k++) {
        if (orig[prefix + k] === curr[prefix + k]) {
          result[prefix + k] = prefix + k;
        }
      }
    }

    return result;
  }

  const dp = new Int32Array((m + 1) * (n + 1));
  const cols = n + 1;

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (orig[prefix + i] === curr[prefix + j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * cols + j]!;
        const right = dp[i * cols + (j + 1)]!;
        dp[i * cols + j] = down >= right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    if (orig[prefix + i] === curr[prefix + j]) {
      result[prefix + j] = prefix + i;
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
      i++;
    } else {
      j++;
    }
  }

  return result;
}

/**
 * Serialize a Tiptap JSONContent document back to GFM Markdown.
 * When `source` (from `parseMarkdownWithSource`) is provided, untouched top-level
 * blocks keep their exact original Markdown, separators, and line endings.
 */
function marksKey(marks: Mark[] = []) {
  return marks
    .map(m =>
      m.type === 'link'
        ? {
            type: 'link',
            href: String(m.attrs?.href ?? ''),
            ...(m.attrs?.title ? {title: String(m.attrs.title)} : {}),
          }
        : {type: m.type},
    )
    .sort((a, b) => a.type.localeCompare(b.type));
}

function normalizeNodeForKey(node: JSONContent): unknown {
  const type = node.type ?? '';

  if (type === 'text') {
    const marks = marksKey(node.marks);

    return marks.length > 0
      ? {t: 'text', v: node.text ?? '', m: marks}
      : {t: 'text', v: node.text ?? ''};
  }

  const attrs: Record<string, unknown> = {};
  const raw = node.attrs ?? {};
  // A linked image
  if (node.marks?.length) attrs.marks = marksKey(node.marks);

  if (type === 'heading') attrs.level = Number(raw.level ?? 1);
  else if (type === 'codeBlock') attrs.language = raw.language ?? null;
  else if (type === 'orderedList') attrs.start = Number(raw.start ?? 1);
  else if (type === 'taskItem') attrs.checked = Boolean(raw.checked);
  else if (type === 'tableHeader' || type === 'tableCell') {
    if (raw.textAlign) attrs.textAlign = raw.textAlign;
  } else if (type === 'image' || type === 'inlineImage') {
    attrs.src = String(raw.src ?? '');
    attrs.alt = String(raw.alt ?? '');
    if (raw.title) attrs.title = String(raw.title);
  } else if (
    type === 'frontmatter' ||
    type === 'htmlComment' ||
    type === 'rawHtml' ||
    type === 'rawMarkdown'
  ) {
    attrs.content = String(raw.content ?? '');
  }

  const content = (node.content ?? []).map(normalizeNodeForKey);

  return {
    t: type,
    ...(Object.keys(attrs).length > 0 ? {a: attrs} : {}),
    ...(content.length > 0 ? {c: content} : {}),
  };
}

/**
 * Structural key for a top-level Tiptap block node (type, semantic attrs, content, marks)
 * so blocks with different AST types (e.g. a paragraph `\# Title` vs heading `# Title`)
 * never collide during source-preserving diff matching.
 */
export function blockStructuralKey(node: JSONContent): string {
  return JSON.stringify(normalizeNodeForKey(node));
}

export function serializeDocToMarkdown(
  doc: JSONContent,
  source?: MarkdownDocumentSource,
): string {
  const nodes = [...(doc.content ?? [])];
  const blocks = nodes.map(serializeBlock);

  // Drop trailing empty paragraphs so files don't grow blank lines, while preserving intentional single newline at EOF.
  while (blocks.length > 1 && blocks[blocks.length - 1] === '') {
    blocks.pop();
    nodes.pop();
  }

  if (!source) {
    const joined = blocks.join('\n\n');

    return joined ? `${joined}\n` : '';
  }

  if (blocks.length === 1 && blocks[0] === '') {
    if (source.blocks.length === 0) {
      const out = source.leading + source.trailing;

      return source.eol === '\r\n' ? out.replace(/\n/g, '\r\n') : out;
    }

    return '';
  }

  const match = matchBlocksByCanonical(
    source.blocks.map(b => b.canonical),
    nodes.map(blockStructuralKey),
  );

  const parts: string[] = [];

  if (match[0] === 0 && source.leading) {
    parts.push(source.leading);
  }

  for (let idx = 0; idx < blocks.length; idx++) {
    if (idx > 0) {
      const prevOrig = match[idx - 1]!;
      const curOrig = match[idx]!;
      const sep =
        prevOrig !== -1 && curOrig === prevOrig + 1
          ? source.blocks[prevOrig]!.separatorAfter
          : '\n\n';

      parts.push(sep);
    }

    const origIdx = match[idx]!;
    parts.push(origIdx !== -1 ? source.blocks[origIdx]!.raw : blocks[idx]!);
  }

  const lastOrig = match[blocks.length - 1]!;
  const trailing =
    lastOrig !== -1 && lastOrig === source.blocks.length - 1
      ? source.trailing
      : '\n';

  parts.push(trailing);

  const joined = parts.join('');

  return source.eol === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined;
}
