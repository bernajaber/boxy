import type {AppSettings} from '@n8n-werk/protocol/host-api/types';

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
  onProvider: (id: string | null) => void;
  onClose: () => void;
  onSave: Save;
  onModels: ModelActions;
  onCredentials: CredentialActions;
  mods: ModsState;
  onAskLoopMod: (prompt: string) => void;
}) {
  const current = SETTINGS_TABS.find(t => t.id === tab)!;

  return (
    // Catches Escape bubbling from any control on the page.
    // Wider than other pages: each section puts its title in a rail beside its controls.
    <Page
      wide
      className="@container/settings max-w-[1040px] px-10 max-md:px-4"
      onKeyDown={e => e.key === 'Escape' && onClose()}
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
        {tab === 'updates' && <UpdatesTab blurb={current.blurb} />}
        {tab === 'flags' && <FeatureFlagsTab blurb={current.blurb} />}
        {tab === 'advanced' && <AdvancedTab blurb={current.blurb} />}
      </PageBody>
    </Page>
  );
}
