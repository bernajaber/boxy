import {Code2Icon, Maximize2Icon, WorkflowIcon} from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {flushSync} from 'react-dom';

import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {LruMap} from '@/lib/lru-map';
import {
  drawMermaid,
  drawnMermaid,
  mermaidLook,
  type MermaidResult,
  subscribeMermaidLook,
} from '@/lib/mermaid';
import {SHOW_SOURCE_EVENT} from '@/lib/mermaid-source';
import {cn} from '@/lib/utils';

import {CodeBlock} from './code-block';
import {CopyButton} from './copy-button';
import {MermaidDiagram, MermaidDialog} from './mermaid-diagram';

/** The diagram for `code` in the current theme, or undefined until it's drawn. A changed one shows its last drawing. */
function useMermaid(code: string, enabled: boolean): MermaidResult | undefined {
  const look = useSyncExternalStore(subscribeMermaidLook, mermaidLook);
  const [last, setLast] = useState<MermaidResult>();
  const wasEnabled = useRef(enabled);
  const drawn = enabled ? drawnMermaid(code, look) : undefined;
  const redraw = last !== undefined;

  useEffect(() => {
    const stayedEnabled = wasEnabled.current && enabled;
    wasEnabled.current = enabled;
    if (!enabled) return;
    const obsolete = new AbortController();

    // Source being typed beside it (a file's split view) is drawn once it rests; switching from code draws right away.
    const timer = setTimeout(
      () => {
        void drawMermaid(code, look, obsolete.signal).then(result => {
          if (result && !obsolete.signal.aborted) setLast(result);
        });
      },
      stayedEnabled && redraw && !drawnMermaid(code, look) ? 250 : 0,
    );

    return () => {
      obsolete.abort();
      clearTimeout(timer);
    };
  }, [code, look, enabled, redraw]);

  return drawn ?? last;
}

const CONTROL =
  'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-ink outline-none transition-colors duration-(--duration-fast) hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus-ring';

function Control({
  label,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-pressed={pressed}
            disabled={disabled}
            className={cn(
              CONTROL,
              pressed && 'bg-selected text-ink hover:bg-selected',
              disabled && 'pointer-events-none opacity-40',
            )}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A Mermaid block: the diagram or its source, switched in the bar above, with the diagram opening larger. `children`
 * is the source, kept in the page while hidden since a file's editor writes into it. Source that can't be drawn shows
 * as code, with the reason on its label.
 */
export function MermaidFrame({
  code,
  source,
  onSourceChange,
  className,
  children,
}: {
  code: string;
  /** Shows the source rather than the diagram. */
  source: boolean;
  onSourceChange: (source: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const empty = !code.trim();
  const result = useMermaid(code, !source && !empty);
  const error =
    !source && !empty && result && 'error' in result ? result.error : undefined;

  const svg = !empty && result && 'svg' in result ? result.svg : undefined;
  const showSource = source || empty || error !== undefined;

  // The larger view goes with its diagram, and doesn't come back by itself once the source can be drawn again.
  if (expanded && !svg) setExpanded(false);

  const frame = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = frame.current;
    // At once: whoever asks goes on to scroll to the source.
    const show = () => flushSync(() => onSourceChange(true));
    el?.addEventListener(SHOW_SOURCE_EVENT, show);

    return () => el?.removeEventListener(SHOW_SOURCE_EVENT, show);
  }, [onSourceChange]);

  return (
    <div
      ref={frame}
      dir="ltr"
      className={cn(
        'overflow-hidden rounded-(--radius-card) border border-hairline bg-code-bg',
        className,
      )}
      data-lang="mermaid"
      // What copying or quoting across the diagram takes (features/comments/reply-copy.ts).
      data-diagram-source={showSource ? undefined : code}
    >
      {/* No text of its own: the label is drawn by CSS, so a selection across the block never picks it up. */}
      <div
        contentEditable={false}
        className="flex h-9 items-center gap-1 ps-3.5 pe-1.5 select-none"
      >
        {error ? (
          <div className="flex min-w-0 flex-1 items-center">
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    role="img"
                    aria-label={`This diagram couldn't be drawn: ${error}`}
                    data-label="mermaid · couldn't be drawn"
                    className="max-w-full truncate font-mono text-[11px] leading-5 text-warning-ink before:content-[attr(data-label)]"
                  />
                }
              />
              <TooltipContent
                align="start"
                className="max-w-sm font-mono text-[11px] whitespace-pre-wrap"
              >
                {error}
              </TooltipContent>
            </Tooltip>
          </div>
        ) : (
          <span
            data-label="mermaid"
            className="min-w-0 flex-1 truncate font-mono text-[11px] leading-5 text-muted-soft before:content-[attr(data-label)]"
          />
        )}
        {svg && !showSource && (
          <Control label="Expand diagram" onClick={() => setExpanded(true)}>
            <Maximize2Icon size={13} />
          </Control>
        )}
        <CopyButton
          text={code}
          label="Copy"
          className="inline-flex size-6 items-center justify-center opacity-100"
        />
        <fieldset
          aria-label="Diagram view"
          className="inline-flex shrink-0 items-center gap-0.5 rounded-[6px] border border-hairline-soft bg-floor p-px"
        >
          <Control
            label="Show diagram"
            pressed={!showSource}
            disabled={empty}
            onClick={() => onSourceChange(false)}
          >
            <WorkflowIcon size={13} />
          </Control>
          <Control
            label="Show code"
            pressed={showSource}
            onClick={() => onSourceChange(true)}
          >
            <Code2Icon size={13} />
          </Control>
        </fieldset>
      </div>
      {!showSource && (
        <div contentEditable={false} className="px-3.5 pt-1 pb-3.5">
          {svg ? (
            <MermaidDiagram svg={svg} />
          ) : (
            <div role="status" aria-label="Drawing diagram" className="h-40" />
          )}
        </div>
      )}
      {/* The language is read from the code's direct parent when copying (features/comments/reply-copy.ts). */}
      <div data-lang="mermaid" className={cn(!showSource && 'hidden')}>
        {children}
      </div>
      {svg && (
        <MermaidDialog svg={svg} open={expanded} onOpenChange={setExpanded} />
      )}
    </div>
  );
}

/** Blocks switched to their source, by it: a reply scrolled away and back, or finishing its stream, mounts again. */
const shownAsSource = new LruMap<string, boolean>(200);

/** A Mermaid block in rendered Markdown. */
export function MermaidBlock({
  code,
  className,
}: {
  code: string;
  className?: string;
}) {
  const [source, setSource] = useState(() => shownAsSource.get(code) ?? false);

  return (
    <MermaidFrame
      code={code}
      source={source}
      onSourceChange={next => {
        shownAsSource.set(code, next);
        setSource(next);
      }}
      className={className}
    >
      <CodeBlock
        code={code}
        language="mermaid"
        wrap
        className="rounded-none border-0 pt-1"
      />
    </MermaidFrame>
  );
}
