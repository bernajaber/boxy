import {SettingsIcon} from '@/components/icons';

export const PROJECT_TABS = [
  {
    id: 'general',
    label: 'General',
    icon: SettingsIcon,
    blurb: "The workspace's name, and the folders Boxy can read and change.",
  },
] as const;

export type ProjectTabId = (typeof PROJECT_TABS)[number]['id'];

/** The workspace settings tabs to offer now. */
export function useProjectTabs(): (typeof PROJECT_TABS)[number][] {
  return [...PROJECT_TABS];
}
