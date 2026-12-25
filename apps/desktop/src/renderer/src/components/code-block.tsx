import {type ComponentProps, memo, useEffect, useState} from 'react';

import {highlightLinesAsync, highlightLinesSync} from '@/lib/syntax';
import {cn} from '@/lib/utils';

/**
 * A bordered, scrollable block of monospace text that wraps long lines. The code surface the Changes page, the
 * conflict editor and the terminal share: same background, border, corner and type.
 */
export function CodePre({className, ...props}: ComponentProps<'pre'>) {
  return (
    <pre
      className={cn(
        'max-h-[360px] overflow-auto rounded-(--radius-card) border border-hairline bg-code-bg px-3.5 py-3 type-code whitespace-pre-wrap text-body-strong [word-break:break-word]',
        className,
      )}
      {...props}
    />
  );
}

/**
 * Syntax-highlighted code powered by Shiki's JS-RegExp engine with lazy-loaded TextMate grammars and an LRU cache.
 * Colours come from `.shiki-code .tk-*` rules in syntax.css driven by the theme's `--syntax-*` variables.
 */
export const CodeBlock = memo(function CodeBlock({
  code,
  language,
  startingLineNumber,
  wrap = false,
  className,
  preProps,
}: {
  code: string;
  language?: string;
  className?: string;
  /** Shows a line-number gutter starting at this number. */
  startingLineNumber?: number;
  /** Wraps long lines instead of scrolling; each line keeps its number on its first row. */
  wrap?: boolean;
  /** Extra attributes forwarded to the scrolling <pre> element (e.g. role, tabIndex, aria-label). */
  preProps?: Omit<ComponentProps<'pre'>, 'className' | 'children'>;
}) {
  const syncLines = highlightLinesSync(code, language);
  const [asyncResult, setAsyncResult] = useState<{
    code: string;
    language?: string;
    lines: string[];
  } | null>(null);

  useEffect(() => {
    if (!language || syncLines !== null) return;
    let cancelled = false;

    void highlightLinesAsync(code, language).then(lines => {
      if (!cancelled && lines) setAsyncResult({code, language, lines});
    });

    return () => {
      cancelled = true;
    };
  }, [code, language, syncLines]);

  const lines =
    syncLines ??
    (asyncResult &&
    asyncResult.code === code &&
    asyncResult.language === language
      ? asyncResult.lines
      : null);

  const preClass = cn(
    'shiki-code',
    wrap
      ? 'whitespace-pre-wrap [overflow-wrap:anywhere]'
      : 'whitespace-pre [word-break:normal]',
    className,
  );

  const langClass = `language-${language ?? 'text'} [font:inherit]`;

  if (startingLineNumber !== undefined) {
    const rawLines = lines === null ? code.split('\n') : null;
    const count = lines ? lines.length : rawLines!.length;

    return (
      <CodePre {...preProps} className={preClass}>
        <code className={cn(langClass, 'block')}>
          {Array.from({length: count}, (_, i) => (
            <span key={i} className="flex items-baseline">
              <span
                aria-hidden="true"
                className="shrink-0 select-none text-right"
                style={{
                  minWidth: '4ch',
                  paddingRight: 'var(--space-4)',
                  color: 'var(--color-code-gutter)',
                }}
              >
                {startingLineNumber + i}
              </span>
              {lines ? (
                <span
                  className="min-w-0 flex-1"
                  dangerouslySetInnerHTML={{__html: lines[i] || '\n'}}
                />
              ) : (
                <span className="min-w-0 flex-1">{rawLines![i] || '\n'}</span>
              )}
            </span>
          ))}
        </code>
      </CodePre>
    );
  }

  return (
    <CodePre {...preProps} className={preClass}>
      {lines ? (
        <code
          className={langClass}
          dangerouslySetInnerHTML={{__html: lines.join('\n')}}
        />
      ) : (
        <code className={langClass}>{code}</code>
      )}
    </CodePre>
  );
});
