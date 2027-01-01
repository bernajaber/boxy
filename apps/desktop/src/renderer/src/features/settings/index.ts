import {deferred} from '@/lib/deferred';

export {NETWORK_OPTIONS, POLICIES} from './policies';
export {SettingsProposalCard} from './settings-proposal-card';
export {SettingsSearchInput} from './settings-search-input';
export {
  SETTINGS_TABS,
  type SettingsTabId,
  useSettingsTabs,
} from './settings-tabs';
export {
  type SettingsSearchState,
  useSettingsSearch,
} from './use-settings-search';
export {useSettings} from './use-settings';

export const SettingsPage = deferred(() =>
  import('./settings-page').then(m => m.SettingsPage),
);
