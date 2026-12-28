import {
  AppWindowIcon,
  BotIcon,
  CommandIcon,
  CpuIcon,
  FolderGit2Icon,
  GlobeIcon,
  KanbanIcon,
  KeyRoundIcon,
  LayersIcon,
  LayoutGridIcon,
  MessageSquareIcon,
  PanelRightIcon,
  PlugIcon,
  PlusIcon,
  RadioIcon,
  SearchIcon,
  TerminalIcon,
  WebhookIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
} from 'lucide-react';
import {useMemo} from 'react';

import {Tabs, TabsContent, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {
  MOD_MAP_SURFACES,
  MOD_SLOT_BY_ID,
  MOD_SLOT_ENTRIES,
  type ModMapSurfaceId,
  type ModSlotOccupancy,
} from './mod-slot-catalog';

const SLOT_BY_ID = MOD_SLOT_BY_ID;

interface KeyProps {
  activeId: string | null;
  selectedId: string | null;
  visibleIds: ReadonlySet<string>;
  occupiedCounts: ReadonlyMap<string, number>;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}

function keycapToneClass(
  isPrimary: boolean,
  isVisible: boolean,
  subtle: boolean,
  isOccupied: boolean,
): string {
  if (isPrimary) {
    return 'translate-y-[0.5px] cursor-pointer border-cta bg-cta font-semibold text-on-cta shadow-[0_1px_0_color-mix(in_srgb,var(--color-primary)_65%,#000)]';
  }

  if (!isVisible) {
    return 'cursor-pointer border-hairline-soft bg-surface/30 text-muted-ink/70';
  }

  if (subtle) {
    return isOccupied
      ? 'cursor-pointer border-dashed border-[color-mix(in_srgb,var(--color-primary)_45%,var(--color-hairline))] bg-[color-mix(in_srgb,var(--color-primary)_8%,var(--color-surface))] font-medium text-ink hover:border-[color-mix(in_srgb,var(--color-primary)_65%,var(--color-hairline))]'
      : 'cursor-pointer border-dashed border-hairline bg-surface/65 font-medium text-muted-ink hover:border-hairline-strong hover:text-ink';
  }

  return isOccupied
    ? 'cursor-pointer border-[color-mix(in_srgb,var(--color-primary)_45%,var(--color-hairline))] bg-[color-mix(in_srgb,var(--color-primary)_11%,var(--color-surface))] font-medium text-ink shadow-[0_1px_0_color-mix(in_srgb,var(--color-primary)_30%,var(--color-hairline-strong))] hover:border-[color-mix(in_srgb,var(--color-primary)_65%,var(--color-hairline))]'
    : 'cursor-pointer border-hairline bg-surface font-medium text-ink/90 shadow-[0_1px_0_var(--color-hairline-strong)] hover:border-hairline-strong hover:bg-surface-strong/70 hover:text-ink';
}

function SlotKeycap({
  slotId,
  label,
  compact = false,
  subtle = false,
  className,
  activeId,
  selectedId,
  visibleIds,
  occupiedCounts,
  onHover,
  onSelect,
}: KeyProps & {
  slotId: string;
  label?: string;
  compact?: boolean;
  subtle?: boolean;
  className?: string;
}) {
  const entry = SLOT_BY_ID.get(slotId);
  if (!entry) return null;

  const isVisible = visibleIds.has(slotId);
  const isPrimary = activeId === slotId;
  const modCount = occupiedCounts.get(slotId) ?? 0;
  const isOccupied = modCount > 0;

  return (
    <button
      type="button"
      data-slot-key={slotId}
      aria-label={entry.label}
      aria-pressed={selectedId === slotId}
      onClick={() => onSelect(slotId)}
      onMouseEnter={() => onHover(slotId)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(slotId)}
      onBlur={() => onHover(null)}
      className={cn(
        'relative inline-flex min-w-0 select-none items-center justify-center gap-1 rounded-[5px] border font-sans transition-[transform,background-color,border-color,color,box-shadow] duration-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        compact ? 'h-5 px-1.5 text-[10.5px]' : 'h-6 px-2 text-[11px]',
        keycapToneClass(isPrimary, isVisible, subtle, isOccupied),
        className,
      )}
    >
      <span className="truncate leading-none">{label ?? entry.shortLabel}</span>
      {isOccupied &&
        !subtle &&
        (modCount > 1 ? (
          <span
            aria-hidden="true"
            className={cn(
              'shrink-0 text-[9.5px] font-semibold leading-none tabular-nums',
              isPrimary ? 'text-on-cta/85' : 'text-attention-ink',
            )}
          >
            {modCount}
          </span>
        ) : (
          <span
            aria-hidden="true"
            className={cn(
              'size-1.5 shrink-0 rounded-full',
              isPrimary ? 'bg-on-cta/85' : 'bg-cta',
            )}
          />
        ))}
    </button>
  );
}

function InteractiveMockRow({
  slotId,
  icon,
  title,
  subtitle,
  rightTag,
  activeId,
  selectedId,
  visibleIds,
  occupiedCounts,
  onHover,
  onSelect,
}: KeyProps & {
  slotId: string;
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  rightTag: string;
}) {
  const entry = SLOT_BY_ID.get(slotId);
  if (!entry) return null;

  const isVisible = visibleIds.has(slotId);
  const isPrimary = activeId === slotId;
  const modCount = occupiedCounts.get(slotId) ?? 0;
  const isOccupied = modCount > 0;

  return (
    <button
      type="button"
      data-slot-key={slotId}
      aria-label={entry.label}
      aria-pressed={selectedId === slotId}
      onClick={() => onSelect(slotId)}
      onMouseEnter={() => onHover(slotId)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(slotId)}
      onBlur={() => onHover(null)}
      className={cn(
        'flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-[6px] border px-2.5 py-1.5 text-left transition-[background-color,border-color,color,box-shadow] duration-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        !isVisible &&
          !isPrimary &&
          'border-hairline-soft bg-surface/25 text-muted-ink/70',
        isVisible &&
          !isPrimary &&
          !isOccupied &&
          'border-hairline bg-surface/90 text-ink shadow-[0_1px_0_var(--color-hairline-strong)] hover:border-hairline-strong hover:bg-surface-strong/70',
        isVisible &&
          !isPrimary &&
          isOccupied &&
          'border-[color-mix(in_srgb,var(--color-primary)_45%,var(--color-hairline))] bg-[color-mix(in_srgb,var(--color-primary)_10%,var(--color-surface))] text-ink shadow-[0_1px_0_color-mix(in_srgb,var(--color-primary)_30%,var(--color-hairline-strong))] hover:border-[color-mix(in_srgb,var(--color-primary)_65%,var(--color-hairline))]',
        isPrimary &&
          'border-cta bg-cta text-on-cta shadow-[0_1px_0_color-mix(in_srgb,var(--color-primary)_65%,#000)]',
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <span
          className={cn(
            'inline-grid size-5 shrink-0 place-items-center rounded-[4px]',
            isPrimary
              ? 'bg-on-cta/15 text-on-cta'
              : 'bg-surface-soft text-muted-ink',
          )}
        >
          {icon}
        </span>
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-[11.5px] font-medium leading-tight">
            <span className="truncate">{title}</span>
            {isOccupied &&
              (modCount > 1 ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    'shrink-0 text-[10px] font-semibold leading-none tabular-nums',
                    isPrimary ? 'text-on-cta/85' : 'text-attention-ink',
                  )}
                >
                  {modCount}
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    isPrimary ? 'bg-on-cta/85' : 'bg-cta',
                  )}
                />
              ))}
          </span>
          {subtitle && (
            <span
              className={cn(
                'block truncate text-[10.5px] leading-tight',
                isPrimary ? 'text-on-cta/80' : 'text-muted-ink',
              )}
            >
              {subtitle}
            </span>
          )}
        </span>
      </span>

      <kbd
        className={cn(
          'shrink-0 rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px]',
          isPrimary
            ? 'border-on-cta/25 bg-on-cta/15 text-on-cta'
            : 'border-hairline-strong bg-surface-soft text-muted-ink',
        )}
      >
        {rightTag}
      </kbd>
    </button>
  );
}

function AppWindowCanvas(keyProps: KeyProps) {
  return (
    <div className="overflow-x-auto rounded-[7px] border border-hairline bg-surface/50">
      <div className="min-w-[640px]">
        {/* Window bar */}
        <div className="flex h-8 items-center justify-between border-b border-hairline-soft bg-surface/60 px-2.5">
          <div className="flex items-center gap-1.5">
            <span className="size-2 rounded-full border border-hairline-strong bg-floor" />
            <span className="size-2 rounded-full border border-hairline-strong bg-floor" />
            <span className="size-2 rounded-full border border-hairline-strong bg-floor" />
            <span className="ml-2 text-[10.5px] text-muted-ink/75">Boxy</span>
          </div>
          <SlotKeycap slotId="windowbar-pill" compact {...keyProps} />
        </div>

        {/* App body: Rail | Sidebar | Main Thread & Composer | Right Panel */}
        <div className="grid min-h-[244px] grid-cols-[44px_184px_1fr_174px]">
          {/* Left App Rail */}
          <div className="flex flex-col items-center gap-2 border-r border-hairline-soft bg-surface/40 px-1 py-2.5">
            <span className="inline-grid size-6 place-items-center rounded-[5px] border border-hairline-soft bg-surface/30 text-muted-ink">
              <MessageSquareIcon className="size-3" />
            </span>
            <span className="inline-grid size-6 place-items-center rounded-[5px] border border-hairline-soft bg-surface/30 text-muted-ink">
              <LayoutGridIcon className="size-3" />
            </span>
            <span className="inline-grid size-6 place-items-center rounded-[5px] border border-hairline-soft bg-surface/30 text-muted-ink">
              <BotIcon className="size-3" />
            </span>
            <SlotKeycap
              slotId="rail-page"
              label="+"
              className="size-6 px-0 text-[12px]"
              {...keyProps}
            />
          </div>

          {/* Sidebar */}
          <div className="flex flex-col gap-1.5 border-r border-hairline-soft bg-surface/20 p-2.5">
            <div className="flex items-center justify-between gap-1 px-0.5">
              <span className="truncate text-[10.5px] font-medium text-muted-ink">
                Workspace
              </span>
              <SlotKeycap slotId="workspace-menu" compact {...keyProps} />
            </div>

            <div className="flex items-center justify-between gap-1 rounded-[5px] border border-hairline-soft bg-surface/45 px-2 py-1.5">
              <span className="truncate text-[10.5px] text-ink/80">
                Fix auth flow
              </span>
              <SlotKeycap slotId="thread-badge" compact {...keyProps} />
            </div>

            <div className="flex items-center justify-between gap-1 rounded-[5px] border border-hairline-soft bg-surface/45 px-2 py-1.5">
              <span className="truncate text-[10.5px] text-muted-ink">
                Right-click row
              </span>
              <SlotKeycap slotId="thread-menu" compact {...keyProps} />
            </div>

            <div className="flex-1" />

            <div className="border-t border-hairline-soft pt-2">
              <SlotKeycap
                slotId="sidebar-pill"
                compact
                className="w-full"
                {...keyProps}
              />
            </div>
          </div>

          {/* Main thread + tab bar + composer */}
          <div className="flex min-w-0 flex-col border-r border-hairline-soft">
            <div className="flex items-center gap-1.5 border-b border-hairline-soft bg-surface/30 px-2.5 py-1.5">
              <span className="rounded-[4px] bg-surface/75 px-1.5 py-0.5 text-[10px] font-medium text-ink/80">
                Chat
              </span>
              <SlotKeycap slotId="artifact-tab" compact {...keyProps} />
              <SlotKeycap slotId="browser-tab" compact {...keyProps} />
              <span className="ml-auto inline-flex items-center gap-1 text-[10px] text-muted-ink/70">
                <GlobeIcon className="size-2.5" />
                localhost
              </span>
            </div>

            <div className="flex flex-1 flex-col justify-end gap-2 p-3">
              <div className="mb-auto flex items-start justify-between gap-2 pt-1">
                <div className="flex flex-1 flex-col gap-2">
                  <div className="h-2 w-2/3 rounded-full bg-hairline-soft" />
                  <div className="h-2 w-4/5 rounded-full bg-hairline-soft" />
                  <div className="h-2 w-1/2 rounded-full bg-hairline-soft" />
                </div>
                <SlotKeycap
                  slotId="ui-prompts"
                  label="Prompt / Toast"
                  compact
                  subtle
                  {...keyProps}
                />
              </div>

              <SlotKeycap
                slotId="composer-banner"
                compact
                className="w-full"
                {...keyProps}
              />

              <div className="flex flex-col gap-2.5 rounded-[6px] border border-hairline bg-surface/55 p-2.5">
                <span className="text-[11px] text-muted-ink/80">Ask Boxy…</span>
                <div className="flex items-center justify-between gap-1">
                  <SlotKeycap slotId="composer-pill" compact {...keyProps} />
                  <span className="text-[10.5px] text-muted-ink">↵</span>
                </div>
              </div>
            </div>
          </div>

          {/* Right panel (also dockable bottom or scoped to rail page) */}
          <div className="flex flex-col bg-surface/35">
            <div className="flex items-center gap-1 border-b border-hairline-soft px-2.5 py-1.5">
              <span className="inline-flex items-center gap-1 text-[10.5px] text-muted-ink">
                <FolderGit2Icon className="size-3" />
                Git
              </span>
              <SlotKeycap
                slotId="panel-tab"
                compact
                className="ml-auto"
                {...keyProps}
              />
            </div>
            <div className="flex flex-1 flex-col gap-2 p-2.5">
              <div className="flex items-center justify-between gap-1 rounded-[5px] border border-hairline-soft bg-surface/50 px-2 py-1.5">
                <span className="text-[10px] text-muted-ink">Commit</span>
                <SlotKeycap slotId="sc-menu" compact {...keyProps} />
              </div>
              <div className="flex flex-1 flex-col items-center justify-center gap-1 rounded-[5px] border border-dashed border-hairline-soft px-2 text-center text-[10.5px] text-muted-ink/80">
                <span>ViewSpec, UI kit or HTML</span>
                <span className="text-[9.5px] text-muted-ink/60">
                  Dock right, bottom, or rail page
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function CommandPaletteCanvas(keyProps: KeyProps) {
  return (
    <div className="flex min-h-[276px] items-center justify-center rounded-[7px] border border-hairline bg-surface/25 p-3">
      <div className="w-full max-w-[520px] overflow-hidden rounded-[9px] border border-hairline-strong bg-surface shadow-lg">
        <div className="flex items-center gap-2 border-b border-hairline-soft px-3 py-2">
          <SearchIcon className="size-3.5 text-muted-ink" />
          <span className="flex-1 text-[11.5px] text-muted-ink/80">
            Search commands, threads, workspaces…
          </span>
          <kbd className="rounded-[4px] border border-hairline bg-surface-soft px-1.5 py-0.5 font-mono text-[9.5px] text-muted-ink">
            ESC
          </kbd>
        </div>

        <div className="border-b border-hairline-soft px-2.5 py-1.5">
          <div className="flex items-center justify-between rounded-[5px] px-2 py-0.5 text-[11px] text-muted-ink/75">
            <span className="inline-flex items-center gap-2">
              <MessageSquareIcon className="size-3" />
              New thread
            </span>
            <span className="font-mono text-[10px] text-muted-ink/60">
              {shortcutHint('new-thread')}
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-1.5 bg-floor/40 px-2.5 py-2">
          <div className="flex items-center justify-between px-1.5">
            <span className="text-[10px] font-medium uppercase tracking-wider text-muted-ink">
              Mods
            </span>
            <span className="text-[10px] text-muted-ink/75">
              3 ways mods appear here
            </span>
          </div>

          <InteractiveMockRow
            slotId="command"
            icon={<ZapIcon className="size-3" />}
            title="Custom mod command"
            subtitle="Actions registered by any mod"
            rightTag="Command"
            {...keyProps}
          />
          <InteractiveMockRow
            slotId="panel-tab"
            icon={<PanelRightIcon className="size-3" />}
            title="Open mod panel"
            subtitle="Auto-added for every dockable panel"
            rightTag="Panel"
            {...keyProps}
          />
          <InteractiveMockRow
            slotId="rail-page"
            icon={<AppWindowIcon className="size-3" />}
            title="Open rail page"
            subtitle="Full page with optional sidebar & embedded thread"
            rightTag="Rail page"
            {...keyProps}
          />
        </div>
      </div>
    </div>
  );
}

function BoardAndArtifactCanvas(keyProps: KeyProps) {
  return (
    <div className="grid min-h-[276px] grid-cols-2 gap-3 max-md:grid-cols-1">
      {/* Left: Workspace Board mockup */}
      <div className="flex flex-col overflow-hidden rounded-[7px] border border-hairline bg-surface/45">
        <div className="flex items-center justify-between border-b border-hairline-soft bg-surface/60 px-3 py-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink">
            <KanbanIcon className="size-3.5 text-muted-ink" />
            Workspace Board
          </span>
          <span className="text-[10px] text-muted-ink">Thread cards</span>
        </div>

        <div className="grid flex-1 grid-cols-2 gap-2 p-2.5">
          <div className="flex flex-col gap-2 rounded-[6px] border border-hairline-soft bg-floor/50 p-2">
            <span className="text-[10px] font-medium text-muted-ink">
              In progress
            </span>
            <div className="flex flex-col gap-1.5 rounded-[5px] border border-hairline bg-surface/80 p-2">
              <span className="text-[11px] font-medium text-ink/90">
                Fix auth flow
              </span>
              <span className="text-[10px] text-muted-ink">feat/auth-fix</span>
              <div className="pt-0.5">
                <SlotKeycap
                  slotId="thread-badge"
                  label="PR #418 ✓"
                  compact
                  {...keyProps}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1 rounded-[5px] border border-hairline-soft bg-surface/40 p-2 opacity-70">
              <span className="text-[10.5px] text-muted-ink">Update docs</span>
              <span className="h-1.5 w-1/2 rounded-full bg-hairline-soft" />
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-[6px] border border-hairline-soft bg-floor/50 p-2">
            <span className="text-[10px] font-medium text-muted-ink">
              Review
            </span>
            <div className="flex flex-col gap-1.5 rounded-[5px] border border-hairline bg-surface/80 p-2">
              <span className="text-[11px] font-medium text-ink/90">
                Mod slot map
              </span>
              <span className="text-[10px] text-muted-ink">feat/slot-map</span>
              <div className="pt-0.5">
                <SlotKeycap
                  slotId="thread-badge"
                  label="2 checks"
                  compact
                  subtle
                  {...keyProps}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Right: New artefact (Cmd+T) mockup */}
      <div className="flex flex-col overflow-hidden rounded-[7px] border border-hairline bg-surface/45">
        <div className="flex items-center justify-between border-b border-hairline-soft bg-surface/60 px-3 py-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink">
            <PlusIcon className="size-3.5 text-muted-ink" />
            New artefact
          </span>
          <kbd className="rounded-[4px] border border-hairline bg-surface-soft px-1.5 py-0.5 font-mono text-[9.5px] text-muted-ink">
            {shortcutHint('new-tab')}
          </kbd>
        </div>

        <div className="flex flex-1 flex-col gap-2 p-2.5">
          <div>
            <div className="mb-1 text-[10px] font-medium text-muted-ink/75">
              Built-in
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <div className="flex items-center justify-between rounded-[5px] border border-hairline-soft bg-surface/35 px-2 py-1 text-[10.5px] text-muted-ink">
                <span className="inline-flex items-center gap-1.5">
                  <TerminalIcon className="size-3" />
                  Terminal
                </span>
              </div>
              <div className="flex items-center justify-between rounded-[5px] border border-hairline-soft bg-surface/35 px-2 py-1 text-[10.5px] text-muted-ink">
                <span className="inline-flex items-center gap-1.5">
                  <GlobeIcon className="size-3" />
                  Browser
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-medium text-ink/85">
                From mods
              </span>
              <span className="text-[10px] text-muted-ink/75">
                Auto-listed here
              </span>
            </div>
            <InteractiveMockRow
              slotId="artifact-tab"
              icon={<LayersIcon className="size-3" />}
              title="Thread artefact tab"
              subtitle="Opens in center tab strip & splits with chat"
              rightTag="Artefact"
              {...keyProps}
            />
            <InteractiveMockRow
              slotId="panel-tab"
              icon={<PanelRightIcon className="size-3" />}
              title="Dockable mod panel"
              subtitle="Opens as a right or bottom panel tab"
              rightTag="Panel"
              {...keyProps}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function BotsOverviewCanvas(keyProps: KeyProps) {
  return (
    <div className="flex min-h-[276px] flex-col overflow-hidden rounded-[7px] border border-hairline bg-surface/45">
      <div className="flex items-center justify-between bg-surface/60 px-3.5 pt-2.5 pb-1.5">
        <div className="flex items-center gap-2">
          <BotIcon className="size-4 text-muted-ink" />
          <span className="text-[12px] font-medium text-ink">Bots</span>
        </div>
        <span className="inline-flex items-center gap-1 rounded-[5px] border border-hairline bg-surface-soft px-2 py-0.5 text-[10px] text-muted-ink">
          <PlusIcon className="size-2.5" />
          New bot
        </span>
      </div>

      <div className="flex items-center gap-2 border-b border-hairline-soft bg-surface/40 px-3.5 py-1.5">
        <SlotKeycap
          slotId="bots-pill"
          label="Bots pill"
          compact
          {...keyProps}
        />
      </div>

      <div className="grid flex-1 grid-cols-[1fr_1.2fr] gap-3 p-3.5 max-md:grid-cols-1">
        <div className="flex flex-col gap-2">
          <div className="rounded-[6px] border border-hairline bg-surface/75 p-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-ink">
                Release bot
              </span>
              <span className="rounded-full bg-surface-soft px-1.5 py-0.5 text-[9.5px] text-muted-ink">
                Every morning · 09:00
              </span>
            </div>
            <p className="mt-1 text-[10.5px] text-muted-ink">
              Checks deploy readiness and posts a digest.
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-hairline-soft pt-2">
              <span className="text-[10px] text-muted-ink">System prompt:</span>
              <SlotKeycap
                slotId="bot-hooks"
                label="Prompt extension"
                compact
                {...keyProps}
              />
            </div>
          </div>

          <div className="rounded-[6px] border border-hairline-soft bg-surface/40 p-2.5 opacity-80">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-muted-ink">
                Triage bot
              </span>
              <span className="text-[9.5px] text-muted-ink/70">Trigger</span>
            </div>
            <p className="mt-1 text-[10px] text-muted-ink/80">
              Watches incoming issues and labels priority.
            </p>
          </div>
        </div>

        <div className="flex flex-col justify-center gap-1.5 rounded-[6px] border border-dashed border-hairline bg-floor/45 p-2.5">
          <span className="px-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-ink">
            How mods connect to Bots
          </span>
          <InteractiveMockRow
            slotId="bot-hooks"
            icon={<BotIcon className="size-3" />}
            title="Watch runs & teach bots"
            subtitle="onBotEvent + extendBotPrompt"
            rightTag="bots.*"
            {...keyProps}
          />
          <InteractiveMockRow
            slotId="agent-tools"
            icon={<WrenchIcon className="size-3" />}
            title="Mod agent tools"
            subtitle="Direct mod:<id> tools for threads & bots"
            rightTag="agent.tools"
            {...keyProps}
          />
          <InteractiveMockRow
            slotId="rpc-events"
            icon={<RadioIcon className="size-3" />}
            title="Callable via werk_mods RPC"
            subtitle="Bots invoke your mod’s backend methods"
            rightTag="rpc.handle"
            {...keyProps}
          />
        </div>
      </div>
    </div>
  );
}

function HostRuntimeCanvas(keyProps: KeyProps) {
  return (
    <div className="grid min-h-[276px] grid-cols-2 gap-3 rounded-[7px] border border-hairline bg-surface/30 p-3 max-md:grid-cols-1">
      {/* Left column: Threads, agents & bots */}
      <div className="flex flex-col gap-1.5 rounded-[6px] border border-hairline-soft bg-floor/55 p-2.5">
        <div className="flex items-center justify-between px-1 pb-0.5">
          <span className="inline-flex items-center gap-1.5 text-[10.5px] font-medium text-ink/90">
            <WebhookIcon className="size-3 text-muted-ink" />
            Threads, agents &amp; bots
          </span>
          <span className="text-[10px] text-muted-ink">host.ts</span>
        </div>

        <InteractiveMockRow
          slotId="thread-hooks"
          icon={<ZapIcon className="size-3" />}
          title="Thread hooks & prompt context"
          subtitle="React to events, turns & inject context"
          rightTag="onTurnFinished"
          {...keyProps}
        />
        <InteractiveMockRow
          slotId="thread-actions"
          icon={<MessageSquareIcon className="size-3" />}
          title="Threads, drafts & approvals"
          subtitle="Create threads, draft, deliver, approve & files"
          rightTag="threads.*"
          {...keyProps}
        />
        <InteractiveMockRow
          slotId="agent-tools"
          icon={<WrenchIcon className="size-3" />}
          title="Mod agent tools"
          subtitle="Expose mod:<id> tools to threads & bots"
          rightTag="agent.tools"
          {...keyProps}
        />
        <InteractiveMockRow
          slotId="bot-hooks"
          icon={<BotIcon className="size-3" />}
          title="Bot events & prompt extension"
          subtitle="Listen to bots & extend their instructions"
          rightTag="bots.*"
          {...keyProps}
        />
      </div>

      {/* Right column: MCP, bridge & state */}
      <div className="flex flex-col gap-1.5 rounded-[6px] border border-hairline-soft bg-floor/55 p-2.5">
        <div className="flex items-center justify-between px-1 pb-0.5">
          <span className="inline-flex items-center gap-1.5 text-[10.5px] font-medium text-ink/90">
            <CpuIcon className="size-3 text-muted-ink" />
            MCP, bridge &amp; state
          </span>
          <span className="text-[10px] text-muted-ink">Node worker</span>
        </div>

        <InteractiveMockRow
          slotId="mcp-access"
          icon={<PlugIcon className="size-3" />}
          title="Connected MCP & portable slots"
          subtitle="Read MCP apps, approved writes & mcpSlots"
          rightTag="mcp.*"
          {...keyProps}
        />
        <InteractiveMockRow
          slotId="rpc-events"
          icon={<RadioIcon className="size-3" />}
          title="RPC & live push events"
          subtitle="Typed methods for UI/bots + push updates"
          rightTag="rpc · emit"
          {...keyProps}
        />
        <InteractiveMockRow
          slotId="workspace-read"
          icon={<FolderGit2Icon className="size-3" />}
          title="Workspace read"
          subtitle="Inspect workspaces, paths & git context"
          rightTag="workspace.read"
          {...keyProps}
        />
        <InteractiveMockRow
          slotId="storage-secrets"
          icon={<KeyRoundIcon className="size-3" />}
          title="Settings, storage, secrets & network"
          subtitle="Declarative settings, disk state, keys & HTTP"
          rightTag="settings · secrets"
          {...keyProps}
        />
      </div>
    </div>
  );
}

const SURFACE_ICONS: Record<ModMapSurfaceId, React.ReactNode> = {
  window: <AppWindowIcon className="size-3" />,
  palette: <CommandIcon className="size-3" />,
  board: <KanbanIcon className="size-3" />,
  bots: <BotIcon className="size-3" />,
  runtime: <CpuIcon className="size-3" />,
};

function tabCountTone(selected: boolean): string {
  return selected ? 'bg-surface-soft text-ink' : 'text-muted-ink/75';
}

export function ModSlotMap({
  surface,
  onSurfaceChange,
  activeSlotId,
  selectedSlotId,
  visibleSlotIds,
  occupancy,
  hint,
  onHoverSlot,
  onSelectSlot,
  onClearSlot,
}: {
  surface: ModMapSurfaceId;
  onSurfaceChange: (surface: ModMapSurfaceId) => void;
  activeSlotId: string | null;
  selectedSlotId: string | null;
  visibleSlotIds: ReadonlySet<string>;
  occupancy: ModSlotOccupancy;
  hint: string;
  onHoverSlot: (id: string | null) => void;
  onSelectSlot: (id: string) => void;
  onClearSlot: () => void;
}): React.ReactElement {
  const surfaceCounts = useMemo(() => {
    const counts: Record<ModMapSurfaceId, number> = {
      window: 0,
      palette: 0,
      board: 0,
      bots: 0,
      runtime: 0,
    };

    for (const s of MOD_SLOT_ENTRIES) {
      for (const v of s.views) counts[v]++;
    }

    return counts;
  }, []);

  const activeSlot = activeSlotId
    ? (MOD_SLOT_BY_ID.get(activeSlotId) ?? null)
    : null;

  const activeMods = activeSlot
    ? (occupancy.bySlot.get(activeSlot.id) ?? [])
    : [];

  const uiCount = useMemo(
    () => MOD_SLOT_ENTRIES.filter(s => s.kind === 'ui').length,
    [],
  );

  const runtimeCount = MOD_SLOT_ENTRIES.length - uiCount;
  const inUseCount = occupancy.counts.size;

  const keyProps: KeyProps = {
    activeId: activeSlotId,
    selectedId: selectedSlotId,
    visibleIds: visibleSlotIds,
    occupiedCounts: occupancy.counts,
    onHover: onHoverSlot,
    onSelect: onSelectSlot,
  };

  return (
    <section
      className="flex flex-col rounded-(--radius-card) border border-hairline bg-floor/70 p-3"
      aria-label="Interactive mod surface map"
    >
      <Tabs
        value={surface}
        onValueChange={v => onSurfaceChange(v as ModMapSurfaceId)}
        className="gap-0"
      >
        <TabsList
          aria-label="App surface"
          className="mb-3 flex w-full flex-wrap items-center gap-1 rounded-[7px] border border-hairline-soft bg-surface/40 p-1 group-data-horizontal/tabs:h-auto"
        >
          {MOD_MAP_SURFACES.map(tab => {
            const selected = surface === tab.id;

            return (
              <TabsTrigger
                key={tab.id}
                value={tab.id}
                className={cn(
                  'h-auto flex-1 cursor-pointer gap-1.5 rounded-[5px] border-0 px-2.5 py-1.5 text-[11.5px] font-normal whitespace-nowrap transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
                  selected
                    ? 'bg-selected font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.18)] ring-1 ring-hairline data-active:bg-selected data-active:text-ink'
                    : 'bg-transparent text-muted-ink hover:bg-floor-hover hover:text-ink',
                )}
              >
                {SURFACE_ICONS[tab.id]}
                <span>{tab.label}</span>
                <span
                  className={cn(
                    'rounded-full px-1.5 text-[10px] tabular-nums',
                    tabCountTone(selected),
                  )}
                >
                  {surfaceCounts[tab.id]}
                </span>
              </TabsTrigger>
            );
          })}
        </TabsList>

        <div className="flex min-h-[276px] flex-col justify-center">
          <TabsContent value="window">
            <AppWindowCanvas {...keyProps} />
          </TabsContent>
          <TabsContent value="palette">
            <CommandPaletteCanvas {...keyProps} />
          </TabsContent>
          <TabsContent value="board">
            <BoardAndArtifactCanvas {...keyProps} />
          </TabsContent>
          <TabsContent value="bots">
            <BotsOverviewCanvas {...keyProps} />
          </TabsContent>
          <TabsContent value="runtime">
            <HostRuntimeCanvas {...keyProps} />
          </TabsContent>
        </div>
      </Tabs>

      <div
        aria-live="polite"
        className="mt-2.5 flex h-7 items-center justify-between gap-3 border-t border-hairline-soft pt-2 type-caption text-muted-ink"
      >
        <div className="flex min-w-0 items-center gap-2 overflow-hidden">
          {activeSlot ? (
            <>
              <span className="truncate font-medium text-ink">
                {activeSlot.label}
              </span>
              <span className="hidden truncate text-muted-ink sm:inline">
                —{' '}
                {activeMods.length > 0
                  ? `Used by ${activeMods.map(m => m.name).join(', ')}`
                  : activeSlot.meta}
              </span>
            </>
          ) : (
            <span className="truncate">{hint}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {selectedSlotId ? (
            <button
              type="button"
              onClick={onClearSlot}
              className="inline-flex cursor-pointer items-center gap-1 rounded-(--radius-xs) px-1.5 py-0.5 text-[11.5px] font-medium text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            >
              <XIcon size={12} />
              Clear
            </button>
          ) : (
            <span className="tabular-nums">
              {uiCount} UI slots · {runtimeCount} runtime APIs ·{' '}
              {inUseCount === 0 ? '0 slots in use' : `${inUseCount} in use`}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
