import {
  BugIcon,
  LightbulbIcon,
  type LucideIcon,
  MessageCircleIcon,
  UsersIcon,
} from 'lucide-react';

import {cn} from '@/lib/utils';

import type {FeedbackTopic} from './feedback-store';

const TABS: readonly {id: FeedbackTopic; label: string; icon: LucideIcon}[] = [
  {id: 'bug', label: 'Bug', icon: BugIcon},
  {id: 'idea', label: 'Idea', icon: LightbulbIcon},
  {id: 'interview', label: 'User interview', icon: UsersIcon},
  {id: 'other', label: 'Other', icon: MessageCircleIcon},
];

export function CategoryTabs({
  selected,
  disabled,
  onSelect,
}: {
  selected: FeedbackTopic;
  disabled?: boolean;
  onSelect: (topic: FeedbackTopic) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Feedback type"
      className="flex flex-wrap items-center gap-2"
    >
      {TABS.map(({id, label, icon: Icon}) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={id === selected}
          disabled={disabled}
          onClick={() => onSelect(id)}
          className={cn(
            'inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-3 type-small font-medium transition-[background-color,border-color,color] duration-(--duration-fast)',
            id === selected
              ? 'border-cta/40 bg-cta/10 text-cta'
              : 'border-hairline bg-surface text-muted-ink hover:border-hairline-strong hover:text-ink',
          )}
        >
          <Icon size={14} />
          {label}
        </button>
      ))}
    </div>
  );
}
