/** Plain-text paste gets Markdown; rich editors still get the selected HTML. */
export function copyReplySelection(event: ClipboardEvent): void {
  const selection = getSelection();
  if (event.defaultPrevented || !event.clipboardData || !selection?.rangeCount)
    return;
  const range = selection.getRangeAt(0);
  if (range.collapsed) return;

  const el = elementOf(range.commonAncestorContainer);
  const inReply = Boolean(el?.closest('[data-quote="reply"]'));

  // A selection inside a single shortened file chip copies its full workspace path.
  if (copySingleFileChip(event, el)) return;

  // Triple-clicking a trailing code block at the end of a reply can land endContainer at
  // offset 0 of the reply footer (outside [data-quote="reply"]); still allow the single-code check.
  const trailingReplyEdge =
    !inReply &&
    range.endOffset === 0 &&
    Boolean(elementOf(range.startContainer)?.closest('[data-quote="reply"]'));

  // Keep native copy outside a single reply, for code on its own and for spreadsheet cells.
  if ((!inReply && !trailingReplyEdge) || el?.closest('code, pre, table'))
    return;

  const box = buildSelectionBox(range, el, inReply);
  if (!box) return;

  if (inReply) restoreOrderedListStarts(box, range, el);

  // Triple-clicking or dragging past a code block's edge can land the range boundary on an
  // adjacent empty element, lifting commonAncestorContainer out of <pre>/<code>. Keep plain code.
  const code = singleCode(box);

  if (code) {
    copySingleCode(event, box, code, inReply);

    return;
  }

  if (!inReply) return;

  const text = markdown(box).replace(/^\n+|\n+$/g, '');
  if (!text) return;
  expandFileChips(box);
  event.preventDefault();
  event.clipboardData.setData('text/plain', text);
  event.clipboardData.setData('text/html', box.innerHTML);
}

function elementOf(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}

function copySingleFileChip(
  event: ClipboardEvent,
  el: Element | null,
): boolean {
  const fileChip = el?.closest<HTMLElement>('[data-file-path]');
  if (!fileChip?.dataset.filePath || !event.clipboardData) return false;

  event.preventDefault();
  event.clipboardData.setData('text/plain', fileChip.dataset.filePath);

  return true;
}

function buildSelectionBox(
  range: Range,
  el: Element | null,
  inReply: boolean,
): HTMLDivElement | null {
  const {fragment, diagrams} = cloneSelection(range);
  // Custom file icon themes render decorative <img> inside file chips; strip them before checking for content images.
  for (const img of fragment.querySelectorAll('[data-file-path] img'))
    img.remove();
  pruneEmptyFileChips(fragment);
  // The browser's own copy suits spreadsheets better, but would leave a diagram out.
  if (!diagrams && fragment.querySelector('table, img')) return null;

  const box = document.createElement('div');
  const wrapAncestor =
    inReply &&
    el &&
    (el.matches('ol, ul') ||
      (el.matches('a, strong, em, del, h1, h2, h3, h4, h5, h6, blockquote') &&
        range.toString() === el.textContent));

  // cloneContents leaves out the common ancestor, e.g. the list around two selected items.
  // Keep a whole link or bold phrase, but don't wrap a word taken out of it.
  if (wrapAncestor) {
    const wrapper = el.cloneNode(false) as Element;
    wrapper.append(fragment);
    box.append(wrapper);
  } else {
    box.append(fragment);
  }

  removeButtons(box);

  return box.childElementCount ? box : null;
}

const IMAGE = 'img[data-markdown-src]';

/** Drops controls such as Copy, but keeps an image that is itself a button opening it. */
function removeButtons(box: Element): void {
  for (const button of box.querySelectorAll('button'))
    button.replaceWith(...button.querySelectorAll(IMAGE));
}

function restoreOrderedListStarts(
  box: Element,
  range: Range,
  el: Element | null,
): void {
  // A selection can clip several nested lists. Walk up its left edge, then match
  // each starting number to the cloned lists in document order (outermost first).
  const starts: number[] = [];

  for (
    let n: Node | null = range.startContainer;
    n && n !== el;
    n = n.parentNode
  ) {
    const list = n.parentElement;
    if (n instanceof HTMLLIElement && list instanceof HTMLOListElement)
      starts.unshift(list.start + Array.from(list.children).indexOf(n));
  }

  const lists = box.querySelectorAll('ol');
  starts.forEach((start, i) => {
    if (lists[i]) lists[i].start = start;
  });
}

function copySingleCode(
  event: ClipboardEvent,
  box: Element,
  code: Element,
  inReply: boolean,
): void {
  const text =
    (code instanceof HTMLElement ? code.dataset.filePath : undefined) ??
    code.textContent;

  if (!text || !event.clipboardData) return;
  expandFileChips(box);
  event.preventDefault();
  event.clipboardData.setData('text/plain', text);
  event.clipboardData.setData(
    'text/html',
    inReply ? box.innerHTML : code.outerHTML,
  );
}

/** Returns the sole code/pre element if every non-empty text node in `box` lives inside it. */
function singleCode(box: Element): Element | null {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let target: Element | null = null;

  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.textContent?.trim()) continue;
    const host =
      n.parentElement?.closest('pre') ?? n.parentElement?.closest('code');

    if (!host) return null;
    if (!target) target = host;
    else if (target !== host) return null;
  }

  if (!target) return null;

  for (const el of box.querySelectorAll(`input, hr, br, ${IMAGE}`)) {
    if (!target.contains(el)) return null;
  }

  return target;
}

/** Render only the clipped fragment, not the whole reply. Block boundaries aren't in Range.toString(). */
function markdown(node: Node): string {
  if (!(node instanceof Element)) {
    // Drop only the redundant newline after a rendered break or block. A newline
    // after inline text can be the only separator before a nested list.
    const text = node.textContent ?? '';
    const prev = node.previousSibling;

    return prev instanceof Element &&
      prev.matches('br, p, div, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, hr')
      ? text.replace(/^\n/, '')
      : text;
  }

  if (node instanceof HTMLPreElement) {
    const code = node.textContent;
    // A selection ending at the block's edge has none of its code.
    if (!code) return '';
    const fence = backticks(code, 3);

    return `${fence}${node.parentElement?.dataset.lang ?? ''}\n${code}\n${fence}\n\n`;
  }

  if (node.matches('ul, ol')) return markdownList(node);
  if (node instanceof HTMLTableElement) return markdownTable(node);
  // Rows or cells picked out of a table paste as the browser copies them.
  if (node instanceof HTMLTableRowElement)
    return Array.from(node.cells, markdownCell).join('\t') + '\n';

  if (node instanceof HTMLImageElement) return markdownImage(node);

  if (node instanceof HTMLElement && node.dataset.filePath)
    return format(node, node.dataset.filePath);

  return format(node, Array.from(node.childNodes, markdown).join(''));
}

function format(node: Element, text: string): string {
  if (!text && !node.matches('br, hr, input')) return '';
  if (node.matches('h1, h2, h3, h4, h5, h6'))
    return `${'#'.repeat(Number(node.tagName[1]))} ${text}\n\n`;

  switch (node.tagName) {
    case 'P':
      return `${text}\n\n`;
    case 'BR':
      return '  \n';
    case 'HR':
      return '---\n\n';
    case 'BLOCKQUOTE':
      return text.trim().replace(/^/gm, '> ') + '\n\n';
    case 'STRONG':
      return emphasis(text, '**');
    case 'EM':
      return emphasis(text, '*');
    case 'DEL':
      return emphasis(text, '~~');

    case 'CODE': {
      const ticks = backticks(text, 1);
      const pad = /^`|`$/.test(text) ? ' ' : '';

      return ticks + pad + text + pad + ticks;
    }

    case 'A': {
      const url = node.getAttribute('href');

      return url && url !== node.textContent ? `[${text}](${url})` : text;
    }

    case 'INPUT':
      return node.hasAttribute('checked') ? '[x]' : '[ ]';
    default:
      return text;
  }
}

/** An image as it was written; one the app adds, such as an icon, isn't part of the text. */
function markdownImage(img: HTMLImageElement): string {
  const src = img.dataset.markdownSrc;
  if (!src) return '';
  const alt = img.alt.replace(/[[\]\\]/g, '\\$&');

  return `![${alt}](${/[\s()]/.test(src) ? `<${src}>` : src})`;
}

/** A clipped phrase can start or end with a space, which must stay outside the markers. */
function emphasis(text: string, marker: string): string {
  const inner = text.trim();

  return inner ? text.replace(inner, () => marker + inner + marker) : text;
}

function markdownList(list: Element): string {
  const start = list instanceof HTMLOListElement ? list.start : null;
  const items = Array.from(list.children, (li, i) => {
    const marker = start === null ? '- ' : `${start + i}. `;
    const body = markdown(li)
      .trim()
      .replaceAll('\n', '\n' + ' '.repeat(marker.length));

    return body ? marker + body : '';
  });

  return items.filter(Boolean).join('\n') + '\n\n';
}

/** A cell's text on one line, as a table row needs. */
function markdownCell(cell: Element): string {
  return Array.from(cell.childNodes, markdown)
    .join('')
    .trim()
    .replace(/\s*\n\s*/g, ' ');
}

function markdownTable(table: HTMLTableElement): string {
  const rows = Array.from(table.rows, row =>
    Array.from(row.cells, cell => markdownCell(cell).replaceAll('|', '\\|')),
  ).filter(row => row.some(Boolean));

  if (rows.length === 0) return '';
  const width = Math.max(...rows.map(row => row.length));

  // A selection starting partway along a row leaves out the cells before it, and one ending partway those after.
  const full = rows.map((row, i) => {
    const missing = Array<string>(width - row.length).fill('');

    return i === 0 ? [...missing, ...row] : [...row, ...missing];
  });

  // Markdown tables always have a header, empty when the selection starts below it.
  if (!table.querySelector('th')) full.unshift(Array<string>(width).fill(''));
  full.splice(1, 0, Array<string>(width).fill('---'));

  return full.map(row => `| ${row.join(' | ')} |`).join('\n') + '\n\n';
}

/** Removes boundary-clipped file chips that contain no selected text so they aren't expanded. */
function pruneEmptyFileChips(root: ParentNode): void {
  for (const chip of root.querySelectorAll<HTMLElement>('[data-file-path]')) {
    if (!chip.textContent?.trim()) chip.remove();
  }
}

const DIAGRAM = '[data-diagram-source]';

/**
 * Clones the selection with each drawn diagram in it as the code block it is; its labels aren't text of the page. One
 * the selection only touches is left out. `diagrams` says whether there were any, touched ones included: the range's
 * own text has their hidden source in it.
 */
function cloneSelection(range: Range): {
  fragment: DocumentFragment;
  diagrams: boolean;
} {
  const root = range.commonAncestorContainer;
  // The ones on the page that cloneContents() copies, in the same order as their clones.
  const drawn =
    root instanceof Element
      ? Array.from(root.querySelectorAll(DIAGRAM)).filter(el =>
          range.intersectsNode(el),
        )
      : [];

  const fragment = range.cloneContents();
  const clones = fragment.querySelectorAll<HTMLElement>(DIAGRAM);

  clones.forEach((clone, i) => {
    const original = drawn[i];

    if (!original || !coversDiagram(range, original)) {
      clone.remove();

      return;
    }

    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = clone.dataset.diagramSource ?? '';
    pre.append(code);
    clone.replaceChildren(pre);
    delete clone.dataset.diagramSource;
  });

  return {fragment, diagrams: clones.length > 0};
}

/**
 * Whether a selection goes across a diagram, rather than ending at it. Triple-clicking the paragraph above one ends the
 * range at the start of the next text or image, past the diagram, so an end like that counts only up to the last
 * selected one.
 */
function coversDiagram(range: Range, diagram: Element): boolean {
  const whole = document.createRange();
  whole.selectNode(diagram);
  if (
    range.compareBoundaryPoints(Range.START_TO_START, whole) > 0 ||
    range.compareBoundaryPoints(Range.END_TO_END, whole) < 0
  )
    return false;

  if (range.endOffset > 0) return true;

  const after = range.cloneRange();
  after.setStartAfter(diagram);
  const rest = after.cloneContents();
  for (const other of rest.querySelectorAll(DIAGRAM)) other.remove();

  // An image is content too, though it has no text.
  return Boolean(rest.textContent?.trim() || rest.querySelector(IMAGE));
}

/** Replaces shortened file chips in a cloned HTML fragment with their full paths for rich-text paste. */
export function expandFileChips(root: Element): void {
  for (const chip of root.querySelectorAll<HTMLElement>('[data-file-path]')) {
    if (chip.dataset.filePath) chip.textContent = chip.dataset.filePath;
  }
}

/**
 * Serializes a selection containing shortened file chips or drawn diagrams into plain Markdown
 * (preserving block boundaries, ordered list numbering, and line breaks) and HTML with every chip expanded.
 */
export function serializeFileChipFragment(
  range: Range,
): {plain: string; html: string} | null {
  const {fragment, diagrams} = cloneSelection(range);
  for (const img of fragment.querySelectorAll('[data-file-path] img'))
    img.remove();
  pruneEmptyFileChips(fragment);
  if (!diagrams && !fragment.querySelector('[data-file-path]')) return null;

  const el = elementOf(range.commonAncestorContainer);
  const box = document.createElement('div');

  if (el?.matches('ol, ul, tr')) {
    const wrapper = el.cloneNode(false) as Element;
    wrapper.append(fragment);
    box.append(wrapper);
  } else {
    box.append(fragment);
  }

  removeButtons(box);
  restoreOrderedListStarts(box, range, el);

  // When a single file chip holds all selected text, copy its raw path without Markdown backticks.
  const code = singleCode(box);
  const plain = code
    ? ((code instanceof HTMLElement ? code.dataset.filePath : undefined) ??
      code.textContent ??
      '')
    : markdown(box).replace(/^\n+|\n+$/g, '');

  expandFileChips(box);

  return {plain, html: box.innerHTML};
}

/** Expands any shortened file chips in `range` to their full paths, falling back to `fallback` when none are touched. */
export function expandRangeFilePaths(range: Range, fallback: string): string {
  const el = elementOf(range.commonAncestorContainer);
  const inside = el?.closest<HTMLElement>('[data-file-path]');
  if (inside?.dataset.filePath) return inside.dataset.filePath;

  const serialized = serializeFileChipFragment(range);

  return serialized?.plain || fallback;
}

function backticks(text: string, min: number): string {
  for (const m of text.matchAll(/`+/g)) min = Math.max(min, m[0].length + 1);

  return '`'.repeat(min);
}
