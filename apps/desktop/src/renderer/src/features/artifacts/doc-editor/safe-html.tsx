import {
  type CSSProperties,
  createElement,
  Fragment,
  type ReactNode,
} from 'react';

import type {MarkdownBase} from '@/components/file-paths';
import {MarkdownImage} from '@/components/markdown-image';

function parseHtmlDimension(val: string | null): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return `${trimmed}px`;
  if (/^\d+(?:\.\d+)?(?:px|%|em|rem)$/.test(trimmed)) return trimmed;

  return undefined;
}

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;

  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return true;
  }

  try {
    const url = new URL(trimmed);

    return (
      url.protocol === 'http:' ||
      url.protocol === 'https:' ||
      url.protocol === 'mailto:'
    );
  } catch {
    return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  }
}

function alignClass(align: string | null): string | undefined {
  const a = align?.trim().toLowerCase();
  if (a === 'center') return 'text-center';
  if (a === 'right') return 'text-right';
  if (a === 'left') return 'text-left';

  return undefined;
}

const SIMPLE_TAGS = new Set([
  'p',
  'div',
  'span',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'sub',
  'sup',
  'kbd',
  'code',
  'pre',
  'small',
  'mark',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'blockquote',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'figure',
  'figcaption',
  'summary',
]);

const DROPPED_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed']);

const IMG_CLASS =
  'my-0 inline-block max-w-full rounded-none border-0 bg-transparent align-middle shadow-none';

function imageStyleFor(el: Element | null): CSSProperties | undefined {
  const width = parseHtmlDimension(el?.getAttribute('width') ?? null);
  const height = parseHtmlDimension(el?.getAttribute('height') ?? null);

  if (width) return {width, height: 'auto'};
  if (height) return {width: 'auto', height};

  return undefined;
}

function renderImg(
  el: Element,
  key: string,
  markdownBase: MarkdownBase | undefined,
): ReactNode {
  const src = el.getAttribute('src')?.trim() ?? '';
  if (!src) return null;

  return (
    <MarkdownImage
      key={key}
      src={src}
      alt={el.getAttribute('alt') ?? ''}
      title={el.getAttribute('title') ?? undefined}
      base={markdownBase}
      style={imageStyleFor(el)}
      className={IMG_CLASS}
    />
  );
}

function renderPicture(
  el: Element,
  key: string,
  markdownBase: MarkdownBase | undefined,
): ReactNode {
  const isDark = document.documentElement.classList.contains('dark');
  const sources = Array.from(el.querySelectorAll('source'));
  const matched = sources.find(s => {
    const media = s.getAttribute('media') ?? '';

    return isDark
      ? media.includes('prefers-color-scheme: dark')
      : media.includes('prefers-color-scheme: light');
  });

  const fallbackImg = el.querySelector('img');
  const srcset = matched?.getAttribute('srcset')?.trim().split(/\s+/)[0];
  const src = srcset || fallbackImg?.getAttribute('src')?.trim() || '';
  if (!src) return null;

  return (
    <MarkdownImage
      key={key}
      src={src}
      alt={fallbackImg?.getAttribute('alt') ?? ''}
      base={markdownBase}
      style={imageStyleFor(fallbackImg)}
      className={IMG_CLASS}
    />
  );
}

function renderSimpleElement(
  el: Element,
  tag: string,
  key: string,
  children: ReactNode[],
): ReactNode {
  const props: Record<string, unknown> = {key};
  const cls = alignClass(el.getAttribute('align'));
  if (cls) props.className = cls;

  if (tag === 'summary') {
    props.className = 'cursor-pointer font-medium text-ink select-none';
  }

  if (tag === 'td' || tag === 'th') {
    const colSpan = Number(el.getAttribute('colspan'));
    const rowSpan = Number(el.getAttribute('rowspan'));
    if (colSpan > 1) props.colSpan = colSpan;
    if (rowSpan > 1) props.rowSpan = rowSpan;
  }

  return createElement(tag, props, children);
}

function renderNode(
  node: ChildNode,
  key: string,
  markdownBase: MarkdownBase | undefined,
): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  if (node.nodeType !== Node.ELEMENT_NODE) return null;

  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (DROPPED_TAGS.has(tag)) return null;
  if (tag === 'br') return <br key={key} />;
  if (tag === 'hr') return <hr key={key} />;
  if (tag === 'img') return renderImg(el, key, markdownBase);
  if (tag === 'picture') return renderPicture(el, key, markdownBase);

  const children = Array.from(el.childNodes)
    .map((child, idx) => renderNode(child, `${key}-${idx}`, markdownBase))
    .filter(c => c !== null && c !== undefined);

  if (tag === 'a') {
    const href = el.getAttribute('href')?.trim() ?? '';

    if (!isSafeHref(href)) {
      return <Fragment key={key}>{children}</Fragment>;
    }

    return (
      <a
        key={key}
        href={href}
        title={el.getAttribute('title') ?? undefined}
        target="_blank"
        rel="noreferrer"
        className="inline-block cursor-pointer"
      >
        {children}
      </a>
    );
  }

  if (tag === 'center') {
    return (
      <div key={key} className="text-center">
        {children}
      </div>
    );
  }

  if (tag === 'details') {
    return (
      <details
        key={key}
        open={el.hasAttribute('open')}
        className="my-2 rounded-[8px] border border-hairline-soft bg-surface-card/35 px-3.5 py-2"
      >
        {children}
      </details>
    );
  }

  if (SIMPLE_TAGS.has(tag)) {
    return renderSimpleElement(el, tag, key, children);
  }

  return children.length > 0 ? <Fragment key={key}>{children}</Fragment> : null;
}

function hasVisibleContent(nodes: ReactNode[]): boolean {
  return nodes.some(n => {
    if (n === null || n === undefined || typeof n === 'boolean') return false;
    if (typeof n === 'string') return n.trim().length > 0;

    return true;
  });
}

/**
 * Safely converts a raw HTML snippet from Markdown into an allowlisted React tree.
 * Resolves workspace-relative `<img>` paths via `MarkdownImage`, blocks scripts/handlers/unsafe URLs,
 * and returns `null` when the snippet produces no visible content.
 */
export function renderSafeHtml(
  html: string,
  markdownBase: MarkdownBase | undefined,
): ReactNode[] | null {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rendered = Array.from(doc.body.childNodes)
    .map((node, idx) => renderNode(node, String(idx), markdownBase))
    .filter(n => n !== null && n !== undefined);

  return hasVisibleContent(rendered) ? rendered : null;
}
