import {matchLinkPreview} from '@n8n-werk/protocol/host-api/link-preview';
import {
  Children,
  createContext,
  createElement,
  type JSX,
  memo,
  type ReactElement,
  type ReactNode,
  useContext,
} from 'react';
import ReactMarkdown, {
  type Components,
  defaultUrlTransform,
  type ExtraProps,
} from 'react-markdown';
import remarkGfm from 'remark-gfm';

import {PreviewLink} from '@/features/link-previews';
import {kindOf, targetId} from '@/features/mentions/mention';
import {host} from '@/lib/host';
import {cn} from '@/lib/utils';

import {CodeBlock} from './code-block';
import {languageFor} from './code-languages';
import {CopyButton} from './copy-button';
import {FileLink} from './file-link';
import {
  hrefPath,
  looksLikePath,
  type MarkdownBase,
  openableUrl,
  resolveMarkdownPaths,
} from './file-paths';
import {LinkMenu} from './link-menu';
import {
  endsInOpenFence,
  type HastNode,
  isBoldLead,
  markdownBlocks,
} from './markdown-blocks';
import {MarkdownImage} from './markdown-image';
import {remarkFileLinks} from './remark-file-links';

/** Renders `tag` with `classes`, keeping any class react-markdown adds (task lists, footnotes). */
function styled<T extends keyof JSX.IntrinsicElements>(
  tag: T,
  classes: string,
) {
  return ({
    node: _node,
    className,
    ...props
  }: JSX.IntrinsicElements[T] & ExtraProps) =>
    createElement(tag, {...props, className: cn(classes, className)});
}

// Gaps between blocks are well over the line gap, so where a paragraph or point ends is visible (WCAG 1.4.8).
const BLOCK = 'mb-[0.95em]';
const HEADING = 'mt-5 mb-1.5 type-h3 [--text-h3-size:15px] text-ink';
const LIST = cn(BLOCK, 'pl-[22px] [li>&]:mt-[3px] [li>&]:mb-0');
const CELL = 'border-b border-hairline-soft px-3 py-1.5 text-left';
// A solid underline in the text's own colour marks a file, without depending on telling pink from grey (WCAG 1.4.1).
const FILE_LINK =
  'decoration-solid decoration-current/55 decoration-1 underline-offset-[3px] hover:decoration-current';

const textLength = (node: HastNode): number =>
  (node.value?.length ?? 0) +
  (node.children ?? []).reduce((sum, child) => sum + textLength(child), 0);

/** A list with a point over this many characters (about 1.5 lines) is a list of findings, not a short list. */
const LONG_POINT = 100;

/**
 * A list whose points run over a line or so gets room between them, and points opening with a bold phrase get it as
 * a line of their own, so they can be scanned by their leads. Short lists stay compact.
 */
function list(tag: 'ul' | 'ol', classes: string) {
  return ({
    node,
    className,
    ...props
  }: JSX.IntrinsicElements['ul'] & ExtraProps) => {
    const roomy = node?.children.some(
      c => c.type === 'element' && textLength(c) > LONG_POINT,
    );

    return createElement(tag, {
      ...props,
      'data-roomy': roomy || undefined,
      className: cn(LIST, classes, className),
    });
  };
}

/** "Title (P1)." in bold becomes an outlined "P1" tag before the title: the priority reads by shape and text, not colour. */
function withPriorityTag(children: ReactNode): ReactNode {
  const list = Children.toArray(children);
  const last = list.at(-1);
  if (typeof last !== 'string') return children;
  const match = /\s*\((P\d)\)(\.?)\s*$/.exec(last);
  if (!match) return children;

  return (
    <>
      <span className="mr-2 inline-block rounded-(--radius-xs) border border-hairline-strong px-1.5 align-[1px] font-mono text-[11px] leading-[17px] font-medium text-ink">
        {match[1]}
      </span>
      {list.slice(0, -1)}
      {last.slice(0, match.index)}
    </>
  );
}

/** Inline code, or a fenced block; `highlight` false leaves the block unhighlighted, for one still being streamed. */
function renderCode(
  {
    node: _node,
    className,
    children,
    ...props
  }: JSX.IntrinsicElements['code'] & ExtraProps,
  highlight: boolean,
) {
  const text = String(children ?? '');
  const tag = /language-([\w+-]+)/.exec(className ?? '')?.[1];

  // Fenced blocks always end in a newline; inline code never contains one.
  if (!tag && !text.includes('\n')) {
    // Monospace alone marks code; a box on every identifier breaks the line into patches.
    const code = (
      <code
        className={cn(
          'font-mono text-[0.88em] text-ink [overflow-wrap:anywhere]',
          className,
        )}
        {...props}
      >
        {children}
      </code>
    );

    // A web address put in backticks still opens, like a bare one; the browser gets it through the main process.
    if (openableUrl(text))
      return (
        <LinkMenu href={text}>
          <a className={LINK} href={text} target="_blank" rel="noreferrer">
            {code}
          </a>
        </LinkMenu>
      );

    // A file path the agent mentions can be opened, once it's found in the project.
    if (!looksLikePath(text)) return code;

    return (
      <FileLink path={text} fallback={code} className={FILE_LINK}>
        {code}
      </FileLink>
    );
  }

  const block = text.replace(/\n$/, '');

  return (
    // Its language, for a quote of code in it (features/comments). The label is drawn via CSS ::after so
    // copying a reply selection never captures an extra text node after the fenced block.
    <div
      className={cn(
        'group/code relative',
        tag &&
          'after:pointer-events-none after:absolute after:top-1.5 after:right-2.5 after:font-mono after:text-[11px] after:leading-5 after:text-muted-soft after:lowercase after:transition-opacity after:duration-(--duration-fast) after:content-[attr(data-lang)] hover:after:opacity-0',
        BLOCK,
      )}
      data-lang={tag}
    >
      <CodeBlock
        code={block}
        language={highlight ? languageFor(tag) : undefined}
        // Wrapped, not scrolled: a long command cut off at the edge looks truncated, since macOS hides the scrollbar.
        wrap
        className={tag ? 'pt-7' : undefined}
      />
      <CopyButton
        text={block}
        label="Copy"
        className="absolute top-2 right-2 bg-code-bg group-hover/code:opacity-100"
      />
    </div>
  );
}

const LINK =
  'text-ink underline decoration-link-underline underline-offset-3 hover:decoration-current';

const MarkdownBaseContext = createContext<MarkdownBase | undefined>(undefined);

// Opening in a new window routes the link through the main process, which hands it to the system browser.
// A link to a local file gets the file menu instead; one that isn't in the project is left as plain text.
// A link to a thread opens it here, even one hidden from the sidebar (a bot's own background thread).
// A link to an item in a connected app (a Linear issue, a GitHub issue or pull request) shows its details on hover.
// Right-clicking a web or thread link offers to open it or copy its address (LinkMenu).
function MarkdownLink({
  node: _node,
  className,
  ...props
}: JSX.IntrinsicElements['a'] & ExtraProps) {
  const base = useContext(MarkdownBaseContext);
  const thread =
    props.href && kindOf(props.href) === 'thread'
      ? targetId(props.href)
      : undefined;

  if (thread) {
    return (
      <LinkMenu href={props.href}>
        <a
          className={cn(LINK, 'cursor-pointer', className)}
          href={props.href}
          onClick={e => {
            e.preventDefault();
            void host.openThread(thread);
          }}
        >
          {props.children}
        </a>
      </LinkMenu>
    );
  }

  const path = hrefPath(props.href);

  if (path) {
    const candidates = resolveMarkdownPaths(path, base);
    const primary = candidates[0];

    if (!primary) return <span className={className}>{props.children}</span>;

    return (
      <FileLink
        path={primary}
        fallbackPaths={candidates.length > 1 ? candidates.slice(1) : undefined}
        fallback={<span className={className}>{props.children}</span>}
        className={cn('text-ink', FILE_LINK)}
      >
        {props.children}
      </FileLink>
    );
  }

  const preview = matchLinkPreview(props.href);

  if (preview && props.href)
    return (
      <LinkMenu href={props.href}>
        <PreviewLink
          className={cn(LINK, className)}
          {...props}
          href={props.href}
          match={preview}
          target="_blank"
          rel="noreferrer"
        />
      </LinkMenu>
    );

  return (
    <LinkMenu href={props.href}>
      <a
        className={cn(LINK, className)}
        {...props}
        target="_blank"
        rel="noreferrer"
      />
    </LinkMenu>
  );
}

function ContextualMarkdownImage(
  props: JSX.IntrinsicElements['img'] & ExtraProps,
) {
  const base = useContext(MarkdownBaseContext);

  return <MarkdownImage {...props} base={base} />;
}

/** react-markdown drops links of schemes it doesn't know; a thread's `loop://thread/<id>` is kept, so it can be opened. */
const urlTransform = (url: string) =>
  kindOf(url) === 'thread' ? url : defaultUrlTransform(url);

const components: Components = {
  a: MarkdownLink,
  img: ContextualMarkdownImage,
  // Fenced blocks render their own <pre> in CodeBlock.
  pre: ({children}) => <>{children}</>,
  code: props => renderCode(props, true),
  p: styled('p', BLOCK),
  // Tailwind's preflight strips list markers, so they're set here; task lists keep their checkboxes instead.
  ul: list(
    'ul',
    'list-disc [li>&]:list-[circle] [&.contains-task-list]:list-none',
  ),
  ol: list('ol', 'list-decimal'),
  // In a roomy list (see `list`), a point opening with a bold title gets it as a line of its own.
  li: ({node, className, ...props}) => {
    const lead = isBoldLead(node?.children);

    return (
      <li
        {...props}
        className={cn(
          'my-[3px] marker:text-muted-ink [[data-roomy]>&]:my-[0.45em]',
          lead &&
            '[[data-roomy]>&]:mt-[0.85em] [[data-roomy]>&]:first:mt-0 [[data-roomy]>&]:[&>strong:first-child]:mb-0.5 [[data-roomy]>&]:[&>strong:first-child]:block',
          className,
        )}
      />
    );
  },
  blockquote: styled(
    'blockquote',
    cn(BLOCK, 'border-l-3 border-hairline pl-3 text-body'),
  ),
  hr: styled('hr', 'my-4 border-t border-hairline'),
  // type-h3 sorts after text-[…] utilities, so the larger sizes go through its size variable.
  h1: styled('h1', cn(HEADING, '[--text-h3-size:18px]')),
  h2: styled('h2', cn(HEADING, '[--text-h3-size:16px]')),
  h3: styled('h3', HEADING),
  h4: styled('h4', HEADING),
  strong: ({node: _node, className, children, ...props}) => (
    <strong className={cn('font-semibold text-ink', className)} {...props}>
      {withPriorityTag(children)}
    </strong>
  ),
  table: ({node: _node, className, ...props}) => (
    <div className={cn(BLOCK, 'overflow-x-auto')}>
      <table
        className={cn('border-collapse text-[13px]', className)}
        {...props}
      />
    </div>
  ),
  th: styled('th', cn(CELL, 'border-hairline font-semibold text-ink')),
  td: styled('td', CELL),
};

/** The same, but fenced code isn't highlighted: for a code block still being streamed, which changes every token. */
const plainComponents: Components = {
  ...components,
  code: props => renderCode(props, false),
};

const plugins = [remarkGfm, remarkFileLinks];

/** How many parsed blocks and total characters are kept, so going back to a thread doesn't parse its replies again. */
const CACHED_BLOCKS = 3000;
const MAX_CACHED_CHARS = 8 * 1024 * 1024;
const parsed = new Map<string, ReactElement>();
let parsedChars = 0;

/**
 * A block's elements, parsed once. react-markdown's `Markdown` is a plain function of its text (no hooks), and the
 * elements it returns can be rendered again anywhere, so they're kept by text, least recently used dropped first.
 */
function parsedBlock(text: string): ReactElement {
  const hit = parsed.get(text);

  if (hit) {
    parsed.delete(text);
    parsed.set(text, hit);

    return hit;
  }

  const element = ReactMarkdown({
    children: text,
    remarkPlugins: plugins,
    components,
    urlTransform,
  });

  if (text.length <= MAX_CACHED_CHARS) {
    parsed.set(text, element);
    parsedChars += text.length;

    while (parsed.size > CACHED_BLOCKS || parsedChars > MAX_CACHED_CHARS) {
      const oldest = parsed.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      parsed.delete(oldest);
      parsedChars -= oldest.length;
    }
  }

  return element;
}

/** One top-level block; unchanged blocks skip parsing and highlighting while the reply streams. */
const MarkdownBlock = memo(function MarkdownBlock({
  text,
  plainCode,
  skipHtml,
  live,
}: {
  text: string;
  plainCode?: boolean;
  skipHtml?: boolean;
  /** Still being streamed: it changes every token, so it isn't worth keeping. */
  live?: boolean;
}) {
  // Kept blocks show raw HTML as text; a comment that skips it is parsed on its own.
  if (plainCode || live || skipHtml)
    return (
      <ReactMarkdown
        remarkPlugins={plugins}
        components={plainCode ? plainComponents : components}
        urlTransform={urlTransform}
        skipHtml={skipHtml}
      >
        {text}
      </ReactMarkdown>
    );

  return parsedBlock(text);
});

/**
 * `streaming`: the text is still being written, so a code block it ends in is highlighted only once it closes.
 * `skipHtml`: drop raw HTML (comments, <details>, badges) as GitHub hides it, instead of showing it as text.
 */
export const Markdown = memo(function Markdown({
  text,
  streaming,
  skipHtml,
  base,
}: {
  text: string;
  streaming?: boolean;
  skipHtml?: boolean;
  /** The file's directory when rendering a workspace Markdown file, so relative images and links resolve beside it. */
  base?: MarkdownBase;
}) {
  const blocks = markdownBlocks(text);
  const last = blocks.length - 1;
  const plainLast = streaming && last >= 0 && endsInOpenFence(blocks[last]!);

  // react-markdown renders no wrapper, so the blocks' elements are this div's children as before.
  const content = (
    <div className="min-w-0 break-words [&>:first-child]:mt-0 [&>:last-child]:mb-0">
      {blocks.map((block, i) => (
        <MarkdownBlock
          key={i}
          text={block}
          plainCode={plainLast && i === last}
          skipHtml={skipHtml}
          live={streaming && i === last}
        />
      ))}
    </div>
  );

  return base ? (
    <MarkdownBaseContext.Provider value={base}>
      {content}
    </MarkdownBaseContext.Provider>
  ) : (
    content
  );
});
