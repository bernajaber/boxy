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
  useEffect,
  useRef,
  useLayoutEffect,
  useState,
} from 'react';

import {floatShadowClass} from '@/components/ui/menu-styles';
import {local} from '@/lib/host';
import {IS_MAC} from '@/lib/platform';
import {shortcutLabel} from '@/lib/shortcut-labels';
import {cn} from '@/lib/utils';

import {matchesShortcut} from '../../../../shared/shortcuts';

/**
 * Chrome's find bar: the query, "2/7", previous, next and close. It drives Chromium's own find in main
 * (main/find.ts), which highlights the matches in the page and scrolls to the current one.
 */
export function FindBar() {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [result, setResult] = useState<FindResult | null>(null);
  // Read by the show listener, which is subscribed once.
  const matchCaseRef = useRef(matchCase);
  useLayoutEffect(() => {
    matchCaseRef.current = matchCase;
  });

  useEffect(() => {
    const api = local();
    if (!api) return;
    const offResult = api.onFindResult(setResult);
    const offShow = api.onFindShow(({query: shown}) => {
      setQuery(shown);
      setResult(null);
      if (shown) void api.findQuery(shown, matchCaseRef.current);
      input.current?.focus();
      input.current?.select();
    });

    return () => {
      offResult();
      offShow();
    };
  }, []);

  const search = (text: string, caseSensitive: boolean) => {
    setQuery(text);
    if (!text) setResult(null);
    void local()?.findQuery(text, caseSensitive);
  };

  const step = (forward: boolean) => void local()?.findStep(forward);
  const close = () => void local()?.findClose();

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
    // The page around the bar is transparent; the padding leaves room for its shadow.
    <div className="flex h-screen items-start p-2">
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
          placeholder="Find in page"
          spellCheck={false}
          value={query}
          onChange={e => search(e.target.value, matchCase)}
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
            setMatchCase(!matchCase);
            search(query, !matchCase);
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
      // Keeps the focus in the input, so typing carries on after a click.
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
