import {SearchIcon, XIcon} from 'lucide-react';
import {useEffect, useRef} from 'react';

import {local} from '@/lib/host';
import {IS_MAC} from '@/lib/platform';

import {matchesShortcut} from '../../../../shared/shortcuts';
import type {SettingsTabId} from './settings-tabs';
import {
  SETTINGS_SEARCH_LISTBOX_ID,
  type SettingsSearchState,
} from './use-settings-search';

function isEditableTarget(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;

  return (el as HTMLElement).isContentEditable;
}

/**
 * Quiet search box rendered inside the Settings sidebar. Supports `Cmd+F` /
 * `Ctrl+F` anywhere in Settings, `/` outside editable fields (except on the
 * Shortcuts tab where single keys filter the keyboard map), and `↑`/`↓`/`Enter`
 * to jump directly to a result.
 */
export function SettingsSearchInput({
  search,
  activeTab,
}: {
  search: SettingsSearchState;
  activeTab: SettingsTabId;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return search.registerFocus(() => {
      const focusNow = () => {
        inputRef.current?.focus();
        inputRef.current?.select();
      };

      // If the sidebar was collapsed (inert), wait a frame for it to expand.
      if (inputRef.current?.closest('[inert]')) {
        requestAnimationFrame(focusNow);
      } else {
        focusNow();
      }
    });
  }, [search]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Desktop routes Cmd+F / Ctrl+F through useFindShortcut (capture phase);
      // keep the fallback here for web where useFindShortcut is inactive.
      if (!local() && matchesShortcut('find', e, {mac: IS_MAC, local: true})) {
        e.preventDefault();
        search.focusInput();

        return;
      }

      if (
        e.key === '/' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        activeTab !== 'shortcuts' &&
        !isEditableTarget(document.activeElement)
      ) {
        e.preventDefault();
        search.focusInput();
      }
    };

    window.addEventListener('keydown', onKeyDown);

    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, search]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (e.key === 'Escape') {
      e.preventDefault();

      if (search.query) {
        search.clear();
      } else {
        inputRef.current?.blur();
      }

      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      search.moveSelection(1);

      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      search.moveSelection(-1);

      return;
    }

    if (e.key === 'Enter' && search.results.length > 0) {
      e.preventDefault();
      const picked = search.results[search.selectedIndex] ?? search.results[0];

      if (picked) {
        search.openResult(picked.entry);
        inputRef.current?.blur();
      }
    }
  };

  const hasResults =
    search.query.trim().length > 0 && search.results.length > 0;

  return (
    <div className="shrink-0 px-2 pb-2">
      <div className="group relative flex h-7 items-center rounded-(--radius-control) border border-input-border bg-surface transition-colors focus-within:border-focus-ring">
        <SearchIcon
          size={13}
          aria-hidden
          className="pointer-events-none ml-2 shrink-0 text-muted-soft group-focus-within:text-muted-ink"
        />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={hasResults}
          aria-controls={hasResults ? SETTINGS_SEARCH_LISTBOX_ID : undefined}
          aria-activedescendant={
            hasResults
              ? `${SETTINGS_SEARCH_LISTBOX_ID}-${search.selectedIndex}`
              : undefined
          }
          value={search.query}
          onChange={e => search.setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search settings…"
          aria-label="Search settings"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent px-1.5 type-small text-ink outline-none placeholder:text-muted-soft"
        />
        {search.query ? (
          <button
            type="button"
            onClick={() => {
              search.clear();
              inputRef.current?.focus();
            }}
            aria-label="Clear search"
            className="mr-1 flex size-5 shrink-0 items-center justify-center rounded-(--radius-xs) text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
          >
            <XIcon size={12} />
          </button>
        ) : (
          <kbd
            aria-hidden
            className="pointer-events-none mr-1.5 flex h-4 items-center rounded-(--radius-xs) border border-hairline-soft px-1 type-caption text-muted-soft"
          >
            /
          </kbd>
        )}
      </div>
    </div>
  );
}
