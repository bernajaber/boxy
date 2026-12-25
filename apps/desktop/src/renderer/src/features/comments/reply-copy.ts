/** Plain-text paste gets Markdown; rich editors still get the selected HTML. */
export function copyReplySelection(event: ClipboardEvent): void {
  const selection = getSelection();
  if (event.defaultPrevented || !event.clipboardData || !selection?.rangeCount)
    return;
  const range = selection.getRangeAt(0);
  if (range.collapsed) return;

  const common = range.commonAncestorContainer;
  const el = common instanceof Element ? common : common.parentElement;
  const inReply = Boolean(el?.closest('[data-quote="reply"]'));
  const startEl =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;

  // Triple-clicking a trailing code block at the end of a reply can land endContainer at
  // offset 0 of the reply footer (outside [data-quote="reply"]); still allow the single-code check.
  const trailingReplyEdge =
    !inReply &&
    range.endOffset === 0 &&
    Boolean(startEl?.closest('[data-quote="reply"]'));

  // Keep native copy outside a single reply, for code on its own and for spreadsheet cells.
  if ((!inReply && !trailingReplyEdge) || el?.closest('code, pre, table'))
    return;

  const box = document.createElement('div');
  const fragment = range.cloneContents();
  if (fragment.querySelector('table, img')) return;

  // cloneContents leaves out the common ancestor, e.g. the list around two selected items.
  // Keep a whole link or bold phrase, but don't wrap a word taken out of it.
  if (
    inReply &&
    el &&
    (el.matches('ol, ul') ||
      (el.matches('a, strong, em, del, h1, h2, h3, h4, h5, h6, blockquote') &&
        range.toString() === el.textContent))
  ) {
    const wrapper = el.cloneNode(false) as Element;
    wrapper.append(fragment);
    box.append(wrapper);
  } else {
    box.append(fragment);
  }

  for (const button of box.querySelectorAll('button')) button.remove();
  if (!box.childElementCount) return;

  if (inReply) {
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

  // Triple-clicking or dragging past a code block's edge can land the range boundary on an
  // adjacent empty element, lifting commonAncestorContainer out of <pre>/<code>. Keep plain code.
  const code = singleCode(box);

  if (code) {
    const text = code.textContent;
    if (!text) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', text);
    event.clipboardData.setData(
      'text/html',
      inReply ? box.innerHTML : code.outerHTML,
    );

    return;
  }

  if (!inReply) return;

  const text = markdown(box).replace(/^\n+|\n+$/g, '');
  if (!text) return;
  event.preventDefault();
  event.clipboardData.setData('text/plain', text);
  event.clipboardData.setData('text/html', box.innerHTML);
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

  for (const el of box.querySelectorAll('input, hr, br')) {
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
    const fence = backticks(code, 3);

    return `${fence}${node.parentElement?.dataset.lang ?? ''}\n${code}\n${fence}\n\n`;
  }

  if (node.matches('ul, ol')) return markdownList(node);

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

function backticks(text: string, min: number): string {
  for (const m of text.matchAll(/`+/g)) min = Math.max(min, m[0].length + 1);

  return '`'.repeat(min);
}
