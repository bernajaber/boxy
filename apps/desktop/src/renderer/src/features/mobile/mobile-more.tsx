import {
  BrainIcon,
  CloudIcon,
  DollarSignIcon,
  NotebookTextIcon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
} from 'lucide-react';
import {memo} from 'react';

import type {SettingsTabId} from '@/features/settings';

import {SectionHeader} from './mobile-primitives';
import {MoreRow} from './mobile-rows';

export const MobileMoreView = memo(function MobileMoreView({
  isCloudOnly,
  memoryPendingCount,
  usageTotalLabel,
  onOpenPalette,
  onOpenMemory,
  onOpenScratchpad,
  onOpenUsage,
  onOpenSettings,
}: {
  isCloudOnly: boolean;
  memoryPendingCount: number;
  usageTotalLabel?: string | null;
  onOpenPalette: () => void;
  onOpenMemory: () => void;
  onOpenScratchpad: () => void;
  onOpenUsage: () => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
}) {
  return (
    <div className="flex flex-col">
      {/* Quick Search Trigger */}
      <div className="px-4 pt-3 pb-2">
        <button
          type="button"
          onClick={onOpenPalette}
          className="flex min-h-[42px] w-full items-center gap-2.5 rounded-[10px] bg-floor px-3.5 py-2.5 text-left text-[13.5px] text-muted-ink transition-colors hover:bg-floor-hover"
        >
          <SearchIcon size={15} className="shrink-0 text-muted-soft" />
          <span className="flex-1 truncate">
            Search threads, bots, commands…
          </span>
        </button>
      </div>

      {/* Workspace tools */}
      <section className="pt-1">
        <SectionHeader label="Workspace" />
        <div className="flex flex-col">
          <MoreRow
            icon={<BrainIcon size={16} />}
            label="Memory"
            subtitle={
              memoryPendingCount > 0
                ? `${memoryPendingCount} pending to review`
                : 'Facts & preferences'
            }
            trailing={
              memoryPendingCount > 0 ? (
                <span className="rounded-full bg-floor px-2 py-0.5 text-[11px] font-semibold text-ink tabular-nums">
                  {memoryPendingCount}
                </span>
              ) : undefined
            }
            onClick={onOpenMemory}
          />
          <MoreRow
            icon={<NotebookTextIcon size={16} />}
            label="Scratchpad"
            subtitle="Shared ledgers & pads"
            onClick={onOpenScratchpad}
          />
          <MoreRow
            icon={<DollarSignIcon size={16} />}
            label="Usage & spend"
            subtitle="Tokens & cost across models"
            trailing={
              usageTotalLabel ? (
                <span className="text-[12.5px] font-medium text-muted-ink tabular-nums">
                  {usageTotalLabel}
                </span>
              ) : undefined
            }
            divider={false}
            onClick={onOpenUsage}
          />
        </div>
      </section>

      {/* Preferences */}
      <section className="pt-2">
        <SectionHeader label="Preferences" />
        <div className="flex flex-col">
          <MoreRow
            icon={<SettingsIcon size={16} />}
            label="Settings"
            subtitle="Models, providers, appearance"
            onClick={() => onOpenSettings()}
          />
          <MoreRow
            icon={<SparklesIcon size={16} />}
            label="MCP apps"
            subtitle="Connected integrations"
            onClick={() => onOpenSettings('mcp')}
          />
          {isCloudOnly && (
            <MoreRow
              icon={<CloudIcon size={16} />}
              label="Cloud & GitHub"
              subtitle="Cloud machines & repo access"
              divider={false}
              onClick={() => onOpenSettings('cloud')}
            />
          )}
        </div>
      </section>
    </div>
  );
});
