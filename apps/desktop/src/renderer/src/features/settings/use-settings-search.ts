import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {useAccountStatus} from '@/lib/account';
import {host, local} from '@/lib/host';

import {
  searchSettings,
  type SettingsIndexEntry,
  type SettingsSearchResult,
  tabMatchCounts,
} from './settings-search-index';
import type {SettingsTabId} from './settings-tabs';

export const SETTINGS_SEARCH_LISTBOX_ID = 'settings-search-results-listbox';

export interface SettingsHighlightTarget {
  title: string;
  section: string;
  nonce: number;
}

export interface SettingsSearchState {
  query: string;
  setQuery: (query: string) => void;
  clear: () => void;
  tabFilter: SettingsTabId | null;
  setTabFilter: (tab: SettingsTabId | null) => void;
  selectedIndex: number;
  setSelectedIndex: (index: number) => void;
  moveSelection: (delta: number) => void;
  /** All results across allowed tabs (before `tabFilter`). */
  allResults: readonly SettingsSearchResult[];
  /** Visible results (filtered by `tabFilter` when set). */
  results: readonly SettingsSearchResult[];
  /** Result count per tab for sidebar badges and filter chips. */
  tabCounts: ReadonlyMap<SettingsTabId, number>;
  /** Non-null after jumping from search to a tab, so the user can return to results. */
  browseQuery: string | null;
  returnToResults: () => void;
  dismissBrowseQuery: () => void;
  /** Target row/section to scroll to and briefly highlight after jumping from a result. */
  highlight: SettingsHighlightTarget | null;
  clearHighlight: () => void;
  /** Jump directly to a matched setting's tab, section, and row. */
  openResult: (entry: SettingsIndexEntry) => void;
  /** Sidebar tab click handler that cooperates with active search. */
  selectTab: (tab: SettingsTabId) => void;
  /** Focus the sidebar search input (expanding the sidebar if collapsed). */
  focusInput: () => void;
  /** Register the sidebar input's focus callback. */
  registerFocus: (fn: () => void) => () => void;
}

export function useSettingsSearch({
  active,
  currentTab,
  currentProvider = null,
  availableTabs,
  onSelectTab,
  onBeforeFocus,
}: {
  /** Whether Settings is currently the active view. */
  active: boolean;
  /** Currently selected Settings tab, used to clear search on external tab changes. */
  currentTab: SettingsTabId;
  /** Currently selected provider under Models, used to clear search on history navigation within Models. */
  currentProvider?: string | null;
  availableTabs: readonly {id: SettingsTabId}[];
  onSelectTab: (tab: SettingsTabId) => void;
  /** Called before focusing the search input (e.g. to expand a collapsed sidebar). */
  onBeforeFocus?: () => void;
}): SettingsSearchState {
  const [prevActive, setPrevActive] = useState(active);
  const [query, setQueryRaw] = useState('');
  const [tabFilter, setTabFilterRaw] = useState<SettingsTabId | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [browseQuery, setBrowseQuery] = useState<string | null>(null);
  const [browseTabFilter, setBrowseTabFilter] = useState<SettingsTabId | null>(
    null,
  );

  const [highlight, setHighlight] = useState<SettingsHighlightTarget | null>(
    null,
  );

  const focusFnRef = useRef<(() => void) | null>(null);
  const beforeFocusRef = useRef(onBeforeFocus);

  useEffect(() => {
    beforeFocusRef.current = onBeforeFocus;
  }, [onBeforeFocus]);

  const navigationKey = `${currentTab}:${currentProvider ?? ''}`;
  const internalNavKeyRef = useRef<string | null>(null);
  const prevNavKeyRef = useRef<string>(navigationKey);

  // Reset search state when leaving Settings so reopening starts clean.
  if (prevActive !== active) {
    setPrevActive(active);

    if (!active) {
      setQueryRaw('');
      setTabFilterRaw(null);
      setSelectedIndex(0);
      setBrowseQuery(null);
      setBrowseTabFilter(null);
      setHighlight(null);
    }
  }

  // Clear active search when an external navigation (command palette, history,
  // update badge, or Models provider history) changes the active Settings view.
  useEffect(() => {
    const prev = prevNavKeyRef.current;
    prevNavKeyRef.current = navigationKey;
    if (prev === navigationKey) return;

    if (internalNavKeyRef.current === navigationKey) {
      internalNavKeyRef.current = null;

      return;
    }

    internalNavKeyRef.current = null;
    setQueryRaw('');
    setTabFilterRaw(null);
    setSelectedIndex(0);
    setBrowseQuery(null);
    setBrowseTabFilter(null);
    setHighlight(null);
  }, [navigationKey]);

  const isDesktop = Boolean(local());
  const account = useAccountStatus();
  const signedIn = isDesktop ? Boolean(account?.signedIn) : true;
  const platform = host.platform;

  const allowedTabs = useMemo(
    () => new Set<SettingsTabId>(availableTabs.map(t => t.id)),
    [availableTabs],
  );

  const allResults = useMemo(
    () =>
      searchSettings(query, {
        allowedTabs,
        isDesktop,
        platform,
        signedIn,
      }),
    [query, allowedTabs, isDesktop, platform, signedIn],
  );

  const tabCounts = useMemo(() => tabMatchCounts(allResults), [allResults]);

  const effectiveTabFilter =
    tabFilter && tabCounts.has(tabFilter) ? tabFilter : null;

  const results = useMemo(() => {
    if (!effectiveTabFilter) return allResults;

    return allResults.filter(r => r.entry.tab === effectiveTabFilter);
  }, [allResults, effectiveTabFilter]);

  const setQuery = useCallback((next: string) => {
    setQueryRaw(next);
    setSelectedIndex(0);
    setTabFilterRaw(null);

    if (next.trim()) {
      setBrowseQuery(null);
      setBrowseTabFilter(null);
    }
  }, []);

  const setTabFilter = useCallback((tab: SettingsTabId | null) => {
    setTabFilterRaw(tab);
    setSelectedIndex(0);
  }, []);

  const clear = useCallback(() => {
    setQueryRaw('');
    setTabFilterRaw(null);
    setSelectedIndex(0);
    setBrowseQuery(null);
    setBrowseTabFilter(null);
    setHighlight(null);
  }, []);

  const moveSelection = useCallback(
    (delta: number) => {
      if (results.length === 0) return;
      setSelectedIndex(i => {
        const next = i + delta;
        if (next < 0) return results.length - 1;
        if (next >= results.length) return 0;

        return next;
      });
    },
    [results.length],
  );

  const openResult = useCallback(
    (entry: SettingsIndexEntry) => {
      const trimmed = query.trim();

      if (trimmed) {
        setBrowseQuery(trimmed);
        setBrowseTabFilter(effectiveTabFilter);
      }

      setQueryRaw('');
      setTabFilterRaw(null);
      setSelectedIndex(0);
      internalNavKeyRef.current = `${entry.tab}:`;
      onSelectTab(entry.tab);
      setHighlight({
        title: entry.title,
        section: entry.section,
        nonce: Date.now(),
      });
    },
    [query, effectiveTabFilter, onSelectTab],
  );

  const returnToResults = useCallback(() => {
    if (!browseQuery) return;
    setQueryRaw(browseQuery);
    setTabFilterRaw(browseTabFilter);
    setBrowseQuery(null);
    setBrowseTabFilter(null);
    setHighlight(null);
    setSelectedIndex(0);
  }, [browseQuery, browseTabFilter]);

  const dismissBrowseQuery = useCallback(() => {
    setBrowseQuery(null);
    setBrowseTabFilter(null);
  }, []);

  const clearHighlight = useCallback(() => {
    setHighlight(null);
  }, []);

  const selectTab = useCallback(
    (tab: SettingsTabId) => {
      const trimmed = query.trim();

      if (trimmed) {
        setBrowseQuery(trimmed);
        setBrowseTabFilter(effectiveTabFilter);
        setQueryRaw('');
        setTabFilterRaw(null);
      } else {
        setBrowseQuery(null);
        setBrowseTabFilter(null);
      }

      setHighlight(null);
      internalNavKeyRef.current = `${tab}:`;
      onSelectTab(tab);
    },
    [query, effectiveTabFilter, onSelectTab],
  );

  const registerFocus = useCallback((fn: () => void) => {
    focusFnRef.current = fn;

    return () => {
      if (focusFnRef.current === fn) focusFnRef.current = null;
    };
  }, []);

  const focusInput = useCallback(() => {
    beforeFocusRef.current?.();
    focusFnRef.current?.();
  }, []);

  return {
    query,
    setQuery,
    clear,
    tabFilter: effectiveTabFilter,
    setTabFilter,
    selectedIndex,
    setSelectedIndex,
    moveSelection,
    allResults,
    results,
    tabCounts,
    browseQuery,
    returnToResults,
    dismissBrowseQuery,
    highlight,
    clearHighlight,
    openResult,
    selectTab,
    focusInput,
    registerFocus,
  };
}
