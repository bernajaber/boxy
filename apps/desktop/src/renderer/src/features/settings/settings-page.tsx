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
import {SETTINGS_TABS, type SettingsTabId} from './settings-tabs';
import {ShortcutsTab} from './shortcuts-tab';
import {SkillsTab} from './skills-tab';
import {TerminalTab} from './terminal-tab';
import {UpdatesTab} from './updates-tab';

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

  return (
    // Wider than other pages: each section puts its title in a rail beside its controls.
    <Page
      ref={pageRef}
      wide
      className="@container/settings max-w-[1040px] px-10 max-md:px-4"
      onEscape={onClose}
    >
      <PageBody key={tab} className="gap-0">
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
