import type {
  ModGroup,
  ModImportPreview,
  ModImportPreviewItem,
  ModPermission,
  ModView,
} from '@n8n-werk/protocol/host-api/mods';
import {
  ActivityIcon,
  AlertCircleIcon,
  ArrowLeftIcon,
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  GlobeIcon,
  KeyRoundIcon,
  LayoutGridIcon,
  type LucideIcon,
  MessageSquareIcon,
  PaperclipIcon,
  PenLineIcon,
  PlugIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  SparklesIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
} from 'lucide-react';
import {useMemo, useState} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {cn} from '@/lib/utils';

import {ModCodeViewer} from './mod-code-viewer';

const PERMISSION_META: Record<
  ModPermission,
  {icon: LucideIcon; title: string; detail: string; shortLabel: string}
> = {
  'threads.events': {
    icon: ActivityIcon,
    title: 'Thread activity',
    detail: 'Watch when threads start, finish, or update',
    shortLabel: 'watch thread activity',
  },
  'threads.deliver': {
    icon: SendIcon,
    title: 'Bot messages',
    detail: 'Send messages into bot threads',
    shortLabel: 'send messages into bot threads',
  },
  'threads.draft': {
    icon: PenLineIcon,
    title: 'Draft threads',
    detail: 'Open a new thread with a prefilled prompt',
    shortLabel: 'open draft threads',
  },
  'threads.create': {
    icon: MessageSquareIcon,
    title: 'Embedded threads',
    detail: 'Create and embed native Boxy threads owned by this mod',
    shortLabel: 'create mod threads',
  },
  'threads.prompt': {
    icon: SparklesIcon,
    title: 'Thread context',
    detail: 'Add dynamic context to threads',
    shortLabel: 'add context to threads',
  },
  'threads.approvals': {
    icon: CheckCircle2Icon,
    title: 'Approval prompts',
    detail: 'Respond to approval requests',
    shortLabel: 'answer approval prompts',
  },
  'threads.attachments': {
    icon: PaperclipIcon,
    title: 'Attachments',
    detail: 'Save and read thread attachments',
    shortLabel: 'save and read attachments',
  },
  'agent.tools': {
    icon: WrenchIcon,
    title: 'Agent tools',
    detail: 'Register tools that agents can call in threads and bots',
    shortLabel: 'register agent tools',
  },
  'bots.read': {
    icon: BotIcon,
    title: 'Bots',
    detail: 'See your bots and their configuration',
    shortLabel: 'see your bots',
  },
  'bots.events': {
    icon: ZapIcon,
    title: 'Bot activity',
    detail: 'React when bots change',
    shortLabel: 'react to bot changes',
  },
  'bots.prompt': {
    icon: MessageSquareIcon,
    title: 'Bot instructions',
    detail: 'Add instructions to bots',
    shortLabel: 'add instructions to bots',
  },
  'bots.triggers': {
    icon: ZapIcon,
    title: 'Bot triggers',
    detail: 'Emit custom events that bots can subscribe to',
    shortLabel: 'trigger bot automations',
  },
  'ui.slots': {
    icon: LayoutGridIcon,
    title: 'App interface',
    detail: 'Add panels, pages, badges, and commands to Boxy',
    shortLabel: 'add UI panels and commands',
  },
  'browser.open': {
    icon: ExternalLinkIcon,
    title: 'Boxy browser',
    detail: 'Open local URLs in your signed-in browser',
    shortLabel: 'open local URLs in the browser',
  },
  'workspace.read': {
    icon: FolderOpenIcon,
    title: 'Workspace & threads',
    detail: 'Read workspace, branch, and thread metadata',
    shortLabel: 'read workspace metadata',
  },
  'mcp.read': {
    icon: PlugIcon,
    title: 'Connected apps',
    detail: 'Read data from connected MCP apps',
    shortLabel: 'read connected MCP apps',
  },
  'mcp.write': {
    icon: PlugIcon,
    title: 'Connected app actions',
    detail: 'Run write actions on connected MCP apps with your approval',
    shortLabel: 'run approved MCP actions',
  },
  'tasks.read': {
    icon: CheckCircle2Icon,
    title: 'Read tasks',
    detail: 'Read your tasks across connected sources',
    shortLabel: 'read tasks',
  },
  'tasks.write': {
    icon: PenLineIcon,
    title: 'Create and update tasks',
    detail: 'Create, update, and link tasks to threads',
    shortLabel: 'create and update tasks',
  },
  network: {
    icon: GlobeIcon,
    title: 'Internet access',
    detail: 'Make requests to external services',
    shortLabel: 'connect to the internet',
  },
};

/** Calm, neutral checkbox matching Boxy's onboarding picker (no bright accent). */
function NeutralCheck({
  checked,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  ariaLabel: string;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={e => {
        e.stopPropagation();
        onChange();
      }}
      className={cn(
        'flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-[5px] border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        checked
          ? 'border-ink bg-ink text-canvas'
          : 'border-hairline bg-transparent hover:border-muted-ink',
      )}
    >
      {checked && <CheckIcon className="size-3 stroke-[2.75]" />}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/*                               Export Dialog                                */
/* -------------------------------------------------------------------------- */

export function ExportModsDialog({
  open,
  onOpenChange,
  mods,
  groups,
  initialSelectedIds,
  onExport,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mods: readonly ModView[];
  groups: readonly ModGroup[];
  initialSelectedIds?: readonly string[];
  onExport: (
    modIds: string[],
    includeSettings: boolean,
  ) => Promise<
    {ok: true; count: number; cancelled: boolean} | {ok: false; error: string}
  >;
}) {
  const personalMods = useMemo(
    () => mods.filter(m => m.scope === 'user' && m.status !== 'error'),
    [mods],
  );

  const groupNameById = useMemo(
    () => new Map(groups.map(g => [g.id, g.name])),
    [groups],
  );

  const groupedMods = useMemo(() => {
    const map = new Map<string, ModView[]>();

    for (const m of personalMods) {
      const label = groupNameById.get(m.groupId) ?? 'General';
      const list = map.get(label) ?? [];
      list.push(m);
      map.set(label, list);
    }

    return [...map.entries()];
  }, [personalMods, groupNameById]);

  const useRail = personalMods.length > 10 && groupedMods.length > 1;

  const [activeGroup, setActiveGroup] = useState<string>(
    () => groupedMods[0]?.[0] ?? '',
  );

  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(initialSelectedIds ?? []),
  );

  const [includeSettings, setIncludeSettings] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentGroup = groupedMods.some(([g]) => g === activeGroup)
    ? activeGroup
    : (groupedMods[0]?.[0] ?? '');

  const visibleMods = useMemo(() => {
    const q = query.trim().toLowerCase();

    if (q) {
      return personalMods.filter(m => {
        const groupLabel = groupNameById.get(m.groupId) ?? 'General';

        return (
          m.name.toLowerCase().includes(q) ||
          m.description.toLowerCase().includes(q) ||
          groupLabel.toLowerCase().includes(q)
        );
      });
    }

    if (!useRail) return personalMods;

    return groupedMods.find(([g]) => g === currentGroup)?.[1] ?? [];
  }, [personalMods, groupedMods, groupNameById, currentGroup, query, useRail]);

  const selectedMods = personalMods.filter(m => selected.has(m.id));
  const hasSettings = selectedMods.some(m => m.settings.some(s => s.isSet));

  const toggle = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);

      return next;
    });
  };

  const allVisiblePicked =
    visibleMods.length > 0 && visibleMods.every(m => selected.has(m.id));

  const toggleVisible = () => {
    setSelected(prev => {
      const next = new Set(prev);

      if (allVisiblePicked) {
        for (const m of visibleMods) next.delete(m.id);
      } else {
        for (const m of visibleMods) next.add(m.id);
      }

      return next;
    });
  };

  const handleExport = async () => {
    if (selectedMods.length === 0 || busy) return;
    setBusy(true);
    setError(null);

    try {
      const res = await onExport(
        selectedMods.map(m => m.id),
        includeSettings && hasSettings,
      );

      if (!res.ok) {
        setError(res.error);

        return;
      }

      if (!res.cancelled) {
        onOpenChange(false);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0',
          useRail
            ? 'h-[560px] sm:max-w-[760px]'
            : 'max-h-[80vh] sm:max-w-[520px]',
        )}
      >
        <div className="px-6 pt-5 pb-4">
          <DialogHeader className="gap-1">
            <DialogTitle className="text-[16px] font-semibold">
              Export mods
            </DialogTitle>
            <DialogDescription className="type-small text-muted-soft/65">
              Pick the ones to save as one file. Saved keys are never included.
            </DialogDescription>
          </DialogHeader>
        </div>

        {error && (
          <div className="mx-6 mb-3 flex items-center gap-2 rounded-lg border border-error-ink/25 bg-error-soft px-3 py-2 text-[12.5px] text-error-ink">
            <AlertCircleIcon className="size-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="flex min-h-0 flex-1 border-t border-hairline-soft">
          {useRail && (
            <div className="flex w-[196px] shrink-0 flex-col border-r border-hairline-soft px-3 py-3">
              <div className="mb-3 flex items-center gap-2 rounded-md border border-hairline-soft bg-surface-card px-2.5 py-1.5 transition-colors focus-within:border-hairline-strong">
                <SearchIcon className="size-3.5 shrink-0 text-muted-soft" />
                <input
                  dir="auto"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="Search"
                  className="w-full bg-transparent text-[12.5px] text-ink placeholder:text-muted-soft focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    className="cursor-pointer text-muted-soft hover:text-ink"
                    aria-label="Clear search"
                  >
                    <XIcon className="size-3" />
                  </button>
                )}
              </div>

              <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto">
                {groupedMods.map(([name, list]) => {
                  const pickedCount = list.filter(m =>
                    selected.has(m.id),
                  ).length;

                  const active = !query.trim() && currentGroup === name;

                  return (
                    <button
                      key={name}
                      type="button"
                      onClick={() => {
                        setQuery('');
                        setActiveGroup(name);
                      }}
                      className={cn(
                        'flex cursor-pointer items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors',
                        active
                          ? 'bg-selected font-medium text-on-selected'
                          : 'text-muted-soft/75 hover:bg-floor-hover hover:text-ink',
                      )}
                    >
                      <span className="truncate">{name}</span>
                      {pickedCount > 0 && (
                        <span className="text-[12px] font-medium text-ink/80 tabular-nums">
                          {pickedCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </div>
          )}

          <div className="flex min-w-0 flex-1 flex-col">
            {useRail && (
              <div className="flex items-center justify-between px-6 pt-3.5 pb-2">
                <span className="text-[13px] font-medium text-ink">
                  {query.trim()
                    ? `Matches for “${query.trim()}”`
                    : currentGroup}
                </span>
                {visibleMods.length > 0 && (
                  <button
                    type="button"
                    onClick={toggleVisible}
                    className="cursor-pointer text-[12px] text-muted-soft transition-colors hover:text-ink"
                  >
                    {allVisiblePicked ? 'Clear group' : 'Pick all'}
                  </button>
                )}
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-1.5">
              {visibleMods.map(mod => {
                const isPicked = selected.has(mod.id);

                return (
                  <div
                    key={mod.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => toggle(mod.id)}
                    onKeyDown={e => {
                      if (e.target !== e.currentTarget) return;

                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggle(mod.id);
                      }
                    }}
                    className="group flex cursor-pointer items-center gap-4 rounded-lg px-3 py-2.5 transition-colors hover:bg-floor-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-ink">
                        {mod.name}
                      </div>
                      <div className="truncate text-[12.5px] text-muted-soft/65">
                        {mod.description}
                      </div>
                    </div>
                    <NeutralCheck
                      checked={isPicked}
                      ariaLabel={`Export ${mod.name}`}
                      onChange={() => toggle(mod.id)}
                    />
                  </div>
                );
              })}
              {visibleMods.length === 0 && (
                <div className="px-4 py-12 text-center text-[13px] text-muted-soft/65">
                  {query.trim()
                    ? `No mods match “${query.trim()}”.`
                    : 'No personal mods ready to export.'}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-hairline-soft bg-surface px-6 py-3.5">
          <div className="flex items-center gap-3 text-[12.5px] text-muted-soft">
            {selectedMods.length > 0 ? (
              <>
                <span className="tabular-nums">
                  {selectedMods.length} picked
                </span>
                <button
                  type="button"
                  onClick={() => setSelected(new Set())}
                  className="cursor-pointer hover:text-ink"
                >
                  Clear
                </button>
                {hasSettings && (
                  <label className="ml-1 flex cursor-pointer items-center gap-1.5 hover:text-ink">
                    <NeutralCheck
                      checked={includeSettings}
                      ariaLabel="Include my settings"
                      onChange={() => setIncludeSettings(v => !v)}
                    />
                    <span>Include settings</span>
                  </label>
                )}
              </>
            ) : personalMods.length > 0 ? (
              <button
                type="button"
                onClick={() =>
                  setSelected(new Set(personalMods.map(m => m.id)))
                }
                className="cursor-pointer hover:text-ink"
              >
                Pick all {personalMods.length}
              </button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={selectedMods.length === 0 || busy}
              onClick={() => void handleExport()}
            >
              {busy
                ? 'Exporting…'
                : selectedMods.length === 1
                  ? 'Export 1 mod…'
                  : `Export ${selectedMods.length} mods…`}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/*                               Import Dialog                                */
/* -------------------------------------------------------------------------- */

function rowSubtitle(mod: ModImportPreviewItem): string {
  if (mod.conflict?.kind === 'replace') {
    const newPerm = mod.newPermissions?.[0];

    return newPerm
      ? `Replaces yours. New: ${PERMISSION_META[newPerm].shortLabel}`
      : 'Replaces yours. Keeps your keys and settings';
  }

  if (mod.conflict?.kind === 'workspace-shadow') {
    return `Replaces ${mod.conflict.workspaceName}'s version, just for you`;
  }

  const reqSecret = mod.secrets?.find(s => s.required);

  if (reqSecret) {
    return `Stays off until you add ${reqSecret.label}`;
  }

  const mcpIssue = mod.mcp?.find(
    m => m.state !== 'connected' && m.state !== 'idle',
  );

  if (mcpIssue) {
    if (mcpIssue.state === 'needs-auth') {
      return `Stays off until you sign in to ${mcpIssue.label}`;
    }

    return `Needs a ${mcpIssue.label} connection`;
  }

  return mod.description;
}

export function ImportModsDialog({
  open,
  onOpenChange,
  bundle,
  onImport,
  onDiscard,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bundle: ModImportPreview;
  onImport: (
    items: Array<{id: string; enable: boolean}>,
  ) => Promise<{ok: true} | {ok: false; error: string}>;
  onDiscard: () => void;
}) {
  const actionableMods = useMemo(
    () => bundle.mods.filter(m => m.conflict?.kind !== 'identical'),
    [bundle.mods],
  );

  const alreadyAddedCount = bundle.mods.length - actionableMods.length;
  const singleMod = bundle.mods.length === 1 ? bundle.mods[0]! : null;

  const groups = useMemo(() => {
    const map = new Map<string, ModImportPreviewItem[]>();

    for (const m of actionableMods) {
      const list = map.get(m.groupName) ?? [];
      list.push(m);
      map.set(m.groupName, list);
    }

    return [...map.entries()];
  }, [actionableMods]);

  const useRail = actionableMods.length > 10 && groups.length > 1;

  // Nothing pre-picked by default — calm, quiet opening state.
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [activeGroup, setActiveGroup] = useState<string>(
    () => groups[0]?.[0] ?? '',
  );

  const [query, setQuery] = useState('');
  const [detailsModId, setDetailsModId] = useState<string | null>(() =>
    singleMod && singleMod.conflict?.kind !== 'identical' ? singleMod.id : null,
  );

  const [detailsTab, setDetailsTab] = useState<'overview' | 'files'>(
    'overview',
  );

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentGroup = groups.some(([g]) => g === activeGroup)
    ? activeGroup
    : (groups[0]?.[0] ?? '');

  const visibleMods = useMemo(() => {
    const q = query.trim().toLowerCase();

    if (q) {
      return actionableMods.filter(
        m =>
          m.name.toLowerCase().includes(q) ||
          m.description.toLowerCase().includes(q) ||
          m.groupName.toLowerCase().includes(q),
      );
    }

    if (!useRail) return actionableMods;

    return groups.find(([g]) => g === currentGroup)?.[1] ?? [];
  }, [actionableMods, groups, currentGroup, query, useRail]);

  const newMods = useMemo(
    () => actionableMods.filter(m => !m.conflict),
    [actionableMods],
  );

  const pickedMods = actionableMods.filter(m => picked.has(m.id));
  const pickedCount = pickedMods.length;
  const remainingNewMods = newMods.filter(m => !picked.has(m.id));
  const remainingNewCount = remainingNewMods.length;
  const internetCount = pickedMods.filter(m =>
    m.permissions.includes('network'),
  ).length;

  const togglePick = (id: string) => {
    setPicked(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);

      return next;
    });
  };

  const allVisiblePicked =
    visibleMods.length > 0 && visibleMods.every(m => picked.has(m.id));

  const toggleVisible = () => {
    setPicked(prev => {
      const next = new Set(prev);

      if (allVisiblePicked) {
        for (const m of visibleMods) next.delete(m.id);
      } else {
        for (const m of visibleMods) next.add(m.id);
      }

      return next;
    });
  };

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen && !busy) {
      onDiscard();
      onOpenChange(false);
    }
  };

  const submitImport = async (items: Array<{id: string; enable: boolean}>) => {
    if (items.length === 0 || busy) return;
    setBusy(true);
    setError(null);

    try {
      const res = await onImport(items);

      if (!res.ok) {
        setError(res.error);

        return;
      }

      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  const detailsMod = detailsModId
    ? (bundle.mods.find(m => m.id === detailsModId) ?? null)
    : null;

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent
        className={cn(
          'flex flex-col gap-0 overflow-hidden p-0',
          detailsMod
            ? 'max-h-[82vh] sm:max-w-[540px]'
            : useRail
              ? 'h-[560px] sm:max-w-[760px]'
              : 'max-h-[82vh] sm:max-w-[520px]',
        )}
      >
        {detailsMod ? (
          <ModDetailView
            mod={detailsMod}
            isSingle={Boolean(singleMod)}
            isPicked={picked.has(detailsMod.id)}
            busy={busy}
            error={error}
            tab={detailsTab}
            onTabChange={setDetailsTab}
            onBack={() => setDetailsModId(null)}
            onTogglePick={() => {
              if (singleMod) {
                void submitImport([{id: detailsMod.id, enable: true}]);
              } else {
                togglePick(detailsMod.id);
                setDetailsModId(null);
              }
            }}
          />
        ) : actionableMods.length === 0 ? (
          <>
            <div className="px-6 pt-5 pb-4">
              <DialogHeader className="gap-1">
                <DialogTitle className="text-[16px] font-semibold">
                  Already installed
                </DialogTitle>
                <DialogDescription className="type-small text-muted-soft/65">
                  {bundle.mods.length === 1
                    ? `${bundle.mods[0]!.name} is already installed with the same files.`
                    : `All ${bundle.mods.length} mods in this file are already installed with the same files.`}
                </DialogDescription>
              </DialogHeader>
            </div>
            <div className="flex justify-end border-t border-hairline-soft bg-surface px-6 py-3.5">
              <Button size="sm" onClick={() => handleClose(false)}>
                Done
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="px-6 pt-5 pb-4">
              <DialogHeader className="gap-1">
                <DialogTitle className="text-[16px] font-semibold">
                  Import mods
                </DialogTitle>
                <DialogDescription className="type-small text-muted-soft/65">
                  Pick the ones you want. They turn on when you add them.
                </DialogDescription>
              </DialogHeader>
            </div>

            {error && (
              <div className="mx-6 mb-3 flex items-center gap-2 rounded-lg border border-error-ink/25 bg-error-soft px-3 py-2 text-[12.5px] text-error-ink">
                <AlertCircleIcon className="size-3.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="flex min-h-0 flex-1 border-t border-hairline-soft">
              {useRail && (
                <div className="flex w-[196px] shrink-0 flex-col border-r border-hairline-soft px-3 py-3">
                  <div className="mb-3 flex items-center gap-2 rounded-md border border-hairline-soft bg-surface-card px-2.5 py-1.5 transition-colors focus-within:border-hairline-strong">
                    <SearchIcon className="size-3.5 shrink-0 text-muted-soft" />
                    <input
                      dir="auto"
                      value={query}
                      onChange={e => setQuery(e.target.value)}
                      placeholder="Search"
                      className="w-full bg-transparent text-[12.5px] text-ink placeholder:text-muted-soft focus:outline-none"
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        className="cursor-pointer text-muted-soft hover:text-ink"
                        aria-label="Clear search"
                      >
                        <XIcon className="size-3" />
                      </button>
                    )}
                  </div>

                  <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto">
                    {groups.map(([name, list]) => {
                      const count = list.filter(m => picked.has(m.id)).length;
                      const active = !query.trim() && currentGroup === name;

                      return (
                        <button
                          key={name}
                          type="button"
                          onClick={() => {
                            setQuery('');
                            setActiveGroup(name);
                          }}
                          className={cn(
                            'flex cursor-pointer items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors',
                            active
                              ? 'bg-selected font-medium text-on-selected'
                              : 'text-muted-soft/75 hover:bg-floor-hover hover:text-ink',
                          )}
                        >
                          <span className="truncate">{name}</span>
                          {count > 0 && (
                            <span className="text-[12px] font-medium text-ink/80 tabular-nums">
                              {count}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </nav>

                  {alreadyAddedCount > 0 && (
                    <div className="mt-2 border-t border-hairline-soft/60 px-2.5 pt-2.5 text-[11.5px] text-muted-soft/65">
                      {alreadyAddedCount} already added
                    </div>
                  )}
                </div>
              )}

              <div className="flex min-w-0 flex-1 flex-col">
                {useRail && (
                  <div className="flex items-center justify-between px-6 pt-3.5 pb-2">
                    <span className="text-[13px] font-medium text-ink">
                      {query.trim()
                        ? `Matches for “${query.trim()}”`
                        : currentGroup}
                    </span>
                    {visibleMods.length > 0 && (
                      <button
                        type="button"
                        onClick={toggleVisible}
                        className="cursor-pointer text-[12px] text-muted-soft transition-colors hover:text-ink"
                      >
                        {allVisiblePicked ? 'Clear group' : 'Pick all'}
                      </button>
                    )}
                  </div>
                )}

                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-1.5">
                  {visibleMods.map(mod => {
                    const isPicked = picked.has(mod.id);

                    return (
                      <div
                        key={mod.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => togglePick(mod.id)}
                        onKeyDown={e => {
                          if (e.target !== e.currentTarget) return;

                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            togglePick(mod.id);
                          }
                        }}
                        className="group flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-floor-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13.5px] font-medium text-ink">
                            {mod.name}
                          </div>
                          <div className="truncate text-[12.5px] text-muted-soft/65">
                            {rowSubtitle(mod)}
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            setDetailsTab('overview');
                            setDetailsModId(mod.id);
                          }}
                          className="shrink-0 cursor-pointer rounded-md px-2 py-1 text-[12px] text-muted-soft opacity-0 transition-all group-hover:opacity-100 hover:bg-selected hover:text-ink focus:opacity-100"
                        >
                          Details
                        </button>

                        <NeutralCheck
                          checked={isPicked}
                          ariaLabel={`Pick ${mod.name}`}
                          onChange={() => togglePick(mod.id)}
                        />
                      </div>
                    );
                  })}

                  {visibleMods.length === 0 && (
                    <div className="px-4 py-12 text-center text-[13px] text-muted-soft/65">
                      No mods match &ldquo;{query}&rdquo;.
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 border-t border-hairline-soft bg-surface px-6 py-3.5">
              <div className="flex min-w-0 items-center gap-3 text-[12.5px] text-muted-soft">
                {pickedCount > 0 ? (
                  <>
                    <span className="truncate">
                      {pickedCount} picked
                      {internetCount > 0
                        ? `, ${internetCount} ${internetCount === 1 ? 'uses' : 'use'} the internet`
                        : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => setPicked(new Set())}
                      className="shrink-0 cursor-pointer hover:text-ink"
                    >
                      Clear
                    </button>
                  </>
                ) : newMods.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => setPicked(new Set(newMods.map(m => m.id)))}
                    className="cursor-pointer hover:text-ink"
                  >
                    Pick all {newMods.length} new
                  </button>
                ) : alreadyAddedCount > 0 && !useRail ? (
                  <span className="text-muted-soft/65">
                    {alreadyAddedCount} already added
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => handleClose(false)}
                >
                  Cancel
                </Button>

                <div className="inline-flex items-center">
                  <Button
                    size="sm"
                    disabled={pickedCount === 0 || busy}
                    className={cn(remainingNewCount > 0 && 'rounded-r-none')}
                    onClick={() =>
                      void submitImport(
                        pickedMods.map(m => ({id: m.id, enable: true})),
                      )
                    }
                  >
                    {busy
                      ? 'Adding…'
                      : pickedCount === 0
                        ? 'Add mods'
                        : pickedCount === 1
                          ? 'Add 1 mod'
                          : `Add ${pickedCount} mods`}
                  </Button>
                  {remainingNewCount > 0 && (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            size="sm"
                            disabled={busy}
                            variant={pickedCount > 0 ? 'default' : 'outline'}
                            aria-label="More import options"
                            className={cn(
                              'rounded-l-none border-l px-2',
                              pickedCount > 0
                                ? 'border-canvas/20'
                                : 'border-hairline',
                            )}
                          />
                        }
                      >
                        <ChevronDownIcon className="size-3.5" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onClick={() =>
                            void submitImport([
                              ...pickedMods.map(m => ({
                                id: m.id,
                                enable: true,
                              })),
                              ...remainingNewMods.map(m => ({
                                id: m.id,
                                enable: false,
                              })),
                            ])
                          }
                        >
                          {pickedCount > 0
                            ? `Also add the other ${remainingNewCount}, turned off`
                            : `Add all ${remainingNewCount} new, turned off`}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ModDetailView({
  mod,
  isSingle,
  isPicked,
  busy,
  error,
  tab,
  onTabChange,
  onBack,
  onTogglePick,
}: {
  mod: ModImportPreviewItem;
  isSingle: boolean;
  isPicked: boolean;
  busy: boolean;
  error: string | null;
  tab: 'overview' | 'files';
  onTabChange: (tab: 'overview' | 'files') => void;
  onBack: () => void;
  onTogglePick: () => void;
}) {
  const newPermSet = new Set(mod.newPermissions ?? []);
  const orderedPerms = [
    ...mod.permissions.filter(p => newPermSet.has(p)),
    ...mod.permissions.filter(p => !newPermSet.has(p)),
  ];

  return (
    <>
      <div className="px-6 pt-5 pb-0">
        {!isSingle && (
          <button
            type="button"
            onClick={onBack}
            className="mb-3 -ml-1.5 inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[12.5px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
          >
            <ArrowLeftIcon className="size-3.5" />
            Back
          </button>
        )}
        <DialogHeader className="gap-1">
          <DialogTitle className="text-[16px] font-semibold">
            {mod.name}
          </DialogTitle>
          <DialogDescription className="type-small text-muted-soft/65">
            {mod.description}
          </DialogDescription>
        </DialogHeader>

        <div className="mt-4 flex items-center gap-5 border-b border-hairline-soft">
          <button
            type="button"
            onClick={() => onTabChange('overview')}
            className={cn(
              'relative cursor-pointer pb-2.5 text-[13px] font-medium transition-colors',
              tab === 'overview'
                ? 'text-ink'
                : 'text-muted-soft hover:text-ink',
            )}
          >
            Overview
            {tab === 'overview' && (
              <span className="absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
            )}
          </button>
          <button
            type="button"
            onClick={() => onTabChange('files')}
            className={cn(
              'relative cursor-pointer pb-2.5 text-[13px] font-medium transition-colors',
              tab === 'files' ? 'text-ink' : 'text-muted-soft hover:text-ink',
            )}
          >
            Files ({mod.files.length})
            {tab === 'files' && (
              <span className="absolute right-0 bottom-0 left-0 h-[1.5px] bg-ink" />
            )}
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {error && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-error-ink/25 bg-error-soft px-3 py-2 text-[12.5px] text-error-ink">
            <AlertCircleIcon className="size-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {tab === 'files' ? (
          <ModCodeViewer files={mod.files} className="max-h-[380px]" />
        ) : (
          <div className="flex flex-col gap-5">
            {mod.conflict?.kind === 'replace' && (
              <div className="flex items-start gap-2.5 rounded-[10px] border border-hairline-soft bg-surface-card px-3.5 py-2.5 text-[12.5px] leading-snug text-muted-ink">
                <RefreshCwIcon className="mt-0.5 size-3.5 shrink-0 text-muted-soft" />
                <span>
                  Replaces your installed version while keeping your saved keys
                  and settings.
                </span>
              </div>
            )}

            {mod.conflict?.kind === 'workspace-shadow' && (
              <div className="flex items-start gap-2.5 rounded-[10px] border border-hairline-soft bg-surface-card px-3.5 py-2.5 text-[12.5px] leading-snug text-muted-ink">
                <RefreshCwIcon className="mt-0.5 size-3.5 shrink-0 text-muted-soft" />
                <span>
                  Replaces {mod.conflict.workspaceName}&rsquo;s workspace
                  version, just for you.
                </span>
              </div>
            )}

            {orderedPerms.length > 0 && (
              <div>
                <div className="mb-2 text-[12px] font-medium text-muted-soft">
                  What it can do
                </div>
                <ul className="divide-y divide-hairline-soft overflow-hidden rounded-[10px] border border-hairline-soft bg-surface-card">
                  {orderedPerms.map(perm => {
                    const meta = PERMISSION_META[perm];
                    const Icon = meta.icon;

                    return (
                      <li
                        key={perm}
                        className="flex items-center gap-3 px-3.5 py-2.5"
                      >
                        <div className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-floor-hover text-muted-ink">
                          <Icon className="size-3.5" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] leading-tight font-medium text-ink">
                            {meta.title}
                          </div>
                          <div className="mt-0.5 text-[12px] leading-snug text-muted-soft/65">
                            {meta.detail}
                          </div>
                        </div>
                        {newPermSet.has(perm) && (
                          <span className="shrink-0 rounded-full bg-selected px-2 py-0.5 text-[11px] font-medium text-ink">
                            New
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {((mod.secrets?.length ?? 0) > 0 || (mod.mcp?.length ?? 0) > 0) && (
              <div>
                <div className="mb-2 text-[12px] font-medium text-muted-soft">
                  What it needs
                </div>
                <ul className="divide-y divide-hairline-soft overflow-hidden rounded-[10px] border border-hairline-soft bg-surface-card">
                  {(mod.secrets ?? []).map(s => (
                    <li
                      key={s.key}
                      className="flex items-center gap-3 px-3.5 py-2.5"
                    >
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-floor-hover text-muted-ink">
                        <KeyRoundIcon className="size-3.5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] leading-tight font-medium text-ink">
                          {s.label}
                        </div>
                        <div className="mt-0.5 text-[12px] leading-snug text-muted-soft/65">
                          Add in Mods after importing
                        </div>
                      </div>
                      <span className="shrink-0 text-[11.5px] text-muted-soft">
                        {s.required ? 'Required' : 'Optional'}
                      </span>
                    </li>
                  ))}
                  {(mod.mcp ?? []).map(conn => (
                    <li
                      key={conn.server}
                      className="flex items-center gap-3 px-3.5 py-2.5"
                    >
                      <div className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-floor-hover text-muted-ink">
                        <PlugIcon className="size-3.5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] leading-tight font-medium text-ink">
                          {conn.label}
                        </div>
                        <div className="mt-0.5 truncate text-[12px] leading-snug text-muted-soft/65">
                          {conn.tools.join(', ')}
                        </div>
                      </div>
                      <span
                        className={cn(
                          'shrink-0 text-[11.5px]',
                          conn.state === 'connected' || conn.state === 'idle'
                            ? 'text-success-ink'
                            : 'text-muted-soft',
                        )}
                      >
                        {conn.state === 'connected' || conn.state === 'idle'
                          ? 'Connected'
                          : conn.state === 'needs-auth'
                            ? 'Sign in after import'
                            : conn.state === 'not-configured'
                              ? 'Not connected'
                              : conn.state === 'disabled'
                                ? 'Disabled'
                                : 'Connection error'}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-4 border-t border-hairline-soft bg-surface px-6 py-3.5">
        <span className="text-[12px] text-muted-soft/65">
          Runs code on your computer.
        </span>
        <Button size="sm" disabled={busy} onClick={onTogglePick}>
          {busy
            ? 'Adding…'
            : isSingle
              ? 'Add mod'
              : isPicked
                ? 'Unpick'
                : 'Pick mod'}
        </Button>
      </div>
    </>
  );
}

/* -------------------------------------------------------------------------- */
/*                                Drop Overlay                                */
/* -------------------------------------------------------------------------- */

export function ModDropOverlay() {
  return (
    <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-canvas/70 backdrop-blur-[2px]">
      <div className="flex max-w-sm flex-col items-center gap-2 rounded-xl border border-dashed border-hairline bg-surface px-10 py-8 text-center shadow-lg">
        <div className="type-small font-semibold text-ink">
          Drop to import mods
        </div>
        <div className="type-caption text-muted-soft/65">
          You&rsquo;ll pick which ones to add.
        </div>
      </div>
    </div>
  );
}
