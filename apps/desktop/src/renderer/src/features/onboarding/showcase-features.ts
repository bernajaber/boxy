import {
  BlocksIcon,
  BrainIcon,
  CalendarClockIcon,
  LayersIcon,
  PlugIcon,
  SparklesIcon,
} from 'lucide-react';

export type FeatureId =
  | 'bots-team'
  | 'memory'
  | 'mods'
  | 'apps'
  | 'prototypes'
  | 'browser';

export interface ShowcaseFeature {
  id: FeatureId;
  shortLabel: string;
  title: string;
  subtitle: string;
  icon: typeof PlugIcon;
}

export const SHOWCASE_FEATURES: ShowcaseFeature[] = [
  {
    id: 'bots-team',
    shortLabel: 'Threads & bots',
    title: 'Threads for deep work, bots that team up and trigger',
    subtitle:
      'Run multi-step threads with your apps and schedules, let bots hand off tasks to each other, and wake bots automatically on triggers.',
    icon: CalendarClockIcon,
  },
  {
    id: 'memory',
    shortLabel: 'Long-term memory',
    title: 'Remembers how you work across every thread',
    subtitle:
      'Boxy learns your preferences, workspace facts, and tool conventions, and always lets you edit or forget anything.',
    icon: BrainIcon,
  },
  {
    id: 'mods',
    shortLabel: 'Mods',
    title: 'Extend Boxy with mods built to order',
    subtitle:
      'Ask Boxy to build custom sidebar panels, status pills, shortcuts, or bridges right into your workspace - toggle or tweak them anytime.',
    icon: BlocksIcon,
  },
  {
    id: 'apps',
    shortLabel: 'Connected apps',
    title: 'Work across all your tools in one thread',
    subtitle:
      'Connect Gmail, Calendar, Drive, Linear, Notion, and more, then pull them into any thread or bot with @.',
    icon: PlugIcon,
  },
  {
    id: 'prototypes',
    shortLabel: 'Build & learn visually',
    title: 'Prototypes, diagrams, and rich views right in chat',
    subtitle:
      'Compare interactive UI variants, map systems with live Mermaid diagrams, or render data as native cards instead of walls of text.',
    icon: SparklesIcon,
  },
  {
    id: 'browser',
    shortLabel: 'Built-in artifacts',
    title: 'Browser, terminal, and code review built right in',
    subtitle:
      'Browse with persistent sign-ins, run commands in a live terminal, and review diffs or annotate lines directly so Boxy knows what to change.',
    icon: LayersIcon,
  },
];
