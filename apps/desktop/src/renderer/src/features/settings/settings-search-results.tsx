import {ArrowLeftIcon, ChevronRightIcon, SearchIcon, XIcon} from 'lucide-react';
import {type ReactNode, useEffect, useRef} from 'react';

import {Page, PageBody} from '@/components/page';
import {SettingsCard, SettingsHeader} from '@/components/settings-group';
import {Tabs, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {cn} from '@/lib/utils';

import {SETTINGS_TABS, type SettingsTabId} from './settings-tabs';
import {
  SETTINGS_SEARCH_LISTBOX_ID,
  type SettingsSearchState,
} from './use-settings-search';

const SUGGESTIONS = [
  'theme',
  'sound',
  'approval',
  'font',
  'shortcuts',
  'reset',
] as const;

/**
 * Highlight matched query tokens inline without altering letter spacing or
 * word kerning (no horizontal padding inside `<mark>`).
 */
function highlightMatches(text: string, query: string): ReactNode {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(t => t.length >= 2);

  if (tokens.length === 0) return text;

  const escaped = tokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(re);
  if (parts.length <= 1) return text;

  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <span key={idx} className="rounded-[2px] bg-selection text-ink">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

/**
 * Main-pane Settings search results view. Shows ranked settings across all
 * visible tabs with line tabs for filtering, synonym match hints, keyboard
 * selection, and one-click jump-to-row navigation.
 */
export function SettingsSearchResults({search}: {search: SettingsSearchState}) {
  const activeRowRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    activeRowRef.current?.scrollIntoView({block: 'nearest'});
  }, [search.selectedIndex, search.query, search.tabFilter]);

  const trimmed = search.query.trim();
  const matchingTabs = SETTINGS_TABS.filter(t => search.tabCounts.has(t.id));

  return (
    <Page
      wide
      className="@container/settings max-w-[1040px] px-10 max-md:px-4"
      onEscape={search.clear}
    >
      <PageBody className="gap-0">
        <SettingsHeader
          title="Search results"
          description={
            search.allResults.length === 0
              ? `No settings match “${trimmed}”.`
              : `${search.results.length} ${search.results.length === 1 ? 'setting' : 'settings'} matching “${trimmed}”`
          }
          onBack={search.clear}
        />

        {matchingTabs.length > 1 && (
          <Tabs
            value={search.tabFilter ?? 'all'}
            onValueChange={v =>
              search.setTabFilter(v === 'all' ? null : (v as SettingsTabId))
            }
            className="mb-4 gap-0"
          >
            <TabsList
              variant="line"
              aria-label="Filter results by settings tab"
              className="w-full flex-wrap justify-start gap-2 border-b border-hairline-soft px-0 pb-1 group-data-horizontal/tabs:h-auto"
            >
              <TabsTrigger
                value="all"
                className="flex-none gap-1.5 px-2 py-1.5 type-small text-muted-ink data-active:text-ink"
              >
                <span>All</span>
                <span className="type-caption text-muted-soft tabular-nums">
                  {search.allResults.length}
                </span>
              </TabsTrigger>
              {matchingTabs.map(t => (
                <TabsTrigger
                  key={t.id}
                  value={t.id}
                  className="flex-none gap-1.5 px-2 py-1.5 type-small text-muted-ink data-active:text-ink"
                >
                  <t.icon size={13} aria-hidden />
                  <span>{t.label}</span>
                  <span className="type-caption text-muted-soft tabular-nums">
                    {search.tabCounts.get(t.id)}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}

        {search.results.length > 0 ? (
          <SettingsCard className="overflow-hidden px-0">
            <div
              id={SETTINGS_SEARCH_LISTBOX_ID}
              role="listbox"
              aria-label="Matching settings"
            >
              {search.results.map((r, idx) => {
                const selected = idx === search.selectedIndex;

                return (
                  <button
                    key={r.entry.id}
                    id={`${SETTINGS_SEARCH_LISTBOX_ID}-${idx}`}
                    ref={selected ? activeRowRef : undefined}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseEnter={() => search.setSelectedIndex(idx)}
                    onClick={() => search.openResult(r.entry)}
                    className={cn(
                      'group flex w-full items-center gap-6 px-5 py-3.5 text-left transition-colors max-md:px-3.5',
                      idx > 0 && 'border-t border-hairline-soft',
                      selected ? 'bg-floor-hover' : 'hover:bg-floor-hover/70',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="type-small font-medium text-ink">
                          {highlightMatches(r.entry.title, trimmed)}
                        </span>
                        {r.matchedSynonym && (
                          <span className="type-caption text-muted-soft">
                            matches “{r.matchedSynonym}”
                          </span>
                        )}
                      </div>
                      <p className="type-small text-pretty text-muted-ink">
                        {highlightMatches(r.entry.description, trimmed)}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-1 type-caption text-muted-soft">
                      <span className="text-muted-ink">{r.tabLabel}</span>
                      <ChevronRightIcon
                        size={12}
                        aria-hidden
                        className="opacity-50"
                      />
                      <span>{r.entry.section}</span>
                      <ChevronRightIcon
                        size={14}
                        aria-hidden
                        className="ml-1 text-muted-soft transition-transform group-hover:translate-x-0.5 group-hover:text-ink"
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          </SettingsCard>
        ) : (
          <div className="flex flex-col items-start gap-3 border-t border-hairline-soft pt-6">
            <div className="flex items-center gap-2 type-small font-medium text-ink">
              <SearchIcon size={14} aria-hidden className="text-muted-ink" />
              No matching settings
            </div>
            <p className="type-small text-muted-ink">
              Try a broader term or a synonym:
            </p>
            <div className="flex flex-wrap gap-2">
              {SUGGESTIONS.map(term => (
                <button
                  key={term}
                  type="button"
                  onClick={() => search.setQuery(term)}
                  className="rounded-(--radius-control) border border-hairline-soft bg-surface px-2.5 py-1 type-caption text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                >
                  {term}
                </button>
              ))}
            </div>
          </div>
        )}
      </PageBody>
    </Page>
  );
}

/**
 * Subtle inline bar shown at the top of a Settings tab right after jumping
 * there from search results, letting the user return to their results in one
 * click.
 */
export function SettingsSearchReturnBanner({
  query,
  onReturn,
  onDismiss,
}: {
  query: string;
  onReturn: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="mb-4 flex items-center justify-between gap-2 border-b border-hairline-soft pb-3">
      <button
        type="button"
        onClick={onReturn}
        className="inline-flex items-center gap-1.5 type-small text-muted-ink transition-colors hover:text-ink"
      >
        <ArrowLeftIcon size={13} aria-hidden />
        <span>
          Back to results for{' '}
          <strong className="font-medium text-ink">“{query}”</strong>
        </span>
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss search return bar"
        className="flex size-5 items-center justify-center rounded-(--radius-xs) text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
      >
        <XIcon size={12} />
      </button>
    </div>
  );
}
