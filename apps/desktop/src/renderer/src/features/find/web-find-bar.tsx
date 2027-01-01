import type {FindResult} from '@n8n-werk/protocol/host-api/ipc';
import {
  CaseSensitiveIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  XIcon,
} from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import {floatShadowClass} from '@/components/ui/menu-styles';
import {IS_MAC} from '@/lib/platform';
import {shortcutLabel} from '@/lib/shortcut-labels';
import {cn} from '@/lib/utils';

import {matchesShortcut} from '../../../../shared/shortcuts';
import {
  editorSelection,
  focusedEditor,
  onEditorFindResult,
  runEditorFind,
  targetEditor,
  visibleEditor,
} from './editor-find';
import {findShortcut} from './find-shortcut';

/** The selected text, when it's a short single line worth searching for. */
function selectedText(): string {
  const text = window.getSelection()?.toString() ?? '';

  return text.length <= 200 && !text.includes('\n') ? text : '';
}

/**
 * Highlights matches in the page DOM when searching outside Monaco on the web (where Electron's webContents.findInPage
 * isn't available). Uses the CSS Custom Highlight API when supported, falling back to Selection scrolling.
 */
class PageFinder {
  private ranges: Range[] = [];
  private index = -1;
  private query = '';
  private matchCase = false;

  search(query: string, matchCase: boolean): FindResult {
    this.clear();
    this.query = query;
    this.matchCase = matchCase;
    if (!query) return {active: 0, matches: 0};

    const needle = matchCase ? query : query.toLowerCase();
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode: node => {
          const el = node.parentElement;
          if (!el) return NodeFilter.FILTER_REJECT;
          if (el.closest('[data-web-find-bar], .monaco-editor, script, style'))
            return NodeFilter.FILTER_REJECT;
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden')
            return NodeFilter.FILTER_REJECT;

          return NodeFilter.FILTER_ACCEPT;
        },
      },
    );

    const ranges: Range[] = [];
    let node: Node | null;

    while ((node = walker.nextNode())) {
      const text = node.nodeValue ?? '';
      const hay = matchCase ? text : text.toLowerCase();
      let from = 0;

      while (from <= hay.length - needle.length) {
        const at = hay.indexOf(needle, from);
        if (at === -1) break;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        // Skip hidden / zero-size ranges.
        if (range.getClientRects().length > 0) ranges.push(range);
        from = at + needle.length;
        if (ranges.length >= 2000) break;
      }

      if (ranges.length >= 2000) break;
    }

    this.ranges = ranges;
    if (ranges.length === 0) return {active: 0, matches: 0};
    this.index = 0;
    this.paint();
    this.scrollTo(0);

    return {active: 1, matches: ranges.length};
  }

  step(forward: boolean): FindResult {
    if (!this.ranges.length) return {active: 0, matches: 0};
    this.index =
      (this.index + (forward ? 1 : -1) + this.ranges.length) %
      this.ranges.length;

    this.paint();
    this.scrollTo(this.index);

    return {active: this.index + 1, matches: this.ranges.length};
  }

  refresh(): FindResult | null {
    if (!this.query) return null;

    return this.search(this.query, this.matchCase);
  }

  clear(): void {
    this.ranges = [];
    this.index = -1;
    const hl = (CSS as unknown as {highlights?: Map<string, unknown>})
      .highlights;

    hl?.delete('loop-find');
    hl?.delete('loop-find-active');
  }

  private paint(): void {
    const css = CSS as unknown as {highlights?: Map<string, unknown>};
    const HighlightCtor = (
      globalThis as unknown as {Highlight?: new (...r: Range[]) => unknown}
    ).Highlight;

    if (!css.highlights || !HighlightCtor) return;
    css.highlights.set('loop-find', new HighlightCtor(...this.ranges));
    const active = this.ranges[this.index];
    if (active)
      css.highlights.set('loop-find-active', new HighlightCtor(active));
  }

  private scrollTo(i: number): void {
    const range = this.ranges[i];
    if (!range) return;
    const el = range.startContainer.parentElement;
    el?.scrollIntoView({block: 'center', inline: 'nearest'});
  }
}

/**
 * In-page find bar for the web client (when Electron's native FindBar overlay isn't available).
 * Drives Monaco's find when a code editor is focused, and searches the page DOM otherwise.
 */
export function WebFindBar({view}: {view: string}): React.ReactNode {
  const input = useRef<HTMLInputElement>(null);
  const [finder] = useState(() => new PageFinder());

  const [open, setOpen] = useState(false);
  const [inEditor, setInEditor] = useState(false);
  const [query, setQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [result, setResult] = useState<FindResult | null>(null);

  const stateRef = useRef({open, inEditor, query, matchCase});
  useEffect(() => {
    stateRef.current = {open, inEditor, query, matchCase};
  });

  const runSearch = useCallback(
    (text: string, caseSensitive: boolean, editorMode: boolean) => {
      setQuery(text);

      if (!text) {
        setResult(null);
        if (editorMode)
          void runEditorFind({
            type: 'search',
            query: '',
            matchCase: caseSensitive,
          });
        else finder.clear();

        return;
      }

      if (editorMode) {
        void runEditorFind({
          type: 'search',
          query: text,
          matchCase: caseSensitive,
        });
      } else {
        setResult(finder.search(text, caseSensitive));
      }
    },
    [finder],
  );

  const step = useCallback(
    (forward: boolean) => {
      const s = stateRef.current;
      if (!s.open || !s.query) return;
      if (s.inEditor) void runEditorFind({type: 'step', forward});
      else setResult(finder.step(forward));
    },
    [finder],
  );

  const close = useCallback(() => {
    const s = stateRef.current;
    setOpen(false);
    setResult(null);
    if (s.inEditor) void runEditorFind({type: 'close', focus: true});
    else finder.clear();
  }, [finder]);

  useEffect(() => {
    onEditorFindResult(r => setResult(r));

    const onKey = (e: globalThis.KeyboardEvent) => {
      const action = findShortcut(e, IS_MAC);
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();

      if (action !== 'open') {
        if (stateRef.current.open) step(action === 'next');

        return;
      }

      const editor = focusedEditor() ?? visibleEditor();

      if (editor) {
        targetEditor(editor);
        const seed = editorSelection(editor) || stateRef.current.query;
        setInEditor(true);
        setOpen(true);
        runSearch(seed, stateRef.current.matchCase, true);
      } else {
        if (stateRef.current.inEditor)
          void runEditorFind({type: 'close', focus: false});
        const seed = selectedText() || stateRef.current.query;
        setInEditor(false);
        setOpen(true);
        runSearch(seed, stateRef.current.matchCase, false);
      }

      requestAnimationFrame(() => {
        input.current?.focus();
        input.current?.select();
      });
    };

    window.addEventListener('keydown', onKey, true);

    return () => {
      window.removeEventListener('keydown', onKey, true);
      onEditorFindResult(() => {});
      finder.clear();
    };
  }, [finder, runSearch, step]);

  // Re-run page search when the active view changes while the bar is open.
  useEffect(() => {
    if (!stateRef.current.open || stateRef.current.inEditor) return;
    const timer = setTimeout(() => {
      const refreshed = finder.refresh();
      if (refreshed) setResult(refreshed);
    }, 300);

    return () => clearTimeout(timer);
  }, [finder, view]);

  if (!open) return null;

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const env = {mac: IS_MAC, local: true};

    if (e.key === 'Enter') {
      e.preventDefault();
      step(!e.shiftKey);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (matchesShortcut('find-next', e, env)) {
      e.preventDefault();
      step(true);
    } else if (matchesShortcut('find-prev', e, env)) {
      e.preventDefault();
      step(false);
    } else if (matchesShortcut('find', e, env)) {
      e.preventDefault();
      input.current?.select();
    }
  };

  const none = Boolean(query) && result?.matches === 0;
  const stepDisabled = !query || !result?.matches;

  return (
    <div
      data-web-find-bar=""
      className="fixed top-2 right-3 z-50 w-72 max-w-[calc(100vw-1.5rem)]"
    >
      <div
        className={cn(
          floatShadowClass,
          'flex h-8 w-full items-center gap-0.5 rounded-(--radius-md) border border-hairline bg-surface pr-1 pl-2.5 text-ink',
        )}
      >
        <input
          dir="auto"
          ref={input}
          aria-label="Find in page"
          className="min-w-0 flex-1 bg-transparent type-caption outline-none placeholder:text-muted-ink"
          placeholder={inEditor ? 'Find in file' : 'Find in page'}
          spellCheck={false}
          value={query}
          onChange={e => runSearch(e.target.value, matchCase, inEditor)}
          onKeyDown={onKeyDown}
        />
        <span
          aria-live="polite"
          className={cn(
            'shrink-0 px-1 type-caption tabular-nums text-muted-ink',
            none && 'text-destructive',
          )}
        >
          {query && result ? `${result.active}/${result.matches}` : ''}
        </span>
        <div className="mx-0.5 h-3.5 w-px shrink-0 bg-hairline" />
        <BarButton
          label="Match case"
          pressed={matchCase}
          onClick={() => {
            const next = !matchCase;
            setMatchCase(next);
            runSearch(query, next, inEditor);
            input.current?.focus();
          }}
        >
          <CaseSensitiveIcon />
        </BarButton>
        <BarButton
          label={`Previous match (${shortcutLabel('find-prev', {mac: IS_MAC})})`}
          disabled={stepDisabled}
          onClick={() => step(false)}
        >
          <ChevronUpIcon />
        </BarButton>
        <BarButton
          label={`Next match (${shortcutLabel('find-next', {mac: IS_MAC})})`}
          disabled={stepDisabled}
          onClick={() => step(true)}
        >
          <ChevronDownIcon />
        </BarButton>
        <BarButton label="Close (Esc)" onClick={close}>
          <XIcon />
        </BarButton>
      </div>
    </div>
  );
}

function BarButton({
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
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onMouseDown={e => e.preventDefault()}
      onClick={onClick}
      className={cn(
        'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-(--radius-xs) text-muted-ink hover:bg-floor-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3.5',
        pressed && 'bg-ink/10 text-ink',
      )}
    >
      {children}
    </button>
  );
}
