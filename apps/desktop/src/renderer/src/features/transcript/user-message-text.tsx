import '@/features/composer/composer-markdown.css';
import {isFollowUrl} from '@n8n-werk/protocol';
import {ChevronDownIcon} from 'lucide-react';
import {
  Children,
  type ClipboardEvent,
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import ReactMarkdown, {type Components} from 'react-markdown';
import remarkGfm from 'remark-gfm';

import {LinkChip} from '@/components/link-chip';
import {useChipSelection} from '@/components/link-chips';
import {MENTION_RE, MentionChip, mentionOf} from '@/features/mentions';
import {mentionText} from '@/features/mentions/mention';
import {cn} from '@/lib/utils';

/** Height a user message is cut to before it fades out behind "Show more" (about 10 lines). */
const COLLAPSED_PX = 240;

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const IMAGE_RE = /\[Image (\d+)\]/g;

/** Draws the chip for `[Image n]` (1-based), or null when the message has no such image. */
export type RenderImageChip = (n: number) => ReactNode | null;

/** Keep balanced parentheses in paths, but not a closing delimiter from the surrounding prose. */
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

/** Splits a plain text run into text + clickable links (used by NoticeText). */
function plainLinks(
  text: string,
  allowUrl?: (url: string) => boolean,
): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;

  for (const match of text.matchAll(URL_RE)) {
    const start = match.index ?? 0;
    const url = trimUrl(match[0]);
    if (start > last) out.push(text.slice(last, start));
    if (allowUrl && !allowUrl(url)) out.push(url);
    else out.push(<LinkChip key={start} url={url} />);
    last = start + url.length;
  }

  if (last < text.length) out.push(text.slice(last));

  return out;
}

/** Remote notices are plain text, not Markdown, mentions or attachments. */
export function NoticeText({text}: {text: string}): ReactNode {
  return <>{plainLinks(text, isFollowUrl)}</>;
}

/**
 * Sentinel tokens so `[@label](target)` mentions survive Markdown parsing as
 * inline chips rather than being turned into Markdown links.
 */
const MENTION_TOKEN_RE = /\uE002WERKMENTION(\d+)\uE003/g;

function extractMentions(text: string): {
  processed: string;
  mentions: ReturnType<typeof mentionOf>[];
} {
  const mentions: ReturnType<typeof mentionOf>[] = [];
  const replaceMentions = (chunk: string) =>
    chunk.replace(MENTION_RE, (...args) => {
      const match = args.slice(0, -2) as unknown as RegExpExecArray;
      const idx = mentions.length;
      mentions.push(mentionOf(match));

      return `\uE002WERKMENTION${idx}\uE003`;
    });

  // Skip fenced code blocks and inline code spans so mentions inside code stay literal.
  const lines = text.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceQuoteDepth = 0;

  for (const line of lines) {
    let depth = 0;
    let rest = line;

    while (true) {
      const q = /^\s*>\s?/.exec(rest);
      if (!q) break;
      depth++;
      rest = rest.slice(q[0].length);
    }

    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rest);

    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1]![0]!;
      fenceLen = fenceMatch[1]!.length;
      fenceQuoteDepth = depth;
      out.push(line);
      continue;
    }

    if (inFence) {
      if (fenceQuoteDepth > 0 && depth < fenceQuoteDepth) {
        inFence = false;
      } else {
        out.push(line);

        if (
          depth === fenceQuoteDepth &&
          new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).test(rest)
        ) {
          inFence = false;
        }

        continue;
      }
    }

    let i = 0;
    let plainStart = 0;
    let lineOut = '';

    while (i < line.length) {
      if (line[i] === '`') {
        const tickMatch = /^(`+)/.exec(line.slice(i));

        if (tickMatch) {
          const ticks = tickMatch[1]!;
          const end = line.indexOf(ticks, i + ticks.length);

          if (end !== -1) {
            if (i > plainStart) {
              lineOut += replaceMentions(line.slice(plainStart, i));
            }

            lineOut += line.slice(i, end + ticks.length);
            i = end + ticks.length;
            plainStart = i;
            continue;
          }
        }
      }

      i++;
    }

    if (plainStart < line.length) {
      lineOut += replaceMentions(line.slice(plainStart));
    }

    out.push(lineOut);
  }

  return {processed: out.join('\n'), mentions};
}

/** Hydrates mention sentinels and `[Image n]` tokens inside rendered text nodes. */
function hydrateText(
  text: string,
  mentions: readonly ReturnType<typeof mentionOf>[],
  renderImage?: RenderImageChip,
): ReactNode {
  const parts: ReactNode[] = [];
  const combined = renderImage
    ? /\uE002WERKMENTION(\d+)\uE003|\[Image (\d+)\]/g
    : MENTION_TOKEN_RE;

  let last = 0;

  for (const m of text.matchAll(combined)) {
    const start = m.index ?? 0;

    if (m[1] !== undefined) {
      const mention = mentions[Number(m[1])];
      if (!mention) continue;
      if (start > last) parts.push(text.slice(last, start));
      parts.push(<MentionChip key={`m-${start}`} m={mention} />);
      last = start + m[0].length;
    } else if (m[2] !== undefined && renderImage) {
      const chip = renderImage(Number(m[2]));
      if (!chip) continue;
      if (start > last) parts.push(text.slice(last, start));
      parts.push(<Fragment key={`i-${start}`}>{chip}</Fragment>);
      last = start + m[0].length;
    }
  }

  if (!parts.length) return text;
  if (last < text.length) parts.push(text.slice(last));

  return parts;
}

function hydrateChildren(
  children: ReactNode,
  mentions: readonly ReturnType<typeof mentionOf>[],
  renderImage?: RenderImageChip,
): ReactNode {
  return Children.map(children, child => {
    if (typeof child === 'string') {
      if (
        !child.includes('\uE002WERKMENTION') &&
        (!renderImage || !IMAGE_RE.test(child))
      ) {
        IMAGE_RE.lastIndex = 0;

        return child;
      }

      IMAGE_RE.lastIndex = 0;

      return hydrateText(child, mentions, renderImage);
    }

    if (isValidElement<{children?: ReactNode}>(child) && child.props.children) {
      // Never hydrate inside `<code>` or `<pre>` blocks.
      if (child.type === 'code' || child.type === 'pre') return child;

      return cloneElement(child, {
        children: hydrateChildren(child.props.children, mentions, renderImage),
      });
    }

    return child;
  });
}

const CHIP_SELECTOR =
  '[data-link-url], [data-url], [data-image-text], [data-file-path]';

const chipSourceValue = (el: HTMLElement): string =>
  el.dataset.linkUrl ??
  el.dataset.url ??
  el.dataset.imageText ??
  el.dataset.filePath ??
  '';

function wrapInlineCode(code: string): string {
  const longest = Math.max(
    0,
    ...[...code.matchAll(/`+/g)].map(m => m[0].length),
  );

  const fence = '`'.repeat(longest + 1);
  const pad = code.startsWith('`') || code.endsWith('`') ? ' ' : '';

  return `${fence}${pad}${code}${pad}${fence}`;
}

function serializeInlineDom(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (tag === 'button' || tag === 'input') return '';
  if (el.matches(CHIP_SELECTOR)) return chipSourceValue(el);
  if (tag === 'br') return '\n';

  if (tag === 'code') {
    return wrapInlineCode(el.textContent ?? '');
  }

  const inner = [...el.childNodes].map(serializeInlineDom).join('');

  if (tag === 'strong' || tag === 'b') return inner ? `**${inner}**` : '';
  if (tag === 'em' || tag === 'i') return inner ? `*${inner}*` : '';
  if (tag === 's' || tag === 'del') return inner ? `~~${inner}~~` : '';

  if (tag === 'a') {
    const href = el.getAttribute('href') ?? '';
    if (!href) return inner;
    if (inner === href) return href;

    return `[${inner}](${href})`;
  }

  return inner;
}

function serializeListItemDom(
  li: HTMLElement,
  marker: string,
  indent: string,
): string {
  const checkbox = li.querySelector<HTMLInputElement>(
    ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]',
  );

  const effectiveMarker = checkbox
    ? checkbox.checked
      ? '- [x] '
      : '- [ ] '
    : marker;

  const lines: string[] = [];
  let inlineBuf = '';

  const flushInline = () => {
    const trimmed = inlineBuf.replace(/^\s+|\s+$/g, '');
    inlineBuf = '';
    if (!trimmed) return;
    lines.push(
      lines.length === 0
        ? `${indent}${effectiveMarker}${trimmed}`
        : `${indent}  ${trimmed}`,
    );
  };

  for (const child of li.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as HTMLElement;
      const tag = el.tagName.toLowerCase();

      if (tag === 'ul' || tag === 'ol') {
        flushInline();
        const nested = serializeListDom(el, `${indent}  `);
        if (nested) lines.push(nested);
        continue;
      }

      if (tag === 'p') {
        flushInline();
        const text = [...el.childNodes].map(serializeInlineDom).join('').trim();

        if (text) {
          lines.push(
            lines.length === 0
              ? `${indent}${effectiveMarker}${text}`
              : `${indent}  ${text}`,
          );
        }

        continue;
      }

      if (tag === 'blockquote' || tag === 'pre') {
        flushInline();
        const block = serializeBlockDom(el, `${indent}  `);
        if (block) lines.push(block);
        continue;
      }
    }

    inlineBuf += serializeInlineDom(child);
  }

  flushInline();

  return lines.join('\n');
}

function serializeListDom(list: HTMLElement, indent: string): string {
  const ordered = list.tagName.toLowerCase() === 'ol';
  const start = ordered ? Number(list.getAttribute('start') ?? '1') : 1;
  const items = [...list.children].filter(
    (c): c is HTMLElement => c.tagName.toLowerCase() === 'li',
  );

  return items
    .map((li, idx) =>
      serializeListItemDom(li, ordered ? `${start + idx}. ` : '- ', indent),
    )
    .filter(Boolean)
    .join('\n');
}

function serializeBlockDom(node: Node, indent = ''): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? '';
  }

  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (tag === 'button') return '';
  if (el.matches(CHIP_SELECTOR)) return chipSourceValue(el);

  if (tag === 'p') {
    const inner = [...el.childNodes].map(serializeInlineDom).join('');

    return indent ? `${indent}${inner}` : inner;
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const inner = [...el.childNodes].map(serializeInlineDom).join('').trim();

    return `${indent}${'#'.repeat(level)} ${inner}`;
  }

  if (tag === 'ul' || tag === 'ol') {
    return serializeListDom(el, indent);
  }

  if (tag === 'li') {
    return serializeListItemDom(el, '- ', indent);
  }

  if (tag === 'blockquote') {
    const inner = serializeChildrenAsBlocks(el.childNodes);

    return inner
      .split('\n')
      .map(line => (line ? `${indent}> ${line}` : `${indent}>`))
      .join('\n');
  }

  if (tag === 'pre') {
    const codeEl = el.querySelector('code');
    const langMatch = codeEl?.className.match(/language-([^\s]+)/);
    const lang = langMatch?.[1] ?? '';
    const raw = (codeEl ?? el).textContent ?? '';
    const trimmed = raw.endsWith('\n') ? raw.slice(0, -1) : raw;

    return `${indent}\`\`\`${lang}\n${trimmed}\n${indent}\`\`\``;
  }

  if (tag === 'hr') return `${indent}---`;

  return serializeInlineDom(el);
}

const BLOCK_TAGS = new Set([
  'p',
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
  'pre',
  'hr',
  'div',
]);

function serializeChildrenAsBlocks(nodes: NodeListOf<ChildNode>): string {
  const list = [...nodes];
  const hasBlock = list.some(
    n =>
      n.nodeType === Node.ELEMENT_NODE &&
      BLOCK_TAGS.has((n as HTMLElement).tagName.toLowerCase()),
  );

  const parts: string[] = [];
  let inlineBuf = '';

  const flushInline = () => {
    if (!inlineBuf) return;

    if (hasBlock && !inlineBuf.trim()) {
      inlineBuf = '';

      return;
    }

    parts.push(hasBlock ? inlineBuf.trim() : inlineBuf);
    inlineBuf = '';
  };

  for (const child of list) {
    if (
      child.nodeType === Node.ELEMENT_NODE &&
      BLOCK_TAGS.has((child as HTMLElement).tagName.toLowerCase())
    ) {
      flushInline();
      const block = serializeBlockDom(child);
      if (block) parts.push(block);
    } else {
      inlineBuf += serializeInlineDom(child);
    }
  }

  flushInline();

  return parts.join('\n\n');
}

function visibleTextWithoutButtons(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement;
  for (const btn of clone.querySelectorAll('button')) btn.remove();

  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Copies the selected portion of a rendered user message back as clean Markdown,
 * preserving inline chips (mentions, links, `[Image n]`) and block structure.
 */
function copyUserMessageMarkdown(
  e: ClipboardEvent<HTMLElement>,
  rawText: string,
): boolean {
  const root = e.currentTarget;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0)
    return false;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return false;

  const common = range.commonAncestorContainer;
  const insideChip = (
    common instanceof HTMLElement ? common : common.parentElement
  )?.closest<HTMLElement>(CHIP_SELECTOR);

  if (insideChip) {
    e.preventDefault();
    e.clipboardData.setData('text/plain', chipSourceValue(insideChip));

    return true;
  }

  const fragment = document.createDocumentFragment();

  for (let i = 0; i < selection.rangeCount; i++) {
    fragment.append(selection.getRangeAt(i).cloneContents());
  }

  for (const btn of fragment.querySelectorAll('button')) btn.remove();

  const selectedVisible = (fragment.textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim();

  const fullVisible = visibleTextWithoutButtons(root);

  const markdown =
    selectedVisible && selectedVisible === fullVisible
      ? rawText
      : serializeChildrenAsBlocks(fragment.childNodes);

  e.preventDefault();
  e.clipboardData.setData('text/plain', markdown);

  return true;
}

const InsideLinkContext = createContext(false);

function restoreMentionSentinels(
  children: ReactNode,
  mentions: readonly ReturnType<typeof mentionOf>[],
): ReactNode {
  return Children.map(children, child => {
    if (typeof child === 'string' && child.includes('\uE002WERKMENTION')) {
      return child.replace(MENTION_TOKEN_RE, (_m, idx) => {
        const mention = mentions[Number(idx)];

        return mention ? mentionText(mention) : _m;
      });
    }

    return child;
  });
}

function MarkdownImage({src, alt}: {src?: string; alt?: string}) {
  const insideLink = useContext(InsideLinkContext);
  const label = alt?.trim() || src || 'image';

  if (insideLink) {
    return <span>{label}</span>;
  }

  if (src && /^https?:\/\//.test(src)) {
    return (
      <a
        href={src}
        target="_blank"
        rel="noreferrer"
        className="text-info-ink underline decoration-info-ink/40 underline-offset-2 hover:decoration-info-ink"
      >
        {label}
      </a>
    );
  }

  return <span>{src ? `![${alt ?? ''}](${src})` : label}</span>;
}

/** A sent user message's text bubble; renders Markdown and collapses long messages behind "Show more". */
export function UserMessageText({
  text,
  renderImage,
  tint,
}: {
  text: string;
  renderImage?: RenderImageChip;
  /** A color (hex) to wash the bubble with, as in a bot's conversation, where it's the bot's color. */
  tint?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [open, setOpen] = useState(false);
  useChipSelection(ref);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setOverflows(el.scrollHeight > COLLAPSED_PX + 24);
    const observer = new ResizeObserver(measure);
    observer.observe(el);

    return () => observer.disconnect();
  }, []);

  const {processed, mentions} = useMemo(() => extractMentions(text), [text]);

  const components = useMemo<Components>(
    () => ({
      p: ({children}) => (
        <p>{hydrateChildren(children, mentions, renderImage)}</p>
      ),
      li: ({children, className}) => (
        <li className={className}>
          {hydrateChildren(children, mentions, renderImage)}
        </li>
      ),
      blockquote: ({children}) => (
        <blockquote>
          {hydrateChildren(children, mentions, renderImage)}
        </blockquote>
      ),
      h1: ({children}) => (
        <h1>{hydrateChildren(children, mentions, renderImage)}</h1>
      ),
      h2: ({children}) => (
        <h2>{hydrateChildren(children, mentions, renderImage)}</h2>
      ),
      h3: ({children}) => (
        <h3>{hydrateChildren(children, mentions, renderImage)}</h3>
      ),
      h4: ({children}) => (
        <h4>{hydrateChildren(children, mentions, renderImage)}</h4>
      ),
      td: ({children}) => (
        <td>{hydrateChildren(children, mentions, renderImage)}</td>
      ),
      th: ({children}) => (
        <th>{hydrateChildren(children, mentions, renderImage)}</th>
      ),
      a: ({href, children}) => {
        if (!href) return <>{children}</>;
        const childText =
          typeof children === 'string'
            ? children
            : Array.isArray(children) &&
                children.length === 1 &&
                typeof children[0] === 'string'
              ? children[0]
              : null;

        if (childText === href && /^https?:\/\//.test(href)) {
          return <LinkChip url={href} />;
        }

        return (
          <InsideLinkContext.Provider value={true}>
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-info-ink underline decoration-info-ink/40 underline-offset-2 hover:decoration-info-ink"
            >
              {children}
            </a>
          </InsideLinkContext.Provider>
        );
      },
      code: ({className, children}) => (
        <code className={className}>
          {restoreMentionSentinels(children, mentions)}
        </code>
      ),
      img: ({src, alt}) => <MarkdownImage src={src} alt={alt} />,
    }),
    [mentions, renderImage],
  );

  const handleCopy = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      copyUserMessageMarkdown(e, text);
    },
    [text],
  );

  const collapsed = overflows && !open;

  return (
    <div className="flex max-w-full flex-col items-end">
      <div
        ref={ref}
        dir="auto"
        className={cn(
          'werk-md-user-message relative max-w-full overflow-hidden rounded-[20px] rounded-br-[6px] px-4 py-2.5 text-ink [unicode-bidi:plaintext]',
          tint ? 'bg-(--bubble)' : 'bg-surface-card dark:bg-surface-strong',
          overflows && 'pb-10',
        )}
        style={{
          ...(collapsed && {maxHeight: COLLAPSED_PX}),
          ...(tint && {
            '--bubble': `color-mix(in srgb, ${tint} 20%, var(--color-surface))`,
          }),
        }}
        onCopy={handleCopy}
      >
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
          {processed}
        </ReactMarkdown>
        {overflows && (
          <button
            type="button"
            dir="ltr"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className={cn(
              'absolute inset-x-0 bottom-0 flex cursor-pointer items-end justify-end px-4 pb-2.5 type-small font-medium text-muted-ink transition-[color] duration-(--duration-fast) hover:text-ink',
              collapsed
                ? cn(
                    'h-20 bg-gradient-to-t from-40% to-transparent',
                    tint
                      ? 'from-(--bubble)'
                      : 'from-surface-card dark:from-surface-strong',
                  )
                : 'h-10',
            )}
          >
            <span className="flex items-center gap-1">
              {open ? 'Show less' : 'Show more'}
              <ChevronDownIcon size={14} className={cn(open && 'rotate-180')} />
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
