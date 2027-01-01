import type {UpdateInstallSource} from '@n8n-werk/protocol/host-api/ipc';
import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useRef} from 'react';

import {Page, PageBody} from '@/components/page';
import {SettingsHeader} from '@/components/settings-group';
import {McpPanel} from '@/features/mcp';
import {ModsTab, type ModsState} from '@/features/mods';

import {AccessibilityTab} from './accessibility-tab';
import {AdvancedTab} from './advanced-tab';
import {AgentTab, type Save} from './agent-tab';
import {CloudTab} from './cloud-tab';
import {EditorTab} from './editor-tab';
import {FeatureFlagsTab} from './feature-flags-tab';
import {
  type CredentialActions,
  type ModelActions,
  ModelsTab,
} from './models-tab';
import {
  SettingsSearchResults,
  SettingsSearchReturnBanner,
} from './settings-search-results';
import {SETTINGS_TABS, type SettingsTabId} from './settings-tabs';
import {ShortcutsTab} from './shortcuts-tab';
import {SkillsTab} from './skills-tab';
import {TerminalTab} from './terminal-tab';
import {UpdatesTab} from './updates-tab';
import type {SettingsSearchState} from './use-settings-search';

export function SettingsPage({
  settings,
  tab,
  provider,
  section,
  updatesSource,
  onSectionScrolled,
  onProvider,
  onClose,
  onSave,
  onModels,
  onCredentials,
  mods,
  onAskLoopMod,
  search,
}: {
  settings: AppSettings;
  tab: SettingsTabId;
  /** The provider page open under Models, by credential id. */
  provider: string | null;
  /** Optional section title to scroll into view after the tab renders. */
  section?: string | null;
  /** Where the user came from when opening the Updates tab. */
  updatesSource?: UpdateInstallSource;
  onSectionScrolled?: () => void;
  onProvider: (id: string | null) => void;
  onClose: () => void;
  onSave: Save;
  onModels: ModelActions;
  onCredentials: CredentialActions;
  mods: ModsState;
  onAskLoopMod: (prompt: string) => void;
  search?: SettingsSearchState;
}) {
  const current = SETTINGS_TABS.find(t => t.id === tab)!;
  const pageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!section) return;
    const query = section.trim().toLowerCase();

    if (!query) {
      onSectionScrolled?.();

      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const root = pageRef.current;
      if (!root) return;
      const sections = Array.from(
        root.querySelectorAll<HTMLElement>('[data-settings-section]'),
      );

      const match =
        sections.find(
          el => el.dataset.settingsSection?.trim().toLowerCase() === query,
        ) ??
        sections.find(el =>
          el.dataset.settingsSection?.trim().toLowerCase().includes(query),
        );

      if (match) {
        match.scrollIntoView({behavior: 'smooth', block: 'start'});
      }

      onSectionScrolled?.();
    });

    return () => window.cancelAnimationFrame(frame);
  }, [tab, provider, section, onSectionScrolled]);

  const highlight = search?.highlight ?? null;
  const clearHighlight = search?.clearHighlight;
  const activeHighlightCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activeHighlightCleanupRef.current?.();
      activeHighlightCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!highlight) return;
    const rowQuery = highlight.title.trim().toLowerCase();
    const sectionQuery = highlight.section.trim().toLowerCase();
    let observer: MutationObserver | null = null;
    let giveUpTimer: number | undefined;

    const findTarget = (root: HTMLElement): HTMLElement | null => {
      const sections = Array.from(
        root.querySelectorAll<HTMLElement>('[data-settings-section]'),
      );

      const sectionEl =
        sections.find(
          el =>
            el.dataset.settingsSection?.trim().toLowerCase() === sectionQuery,
        ) ??
        sections.find(el =>
          el.dataset.settingsSection
            ?.trim()
            .toLowerCase()
            .includes(sectionQuery),
        ) ??
        null;

      const searchScope: ParentNode = sectionEl ?? root;
      const rows = Array.from(
        searchScope.querySelectorAll<HTMLElement>('[data-settings-row]'),
      );

      const rowEl =
        rows.find(
          el => el.dataset.settingsRow?.trim().toLowerCase() === rowQuery,
        ) ??
        rows.find(el =>
          el.dataset.settingsRow?.trim().toLowerCase().includes(rowQuery),
        ) ??
        null;

      return rowEl ?? sectionEl;
    };

    const applyHighlight = (target: HTMLElement) => {
      activeHighlightCleanupRef.current?.();

      // Remove and force reflow so re-jumping to the same mounted row restarts the animation.
      if (target.dataset.settingsHighlight) {
        delete target.dataset.settingsHighlight;
        void target.offsetWidth;
      }

      target.scrollIntoView({behavior: 'smooth', block: 'center'});
      target.dataset.settingsHighlight = 'true';

      const cleanup = () => {
        delete target.dataset.settingsHighlight;
        target.removeEventListener('animationend', cleanup);
        window.clearTimeout(fallbackTimer);

        if (activeHighlightCleanupRef.current === cleanup) {
          activeHighlightCleanupRef.current = null;
        }
      };

      target.addEventListener('animationend', cleanup, {once: true});
      const fallbackTimer = window.setTimeout(cleanup, 2400);
      activeHighlightCleanupRef.current = cleanup;
    };

    const tryResolve = (): boolean => {
      const root = pageRef.current;
      if (!root) return false;
      const target = findTarget(root);
      if (!target) return false;

      applyHighlight(target);
      observer?.disconnect();
      observer = null;
      if (giveUpTimer !== undefined) window.clearTimeout(giveUpTimer);
      clearHighlight?.();

      return true;
    };

    const frame = window.requestAnimationFrame(() => {
      if (tryResolve()) return;

      const root = pageRef.current;

      if (!root) {
        clearHighlight?.();

        return;
      }

      // Some sections (e.g. Terminal's Shell section) mount after an async fetch.
      observer = new MutationObserver(() => {
        tryResolve();
      });

      observer.observe(root, {childList: true, subtree: true});
      giveUpTimer = window.setTimeout(() => {
        observer?.disconnect();
        observer = null;
        clearHighlight?.();
      }, 4000);
    });

    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      if (giveUpTimer !== undefined) window.clearTimeout(giveUpTimer);
    };
  }, [tab, highlight, clearHighlight]);

  if (search && search.query.trim()) {
    return <SettingsSearchResults search={search} />;
  }

  return (
    // Wider than other pages: each section puts its title in a rail beside its controls.
    <Page
      ref={pageRef}
      wide
      className="@container/settings max-w-[1040px] px-10 max-md:px-4"
      onEscape={onClose}
    >
      <PageBody key={tab} className="gap-0">
        {search?.browseQuery && (
          <SettingsSearchReturnBanner
            query={search.browseQuery}
            onReturn={search.returnToResults}
            onDismiss={search.dismissBrowseQuery}
          />
        )}
        {/* Models and Agent draw their own header: Models swaps it for a provider's page. */}
        {tab === 'mcp' && (
          <SettingsHeader title={current.label} description={current.blurb} />
        )}

        {tab === 'editor' && <EditorTab blurb={current.blurb} />}
        {tab === 'accessibility' && <AccessibilityTab blurb={current.blurb} />}
        {tab === 'terminal' && <TerminalTab blurb={current.blurb} />}
        {tab === 'shortcuts' && <ShortcutsTab blurb={current.blurb} />}
        {tab === 'models' && (
          <ModelsTab
            settings={settings}
            blurb={current.blurb}
            open={provider}
            onOpen={onProvider}
            onModels={onModels}
            onCredentials={onCredentials}
            onSave={onSave}
          />
        )}
        {tab === 'agent' && (
          <AgentTab settings={settings} blurb={current.blurb} onSave={onSave} />
        )}
        {tab === 'mcp' && <McpPanel />}
        {tab === 'skills' && <SkillsTab blurb={current.blurb} />}
        {tab === 'mods' && (
          <ModsTab blurb={current.blurb} mods={mods} onAskLoop={onAskLoopMod} />
        )}
        {tab === 'cloud' && (
          <CloudTab settings={settings} blurb={current.blurb} onSave={onSave} />
        )}
        {tab === 'updates' && (
          <UpdatesTab blurb={current.blurb} source={updatesSource} />
        )}
        {tab === 'flags' && <FeatureFlagsTab blurb={current.blurb} />}
        {tab === 'advanced' && <AdvancedTab blurb={current.blurb} />}
      </PageBody>
    </Page>
  );
}
